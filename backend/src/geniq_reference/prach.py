"""PRACH: a PDU of the ``fapi`` section to the signal of one preamble (TS 38.211 §6.3.3 and §5.3.2).

A preamble is not on the carrier's resource grid: it has subcarriers and symbols of its own, and a long one
lasts for several slots. So this gives the signal at any point in time, not resource elements.
Times are in units of κ·T_c = 1/30.72 MHz and count from the start of the PDU's subframe.
"""

from __future__ import annotations

from functools import lru_cache
from math import ceil, pi, sqrt
from typing import Any

import numpy as np

from .sequences import db_to_amplitude

Pdu = dict[str, Any]

#: Tables 6.3.3.1-1 and -2: N_u as the length of one sequence and how often it is sent, then N_CP^RA. Those of
#: short preambles are at 15 kHz.
FORMATS = {
    "0": (24576, 1, 3168), "1": (24576, 2, 21024), "2": (24576, 4, 4688), "3": (6144, 4, 3168),
    "A1": (2048, 2, 288), "A2": (2048, 4, 576), "A3": (2048, 6, 864), "B1": (2048, 2, 216), "B2": (2048, 4, 360),
    "B3": (2048, 6, 504), "B4": (2048, 12, 936), "C0": (2048, 1, 1240), "C2": (2048, 4, 2048),
}
SPACING_OF_LONG = {"0": 1.25, "1": 1.25, "2": 1.25, "3": 5}

#: Table 6.3.3.2-1 by L_RA, Δf_RA and the PUSCH's Δf in kHz: N_RB^RA and k̄.
MAPPING = {
    (839, 1.25): {15: (6, 7), 30: (3, 1), 60: (2, 133)}, (839, 5): {15: (24, 12), 30: (12, 10), 60: (6, 7)},
    (139, 15): {15: (12, 2), 30: (6, 2), 60: (3, 2)}, (139, 30): {15: (24, 2), 30: (12, 2), 60: (6, 2)},
    (139, 60): {60: (12, 2), 120: (6, 2)}, (139, 120): {60: (24, 2), 120: (12, 2), 480: (3, 1), 960: (2, 23)},
    (139, 480): {120: (48, 2), 480: (12, 2), 960: (6, 2)}, (139, 960): {120: (96, 2), 480: (24, 2), 960: (12, 2)},
    (571, 30): {15: (96, 2), 30: (48, 2), 60: (24, 2)}, (571, 120): {120: (48, 2), 480: (12, 1), 960: (7, 47)},
    (571, 480): {120: (192, 2), 480: (48, 2), 960: (24, 2)}, (1151, 15): {15: (96, 1), 30: (48, 1), 60: (24, 1)},
    (1151, 120): {120: (97, 6), 480: (25, 23), 960: (13, 45)},
}

#: Tables 6.3.3.1-5 and -6: N_CS by zeroCorrelationZoneConfig.
CYCLIC_SHIFTS_LONG = {
    (1.25, "unrestricted"): (0, 13, 15, 18, 22, 26, 32, 38, 46, 59, 76, 93, 119, 167, 279, 419),
    (1.25, "typeA"): (15, 18, 22, 26, 32, 38, 46, 55, 68, 82, 100, 128, 158, 202, 237),
    (1.25, "typeB"): (15, 18, 22, 26, 32, 38, 46, 55, 68, 82, 100, 118, 137),
    (5, "unrestricted"): (0, 13, 26, 33, 38, 41, 49, 55, 64, 76, 93, 119, 139, 209, 279, 419),
    (5, "typeA"): (36, 57, 72, 81, 89, 94, 103, 112, 121, 132, 137, 152, 173, 195, 216, 237),
    (5, "typeB"): (36, 57, 60, 63, 65, 68, 71, 77, 81, 85, 97, 109, 122, 137),
}
#: Table 6.3.3.1-7.
CYCLIC_SHIFTS_SHORT = {
    139: (0, 2, 4, 6, 8, 10, 12, 13, 15, 17, 19, 23, 27, 34, 46, 69),
    571: (0, 8, 10, 12, 15, 17, 21, 25, 31, 40, 51, 63, 81, 114, 190, 285),
    1151: (0, 17, 21, 25, 30, 35, 44, 52, 63, 82, 104, 127, 164, 230, 383, 575),
}

