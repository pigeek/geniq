"""SRS: a PDU of the ``fapi`` section to resource elements (TS 38.211 §6.4.1.4)."""

from __future__ import annotations

from math import prod
from typing import Any

import numpy as np

from .low_papr import group_hopping_term, low_papr_sequence
from .pdsch import bandwidth_part_start
from .sequences import db_to_amplitude, gold
from .slot import SlotContext

Pdu = dict[str, Any]

#: Table 6.4.1.4.2-1: n_SRS^cs,max by K_TC.
MAX_CYCLIC_SHIFTS = {2: 8, 4: 12, 8: 6}

#: Table 6.4.1.4.3-1 by C_SRS: m_SRS,0, N_0, m_SRS,1, N_1, m_SRS,2, N_2, m_SRS,3, N_3.
BANDWIDTHS = (
    (4, 1, 4, 1, 4, 1, 4, 1), (8, 1, 4, 2, 4, 1, 4, 1), (12, 1, 4, 3, 4, 1, 4, 1), (16, 1, 4, 4, 4, 1, 4, 1),
    (16, 1, 8, 2, 4, 2, 4, 1), (20, 1, 4, 5, 4, 1, 4, 1), (24, 1, 4, 6, 4, 1, 4, 1), (24, 1, 12, 2, 4, 3, 4, 1),
    (28, 1, 4, 7, 4, 1, 4, 1), (32, 1, 16, 2, 8, 2, 4, 2), (36, 1, 12, 3, 4, 3, 4, 1), (40, 1, 20, 2, 4, 5, 4, 1),
    (48, 1, 16, 3, 8, 2, 4, 2), (48, 1, 24, 2, 12, 2, 4, 3), (52, 1, 4, 13, 4, 1, 4, 1), (56, 1, 28, 2, 4, 7, 4, 1),
    (60, 1, 20, 3, 4, 5, 4, 1), (64, 1, 32, 2, 16, 2, 4, 4), (72, 1, 24, 3, 12, 2, 4, 3), (72, 1, 36, 2, 12, 3, 4, 3),
    (76, 1, 4, 19, 4, 1, 4, 1), (80, 1, 40, 2, 20, 2, 4, 5), (88, 1, 44, 2, 4, 11, 4, 1), (96, 1, 32, 3, 16, 2, 4, 4),
    (96, 1, 48, 2, 24, 2, 4, 6), (104, 1, 52, 2, 4, 13, 4, 1), (112, 1, 56, 2, 28, 2, 4, 7), (120, 1, 60, 2, 20, 3, 4, 5),
    (120, 1, 40, 3, 8, 5, 4, 2), (120, 1, 24, 5, 12, 2, 4, 3), (128, 1, 64, 2, 32, 2, 4, 8), (128, 1, 64, 2, 16, 4, 4, 4),
    (128, 1, 16, 8, 8, 2, 4, 2), (132, 1, 44, 3, 4, 11, 4, 1), (136, 1, 68, 2, 4, 17, 4, 1), (144, 1, 72, 2, 36, 2, 4, 9),
    (144, 1, 48, 3, 24, 2, 12, 2), (144, 1, 48, 3, 16, 3, 4, 4), (144, 1, 16, 9, 8, 2, 4, 2), (152, 1, 76, 2, 4, 19, 4, 1),
    (160, 1, 80, 2, 40, 2, 4, 10), (160, 1, 80, 2, 20, 4, 4, 5), (160, 1, 32, 5, 16, 2, 4, 4), (168, 1, 84, 2, 28, 3, 4, 7),
    (176, 1, 88, 2, 44, 2, 4, 11), (184, 1, 92, 2, 4, 23, 4, 1), (192, 1, 96, 2, 48, 2, 4, 12), (192, 1, 96, 2, 24, 4, 4, 6),
    (192, 1, 64, 3, 16, 4, 4, 4), (192, 1, 24, 8, 8, 3, 4, 2), (208, 1, 104, 2, 52, 2, 4, 13), (216, 1, 108, 2, 36, 3, 4, 9),
    (224, 1, 112, 2, 56, 2, 4, 14), (240, 1, 120, 2, 60, 2, 4, 15), (240, 1, 80, 3, 20, 4, 4, 5), (240, 1, 48, 5, 16, 3, 8, 2),
    (240, 1, 24, 10, 12, 2, 4, 3), (256, 1, 128, 2, 64, 2, 4, 16), (256, 1, 128, 2, 32, 4, 4, 8), (256, 1, 16, 16, 8, 2, 4, 2),
    (264, 1, 132, 2, 44, 3, 4, 11), (272, 1, 136, 2, 68, 2, 4, 17), (272, 1, 68, 4, 4, 17, 4, 1), (272, 1, 16, 17, 8, 2, 4, 2),
)

