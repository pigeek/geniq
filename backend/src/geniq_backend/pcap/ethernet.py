"""Ethernet II framing, with the 802.1Q tag O-RAN fronthaul carries.

A frame is ``dst | src | [VLAN] | ethertype | payload``. The VLAN tag sits
*before* the EtherType, replacing it in the header with the TPID and pushing the
real type four bytes along — which is why building and parsing are written as
one place each rather than two paths that could disagree.

**No FCS.** The four-byte trailing CRC is not built and not expected. Capture
files conventionally exclude it: the NIC strips it on receive and recomputes it
on transmit, so a capture that carried one would replay as a frame with four
bytes of junk between the payload and the real CRC. Do not "fix" this by
appending one.
"""

from __future__ import annotations

import struct
from typing import NamedTuple

__all__ = [
    "EthernetError",
    "MAC_LENGTH",
    "HEADER_LENGTH",
    "VLAN_TAG_LENGTH",
    "MIN_FRAME_LENGTH",
    "TPID_8021Q",
    "TPID_8021AD",
    "ETHERTYPE_ECPRI",
    "ETHERTYPE_IPV4",
    "BROADCAST_MAC",
    "parse_mac",
    "format_mac",
    "as_mac",
    "VlanTag",
    "EthernetFrame",
    "build_frame",
    "parse_frame",
    "pad_frame",
]


class EthernetError(ValueError):
    """A frame or address that cannot be built or parsed."""


MAC_LENGTH = 6
HEADER_LENGTH = 14  # dst + src + ethertype
VLAN_TAG_LENGTH = 4  # TPID + TCI

#: Ethernet's minimum frame, excluding the FCS: 64 on the wire less the 4-byte CRC.
MIN_FRAME_LENGTH = 60

TPID_8021Q = 0x8100
#: 802.1ad S-tag. Recognised only so a QinQ frame is refused by name — stacked
#: tags are not something O-RAN fronthaul asks for, and guessing at the inner
#: tag's meaning would be worse than saying no.
TPID_8021AD = 0x88A8

#: eCPRI over Ethernet, IEEE-assigned. The payload bytes themselves are built
#: elsewhere; this module only needs to label them.
ETHERTYPE_ECPRI = 0xAEFE
ETHERTYPE_IPV4 = 0x0800

BROADCAST_MAC = b"\xff" * MAC_LENGTH


# ---- Addresses ----


def parse_mac(text: str) -> bytes:
    """``"aa:bb:cc:dd:ee:ff"`` (or ``-`` separated) to six bytes.

    Deliberately strict: no bare-hex or dotted-quad spellings. A MAC is
    configuration, and a typo that parses as a *different* valid address sends
    the capture to the wrong port.
    """
    if not isinstance(text, str):
        raise EthernetError(f"MAC address must be a string, got {type(text).__name__}.")
    separator = "-" if "-" in text and ":" not in text else ":"
    parts = text.split(separator)
    if len(parts) != MAC_LENGTH:
        raise EthernetError(f'MAC address "{text}" has {len(parts)} octets, expected {MAC_LENGTH}.')
    out = bytearray()
    for part in parts:
        if len(part) != 2:
            raise EthernetError(f'MAC address "{text}" has octet "{part}"; each must be exactly two hex digits.')
        try:
            out.append(int(part, 16))
        except ValueError as exc:
            raise EthernetError(f'MAC address "{text}" has non-hex octet "{part}".') from exc
    return bytes(out)


def format_mac(raw: bytes) -> str:
    """Six bytes to the lowercase colon-separated spelling."""
    if len(raw) != MAC_LENGTH:
        raise EthernetError(f"MAC address is {len(raw)} bytes, expected {MAC_LENGTH}.")
    return ":".join(f"{b:02x}" for b in raw)


