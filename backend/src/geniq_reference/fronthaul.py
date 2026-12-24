"""Reading an O-RAN fronthaul capture: ETSI TS 103 859 V17.1.0, clauses 5.1.3, 7 and 8 and Annex A.

What an O-RU does with the downlink, and an O-DU with the uplink: samples come back from the messages
alone, given what the M-plane would have configured (`Static`) where the messages do not say it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

import numpy as np

# udCompMeth, Table 8.3.3.13-3.
NONE, BFP, BLOCK_SCALING, MU_LAW, MODULATION = range(5)
BFP_SELECTIVE, MODULATION_SELECTIVE, BFP_SELECTIVE_HEADER, MODULATION_SELECTIVE_HEADER = range(5, 9)
SELECTIVE = (BFP_SELECTIVE, MODULATION_SELECTIVE, BFP_SELECTIVE_HEADER, MODULATION_SELECTIVE_HEADER)
HEADER_MASKS = (BFP_SELECTIVE_HEADER, MODULATION_SELECTIVE_HEADER)
MODULATED = (MODULATION, MODULATION_SELECTIVE, MODULATION_SELECTIVE_HEADER)

UPLINK, DOWNLINK = 0, 1


@dataclass(frozen=True)
class Static:
    """Compression set over the M-plane. `None` for a link whose messages carry `udCompHdr`."""

    downlink: tuple[int, int] | None = None
    uplink: tuple[int, int] | None = None


@dataclass
class Announced:
    """A section of the C-plane."""

    first_symbol: int
    symbols: int
    start: int
    blocks: int
    mask: int
    section_type: int
    compression: tuple[int, int]
    #: (mask of subcarriers with bit k for subcarrier k, csf, scale factor)
    scaling: list[tuple[int, int, float]] = field(default_factory=list)
    #: Section type 3 only: `timeOffset` and `cpLength` in units of 1/30.72 MHz, the two halves of `frameStructure`,
    #: that is the size of the transform as a power of two and µ, and `freqOffset` in half subcarriers.
    time_offset: int = 0
    prefix: int = 0
    fft_size: int = 0
    mu: int = 0
    frequency_offset: int = 0


@dataclass
class Received:
    """The blocks of a section on one symbol, as one message has them."""

    eaxc: int
    direction: int
    #: frameId, subframeId, slotId, symbolId
    time: tuple[int, int, int, int]
    section: int
    start: int
    compression: tuple[int, int]
    #: `udCompParam` of each block without its mask, and its integers, [block][12][I, Q].
    parameters: list[int]
    integers: np.ndarray
    masks: list[int]
    elements: np.ndarray


# ---- Annex A ----


def _round(value: float) -> int:
    """To the nearest integer, halves away from zero."""
    return int(np.floor(abs(value) + 0.5)) * (1 if value >= 0 else -1)


def compress(method: int, samples: np.ndarray, width: int) -> tuple[int, np.ndarray]:
    """One block of 16-bit integers to `udCompParam` and integers of `width` bits."""
    values = [int(v) for v in np.asarray(samples).reshape(-1)]
    limit = 2 ** (width - 1)
    if method == BFP:
        largest = max(max(values), abs(min(values)) - 1)
        exponent = max((largest.bit_length()) - width + 1, 0)
        # "Quantize": to the nearest, and what rounding takes past the largest value stays there.
        out = [min(int(np.floor(v / 2**exponent + 0.5)), limit - 1) for v in values]
        return exponent, np.array(out).reshape(-1, 2)
    if method == BLOCK_SCALING:
        largest = max(max(values), abs(min(values)) - 1)
        scaler = max(int(np.ceil(largest / 2**8)), 1)
        out = [_round(2**7 / scaler * v / 2 ** (16 - width)) for v in values]
        return scaler, np.array([min(max(v, -limit), limit - 1) for v in out]).reshape(-1, 2)
    if method == MU_LAW:
        largest = max(abs(v) for v in values)
        shift = next((s for s, bound in enumerate(range(14, 7, -1)) if largest >= 2**bound), 7)
        out = []
        for v in values:
            size = min(abs(v) * 2**shift, 2**15 - 1)
            if size <= 2**13:
                companded = size / 2 ** (15 - width)
            elif size <= 2**14:
                companded = size / 2 ** (15 - width + 1) + 2 ** (width - 3)
            else:
                companded = size / 2 ** (15 - width + 2) + 2 ** (width - 2)
            # The decompressor takes no more than this either (A.3.2).
            out.append(min(_round(companded), limit - 1) * (1 if v >= 0 else -1))
        return (width % 16) << 4 | shift, np.array(out).reshape(-1, 2)
    raise ValueError(f"no integers go into method {method}")


def decompress(method: int, parameter: int, integers: np.ndarray, width: int) -> np.ndarray:
    """Integers of `width` bits to samples in ±1."""
    values = np.asarray(integers, float)
    if method == NONE:
        return values / (2 ** (width - 1) - 1)
    if method in (BFP, BFP_SELECTIVE, BFP_SELECTIVE_HEADER):
        return values * 2**parameter / 32767
    if method == BLOCK_SCALING:
        return parameter * values / 2.0 ** (width - 9) / 32767
    if method == MU_LAW:
        assert parameter >> 4 == width % 16
        size = np.minimum(np.abs(values), 2 ** (width - 1) - 1)
        expanded = np.select(
            [size <= 2 ** (width - 2), size <= 2 ** (width - 2) + 2 ** (width - 3)],
            [size * 2.0 ** (15 - width), size * 2.0 ** (15 - width + 1) - 2**13],
            size * 2.0 ** (15 - width + 2) - 2**15,
        )
        return np.sign(values) * expanded / 2 ** (parameter & 15) / 32767
    raise ValueError(f"method {method} needs more than its integers")


def unscale(integers: np.ndarray, width: int, scaling: list[tuple[int, int, float]]) -> np.ndarray:
    """Modulation decompression, A.5: one block of 12 integers for I and Q."""
    fraction = np.asarray(integers, float) / 2 ** (width - 1)
    out = np.zeros((12, 2))
    for mask, shifted, factor in scaling:
        for k in range(12):
            if mask >> k & 1:
                out[k] = factor * (fraction[k] + (2.0**-width if shifted else 0.0)) * np.sqrt(2)
    return out


# ---- Messages ----


class _Bits:
    def __init__(self, octets: bytes) -> None:
        self.value, self.left = int.from_bytes(octets, "big"), 8 * len(octets)

    def take(self, count: int) -> int:
        self.left -= count
        assert self.left >= 0, "the message is too short"
        return self.value >> self.left & ((1 << count) - 1)

    def signed(self, count: int) -> int:
        value = self.take(count)
        return value - (1 << count) if value >> (count - 1) else value

    def align(self) -> None:
        assert self.take(self.left % 8) == 0, "padding is not 0"


def _from_low(mask: int) -> int:
    """A mask whose most significant of 12 bits is the lowest subcarrier (§7.5.3.5) to one with bit k for k."""
    return int(f"{mask:012b}"[::-1], 2)


def _factor(value: int) -> float:
    return (value & 0x7FF) / 2**11 * 2.0 ** -(value >> 11)


def _extensions(bits: _Bits) -> list[tuple[int, int, float]]:
    """Section extensions 4 and 5, until one says that it is the last."""
    scaling = []
    more = 1
    while more:
        more, kind, words = bits.take(1), bits.take(7), bits.take(8)
        body = _Bits(bits.take(32 * words - 16).to_bytes(4 * words - 2, "big"))
        if kind == 4:
            assert words == 1
            scaling.append((0xFFF, body.take(1), _factor(body.take(15))))
        elif kind == 5:
            while body.left >= 28:
                mask, shifted, factor = _from_low(body.take(12)), body.take(1), body.take(15)
                # All zeros where a set could be is padding (§7.7.5.1).
                if mask or shifted or factor:
                    scaling.append((mask, shifted, _factor(factor)))
            assert body.take(body.left) == 0
        else:
            raise ValueError(f"section extension {kind}")
    return scaling


def _header(bits: _Bits) -> tuple[int, tuple[int, int, int, int]]:
    direction, version, _filter = bits.take(1), bits.take(3), bits.take(4)
    assert version == 1
    return direction, (bits.take(8), bits.take(4), bits.take(6), bits.take(6))


def _width(udcomphdr: int) -> tuple[int, int]:
    """(method, bits)"""
    return udcomphdr & 15, udcomphdr >> 4 or 16


def read_control(message: bytes) -> tuple[int, tuple[int, int, int, int], dict[int, Announced]]:
    bits = _Bits(message)
    direction, time = _header(bits)
    count, kind = bits.take(8), bits.take(8)
    mixed = {}
    if kind == 3:
        mixed = {"time_offset": bits.take(16), "fft_size": bits.take(4), "mu": bits.take(4), "prefix": bits.take(16)}
        compression = _width(bits.take(8))
    else:
        assert kind == 1
        compression = _width(bits.take(8))
        bits.take(8)
    sections = {}
    for _ in range(count):
        section, _rb, _inc, start, blocks = bits.take(12), bits.take(1), bits.take(1), bits.take(10), bits.take(8)
        mask, symbols, extended, _beam = _from_low(bits.take(12)), bits.take(4), bits.take(1), bits.take(15)
        if kind == 3:
            mixed["frequency_offset"] = bits.signed(24)
            bits.take(8)
        scaling = _extensions(bits) if extended else []
        assert section not in sections
        # Extension 4 has no mask of its own: it is for every element of reMask.
        scaling = [(m & mask, shifted, factor) for m, shifted, factor in scaling]
        sections[section] = Announced(time[3], symbols, start, blocks, mask, kind, compression, scaling, **mixed)
    return direction, time, sections


def read_user(
    message: bytes, static: tuple[int, int] | None, carrier_blocks: int, scaling_of
) -> list[tuple[int, int, tuple, list[int], np.ndarray, list[int], np.ndarray]]:
    """The sections of a U-plane message: (section, start, compression, parameters, integers, masks, elements)."""
    bits = _Bits(message)
    _header(bits)
    out = []
    while bits.left:
        section, _rb, _inc, start, blocks = bits.take(12), bits.take(1), bits.take(1), bits.take(10), bits.take(8)
        blocks = blocks or carrier_blocks
        compression = static
        if static is None:
            compression = _width(bits.take(8))
            assert bits.take(8) == 0
        method, width = compression
        length = bits.take(16) if method in SELECTIVE else None
        shared = None
        if method in HEADER_MASKS:
            shared = [(bits.take(4), bits.take(12))[1], (bits.take(4), bits.take(12))[1]]
        left = bits.left
        parameters, integers, masks = [], np.zeros((blocks, 12, 2), int), []
        elements = np.zeros((blocks, 12, 2))
        for n in range(blocks):
            mask, parameter = 0xFFF, 0
            if method in (BFP_SELECTIVE, MODULATION_SELECTIVE):
                high, parameter = bits.take(4), bits.take(4)
                mask = high << 8 | bits.take(8)
            elif method in (BFP, BLOCK_SCALING, MU_LAW, BFP_SELECTIVE_HEADER):
                parameter = bits.take(8)
            if shared is not None:
                mask = shared[n % 2]
            for k in range(12):
                if mask >> k & 1:
                    integers[n, k] = bits.signed(width), bits.signed(width)
            if method != MODULATION_SELECTIVE_HEADER:
                bits.align()
            parameters.append(parameter)
            masks.append(mask)
            if method in MODULATED:
                elements[n] = unscale(integers[n], width, scaling_of(section))
            else:
                elements[n] = decompress(method, parameter, integers[n], width)
        bits.align()
        assert length is None or 8 * length == left - bits.left, "udCompLen is wrong"
        out.append((section, start, compression, parameters, integers, masks, elements[..., 0] + 1j * elements[..., 1]))
    return out


def read_frames(frames: Iterable[bytes], static: Static, carrier_blocks: int) -> tuple[dict, list[Received]]:
    """The C-plane's sections by (eAxC, direction, (frame, subframe, slot), sectionId), and the U-plane's.

    Every section of the U-plane has to be announced, and to be what was announced.
    """
    announced: dict[tuple, Announced] = {}
    received = []
    for frame in frames:
        assert frame[12:14] == b"\x81\x00" and frame[16:18] == b"\xae\xfe"
        kind, size, eaxc = frame[19], int.from_bytes(frame[20:22], "big"), int.from_bytes(frame[22:24], "big")
        message = frame[26 : 22 + size]
        if kind == 2:
            direction, time, sections = read_control(message)
            for section, what in sections.items():
                key = (eaxc, direction, time[:3], section)
                assert key not in announced, f"{key} twice"
                announced[key] = what
            continue
        assert kind == 0
        direction, time = _header(_Bits(message))
        slot = (eaxc, direction, time[:3])
        configured = static.downlink if direction == DOWNLINK else static.uplink
        for section, start, compression, *rest in read_user(message, configured, carrier_blocks, lambda s, slot=slot: announced[*slot, s].scaling):
            what = announced[*slot, section]
            assert what.first_symbol <= time[3] < what.first_symbol + what.symbols
            blocks = what.blocks or carrier_blocks
            assert what.start <= start and start + len(rest[0]) <= what.start + blocks
            if direction == UPLINK and configured is None:
                assert what.compression == compression, "the uplink has what the C-plane asked for"
            received.append(Received(eaxc, direction, time, section, start, compression, *rest))
    return announced, received