#: Table 6.3.3.1-3, every second entry: the sequence number u of logical index 2i. The one after it has 839 − u.
ROOTS_839 = (
    129, 140, 120, 210, 168, 84, 105, 93, 70, 60, 2, 1, 56, 112, 148, 80, 42, 40, 35, 73, 146, 31, 28, 30,
    27, 29, 24, 48, 68, 74, 178, 136, 86, 78, 43, 39, 20, 21, 95, 202, 190, 181, 137, 125, 151, 217, 128,
    142, 122, 203, 118, 110, 89, 103, 61, 55, 15, 14, 12, 23, 34, 37, 46, 207, 179, 145, 130, 223, 228, 227,
    132, 133, 143, 135, 161, 201, 173, 106, 83, 91, 66, 53, 10, 9, 7, 8, 16, 47, 64, 57, 104, 101, 108, 208,
    184, 197, 191, 121, 141, 149, 216, 218, 152, 144, 134, 138, 199, 162, 176, 119, 158, 164, 174, 171, 170,
    87, 169, 88, 107, 81, 82, 100, 98, 71, 59, 65, 50, 49, 26, 17, 13, 6, 5, 33, 51, 75, 99, 96, 97, 166,
    172, 175, 187, 163, 185, 200, 114, 189, 115, 194, 195, 192, 182, 157, 156, 211, 154, 123, 139, 212, 153,
    213, 215, 150, 225, 224, 221, 220, 127, 147, 124, 193, 205, 206, 116, 160, 186, 167, 79, 85, 77, 92, 58,
    62, 69, 54, 36, 32, 25, 18, 11, 4, 3, 19, 22, 41, 38, 44, 52, 45, 63, 67, 72, 76, 94, 102, 90, 109, 165,
    111, 209, 204, 117, 188, 159, 198, 113, 183, 180, 177, 196, 155, 214, 126, 131, 219, 222, 226, 230, 232,
    262, 252, 418, 416, 413, 411, 376, 395, 283, 285, 379, 390, 363, 384, 388, 386, 361, 387, 360, 310, 354,
    328, 315, 337, 349, 335, 324, 323, 320, 334, 359, 295, 385, 292, 291, 381, 399, 380, 397, 369, 377, 410,
    407, 281, 414, 247, 277, 271, 272, 264, 259, 237, 239, 244, 243, 275, 278, 250, 246, 417, 248, 394, 393,
    370, 365, 300, 299, 364, 362, 298, 312, 313, 314, 353, 352, 343, 327, 350, 326, 319, 332, 333, 348, 347,
    322, 330, 338, 341, 340, 342, 301, 366, 401, 371, 408, 375, 249, 269, 238, 234, 257, 273, 255, 254, 245,
    251, 412, 372, 282, 403, 396, 392, 391, 382, 389, 294, 297, 311, 344, 345, 318, 331, 325, 321, 346, 339,
    351, 306, 289, 400, 378, 374, 415, 270, 241, 231, 260, 268, 276, 409, 398, 290, 304, 308, 358, 316, 293,
    288, 284, 368, 253, 256, 263, 242, 274, 402, 383, 357, 329, 317, 307, 286, 287, 266, 261, 236, 303, 356,
    355, 405, 404, 406, 235, 267, 302, 309, 265, 233, 367, 296, 336, 305, 373, 280, 279, 419, 240, 258, 229,
)


