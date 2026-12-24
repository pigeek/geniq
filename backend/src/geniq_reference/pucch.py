"""PUCCH formats 0 to 4 with their DM-RS: a PDU of the ``fapi`` section to resource elements (TS 38.211 §6.3.2, §6.4.1.3)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from fractions import Fraction
from math import ceil
from typing import Any

import numpy as np

from .low_papr import group_hopping_term, low_papr_sequence, low_papr_type_2
from .pdsch import bandwidth_part_start
from .pusch import INTERLACES, interlaced_blocks, is_transform_size, scramble
from .sequences import db_to_amplitude, gold, modulate, qpsk_sequence
from .slot import SlotContext
from .uci import crc_length, encode

Pdu = dict[str, Any]

#: Table 6.3.2.1-1: the fewest and the most symbols of a format.
LENGTHS = {0: (1, 2), 1: (4, 14), 2: (1, 2), 3: (4, 14), 4: (4, 14)}

#: m_cs of format 0 by its HARQ-ACK bits, without and with a positive SR (TS 38.213 §9.2.4, Tables 9.2.3-3, -4, 9.2.5-1, -2).
M_CS = {
    False: {(0,): 0, (1,): 6, (0, 0): 0, (0, 1): 3, (1, 1): 6, (1, 0): 9},
    True: {(): 0, (0,): 3, (1,): 9, (0, 0): 1, (0, 1): 4, (1, 1): 7, (1, 0): 10},
}

#: Table 6.3.2.4.1-2: φ of the orthogonal sequences of format 1, by N_SF and then i.
PHI = {
    1: ("0",),
    2: ("00", "01"),
    3: ("000", "012", "021"),
    4: ("0000", "0202", "0022", "0220"),
    5: ("00000", "01234", "02413", "03142", "04321"),
    6: ("000000", "012345", "024024", "030303", "042042", "054321"),
    7: ("0000000", "0123456", "0246135", "0362514", "0415263", "0531642", "0654321"),
}

#: Tables 6.3.2.4.1-1 and 6.4.1.3.1.1-1: N_SF of the data and of the DM-RS of format 1 by its length:
#: without hopping, and for each of two hops.
FORMAT_1_SPREADING = {
    4: ((2,), (1, 1), (2,), (1, 1)), 5: ((2,), (1, 1), (3,), (1, 2)), 6: ((3,), (1, 2), (3,), (2, 1)),
    7: ((3,), (1, 2), (4,), (2, 2)), 8: ((4,), (2, 2), (4,), (2, 2)), 9: ((4,), (2, 2), (5,), (2, 3)),
    10: ((5,), (2, 3), (5,), (3, 2)), 11: ((5,), (2, 3), (6,), (3, 3)), 12: ((6,), (3, 3), (6,), (3, 3)),
    13: ((6,), (3, 3), (7,), (3, 4)), 14: ((7,), (3, 4), (7,), (4, 3)),
}

#: Tables 6.3.2.5A-1 and -2: w_n of format 2 on one interlace, by N_SF.
FORMAT_2_SPREADING = {1: ((1,),), 2: ((1, 1), (1, -1)), 4: ((1, 1, 1, 1), (1, -1, 1, -1), (1, 1, -1, -1), (1, -1, -1, 1))}
#: Tables 6.3.2.6.3-1 and -2: w_n of format 4, and of format 3 on one interlace, by N_SF.
BLOCK_SPREADING = {1: ((1,),), 2: ((1, 1), (1, -1)), 4: ((1, 1, 1, 1), (1, -1j, -1, 1j), (1, -1, 1, -1), (1, 1j, -1, -1j))}
#: Table 6.4.1.3.3.1-1: m_0 of their DM-RS by N_SF and n.
BLOCK_SPREADING_M_0 = {1: (0,), 2: (0, 6), 4: (0, 6, 3, 9)}

#: Table 6.4.1.3.3.2-1: DM-RS of formats 3 and 4 by length, without and with additional DM-RS.
#: Four symbols are the one length where hopping makes a difference.
LONG_DMRS = {
    5: ((0, 3), (0, 3)), 6: ((1, 4), (1, 4)), 7: ((1, 4), (1, 4)), 8: ((1, 5), (1, 5)), 9: ((1, 6), (1, 6)),
    10: ((2, 7), (1, 3, 6, 8)), 11: ((2, 7), (1, 3, 6, 9)), 12: ((2, 8), (1, 4, 7, 10)),
    13: ((2, 9), (1, 4, 7, 11)), 14: ((3, 10), (1, 5, 8, 12)),
}

#: TS 38.212 Table 6.3.1.6-1: the sets of symbols that UCI of two parts fills in turn, by length and DM-RS.
UCI_SYMBOL_SETS = {
    (4, (1,)): ({0, 2}, {3}),
    (4, (0, 2)): ({1, 3},),
    (5, (0, 3)): ({1, 2, 4},),
    (6, (1, 4)): ({0, 2, 3, 5},),
    (7, (1, 4)): ({0, 2, 3, 5}, {6}),
    (8, (1, 5)): ({0, 2, 4, 6}, {3, 7}),
    (9, (1, 6)): ({0, 2, 5, 7}, {3, 4, 8}),
    (10, (2, 7)): ({1, 3, 6, 8}, {0, 4, 5, 9}),
    (10, (1, 3, 6, 8)): ({0, 2, 4, 5, 7, 9},),
    (11, (2, 7)): ({1, 3, 6, 8}, {0, 4, 5, 9}, {10}),
    (11, (1, 3, 6, 9)): ({0, 2, 4, 5, 7, 8, 10},),
    (12, (2, 8)): ({1, 3, 7, 9}, {0, 4, 6, 10}, {5, 11}),
    (12, (1, 4, 7, 10)): ({0, 2, 3, 5, 6, 8, 9, 11},),
    (13, (2, 9)): ({1, 3, 8, 10}, {0, 4, 7, 11}, {5, 6, 12}),
    (13, (1, 4, 7, 11)): ({0, 2, 3, 5, 6, 8, 10, 12}, {9}),
    (14, (3, 10)): ({2, 4, 9, 11}, {1, 5, 8, 12}, {0, 6, 7, 13}),
    (14, (1, 5, 8, 12)): ({0, 2, 4, 6, 7, 9, 11, 13}, {3, 10}),
}


@dataclass(frozen=True)
class Resource:
    """Where a PUCCH is. Symbols are counted from its first one, l of the clauses."""

    first_symbol: int
    #: Common resource blocks of every symbol l, ascending.
    blocks: list[list[int]]
    #: n_hop of every symbol l.
    hop: list[int]
    #: n_IRB of every block when it is interlaced (§4.4.4.6), else None.
    n_irb: list[int] | None = None

    @property
    def nof_symbols(self) -> int:
        return len(self.hop)

    @property
    def m_sc(self) -> int:
        return 12 * len(self.blocks[0])


def resource_of(ctx: SlotContext, pdu: Pdu) -> Resource:
    """TS 38.213 §9.2.1, with ⌊N/2⌋ symbols in the first of two hops (§6.3.2.1)."""
    form, first, length = int(pdu["FormatType"]), int(pdu["StartSymbolIndex"]), int(pdu["NrOfSymbols"])
    if form not in LENGTHS or not LENGTHS[form][0] <= length <= LENGTHS[form][1] or first + length > ctx.nof_symbols:
        raise ValueError(f"There is no PUCCH format {form} of {length} symbols from symbol {first}.")
    size, start = int(pdu["prbSize"]), int(pdu["prbStart"])
    if "rbBitmap" in pdu:
        blocks = interlaced_blocks(pdu)
        # Ten or eleven blocks of each interlace are in the RB set (TS 38.213 §9.2.1), and format 3 uses ten.
        expected = {0: (10, 11), 1: (10, 11), 2: (10, 11, 20, 21, 22), 3: (10, 20)}.get(form, ())
        if len(blocks) != size or size not in expected or pdu["freqHopFlag"]:
            raise ValueError(f"There is no interlaced PUCCH format {form} of {len(blocks)} blocks.")
        # n_CRB = M·n_IRB + N_start + ((m − N_start) mod M), so what is over M is n_IRB.
        n_irb = [block // INTERLACES[int(pdu["SubcarrierSpacing"])] for block in blocks]
        origin = bandwidth_part_start(ctx, pdu)
        return Resource(first, [[origin + block for block in blocks]] * length, [0] * length, n_irb)
    if not 1 <= size <= 16 or (form in (3, 4) and not is_transform_size(size)):
        raise ValueError(f"PUCCH format {form} does not have {size} resource blocks.")
    hopping = bool(pdu["freqHopFlag"])
    if hopping and length == 1:
        raise ValueError("A PUCCH of one symbol has no second hop.")
    starts = [start, int(pdu["secondHopPRB"])] if hopping else [start]
    if max(starts) + size > int(pdu["BWPSize"]):
        raise ValueError("The PUCCH reaches outside its bandwidth part.")
    hop = [int(hopping and l >= length // 2) for l in range(length)]
    origin = bandwidth_part_start(ctx, pdu)
    return Resource(first, [[origin + starts[h] + i for i in range(size)] for h in hop], hop)


# --- Sequences of formats 0, 1, 3 and 4 ------------------------------------------------------------------------


def group_and_number(ctx: SlotContext, pdu: Pdu, n_hop: int, m_zc: int) -> tuple[int, int]:
    """u and v (§6.3.2.2.1). Only sequences of 72 and more have a v other than 0 (§5.2.2)."""
    n_id, position = int(pdu["hoppingId"]), 2 * ctx.slot + n_hop
    if pdu["groupHopFlag"] and pdu["sequenceHopFlag"]:
        raise ValueError("pucch-GroupHopping is either group or sequence hopping.")
    if pdu["groupHopFlag"]:
        return (group_hopping_term(n_id // 30, position) + n_id) % 30, 0
    if pdu["sequenceHopFlag"] and m_zc >= 72:
        return n_id % 30, int(gold(2**5 * (n_id // 30) + n_id % 30, position + 1)[position])
    return n_id % 30, 0


def cyclic_shift(ctx: SlotContext, pdu: Pdu, symbol: int, m_0: int, m_cs: int = 0, m_int: int = 0) -> float:
    """α_l of a symbol of the slot, l + l' of §6.3.2.2.2."""
    at = 8 * ctx.nof_symbols * ctx.slot + 8 * symbol
    n_cs = sum(int(bit) << m for m, bit in enumerate(gold(int(pdu["hoppingId"]), at + 8)[at:]))
    return 2 * math.pi / 12 * ((m_0 + m_cs + m_int + n_cs) % 12)


