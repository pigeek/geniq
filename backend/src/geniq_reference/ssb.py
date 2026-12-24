"""The SS/PBCH block (TS 38.211 §7.3.3, §7.4.1.4, §7.4.2 and §7.4.3; TS 38.212 §7.1).

``ssb_block`` makes the 240 subcarriers by 4 symbols of a block and knows nothing of a
carrier; ``map_ssb`` puts them on one, and ``signal`` sends a block whose subcarriers are not a carrier's.
"""

from __future__ import annotations

from fractions import Fraction
from typing import Any

import numpy as np

from .mib import FR2_2_START_MHZ, mib_bits, pdcch_config_sib1
from .polar import encode
from .sequences import crc, db_to_amplitude, gold, modulate, qpsk_sequence
from .slot import SlotContext

#: G(j) for j = 0 … 31 (TS 38.212 Table 7.1.1-1).
PBCH_INTERLEAVER = (
    16, 23, 18, 17, 8, 30, 10, 6, 24, 7, 0, 5, 3, 2, 1, 4,
    9, 11, 12, 13, 14, 15, 19, 20, 21, 22, 25, 26, 27, 28, 29, 31,
)
#: M_bit, the bits a PBCH carries (TS 38.212 §7.1.5).
PBCH_BITS = 864

#: Table 7.4.3.1-1 of TS 38.211: subcarriers of PSS and SSS.
SYNC_SUBCARRIERS = range(56, 183)
#: The same table: subcarriers of PBCH and its DM-RS together, by symbol of the block.
PBCH_SUBCARRIERS = {1: [*range(240)], 2: [*range(48), *range(192, 240)], 3: [*range(240)]}

#: In kHz, by µ (TS 38.211 Table 4.2-1).
SPACINGS = (15, 30, 60, 120, 240, 480, 960)
#: In kHz, by the case of TS 38.213 §4.1.
CASE_SPACING = {"A": 15, "B": 30, "C": 30, "D": 120, "E": 240, "F": 480, "G": 960}


# --- Synchronization signals, TS 38.211 §7.4.2 ---------------------------------------------------


def m_sequence(tap: int, initial: tuple[int, ...]) -> np.ndarray:
    """x(i) for i = 0 … 126, with x(i + 7) = x(i + tap) + x(i) and x(0) … x(6) given."""
    x = list(initial)
    for i in range(120):
        x.append((x[i + tap] + x[i]) % 2)
    return np.array(x)


def pss(cell_id: int) -> np.ndarray:
    """d_PSS(n) for n = 0 … 126 (TS 38.211 §7.4.2.2.1)."""
    n_id_2 = cell_id % 3
    x = m_sequence(4, (0, 1, 1, 0, 1, 1, 1))  # the clause lists x(6) first
    return 1 - 2 * x[(np.arange(127) + 43 * n_id_2) % 127]