def as_mac(value: str | bytes) -> bytes:
    """Accept either spelling, so callers can hold whichever they have."""
    if isinstance(value, str):
        return parse_mac(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        if len(raw) != MAC_LENGTH:
            raise EthernetError(f"MAC address is {len(raw)} bytes, expected {MAC_LENGTH}.")
        return raw
    raise EthernetError(f"MAC address must be str or bytes, got {type(value).__name__}.")


# ---- VLAN ----


class VlanTag(NamedTuple):
    """An 802.1Q tag.

    ``pcp`` is the reason this exists at all: O-RAN fronthaul separates C-plane
    from U-plane by priority code point, and a switch that honours it is what
    keeps control messages inside their transmission window.
    """

    vid: int
    pcp: int = 0
    dei: bool = False
    tpid: int = TPID_8021Q

    def encode(self) -> bytes:
        if not 0 <= self.vid < 4096:
            raise EthernetError(f"VLAN id {self.vid} is outside 0..4095.")
        # 0 means "priority tagged, no VLAN" and 4095 is reserved; both are legal
        # on the wire, so they are allowed rather than rejected here.
        if not 0 <= self.pcp < 8:
            raise EthernetError(f"VLAN PCP {self.pcp} is outside 0..7.")
        if self.tpid != TPID_8021Q:
            raise EthernetError(f"Only 802.1Q (TPID {TPID_8021Q:#06x}) is built; got {self.tpid:#06x}.")
        tci = (self.pcp << 13) | (int(bool(self.dei)) << 12) | self.vid
        return struct.pack("!HH", self.tpid, tci)

    @classmethod
    def decode(cls, data: bytes) -> "VlanTag":
        if len(data) < VLAN_TAG_LENGTH:
            raise EthernetError(f"VLAN tag needs {VLAN_TAG_LENGTH} bytes, got {len(data)}.")
        tpid, tci = struct.unpack("!HH", data[:VLAN_TAG_LENGTH])
        return cls(vid=tci & 0x0FFF, pcp=(tci >> 13) & 0x7, dei=bool((tci >> 12) & 1), tpid=tpid)


# ---- Frames ----


class EthernetFrame(NamedTuple):
    """A parsed frame. ``vlan`` is ``None`` when the frame is untagged."""

    destination: bytes
    source: bytes
    ethertype: int
    payload: bytes
    vlan: VlanTag | None = None

    @property
    def header_length(self) -> int:
        return HEADER_LENGTH + (VLAN_TAG_LENGTH if self.vlan is not None else 0)

    def describe(self) -> str:  # pragma: no cover - diagnostics
        tag = f" vlan {self.vlan.vid} pcp {self.vlan.pcp}" if self.vlan else ""
        return (
            f"{format_mac(self.source)} > {format_mac(self.destination)}{tag} "
            f"type {self.ethertype:#06x} len {len(self.payload)}"
        )


def build_frame(
    destination: str | bytes,
    source: str | bytes,
    ethertype: int,
    payload: bytes,
    *,
    vlan: VlanTag | None = None,
    pad: bool = False,
) -> bytes:
    """Serialise one Ethernet II frame, optionally VLAN-tagged.

    ``pad`` is opt-in. A NIC pads a short frame itself on transmit, so a capture
    taken on the receiving side always looks padded while the sender's buffer
    did not — but a capture meant to be *replayed* should already contain
    exactly what goes on the wire, and leaving the padding to the replay tool
    makes the file's contents depend on which tool reads it. Turn it on when the
    file is an artifact; leave it off when you are reproducing a byte-exact
    buffer someone else produced.
    """
    if not 0 <= ethertype < 1 << 16:
        raise EthernetError(f"EtherType {ethertype} does not fit in 16 bits.")
    if ethertype < 0x0600:
        # Below 0x0600 the field is an 802.3 length, not a type. We only build
        # Ethernet II, so a value in that range means the caller is confused.
        raise EthernetError(f"EtherType {ethertype:#06x} is an 802.3 length, not an Ethernet II type.")
    head = as_mac(destination) + as_mac(source)
    tag = vlan.encode() if vlan is not None else b""
    frame = head + tag + struct.pack("!H", ethertype) + bytes(payload)
    return pad_frame(frame) if pad else frame


def parse_frame(data: bytes) -> EthernetFrame:
    """Split a frame into header fields and payload.

    The payload is everything after the header, padding included. Ethernet II
    carries no length field, so the frame itself cannot say where a short
    payload ends — that is the upper layer's job (eCPRI, for one, carries its
    own payload size). Trimming on a guess here would corrupt payloads that
    legitimately end in zeros.
    """
    if len(data) < HEADER_LENGTH:
        raise EthernetError(f"Frame is {len(data)} bytes; an Ethernet header alone is {HEADER_LENGTH}.")
    destination = data[0:6]
    source = data[6:12]
    (ethertype,) = struct.unpack("!H", data[12:14])
    vlan = None
    offset = HEADER_LENGTH
    if ethertype == TPID_8021Q:
        if len(data) < HEADER_LENGTH + VLAN_TAG_LENGTH:
            raise EthernetError(f"Frame claims an 802.1Q tag but is only {len(data)} bytes.")
        vlan = VlanTag.decode(data[12:16])
        (ethertype,) = struct.unpack("!H", data[16:18])
        offset = HEADER_LENGTH + VLAN_TAG_LENGTH
    elif ethertype == TPID_8021AD:
        raise EthernetError("Stacked 802.1ad tags are not supported; fronthaul uses a single 802.1Q tag.")
    return EthernetFrame(destination, source, ethertype, data[offset:], vlan)


def pad_frame(frame: bytes, minimum: int = MIN_FRAME_LENGTH) -> bytes:
    """Zero-pad up to the minimum frame length, FCS excluded.

    Separate from :func:`build_frame` so it can also be applied to a frame built
    elsewhere — the eCPRI/O-RAN builders hand over finished bytes.
    """
    return frame if len(frame) >= minimum else frame + bytes(minimum - len(frame))