def sequence(ctx: SlotContext, pdu: Pdu, where: Resource, l: int, m_0: int, m_cs: int = 0) -> np.ndarray:
    """r_{u,v}^{(α,δ)} of symbol l, over the whole PUCCH, or over each block of an interlace in formats 0 and 1."""
    if where.n_irb is not None and int(pdu["FormatType"]) <= 1:
        u, v = group_and_number(ctx, pdu, where.hop[l], 12)
        at = where.first_symbol + l
        return np.concatenate([low_papr_sequence(u, v, cyclic_shift(ctx, pdu, at, m_0, m_cs, 5 * n), 12) for n in where.n_irb])
    u, v = group_and_number(ctx, pdu, where.hop[l], where.m_sc)
    return low_papr_sequence(u, v, cyclic_shift(ctx, pdu, where.first_symbol + l, m_0, m_cs), where.m_sc)


def pilot_c_init(ctx: SlotContext, pdu: Pdu, symbol: int) -> int:
    """c_init of §6.4.1.3.2.1, for a symbol of the slot."""
    n_id = int(pdu["DmrsScramblingId"])
    return (2**17 * (ctx.nof_symbols * ctx.slot + symbol + 1) * (2 * n_id + 1) + 2 * n_id) % 2**31


# --- Control information ---------------------------------------------------------------------------------------