def sss(cell_id: int) -> np.ndarray:
    """d_SSS(n) for n = 0 … 126 (TS 38.211 §7.4.2.3.1)."""
    n_id_1, n_id_2 = divmod(cell_id, 3)
    x0 = m_sequence(4, (1, 0, 0, 0, 0, 0, 0))
    x1 = m_sequence(1, (1, 0, 0, 0, 0, 0, 0))
    m0 = 15 * (n_id_1 // 112) + 5 * n_id_2
    m1 = n_id_1 % 112
    n = np.arange(127)
    return (1 - 2 * x0[(n + m0) % 127]) * (1 - 2 * x1[(n + m1) % 127])


# --- PBCH, TS 38.212 §7.1 and TS 38.211 §7.3.3 ---------------------------------------------------


def timing_bits(sfn: int, half_frame: int, block_index: int, l_max: int, k_ssb: int) -> list[int]:
    """ā_Ā … ā_{Ā+7}, the bits layer 1 adds to the MIB (TS 38.212 §7.1.1). Reserved bits are sent as 0."""
    sfn_bits = [(sfn >> 3) & 1, (sfn >> 2) & 1, (sfn >> 1) & 1, sfn & 1]
    if l_max == 10:
        last = [(k_ssb >> 4) & 1, 0, (block_index >> 3) & 1]
    elif l_max == 20:
        last = [(k_ssb >> 4) & 1, (block_index >> 4) & 1, (block_index >> 3) & 1]
    elif l_max == 64:
        last = [(block_index >> 5) & 1, (block_index >> 4) & 1, (block_index >> 3) & 1]
    else:
        last = [(k_ssb >> 4) & 1, 0, 0]
    return [*sfn_bits, half_frame, *last]


def pbch_payload(mib: np.ndarray, timing: list[int]) -> np.ndarray:
    """a_0 … a_31: MIB and timing bits, interleaved (TS 38.212 §7.1.1)."""
    a_bar = [int(bit) for bit in mib] + timing
    a = np.zeros(32, dtype=np.uint8)
    j_sfn, j_hrf, j_ssb, j_other = 0, 10, 11, 14
    for i, bit in enumerate(a_bar):
        if 1 <= i <= 6 or 24 <= i <= 27:  # systemFrameNumber in the MIB, then the 4 LSBs
            a[PBCH_INTERLEAVER[j_sfn]] = bit
            j_sfn += 1
        elif i == 28:
            a[PBCH_INTERLEAVER[j_hrf]] = bit
        elif 29 <= i <= 31:
            a[PBCH_INTERLEAVER[j_ssb]] = bit
            j_ssb += 1
        else:
            a[PBCH_INTERLEAVER[j_other]] = bit
            j_other += 1
    return a


def unscrambled_positions(l_max: int) -> set[int]:
    """Where a_i is the half frame, a block index bit, or the 3rd or 2nd LSB of the SFN (TS 38.212 §7.1.2)."""
    j = [7, 8, 10] + {10: [13], 20: [12, 13], 64: [11, 12, 13]}.get(l_max, [])
    return {PBCH_INTERLEAVER[x] for x in j}


def scramble_payload(a: np.ndarray, cell_id: int, sfn: int, l_max: int) -> np.ndarray:
    """a'_i, the first of the two scramblings (TS 38.212 §7.1.2)."""
    in_clear = unscrambled_positions(l_max)
    m = len(a) - len(in_clear)  # A - 3, A - 4 for 10, A - 5 for 20, A - 6 for 64
    v = (sfn >> 1) % 4
    c = gold(cell_id, 4 * m)
    scrambled, j = a.copy(), 0
    for i in range(len(a)):
        if i not in in_clear:
            scrambled[i] ^= c[j + v * m]
            j += 1
    return scrambled


def pbch_bits(a_scrambled: np.ndarray) -> np.ndarray:
    """b(0) … b(863): CRC, polar coding and rate matching (TS 38.212 §7.1.3 to §7.1.5)."""
    return encode(np.concatenate([a_scrambled, crc(a_scrambled, "24C")]), PBCH_BITS, n_max=9, i_il=1)


def pbch_symbols(b: np.ndarray, cell_id: int, block_index: int, l_max: int) -> np.ndarray:
    """d_PBCH(0) … d_PBCH(431): the second scrambling and QPSK (TS 38.211 §7.3.3.1 and §7.3.3.2)."""
    v = block_index % (4 if l_max == 4 else 8)
    c = gold(cell_id, (v + 1) * PBCH_BITS)
    return modulate(b ^ c[v * PBCH_BITS:], 2)


def pbch_dmrs(cell_id: int, half_frame: int, block_index: int, l_max: int) -> np.ndarray:
    """r(0) … r(143) (TS 38.211 §7.4.1.4.1)."""
    i_ssb = block_index % 4 + 4 * half_frame if l_max == 4 else block_index % 8
    c_init = 2**11 * (i_ssb + 1) * (cell_id // 4 + 1) + 2**6 * (i_ssb + 1) + cell_id % 4
    return qpsk_sequence(c_init, 144)


# --- The block, TS 38.211 §7.4.3.1 ---------------------------------------------------------------


def ssb_block(
    cell_id: int, mib: np.ndarray, *, sfn: int, half_frame: int, block_index: int, l_max: int, k_ssb: int,
    beta_pss: float = 1.0,
) -> np.ndarray:
    """[symbol 0 to 3][subcarrier 0 to 239] of one SS/PBCH block, an SSS resource element having amplitude 1."""
    if l_max not in (4, 8, 10, 20, 64):
        raise ValueError(f"There are 4, 8, 10, 20 or 64 candidate blocks, not {l_max} (TS 38.213 §4.1).")
    if not 0 <= block_index < l_max:
        raise ValueError(f"There is no SS/PBCH block {block_index} of {l_max}.")
    a = pbch_payload(mib, timing_bits(sfn, half_frame, block_index, l_max, k_ssb))
    d_pbch = pbch_symbols(pbch_bits(scramble_payload(a, cell_id, sfn, l_max)), cell_id, block_index, l_max)

    block = np.zeros((4, 240), dtype=complex)
    block[0, SYNC_SUBCARRIERS] = beta_pss * pss(cell_id)
    block[2, SYNC_SUBCARRIERS] = sss(cell_id)
    # Both sequences fill the subcarriers given for them by first k, then l.
    nu = cell_id % 4
    places = [(l, k) for l, subcarriers in PBCH_SUBCARRIERS.items() for k in subcarriers]
    for (l, k), r in zip([p for p in places if p[1] % 4 == nu],
                         pbch_dmrs(cell_id, half_frame, block_index, l_max), strict=True):
        block[l, k] = r
    for (l, k), d in zip([p for p in places if p[1] % 4 != nu], d_pbch, strict=True):
        block[l, k] = d
    return block


# --- On the carrier ------------------------------------------------------------------------------


def symbol_start(mu: int, symbol: int, extended: bool = False) -> float:
    """Of a symbol counted from the start of a subframe, in units of 1/30720 ms (TS 38.211 §5.3.1)."""
    if extended:
        return symbol * (2048 + 512) / 2**mu
    # The first symbol of each half of a subframe has 16 more units of prefix.
    longer = (symbol > 0) + (symbol > 7 * 2**mu)
    return symbol * (2048 + 144) / 2**mu + 16 * longer


def candidate_first_symbols(case: str, l_max: int) -> list[int]:
    """First symbols of candidate blocks 0 … L_max - 1, from the start of the half frame (TS 38.213 §4.1).

    L_max stands for the number of candidates, 10 and 20 in shared spectrum in FR1.
    """
    symbols, period, ns = {
        "A": ((2, 8), 14, range(l_max // 2)),
        "B": ((4, 8, 16, 20), 28, range(l_max // 4)),
        "C": ((2, 8), 14, range(l_max // 2)),
        "D": ((4, 8, 16, 20), 28, (0, 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 15, 16, 17, 18)),
        "E": ((8, 12, 16, 20, 32, 36, 40, 44), 56, (0, 1, 2, 3, 5, 6, 7, 8)),
        "F": ((2, 9), 14, range(32)),
        "G": ((2, 9), 14, range(32)),
    }[case]
    return [symbol + period * n for n in ns for symbol in symbols]


def first_symbol(cell: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any]) -> int:
    """Of the block, from the start of its subframe and in its own numerology.

    The document counts symbols of the carrier's spacing with a normal prefix. The block has to be sent where its
    index says (TS 38.213 §4.1).
    """
    config, index = cell["ssbConfig"], int(pdu["SsbBlockIndex"])
    ssb_scs, scs, half_frame_slots = int(pdu["ssbSubcarrierSpacing"]), int(cell["SubcarrierSpacing"]), 5 * 2 ** int(cell["mu"])
    if ssb_scs != CASE_SPACING[config["ssbCase"]]:
        raise ValueError(f"Case {config['ssbCase']} is not for {ssb_scs} kHz.")
    candidates = candidate_first_symbols(config["ssbCase"], int(config["Lmax"]))
    first = (14 * (int(slot["Slot"]) % half_frame_slots) + Fraction(pdu["StartSymbolIndex"])) * ssb_scs / scs
    if index >= len(candidates) or first != candidates[index]:
        raise ValueError(f"SS/PBCH block {index} of case {config['ssbCase']}, L_max {config['Lmax']}, "
                         f"does not start at symbol {first} of a half frame.")
    return candidates[index] % (14 * ssb_scs // 15)


def lowest_frequency(cell: dict[str, Any], pdu: dict[str, Any]) -> int:
    """Of subcarrier 0 of the block, in kHz from Point A (TS 38.211 §7.4.3.1).

    k_SSB is in units of 15 kHz for a type A block (15 or 30 kHz, FR1), of subCarrierSpacingCommon for type B in
    FR2-1, and of the block's own spacing in FR2-2. It is counted from a common resource block, which offsetToPointA
    names in blocks of 15 kHz in FR1 and of 60 kHz in FR2 (§4.4.4.2).
    """
    ssb_scs, scs, k_ssb = int(pdu["ssbSubcarrierSpacing"]), int(cell["SubcarrierSpacing"]), int(pdu["SsbSubcarrierOffset"])
    in_fr2_2 = float(cell["carrierCentreFrequencyMHz"]) >= FR2_2_START_MHZ
    if not in_fr2_2 and (cell.get("ssbConfig") or {}).get("ssbPositionQcl") is not None:
        # Shared spectrum: a UE takes the common spacing to be the block's, and k_SSB to be even.
        common, unit, offset_unit = ssb_scs, 15, 15
        if k_ssb % 2:
            raise ValueError(f"k_SSB = {k_ssb} is odd, which no MIB says in shared spectrum.")
    elif ssb_scs in (15, 30):
        # In FR1 the MIB can say 15 or 30 kHz, and scs15or60 is 15 there (TS 38.331 §6.2.2).
        common, unit, offset_unit = 15 if scs == 60 else scs, 15, 15
    elif in_fr2_2:
        common, unit, offset_unit = ssb_scs, ssb_scs, 60
    else:
        common, unit, offset_unit = scs, scs, 60
    block = int(pdu["ssbOffsetPointA"]) * 12 * offset_unit
    if block % (12 * common):
        raise ValueError(f"offsetToPointA = {pdu['ssbOffsetPointA']} is not where a resource block of {common} kHz begins.")
    if not 0 <= k_ssb * unit < 12 * common:
        raise ValueError(f"k_SSB = {k_ssb} moves the SS/PBCH block out of the resource block it should start in.")
    return block + k_ssb * unit


def is_on_the_carriers_grid(cell: dict[str, Any], pdu: dict[str, Any]) -> bool:
    """Its elements are elements of the carrier: the same spacing and prefix, and no fraction of a subcarrier between."""
    scs = int(cell["SubcarrierSpacing"])
    return int(pdu["ssbSubcarrierSpacing"]) == scs and lowest_frequency(cell, pdu) % scs == 0


def signalled_k_ssb(cell: dict[str, Any], pdu: dict[str, Any]) -> tuple[int, bool]:
    """k_SSB as the MIB and PBCH have it, and whether the MIB can point to SIB1.

    A block that only RedCap devices are told of (NonCellDefiningSSB, TS 38.331) is found by its frequency, not by its
    MIB. A k_SSB above 23 in FR1 or above 11 in FR2 says that it has no CORESET#0 (TS 38.213 §4.1). With 31 or 15 the rest
    of pdcch-ConfigSIB1 is a range of frequencies without one that has, and 0 and 0 give no information (§13).
    """
    said = pdu.get("MibSubcarrierOffset")
    if said is None:
        return int(pdu["SsbSubcarrierOffset"]), True
    if int(said) != (31 if int(pdu["ssbSubcarrierSpacing"]) in (15, 30) else 15):
        raise ValueError(f"MibSubcarrierOffset = {said} does not say that there is no SIB1.")
    return int(said), False


def mib_of(document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any]) -> np.ndarray:
    """The 24 bits of the MIB in the block a PDU asks for."""
    cell = document["fapi"]["cellConfig"]
    ssb_scs, scs = int(pdu["ssbSubcarrierSpacing"]), int(cell["SubcarrierSpacing"])
    k_ssb, points_to_sib1 = signalled_k_ssb(cell, pdu)
    frequency_mhz = float(cell["carrierCentreFrequencyMHz"])
    position_qcl = cell["ssbConfig"].get("ssbPositionQcl")
    # The reason for a pdcch-ConfigSIB1 of 0 is for whoever calls this function directly.
    sib1 = (document["waveform"].get("si") or {}).get("sib1") if points_to_sib1 else None
    config_sib1, _ = pdcch_config_sib1(sib1, ssb_scs, scs, k_ssb, frequency_mhz, position_qcl is not None)
    return mib_bits(
        int(slot["SFN"]), scs, k_ssb, int(cell["dmrsTypeAPosition"]), config_sib1, frequency_mhz, position_qcl,
    )


def block_of(document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any]) -> np.ndarray:
    """[symbol 0 to 3][subcarrier 0 to 239] of the block a PDU asks for."""
    cell = document["fapi"]["cellConfig"]
    return ssb_block(
        int(pdu["PhysCellId"]),
        mib_of(document, slot, pdu),
        sfn=int(slot["SFN"]),
        half_frame=int(slot["Slot"]) // (5 * 2 ** int(cell["mu"])),
        block_index=int(pdu["SsbBlockIndex"]),
        l_max=int(cell["ssbConfig"]["Lmax"]),
        k_ssb=signalled_k_ssb(cell, pdu)[0],
        beta_pss=db_to_amplitude(float(pdu["BetaPssDb"])),
    )


def map_ssb(ctx: SlotContext, document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any]) -> None:
    """The part of one SS/PBCH block, which may be of another slot of the subframe, that is in this slot.

    Every carrier resource block it overlaps is its own on every symbol it overlaps, zeros included (TS 38.211
    §7.4.3.1). The rest of a block that is not on the carrier's grid is in `signal`.
    """
    cell, scs = ctx.cell, int(ctx.cell["SubcarrierSpacing"])
    ssb_mu = SPACINGS.index(int(pdu["ssbSubcarrierSpacing"]))
    lowest, width, first = lowest_frequency(cell, pdu), 240 * int(pdu["ssbSubcarrierSpacing"]), first_symbol(cell, slot, pdu)
    blocks = range(lowest // (12 * scs), -(-(lowest + width) // (12 * scs)))
    if (blocks.start, len(blocks)) != (ctx.first_crb + int(pdu["rbStart"]), int(pdu["rbSize"])):
        raise ValueError(f"The SS/PBCH block touches common resource blocks {blocks}, and the document says otherwise.")

    start, end = symbol_start(ssb_mu, first), symbol_start(ssb_mu, first + 4)
    extended, before = ctx.nof_symbols == 12, ctx.nof_symbols * (ctx.slot % 2**ctx.mu)
    symbols = [
        l for l in range(ctx.nof_symbols)
        if symbol_start(ctx.mu, before + l, extended) < end and symbol_start(ctx.mu, before + l + 1, extended) > start
    ]
    if not symbols:
        return
    if not is_on_the_carriers_grid(cell, pdu):
        for l in symbols:
            for crb in blocks:
                ctx.blank(l, crb, "SSB")
        return
    values = np.zeros((4, 12 * len(blocks)), dtype=complex)
    offset = lowest // scs - 12 * blocks.start
    values[:, offset : offset + 240] = block_of(document, slot, pdu)
    for port in range(ctx.grid.shape[0]):
        for (l, k), value in np.ndenumerate(values):
            ctx.put(port, symbols[l], blocks.start + k // 12, k % 12, value, "SSB")


def signal(
    document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any], times: np.ndarray, *, carrier_hz: float = 0.0
) -> np.ndarray:
    """s(t) of §5.3.1 in the block's own numerology, around the carrier's centre.

    ``times`` count from the start of the subframe in units of 1/30720 ms. An element of amplitude 1 adds
    e^(j2πft), as one of the carrier does: a level is power per element, in watts (TS 38.214 §4.1). With a
    ``carrier_hz``, §5.4 has the phase of that carrier start again with each symbol.
    """
    cell = document["fapi"]["cellConfig"]
    ssb_scs, scs = int(pdu["ssbSubcarrierSpacing"]), int(cell["SubcarrierSpacing"])
    centre = scs * 6 * (2 * int(cell["offsetToCarrier"]) + int(cell["carrierBandwidthRb"]))
    frequencies = lowest_frequency(cell, pdu) - centre + ssb_scs * np.arange(240)
    mu, first = SPACINGS.index(ssb_scs), first_symbol(cell, slot, pdu)
    out = np.zeros(len(times), dtype=complex)
    for l, elements in enumerate(block_of(document, slot, pdu)):
        start, end = symbol_start(mu, first + l), symbol_start(mu, first + l + 1)
        useful = end - 2048 / 2**mu
        sent = np.flatnonzero((times >= start) & (times < end))
        cycles = np.outer(times[sent] - useful, frequencies) / 30720
        turn = np.exp(-2j * np.pi * ((carrier_hz * useful / 30720000) % 1))
        out[sent] = turn * (np.exp(2j * np.pi * cycles) @ elements)
    return out