def sequence_number(length: int, logical: int) -> int:
    """u of a logical root index (Tables 6.3.3.1-3 to -4B). The order is cyclic."""
    logical %= length - 1
    u = ROOTS_839[logical // 2] if length == 839 else logical // 2 + 1
    return u if logical % 2 == 0 else length - u


def restricted_shifts(length: int, u: int, n_cs: int, kind: str) -> list[int]:
    """C_v of a restricted set, for v = 0 to w − 1 and beyond (§6.3.3.1)."""
    q = pow(u, -1, length)
    d = q if q < length / 2 else length - q
    extra: list[int] = []
    if kind == "typeA":
        if n_cs <= d < length / 3:
            shifts = d // n_cs
            start = 2 * d + shifts * n_cs
            groups = length // start
            rest = max((length - 2 * d - groups * start) // n_cs, 0)
        elif length / 3 <= d <= (length - n_cs) / 2:
            shifts = (length - 2 * d) // n_cs
            start = length - 2 * d + shifts * n_cs
            groups = d // start
            rest = min(max((d - groups * start) // n_cs, 0), shifts)
        else:
            return []
    elif n_cs <= d < length / 5:
        shifts = d // n_cs
        start = 4 * d + shifts * n_cs
        groups = length // start
        rest = max((length - 4 * d - groups * start) // n_cs, 0)
    elif length / 5 <= d <= (length - n_cs) / 4:
        shifts = (length - 4 * d) // n_cs
        start = length - 4 * d + shifts * n_cs
        groups = d // start
        rest = min(max((d - groups * start) // n_cs, 0), shifts)
    elif (length + n_cs) / 4 <= d < 2 * length / 7:
        shifts = (4 * d - length) // n_cs
        start = 4 * d - length + shifts * n_cs
        groups = d // start
        rest = max((length - 3 * d - groups * start) // n_cs, 0)
        left, room = d - groups * start, 4 * d - length - rest * n_cs
        second = min(left, room) // n_cs
        third = ((1 - min(1, rest)) * left + min(1, rest) * room) // n_cs - second
        extra = [length - 3 * d + groups * start + rest * n_cs + i * n_cs for i in range(second)]
        extra += [length - 2 * d + groups * start + second * n_cs + i * n_cs for i in range(third)]
    elif 2 * length / 7 <= d <= (length - n_cs) / 3:
        shifts = (length - 3 * d) // n_cs
        start = length - 3 * d + shifts * n_cs
        groups = d // start
        rest = max((4 * d - length - groups * start) // n_cs, 0)
        second = min(d - groups * start, length - 3 * d - rest * n_cs) // n_cs
        extra = [d + groups * start + rest * n_cs + i * n_cs for i in range(second)]
    elif (length + n_cs) / 3 <= d < 2 * length / 5:
        shifts = (3 * d - length) // n_cs
        start = 3 * d - length + shifts * n_cs
        groups = d // start
        rest = max((length - 2 * d - groups * start) // n_cs, 0)
    elif 2 * length / 5 <= d <= (length - n_cs) / 2:
        shifts = (length - 2 * d) // n_cs
        start = 2 * (length - 2 * d) + shifts * n_cs
        groups = (length - d) // start
        rest = max((3 * d - length - groups * start) // n_cs, 0)
    else:
        return []
    return [start * (v // shifts) + v % shifts * n_cs for v in range(shifts * groups + rest)] + extra


def root_and_shift(pdu: Pdu) -> tuple[int, int]:
    """u and C_v of a preamble: all shifts of one logical root come before the next root."""
    length, zone, kind = int(pdu["prachSequenceLength"]), int(pdu["numCs"]), pdu["restrictedSetConfig"]
    if length == 839:
        n_cs = CYCLIC_SHIFTS_LONG[float(pdu["prachSubcarrierSpacing"]), kind][zone]
    elif kind == "unrestricted":
        n_cs = CYCLIC_SHIFTS_SHORT[length][zone]
    else:
        raise ValueError("Short preambles have no restricted sets.")
    before = 0
    for step in range(length - 1):
        u = sequence_number(length, int(pdu["rootSequenceIndex"]) + step)
        if kind != "unrestricted":
            shifts = restricted_shifts(length, u, n_cs, kind)
        else:
            shifts = [v * n_cs for v in range(length // n_cs)] if n_cs else [0]
        if int(pdu["preambleIndex"]) < before + len(shifts):
            return u, shifts[int(pdu["preambleIndex"]) - before]
        before += len(shifts)
    raise ValueError(f"There is no preamble {pdu['preambleIndex']}.")


@lru_cache
def transform(length: int) -> np.ndarray:
    """e^(−j2πmn/L) for every m and n."""
    i = np.arange(length)
    return np.exp(-2j * pi * (np.outer(i, i) % length) / length)


def frequency_domain(pdu: Pdu) -> np.ndarray:
    """y_u,v(n) of §6.3.3.1, scaled to a mean power of 1."""
    length = int(pdu["prachSequenceLength"])
    u, shift = root_and_shift(pdu)
    i = np.arange(length)
    # The exponent repeats every 2·L_RA; reducing it first keeps it exact.
    x = np.exp(-1j * pi * (u * i * (i + 1) % (2 * length)) / length)
    shifted = x[(i + shift) % length]
    return transform(length) @ shifted / sqrt(length)


def symbol_start(mu: int, symbol: int) -> float:
    """Where a symbol of a subframe starts, with a normal cyclic prefix (§5.3.1)."""
    return symbol * (2048 + 144) / 2**mu + 16 * ceil(symbol / (7 * 2**mu))


def timing(pdu: Pdu) -> tuple[float, float, float]:
    """When the preamble starts, how long its prefix is, and how long the sequences after it last (§5.3.2)."""
    sequence, repetitions, prefix = FORMATS[pdu["prachFormat"]]
    spacing = float(pdu["prachSubcarrierSpacing"])
    if spacing < 15:
        return symbol_start(0, int(pdu["prachStartSymbol"])), prefix, repetitions * sequence
    scale = spacing / 15
    start = symbol_start(round(np.log2(scale)), int(pdu["prachStartSymbol"]))
    length = repetitions * sequence / scale
    crossed = sum(start <= half < start + prefix / scale + length for half in (0, 15360))
    return start, prefix / scale + 16 * crossed, length


def lowest_frequency(cell: dict[str, Any], pdu: Pdu) -> float:
    """Of subcarrier k = 0 of the preamble, in kHz from the carrier's centre: (K·k_1 + k̄)·Δf_RA."""
    spacing, carrier = float(pdu["prachSubcarrierSpacing"]), int(cell["SubcarrierSpacing"])
    blocks, k_bar = MAPPING[int(pdu["prachSequenceLength"]), spacing][carrier]
    if blocks != int(pdu["rbSize"]):
        raise ValueError(f"A preamble at {spacing} kHz takes {blocks} blocks here, not {pdu['rbSize']}.")
    k_1 = 12 * int(pdu["rbStart"]) - 6 * int(cell["carrierBandwidthRb"])
    return k_1 * carrier + k_bar * spacing


def signal(cell: dict[str, Any], pdu: Pdu, times: np.ndarray) -> np.ndarray:
    """s(t) of §5.3.2 at ``times``, where an element of the resource grid with amplitude 1 adds e^(j2πft)."""
    spacing = float(pdu["prachSubcarrierSpacing"])
    if pdu["prachFormat"] in SPACING_OF_LONG and spacing != SPACING_OF_LONG[pdu["prachFormat"]]:
        raise ValueError(f"Format {pdu['prachFormat']} is not sent at {spacing} kHz.")
    # Equal power per Hz: a subcarrier as wide as the carrier's would have the amplitude of the ratio.
    level = db_to_amplitude(float(pdu["powerControlOffsetSSDb"])) * sqrt(spacing / int(cell["SubcarrierSpacing"]))
    elements = level * frequency_domain(pdu)
    start, prefix, length = timing(pdu)
    frequencies = lowest_frequency(cell, pdu) + spacing * np.arange(len(elements))

    out = np.zeros(len(times), dtype=complex)
    sent = np.flatnonzero((times >= start) & (times < start + prefix + length))
    for part in np.array_split(sent, len(sent) // 4096 + 1):
        # One unit of time is 1/30720 ms, so kHz times it is 1/30720 of a cycle.
        cycles = np.outer(times[part] - start - prefix, frequencies) / 30720
        out[part] = np.exp(2j * pi * cycles) @ elements
    return out