def coded_parts(pdu: Pdu, content: dict[str, np.ndarray | None], e_tot: int, q_m: int) -> list[np.ndarray]:
    """The UCI of formats 2 to 4 as coded bits: one sequence, or two if CSI has two parts or HARQ-ACK two priorities
    (TS 38.212 §6.3.1)."""
    given = {name: np.zeros(0, np.uint8) if bits is None else bits for name, bits in content.items()}
    first = np.concatenate([given["harqAck"], given["sr"], given["csiPart1"]])  # §6.3.1.1.3
    second, low = given["csiPart2"], given["lowPriorityHarq"]
    if len(low) and (len(second) or len(given["csiPart1"]) or not len(given["harqAck"])):
        raise ValueError("HARQ-ACK of priority 0 comes with that of priority 1 and no CSI (§6.3.1.1.4).")
    if len(low):
        second = low
    if not 2 < len(first) + len(second) <= 1706 or len(given["sr"]) > 4:
        raise ValueError(f"PUCCH format {pdu['FormatType']} does not carry {len(first)} and {len(second)} bits (TS 38.213 §9.2).")
    if not len(second):
        return [encode(first, e_tot, q_m)]
    if int(pdu["FormatType"]) == 2 and not len(low):
        raise ValueError("CSI on PUCCH format 2 is wideband and has one part (TS 38.213 §9.2.5.2).")
    if not len(low):
        second = np.concatenate([second, np.zeros(max(0, 3 - len(second)), np.uint8)])  # §6.3.1.1.3
    # Tables 6.3.1.4.1-1 and 6.3.1.4.3-1. L is that of one code block, even when there are two.
    crc = 11 if len(first) >= 360 else crc_length(len(first))
    e_first = min(e_tot, ceil((len(first) + crc) / Fraction(str(pdu["maxCodeRate"])) / q_m) * q_m)
    if e_first >= e_tot:
        raise ValueError("The second part of the UCI does not fit in the PUCCH.")
    return [encode(first, e_first, q_m), encode(second, e_tot - e_first, q_m)]