#: Table 6.4.1.4.3-2 by K_TC and the number of symbols: k_offset of every symbol l' of an SRS for positioning.
POSITIONING_OFFSETS = {
    2: {1: (0,), 2: (0, 1), 4: (0, 1, 0, 1)},
    4: {2: (0, 2), 4: (0, 2, 1, 3), 8: (0, 2, 1, 3) * 2, 12: (0, 2, 1, 3) * 3},
    8: {4: (0, 4, 2, 6), 8: (0, 4, 2, 6, 1, 5, 3, 7), 12: (0, 4, 2, 6, 1, 5, 3, 7, 0, 4, 2, 6)},
}

#: Table 6.4.1.4.3-3: k_hop by P_F and then k̄_hop.
START_BLOCK_HOPS = {1: (0,), 2: (0, 1), 4: (0, 2, 1, 3)}


def bandwidth(pdu: Pdu, b: int) -> tuple[int, int]:
    """m_SRS,b and N_b."""
    row = BANDWIDTHS[int(pdu["configIndex"])]
    return row[2 * b], row[2 * b + 1]


def check(ctx: SlotContext, pdu: Pdu) -> None:
    """What §6.4.1.4 and TS 38.214 §6.2.1 rule out."""
    comb, count, repetition = int(pdu["combSize"]), int(pdu["numSymbols"]), int(pdu["numRepetitions"])
    scaling, positioning = int(pdu["freqScalingFactor"]), bool(pdu["forPositioning"])
    problems = {
        "a comb of that size": comb not in MAX_CYCLIC_SHIFTS,
        "that comb offset": not 0 <= int(pdu["combOffset"]) < comb,
        "that cyclic shift": not 0 <= int(pdu["cyclicShift"]) < MAX_CYCLIC_SHIFTS.get(comb, 0),
        "that many antenna ports": int(pdu["numAntPorts"]) not in ((1,) if positioning else (1, 2, 4)),
        "that many symbols": count not in (POSITIONING_OFFSETS.get(comb, {}) if positioning else (1, 2, 4, 8, 10, 12, 14)),
        "symbols past the end of the slot": int(pdu["timeStartPosition"]) + count > ctx.nof_symbols,
        "that repetition factor": repetition < 1 or count % repetition != 0,
        "that part of the bandwidth": scaling not in START_BLOCK_HOPS or not 0 <= int(pdu["startRBIndex"]) < scaling,
        "that sequence identity": not 0 <= int(pdu["sequenceId"]) < (65536 if positioning else 1024),
        "hopping for positioning": positioning and (int(pdu["bandwidthIndex"]) > 0 or scaling > 1),
    }
    for problem, present in problems.items():
        if present:
            raise ValueError(f"There is no SRS with {problem}: {pdu}")


def transmission_counter(ctx: SlotContext, pdu: Pdu, l: int) -> int:
    """n_SRS: how many times this SRS was sent before, with repetitions as one (§6.4.1.4.3)."""
    repetition = int(pdu["numRepetitions"])
    if pdu["resourceType"] == "aperiodic":
        return l // repetition
    since = 10 * 2**ctx.mu * (ctx.sfn % 1024) + ctx.slot - int(pdu["Toffset"])
    if since % int(pdu["Tsrs"]):
        raise ValueError(f"Slot {ctx.sfn}.{ctx.slot} is not one of this SRS's.")
    return since // int(pdu["Tsrs"]) * (int(pdu["numSymbols"]) // repetition) + l // repetition


def position_index(pdu: Pdu, b: int, n_srs: int) -> int:
    """n_b: which of the N_b parts of the bandwidth above it is used."""
    b_hop, (m, n) = int(pdu["frequencyHopping"]), bandwidth(pdu, b)
    fixed = 4 * int(pdu["frequencyPosition"]) // m
    if b_hop >= int(pdu["bandwidthIndex"]) or b <= b_hop:
        return fixed % n
    # Π N_b' from b_hop, where N_b_hop counts as 1.
    above = prod(bandwidth(pdu, other)[1] for other in range(b_hop + 1, b))
    if n % 2 == 0:
        rest = n_srs % (above * n)
        hop = n // 2 * (rest // above) + rest // (2 * above)
    else:
        hop = n // 2 * (n_srs // above)
    return (hop + fixed) % n


