"""Building and verifying an O-RAN 7.2x fronthaul capture.

`docs/design/fronthaul.md` describes the capture; the Rust generator writes the
same one, byte for byte once told to round like ocudu.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Iterator

import numpy as np

from ..csirs import port_amplitude
from ..document import WaveformDocument
from ..generate.grid import GeneratedSlot, GenerationError, GridGenerator
from ..pcap.container import PcapWriter, read_packets
from ..pcap.ethernet import ETHERTYPE_ECPRI, VlanTag, build_frame, parse_frame
from ..pdsch import DMRS_BOOST_DB

#: One radio frame is 10 ms, whatever the numerology.
FRAME_DURATION_NS = 10_000_000
#: numPrbc and numPrbu have 8 bits; 0 means the whole carrier.
MAX_SECTION_PRB = 255
#: Octets in front of the sections of a U-plane and of a C-plane message, and of
#: one section in each (O-RAN section type 1).
UPLANE_HEADER, UPLANE_SECTION = 4, 4
CPLANE_HEADER, CPLANE_SECTION = 8, 8
#: The same of section type 3, which is for PRACH. ocudu's generator has no use for it; tx/ writes it.
PRACH_HEADER, PRACH_SECTION = 12, 12
#: What eCPRI puts in front of a message.
ECPRI_HEADER = 8


@dataclass
class OfhConfig:
    """Transport and compression settings for the capture.

    The defaults are a plausible single-sector 7.2x link. They are configuration
    rather than spec: nothing downstream depends on these exact values, and a
    deployment's own eAxC and VLAN assignments go here.
    """

    #: eAxC identifier of transmit port 0; each further port adds one, in the
    #: RU_Port_ID bits (§5.1.3.1.6).
    eaxc_id: int = 0
    vlan_id: int = 1
    #: Priority code point. Fronthaul user plane is conventionally given a high
    #: class so it is not queued behind management traffic.
    vlan_pcp: int = 7
    destination_mac: str = "aa:bb:cc:dd:ee:01"
    source_mac: str = "aa:bb:cc:dd:ee:02"
    compression: str = "BFP"
    iq_width: int = 9
    #: Whether every section of the U-plane says how it is compressed (`udCompHdr`),
    #: rather than leaving that to the radio's configuration.
    compression_header: bool = False
    #: Gain applied before compression. None derives it from the configured powers;
    #: see `configured_gain`.
    iq_scale: float | None = None
    #: Seconds of capture time before the first frame. Kept explicit so a
    #: regenerated capture is byte-identical; see PcapWriter.
    start_timestamp_ns: int = 0
    #: How far ahead of its slot a C-plane message is sent. O-RAN gives the RU a
    #: window in which control must arrive before the data it describes; sending
    #: both at the same instant would be rejected by a real radio.
    cplane_advance_ns: int = 500_000
    #: Longest Ethernet payload. The default is a common jumbo frame.
    mtu: int = 9000

    def __post_init__(self) -> None:
        if not 0 <= self.vlan_pcp <= 7:
            raise ValueError(f"VLAN PCP must be 0..7, got {self.vlan_pcp}.")
        if not 1 <= self.vlan_id <= 4094:
            raise ValueError(f"VLAN id must be 1..4094, got {self.vlan_id}.")


@dataclass
class SlotCapture:
    """The frames belonging to one slot, with their transmission times."""

    sfn: int
    slot: int
    frames: list[tuple[int, bytes]] = field(default_factory=list)
    @property
    def byte_count(self) -> int:
        return sum(len(f) for _, f in self.frames)


#: Fraction of full scale the loudest configured resource element is scaled to.
#: Block floating point takes samples in [-1, 1).
FULL_SCALE_HEADROOM = 0.95

#: Largest I or Q of each constellation, TS 38.211 §5.1.
_CONSTELLATION_PEAK = {
    "QPSK": 1 / math.sqrt(2),
    "16QAM": 3 / math.sqrt(10),
    "64QAM": 7 / math.sqrt(42),
    "256QAM": 15 / math.sqrt(170),
    "1024QAM": 31 / math.sqrt(682),
}


def _amplitude(db: float) -> float:
    return 10 ** (db / 20)


def configured_gain(doc: WaveformDocument) -> float:
    """The gain that brings a whole waveform inside the fronthaul's full scale.

    From the configured powers, not from the samples: a generator that streams has
    to know it before the first slot exists. One gain for every slot and port, or
    their relative power would change. It never amplifies, so a quiet waveform's
    power stays comparable with the IQ artifact's.
    """
    peak = 0.0
    for pdu in (pdu for slot in doc.slots for pdu in slot["dlTti"]["pdus"]):
        kind = pdu["pduType"]
        if kind == "PDSCH":
            layer_db = float(pdu["powerControlOffsetSSDb"]) - 10 * math.log10(int(pdu["nrOfLayers"]))
            codewords = [pdu, *([pdu["secondCodeword"]] if pdu.get("secondCodeword") else [])]
            data = max(_CONSTELLATION_PEAK[str(cw["modulation"])] for cw in codewords) * _amplitude(layer_db)
            boosts = [DMRS_BOOST_DB[int(pdu["numDmrsCdmGrpsNoData"])]]
            if pdu.get("ptrs"):
                boosts.append(float(pdu["ptrs"]["PTRSEpreRatioDb"]))
            peak = max(peak, data, _amplitude(layer_db + max(boosts)) / math.sqrt(2))
        elif kind == "PDCCH":
            loudest = max(float(dci["powerControlOffsetSSDb"]) for dci in pdu["dci"])
            peak = max(peak, _amplitude(loudest) / math.sqrt(2))
        elif kind == "CSI-RS" and pdu["CSIType"] != "ZP":
            peak = max(peak, port_amplitude(pdu) / math.sqrt(2))
        elif kind == "PRS":
            peak = max(peak, _amplitude(float(pdu["powerControlOffsetSSDb"])) / math.sqrt(2))
        elif kind == "SSB":
            peak = max(peak, _amplitude(max(0.0, float(pdu["BetaPssDb"]))))
    return min(1.0, FULL_SCALE_HEADROOM / peak) if peak > 0 else 1.0


def symbol_start_ns(slot: int, symbol: int, mu: int, nof_symbols: int) -> int:
    """Nanoseconds from the start of the frame to a symbol, TS 38.211 §5.3.1, rounded down."""
    subframe, slot_in_subframe = divmod(slot, 2**mu)
    index = slot_in_subframe * nof_symbols + symbol
    # Counted in 1 / (30.72 MHz · 2^µ), where a symbol without its prefix is 2048.
    if nof_symbols == 12:
        units = index * (2048 + 512)
    else:
        long_prefixes = -(-index // (7 * 2**mu))
        units = index * (2048 + 144) + long_prefixes * 16 * 2**mu
    return subframe * 1_000_000 + units * 1_000_000_000 // (30_720_000 * 2**mu)


@dataclass(frozen=True)
class Section:
    """A rectangle of occupied resource blocks."""

    first_symbol: int
    nof_symbols: int
    start_prb: int
    nof_prb: int


def data_sections(grid: np.ndarray) -> list[Section]:
    """What one port transmits, as rectangles ordered by first symbol, then block.

    The position in the list is the sectionId. ``grid`` is (symbols, subcarriers).
    """
    nof_symbols, nof_prb = grid.shape[0], grid.shape[1] // 12
    used = grid.reshape(nof_symbols, nof_prb, 12).any(axis=2)
    runs: list[set[tuple[int, int]]] = []
    for row in used:
        edges = np.flatnonzero(np.diff(np.concatenate(([0], row.astype(int), [0]))))
        blocks = set()
        for start, end in zip(edges[::2].tolist(), edges[1::2].tolist()):
            step = nof_prb if end - start == nof_prb else MAX_SECTION_PRB
            blocks |= {(at, min(step, end - at)) for at in range(start, end, step)}
        runs.append(blocks)

    out = []
    for symbol, blocks in enumerate(runs):
        for start, count in sorted(blocks):
            if symbol and (start, count) in runs[symbol - 1]:
                continue
            last = symbol
            while last + 1 < nof_symbols and (start, count) in runs[last + 1]:
                last += 1
            out.append(Section(symbol, last - symbol + 1, start, count))
    return out


def _unwrapped_frames(slots: Iterable[GeneratedSlot]) -> Iterator[int]:
    """Frame numbers that keep counting where the SFN starts again."""
    frame, previous = 0, None
    for slot in slots:
        frame = slot.sfn if previous is None else frame + (slot.sfn - previous) % 1024
        previous = slot.sfn
        yield frame


def generate_ofh_capture(
    doc: WaveformDocument,
    *,
    config: OfhConfig | None = None,
    seed: int = 0,
    slots: Iterable[GeneratedSlot] | None = None,
    generator: GridGenerator | None = None,
) -> list[SlotCapture]:
    """Turn generated grids into timestamped fronthaul frames.

    Every transmit port is an eAxC of its own. Only occupied resource blocks are
    sent: a C-plane message announces the sections that start on a symbol, and a
    U-plane message per symbol carries the samples of all that are active on it.
    """
    import ocudu_py

    cfg = config or OfhConfig()
    gen = generator or GridGenerator(doc, seed=seed)
    source = list(slots) if slots is not None else list(gen.generate())
    if not source:
        raise GenerationError("The document has no slots; there is nothing to capture.")

    codec = ocudu_py.OfhCodec(
        compression=cfg.compression,
        iq_width=cfg.iq_width,
        ru_nof_prbs=gen.n_rb,
        scs_khz=gen.scs_khz,
        cyclic_prefix=gen.cyclic_prefix,
        compression_header=cfg.compression_header,
    )
    vlan = VlanTag(vid=cfg.vlan_id, pcp=cfg.vlan_pcp)
    scale = cfg.iq_scale if cfg.iq_scale is not None else configured_gain(doc)
    prb_bytes = _prb_bytes(cfg.compression, cfg.iq_width)
    room = cfg.mtu - ECPRI_HEADER
    section_header = UPLANE_SECTION + 2 * cfg.compression_header

    # Per eAxC and plane. An RU spots loss and reordering by these, so they go on
    # counting across slots.
    counters: dict[tuple[int, bool], int] = defaultdict(int)

    def framed(port: int, message: bytes, *, is_control: bool) -> bytes:
        # §5.1.3.1.7: the sequence ID is the first octet; the second says "last
        # fragment" (E bit) of a message that is not fragmented (subsequence 0).
        sequence = counters[port, is_control] % 256
        counters[port, is_control] += 1
        ecpri = codec.build_ecpri(
            payload=bytes(message), identifier=cfg.eaxc_id + port, seq_id=sequence << 8 | 0x80, is_control=is_control
        )
        return build_frame(cfg.destination_mac, cfg.source_mac, ETHERTYPE_ECPRI, ecpri, vlan=vlan, pad=True)

    captures: list[SlotCapture] = []
    for generated, frame_number in zip(source, _unwrapped_frames(source)):
        when = {"sfn": generated.sfn, "slot": generated.slot, "numerology": gen.mu, "downlink": True}
        frame_start = cfg.start_timestamp_ns + cfg.cplane_advance_ns + frame_number * FRAME_DURATION_NS
        starts = [
            frame_start + symbol_start_ns(generated.slot, symbol, gen.mu, gen.nof_symbols)
            for symbol in range(gen.nof_symbols)
        ]
        control: list[tuple[int, bytes]] = []
        user: list[tuple[int, bytes]] = []
        for port, grid in enumerate(generated.grid):
            sections = list(enumerate(data_sections(grid)))
            for symbol in range(gen.nof_symbols):
                messages = [
                    codec.build_cplane(
                        **when, start_symbol=symbol, nof_symbols=section.nof_symbols, start_prb=section.start_prb,
                        nof_prb=section.nof_prb, section_id=section_id,
                    )
                    for section_id, section in sections
                    if section.first_symbol == symbol
                ]
                most = min(255, (room - CPLANE_HEADER) // CPLANE_SECTION)
                for i in range(0, len(messages), most):
                    message = _joined(messages[i : i + most], CPLANE_HEADER)
                    message[4] = len(messages[i : i + most])  # numberOfSections
                    control.append((starts[symbol] - cfg.cplane_advance_ns, framed(port, message, is_control=True)))

            for symbol in range(gen.nof_symbols):
                messages, size = [], UPLANE_HEADER
                for section_id, section in sections:
                    if not section.first_symbol <= symbol < section.first_symbol + section.nof_symbols:
                        continue
                    start, end = section.start_prb, section.start_prb + section.nof_prb
                    while start < end:
                        fits = (room - size - section_header) // prb_bytes
                        if fits <= 0:
                            user.append((starts[symbol], framed(port, _joined(messages, UPLANE_HEADER), is_control=False)))
                            messages, size = [], UPLANE_HEADER
                            continue
                        # numPrbu can say "the whole carrier" but no other count above 255.
                        count = min(fits, end - start)
                        if count > MAX_SECTION_PRB and count != gen.n_rb:
                            count = MAX_SECTION_PRB
                        iq = np.ascontiguousarray(grid[symbol, 12 * start : 12 * (start + count)] * scale, np.complex64)
                        message = bytearray(
                            codec.build_uplane(iq=iq, **when, symbol_id=symbol, start_prb=start, nof_prb=count)
                        )
                        message[4] = section_id >> 4
                        message[5] = (section_id & 0xF) << 4 | message[5] & 0xF
                        messages.append(message)
                        size += len(message) - UPLANE_HEADER
                        start += count
                if messages:
                    user.append((starts[symbol], framed(port, _joined(messages, UPLANE_HEADER), is_control=False)))
        captures.append(SlotCapture(sfn=generated.sfn, slot=generated.slot, frames=control + user))

    return captures


def _prb_bytes(compression: str, iq_width: int) -> int:
    """Octets one resource block takes, with its exponent if it has one."""
    return 3 * iq_width + (compression == "BFP")


def _joined(messages: list, header: int) -> bytearray:
    """One message out of several that ocudu built with a section each."""
    return bytearray(messages[0][:header]) + b"".join(bytes(message[header:]) for message in messages)


def write_ofh_capture(path: str | Path, captures: Iterable[SlotCapture]) -> Path:
    """Write the frames to a replayable pcap, in transmission order.

    Sorted by timestamp rather than by slot: the C-plane for slot *n+1* is sent
    before the last U-plane symbols of slot *n*, and a capture whose records are
    out of time order is not replayable.
    """
    frames = sorted((f for capture in captures for f in capture.frames), key=lambda item: item[0])
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("wb") as stream:
        with PcapWriter(stream) as writer:
            writer.write_all(frames)
    return out


def read_ofh_capture(path: str | Path, *, n_rb: int, scs_khz: int, cyclic_prefix: str = "normal",
                     compression: str = "BFP", iq_width: int = 9) -> Iterator[dict[str, Any]]:
    """Every message of a capture, taken apart into its sections.

    ocudu decodes the samples, one section at a time: its decoder keeps only a few
    sections of a message. It has no parser for downlink C-plane, being the side
    that writes it, so that is read here.
    """
    import ocudu_py

    codec = ocudu_py.OfhCodec(
        compression=compression, iq_width=iq_width, ru_nof_prbs=n_rb, scs_khz=scs_khz, cyclic_prefix=cyclic_prefix
    )
    prb_bytes = _prb_bytes(compression, iq_width)
    for timestamp_ns, frame in read_packets(path):
        parsed = parse_frame(frame)
        if parsed.ethertype != ETHERTYPE_ECPRI:
            continue
        ecpri = codec.decode_ecpri(parsed.payload)
        # A short frame is padded, so eCPRI's own size says where the message ends.
        message = bytes(ecpri["payload"])[: ecpri["payload_size"] - 4]
        out = {
            "kind": "cplane" if ecpri["is_control"] else "uplane",
            "timestamp_ns": timestamp_ns,
            "eaxc_id": ecpri["identifier"],
            "seq_id": ecpri["seq_id"] >> 8,
            "downlink": bool(message[0] & 0x80),
            "frame_id": message[1],
            "slot": (message[2] >> 4) * scs_khz // 15 + ((message[2] & 0xF) << 2 | message[3] >> 6),
            "subframe": message[2] >> 4,
            # Of PRACH, whose slots are not the carrier's.
            "slot_in_subframe": (message[2] & 0xF) << 2 | message[3] >> 6,
            "filter_index": message[0] & 0xF,
            "symbol": message[3] & 0x3F,
            "sections": [],
        }

        def section(at: int) -> dict[str, int]:
            word = int.from_bytes(message[at : at + 4], "big")
            return {"section_id": word >> 20, "start_prb": word >> 8 & 0x3FF, "nof_prb": word & 0xFF or n_rb}

        if ecpri["is_control"]:
            out["section_type"] = message[5]
            if message[5] not in (1, 3):
                raise ValueError(f"Section type {message[5]} is not one this capture has.")
            is_prach = message[5] == 3
            header, size = (PRACH_HEADER, PRACH_SECTION) if is_prach else (CPLANE_HEADER, CPLANE_SECTION)
            if is_prach:
                out |= {
                    "time_offset": int.from_bytes(message[6:8], "big"),
                    "fft_size": message[8] >> 4,
                    "scs": message[8] & 0xF,
                    "cp_length": int.from_bytes(message[9:11], "big"),
                }
            for i in range(message[4]):
                at = header + size * i
                fields = {"re_mask": int.from_bytes(message[at + 4 : at + 6], "big") >> 4, "nof_symbols": message[at + 5] & 0xF}
                if is_prach:
                    fields["frequency_offset"] = int.from_bytes(message[at + 8 : at + 11], "big", signed=True)
                out["sections"].append(section(at) | fields)
        else:
            at = UPLANE_HEADER
            while at < len(message):
                fields = section(at)
                end = at + UPLANE_SECTION + fields["nof_prb"] * prb_bytes
                [decoded] = codec.decode_uplane(message[:UPLANE_HEADER] + message[at:end])["sections"]
                out["sections"].append(fields | {"iq": np.asarray(decoded["iq"], dtype=np.complex64)})
                at = end
        yield out


@dataclass
class OfhVerificationResult:
    """What a capture turned out to contain."""

    slots_checked: int
    #: Symbols with samples, counted per transmit port.
    symbols_checked: int
    cplane_messages: int
    #: Worst per-symbol EVM against the transmitted grid, as a fraction.
    max_evm: float
    #: Slots with a signal of which the capture has nothing.
    missing: list[tuple[int, int]] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors and not self.missing

    @property
    def max_evm_db(self) -> float:
        return float("-inf") if self.max_evm == 0 else 20 * np.log10(self.max_evm)


def verify_ofh_capture(
    path: str | Path,
    slots: Iterable[GeneratedSlot],
    *,
    n_rb: int,
    scs_khz: int,
    iq_scale: float,
    cyclic_prefix: str = "normal",
    compression: str = "BFP",
    iq_width: int = 9,
    evm_limit: float | None = None,
    config: OfhConfig | None = None,
) -> OfhVerificationResult:
    """Check that a capture reproduces the grids it was generated from.

    Each port's grid is put together again from the U-plane, as a radio would: only
    what the C-plane announced counts. The comparison is EVM rather than equality on
    purpose, because block floating point is lossy by design. ``evm_limit`` defaults
    to twice what the compression can achieve, so that a framing or ordering bug fails
    while the quantisation the format specifies does not. ``iq_scale`` is
    `configured_gain`; the capture does not carry it.
    """
    slots = list(slots)
    cfg = config or OfhConfig()
    if evm_limit is None:
        evm_limit = 2.0 * 2.0 ** -(iq_width - 1) if compression != "none" else 5e-3
    nof_symbols = 12 if cyclic_prefix == "extended" else 14
    epoch = cfg.start_timestamp_ns + cfg.cplane_advance_ns

    expected = {(frame, slot.slot): slot for slot, frame in zip(slots, _unwrapped_frames(slots))}
    received: dict[tuple[int, int], np.ndarray] = {}
    announced: dict[tuple[int, int, int], dict[int, dict[str, int]]] = defaultdict(dict)
    counters: dict[tuple[int, bool], int] = defaultdict(int)
    errors: list[str] = []
    cplane = 0

    for message in read_ofh_capture(
        path, n_rb=n_rb, scs_khz=scs_khz, cyclic_prefix=cyclic_prefix, compression=compression, iq_width=iq_width
    ):
        is_control = message["kind"] == "cplane"
        cplane += is_control
        port = message["eaxc_id"] - cfg.eaxc_id
        # The message says its frame modulo 256; when it was sent says the rest.
        sent = message["timestamp_ns"] - epoch + (cfg.cplane_advance_ns if is_control else 0)
        key = (sent // FRAME_DURATION_NS, message["slot"])
        generated = expected.get(key)
        where = f"Slot {key[0] % 1024}.{key[1]} port {port} symbol {message['symbol']}"

        if message["seq_id"] != counters[port, is_control] % 256:
            errors.append(f"{where}: sequence number {message['seq_id']} is out of order.")
        counters[port, is_control] = message["seq_id"] + 1
        if not message["downlink"]:
            errors.append(f"{where} is not downlink.")
        if generated is None or key[0] % 256 != message["frame_id"]:
            errors.append(f"{where} was never generated.")
            continue
        if not 0 <= port < generated.grid.shape[0]:
            errors.append(f"{where}: there is no such port.")
            continue

        if is_control:
            for section in message["sections"]:
                announced[(*key, port)][section["section_id"]] = section | {"first_symbol": message["symbol"]}
            continue
        grid = received.setdefault(key, np.zeros((generated.grid.shape[0], nof_symbols, 12 * n_rb), np.complex64))
        for section in message["sections"]:
            plan = announced[(*key, port)].get(section["section_id"])
            start, end = section["start_prb"], section["start_prb"] + section["nof_prb"]
            if (
                plan is None
                or not plan["first_symbol"] <= message["symbol"] < plan["first_symbol"] + plan["nof_symbols"]
                or not plan["start_prb"] <= start < end <= plan["start_prb"] + plan["nof_prb"]
            ):
                errors.append(f"{where}: section {section['section_id']} was not announced for these blocks.")
                continue
            grid[port, message["symbol"], 12 * start : 12 * end] = section["iq"]

    max_evm, checked = 0.0, 0
    for (frame, number), grid in received.items():
        transmitted = expected[frame, number].grid * iq_scale
        for port, symbol in np.argwhere(transmitted.any(axis=2)):
            sent, got = transmitted[port, symbol], grid[port, symbol]
            used = np.repeat(sent.reshape(-1, 12).any(axis=1), 12)
            evm = float(np.sqrt((np.abs(got - sent)[used] ** 2).mean()) / np.abs(sent).max())
            max_evm, checked = max(max_evm, evm), checked + 1
            if evm > evm_limit or got[~used].any():
                errors.append(
                    f"Slot {frame % 1024}.{number} port {port} symbol {symbol}: EVM {evm:.2e} exceeds {evm_limit:.2e}."
                )

    # A slot without any signal sends nothing, so its absence is not a defect.
    missing = [
        (slot.sfn, slot.slot) for key, slot in expected.items() if key not in received and np.count_nonzero(slot.grid)
    ]
    return OfhVerificationResult(
        slots_checked=len(received),
        symbols_checked=checked,
        cplane_messages=cplane,
        max_evm=max_evm,
        missing=missing,
        errors=errors,
    )