def multiplex(parts: list[np.ndarray], sets: tuple[set[int], ...], n_symbol: int, q_m: int) -> np.ndarray:
    """g of formats 3 and 4 (TS 38.212 §6.3.1.6): part 1 fills the symbols nearest to DM-RS first."""
    if len(parts) == 1:
        return parts[0]
    one, two = parts
    room = [len(s) * n_symbol * q_m for s in sets]
    j = next(j for j in range(len(sets)) if sum(room[: j + 1]) >= len(one))
    left = len(one) - sum(room[:j])
    per_symbol, m = left // (len(sets[j]) * q_m), left // q_m % len(sets[j])
    before = set().union(*sets[:j])
    out, n1, n2 = [], 0, 0
    for s_l in sorted(set().union(*sets)):
        if s_l in before:
            count = n_symbol
        elif s_l in sets[j]:
            count = per_symbol + (m > 0)
            m -= 1
        else:
            count = 0
        rest = n_symbol - count
        out += [one[n1 : n1 + count * q_m], two[n2 : n2 + rest * q_m]]
        n1, n2 = n1 + count * q_m, n2 + rest * q_m
    assert (n1, n2) == (len(one), len(two))
    return np.concatenate(out)


# --- The formats -----------------------------------------------------------------------------------------------


def format_0(ctx: SlotContext, pdu: Pdu, where: Resource, content: dict[str, Any]) -> list[np.ndarray]:
    """§6.3.2.3: a sequence whose cyclic shift is the information."""
    ack = () if content["harqAck"] is None else tuple(int(b) for b in content["harqAck"])
    m_cs = M_CS[bool(pdu["SrBitLen"])].get(ack)
    if m_cs is None:
        raise ValueError(f"PUCCH format 0 does not carry {len(ack)} bits (TS 38.213 §9.2.2).")
    return [sequence(ctx, pdu, where, l, int(pdu["InitialCyclicShift"]), m_cs) for l in range(where.nof_symbols)]