def starting_position(ctx: SlotContext, pdu: Pdu, i: int, l: int) -> int:
    """k_0 of antenna port 1000 + i on symbol l', from subcarrier 0 of common resource block 0."""
    comb, n_shift, b_srs = int(pdu["combSize"]), int(pdu["frequencyShift"]), int(pdu["bandwidthIndex"])
    most = MAX_CYCLIC_SHIFTS[comb]
    k_tc = int(pdu["combOffset"])
    if int(pdu["numAntPorts"]) == 4 and i in (1, 3) and (most == 6 or int(pdu["cyclicShift"]) >= most // 2):
        k_tc = (k_tc + comb // 2) % comb
    k_offset = POSITIONING_OFFSETS[comb][int(pdu["numSymbols"])][l] if pdu["forPositioning"] else 0

    n_srs = transmission_counter(ctx, pdu, l)
    hopping = sum(12 * bandwidth(pdu, b)[0] * position_index(pdu, b, n_srs) for b in range(b_srs + 1))

    scaling, k_hop = int(pdu["freqScalingFactor"]), 0
    if pdu["startRBHopping"]:
        period = prod(bandwidth(pdu, b)[1] for b in range(int(pdu["frequencyHopping"]) + 1, b_srs + 1))
        k_hop = START_BLOCK_HOPS[scaling][n_srs // period % scaling]
    partial = 12 * bandwidth(pdu, b_srs)[0] * ((int(pdu["startRBIndex"]) + k_hop) % scaling) // scaling

    start = bandwidth_part_start(ctx, pdu)
    reference = 0 if start <= n_shift else 12 * start
    return reference + 12 * n_shift + (k_tc + k_offset) % comb + hopping + partial


def group_and_number(ctx: SlotContext, pdu: Pdu, l: int, length: int) -> tuple[int, int]:
    """u and v (§6.4.1.4.2)."""
    n_id, position = int(pdu["sequenceId"]), ctx.slot * ctx.nof_symbols + int(pdu["timeStartPosition"]) + l
    hopping = pdu["groupOrSequenceHopping"]
    if hopping == "groupHopping":
        return (group_hopping_term(n_id, position) + n_id) % 30, 0
    if hopping == "sequenceHopping":
        return n_id % 30, int(gold(n_id, position + 1)[position]) if length >= 72 else 0
    if hopping != "neither":
        raise ValueError(f"There is no {hopping}.")
    return n_id % 30, 0


def cyclic_shift(pdu: Pdu, i: int) -> float:
    """α_i (§6.4.1.4.2)."""
    ports, most = int(pdu["numAntPorts"]), MAX_CYCLIC_SHIFTS[int(pdu["combSize"])]
    apart = most * (i // 2) // (ports // 2) if ports == 4 and most == 6 else most * i // ports
    return 2 * np.pi * ((int(pdu["cyclicShift"]) + apart) % most) / most


def map_srs(ctx: SlotContext, pdu: Pdu) -> None:
    """One SRS on antenna ports 1000 and up, which share its power."""
    check(ctx, pdu)
    comb, ports = int(pdu["combSize"]), int(pdu["numAntPorts"])
    length, left = divmod(12 * bandwidth(pdu, int(pdu["bandwidthIndex"]))[0], comb * int(pdu["freqScalingFactor"]))
    if left or length % 6:
        raise ValueError("The sequence of an SRS is a multiple of 6 long.")
    first, amplitude = int(pdu["timeStartPosition"]), db_to_amplitude(float(pdu["powerControlOffsetSSDb"])) / np.sqrt(ports)
    for l in range(int(pdu["numSymbols"])):
        u, v = group_and_number(ctx, pdu, l, length)
        for i in range(ports):
            k_0 = starting_position(ctx, pdu, i, l)
            r = low_papr_sequence(u, v, cyclic_shift(pdu, i), length)
            for n, value in enumerate(r):
                crb, k = divmod(k_0 + comb * n, 12)
                ctx.put(i, first + l, crb, k, amplitude * value, f"SRS {pdu['pduIndex']}")