def format_1(ctx: SlotContext, pdu: Pdu, where: Resource, content: dict[str, Any]) -> list[np.ndarray]:
    """§6.3.2.4 and §6.4.1.3.1: one symbol d(0), spread in time, with DM-RS on every other OFDM symbol."""
    bits = content["harqAck"]
    if bits is None:
        if not pdu["SrBitLen"]:
            raise ValueError("The PUCCH carries nothing.")
        bits = np.zeros(1, np.uint8)  # a positive SR alone (TS 38.213 §9.2.4)
    if len(bits) > 2:
        raise ValueError(f"PUCCH format 1 does not carry {len(bits)} bits (TS 38.213 §9.2.2).")
    d = modulate(bits, len(bits))[0]
    hopping, i = bool(pdu["freqHopFlag"]), int(pdu["TimeDomainOccIdx"])
    spreading = FORMAT_1_SPREADING[where.nof_symbols]
    data, dmrs = spreading[hopping], spreading[2 + hopping]
    if i >= min(*data, *dmrs):
        raise ValueError(f"There is no orthogonal sequence {i} for {where.nof_symbols} symbols (Table 6.3.2.4.1-2).")

    def cover(factors: tuple[int, ...]) -> list[complex]:
        return [np.exp(2j * np.pi * int(phi) / n_sf) for n_sf in factors for phi in PHI[n_sf][i]]

    on_data, on_dmrs = iter(cover(data)), iter(cover(dmrs))
    m_0 = int(pdu["InitialCyclicShift"])
    return [
        (next(on_dmrs) if l % 2 == 0 else next(on_data) * d) * sequence(ctx, pdu, where, l, m_0)
        for l in range(where.nof_symbols)
    ]


def format_2(ctx: SlotContext, pdu: Pdu, where: Resource, content: dict[str, Any]) -> list[np.ndarray]:
    """§6.3.2.5 and §6.4.1.3.2: QPSK with DM-RS on every third subcarrier."""
    n_sf, n_0 = spreading_of(pdu, where)
    # Two parts follow each other here (TS 38.212 §6.3.1.6).
    g = np.concatenate(coded_parts(pdu, content, 16 * where.nof_symbols * where.m_sc // 12 // n_sf, 2))
    d = modulate(scramble(g, int(pdu["RNTI"]), int(pdu["dataScramblingId"])), 2)
    n_irb = where.n_irb or [0] * len(where.blocks[0])
    codes = [FORMAT_2_SPREADING[n_sf][(n_0 + n) % n_sf] for n in n_irb]
    # Eight elements of a block carry z(m·N_SF + i) = w_n(i) d(m).
    symbols = iter(d.reshape(where.nof_symbols, len(codes), 8 // n_sf))
    out = []
    for l, blocks in enumerate(where.blocks):
        r = qpsk_sequence(pilot_c_init(ctx, pdu, where.first_symbol + l), 4 * (blocks[-1] + 1))
        line = []
        for w, block, of_block in zip(codes, blocks, next(symbols)):
            z = iter(np.outer(of_block, w).ravel())
            # k = 3m' + 1 from common resource block 0, with m' = m·N_SF + i.
            pilots = [r[m // n_sf] * w[m % n_sf] for m in range(4 * block, 4 * block + 4)]
            line += [pilots[k // 3] if k % 3 == 1 else next(z) for k in range(12)]
        out.append(np.array(line))
    return out


def spreading_of(pdu: Pdu, where: Resource) -> tuple[int, int]:
    """N_SF and n of formats 2 to 4 (§6.3.2.5.2A, §6.3.2.6.3): 1 and 0 where there is no code."""
    n_sf, n = int(pdu["PreDftOccLen"]) or 1, int(pdu["PreDftOccIdx"])
    if int(pdu["FormatType"]) == 4:
        allowed: tuple[int, ...] = (2, 4)
    else:
        allowed = (1, 2, 4) if where.n_irb is not None and len(where.n_irb) <= 11 else (1,)
    if n_sf not in allowed or n >= n_sf:
        raise ValueError(f"There is no orthogonal sequence {n} of length {n_sf} for PUCCH format {pdu['FormatType']} here.")
    return n_sf, n


def long_dmrs_symbols(pdu: Pdu) -> tuple[int, ...]:
    """The l that carry DM-RS in formats 3 and 4."""
    length = int(pdu["NrOfSymbols"])
    if length == 4:
        return (0, 2) if pdu["freqHopFlag"] else (1,)
    return LONG_DMRS[length][bool(pdu["AddDmrsFlag"])]


def formats_3_and_4(ctx: SlotContext, pdu: Pdu, where: Resource, content: dict[str, Any]) -> list[np.ndarray]:
    """§6.3.2.6 and §6.4.1.3.3: transform-precoded UCI, which a code may spread over the blocks before that."""
    m_sc, q_m, dmrs = where.m_sc, 1 if pdu["pi2Bpsk"] else 2, long_dmrs_symbols(pdu)
    n_sf, n = spreading_of(pdu, where)
    w, m_0 = np.array(BLOCK_SPREADING[n_sf][n]), BLOCK_SPREADING_M_0[n_sf][n]
    per_symbol = m_sc // n_sf  # modulation symbols in an OFDM symbol
    sets = UCI_SYMBOL_SETS[where.nof_symbols, dmrs]
    parts = coded_parts(pdu, content, per_symbol * q_m * sum(map(len, sets)), q_m)
    g = multiplex(parts, sets, per_symbol, q_m)
    d = modulate(scramble(g, int(pdu["RNTI"]), int(pdu["dataScramblingId"])), q_m).reshape(-1, per_symbol)
    rows, out = iter(d), []
    for l in range(where.nof_symbols):
        if l in dmrs:
            if pdu["lowPaprDmrs"]:  # dmrs-UplinkTransformPrecodingPUCCH, with π/2-BPSK
                u, _ = group_and_number(ctx, pdu, where.hop[l], m_sc)
                out.append(low_papr_type_2(u, pilot_c_init(ctx, pdu, where.first_symbol + l), m_sc))
            else:
                out.append(sequence(ctx, pdu, where, l, m_0))
        else:
            y = np.tile(next(rows), n_sf) * np.repeat(w, per_symbol)
            out.append(np.fft.fft(y) / math.sqrt(m_sc))  # §6.3.2.6.4
    return out


FORMATS = {0: format_0, 1: format_1, 2: format_2, 3: formats_3_and_4, 4: formats_3_and_4}


def map_pucch(ctx: SlotContext, pdu: Pdu, content: dict[str, Any]) -> None:
    """One PUCCH on antenna port 2000."""
    where = resource_of(ctx, pdu)
    amplitude = db_to_amplitude(float(pdu["powerControlOffsetSSDb"]))
    for l, values in enumerate(FORMATS[int(pdu["FormatType"])](ctx, pdu, where, content)):
        for i, value in enumerate(values):
            ctx.put(0, where.first_symbol + l, where.blocks[l][i // 12], i % 12, amplitude * value, f"PUCCH {pdu['pduIndex']}")
