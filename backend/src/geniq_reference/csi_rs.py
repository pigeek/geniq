"""CSI-RS: a PDU of the ``fapi`` section to resource elements (TS 38.211 §7.4.1.5)."""

from __future__ import annotations

import math
from typing import Any

from .sequences import db_to_amplitude, qpsk_sequence
from .slot import SlotContext

Pdu = dict[str, Any]

PLUS, MINUS = (+1, +1), (+1, -1)
#: Tables 7.4.1.5.3-2 to -5: w_f(k') and w_t(l') by sequence index.
CDM_SEQUENCES = {
    "noCDM": (((1,), (1,)),),
    "fd-CDM2": ((PLUS, (1,)), (MINUS, (1,))),
    "cdm4-FD2-TD2": ((PLUS, (1, 1)), (MINUS, (1, 1)), (PLUS, (1, -1)), (MINUS, (1, -1))),
    "cdm8-FD2-TD4": (
        (PLUS, (1, 1, 1, 1)),
        (MINUS, (1, 1, 1, 1)),
        (PLUS, (1, -1, 1, -1)),
        (MINUS, (1, -1, 1, -1)),
        (PLUS, (1, 1, -1, -1)),
        (MINUS, (1, 1, -1, -1)),
        (PLUS, (1, -1, -1, 1)),
        (MINUS, (1, -1, -1, 1)),
    ),
}

#: Table 7.4.1.5.3-1: ports X, densities, cdm-Type, and (k̄, l̄) of each CDM group j in turn. "k1+2" stands for
#: k_1 + 2. Row 1 repeats j = 0, which is spelled out in ``cdm_groups``.
ROWS = {
    1: (1, (3,), "noCDM", "k0,l0 k0+4,l0 k0+8,l0"),
    2: (1, (1, 0.5), "noCDM", "k0,l0"),
    3: (2, (1, 0.5), "fd-CDM2", "k0,l0"),
    4: (4, (1,), "fd-CDM2", "k0,l0 k0+2,l0"),
    5: (4, (1,), "fd-CDM2", "k0,l0 k0,l0+1"),
    6: (8, (1,), "fd-CDM2", "k0,l0 k1,l0 k2,l0 k3,l0"),
    7: (8, (1,), "fd-CDM2", "k0,l0 k1,l0 k0,l0+1 k1,l0+1"),
    8: (8, (1,), "cdm4-FD2-TD2", "k0,l0 k1,l0"),
    9: (12, (1,), "fd-CDM2", "k0,l0 k1,l0 k2,l0 k3,l0 k4,l0 k5,l0"),
    10: (12, (1,), "cdm4-FD2-TD2", "k0,l0 k1,l0 k2,l0"),
    11: (16, (1, 0.5), "fd-CDM2", "k0,l0 k1,l0 k2,l0 k3,l0 k0,l0+1 k1,l0+1 k2,l0+1 k3,l0+1"),
    12: (16, (1, 0.5), "cdm4-FD2-TD2", "k0,l0 k1,l0 k2,l0 k3,l0"),
    13: (
        24, (1, 0.5), "fd-CDM2",
        "k0,l0 k1,l0 k2,l0 k0,l0+1 k1,l0+1 k2,l0+1 k0,l1 k1,l1 k2,l1 k0,l1+1 k1,l1+1 k2,l1+1",
    ),
    14: (24, (1, 0.5), "cdm4-FD2-TD2", "k0,l0 k1,l0 k2,l0 k0,l1 k1,l1 k2,l1"),
    15: (24, (1, 0.5), "cdm8-FD2-TD4", "k0,l0 k1,l0 k2,l0"),
    16: (
        32, (1, 0.5), "fd-CDM2",
        "k0,l0 k1,l0 k2,l0 k3,l0 k0,l0+1 k1,l0+1 k2,l0+1 k3,l0+1 "
        "k0,l1 k1,l1 k2,l1 k3,l1 k0,l1+1 k1,l1+1 k2,l1+1 k3,l1+1",
    ),
    17: (32, (1, 0.5), "cdm4-FD2-TD2", "k0,l0 k1,l0 k2,l0 k3,l0 k0,l1 k1,l1 k2,l1 k3,l1"),
    18: (32, (1, 0.5), "cdm8-FD2-TD4", "k0,l0 k1,l0 k2,l0 k3,l0"),
}

#: Length of the frequency allocation bitmap and k_{i-1} / f(i), by row; every other row is the last entry.
BITMAPS = {1: (4, 1), 2: (12, 1), 4: (3, 4)}
OTHER_BITMAPS = (6, 2)

DENSITIES = {"three": 3.0, "one": 1.0, "dot5-even": 0.5, "dot5-odd": 0.5}


def nof_ports(pdu: Pdu) -> int:
    """X, or 0 for a zero-power resource, which is not transmitted."""
    return 0 if pdu["CSIType"] == "ZP" else ROWS[int(pdu["Row"])][0]


def cdm_groups(pdu: Pdu) -> list[tuple[int, int, int]]:
    """(j, k̄, l̄) for every entry of the row's fifth column."""
    number = int(pdu["Row"])
    length, step = BITMAPS.get(number, OTHER_BITMAPS)
    bitmap = pdu["FreqDomain"]
    if len(bitmap) != length:
        raise ValueError(f"The frequency allocation of row {number} has {length} bits, not {len(bitmap)}.")
    names = {f"k{i}": step * bit for i, bit in enumerate(b for b, c in enumerate(bitmap) if c == "1")}
    entries = ROWS[number][3].split()
    used = {entry.split(",")[0].split("+")[0] for entry in entries}
    if set(names) != used:
        raise ValueError(f"Row {number} needs {len(used)} bits set, not {len(names)}.")
    names |= {"l0": int(pdu["SymbL0"]), "l1": int(pdu["SymbL1"])}

    def value(term: str) -> int:
        name, _, shift = term.partition("+")
        return names[name] + int(shift or 0)

    out = []
    for j, entry in enumerate(entries):
        k_bar, l_bar = entry.split(",")
        out.append((0 if number == 1 else j, value(k_bar), value(l_bar)))
    return out


def map_csi_rs(ctx: SlotContext, pdu: Pdu) -> None:
    """a_{k,l}^{(p)} = β w_f(k') w_t(l') r_{l,n_s,f}(m') (§7.4.1.5.3)."""
    if pdu["CSIType"] == "ZP":
        return
    number = int(pdu["Row"])
    x, densities, cdm, _ = ROWS[number]
    rho = DENSITIES[pdu["FreqDensity"]]
    if rho not in densities or pdu["CDMType"] != cdm:
        raise ValueError(f"Row {number} is {cdm} with density {densities}, not {pdu['CDMType']} with {rho}.")
    alpha = rho if x == 1 else 2 * rho
    sequences = CDM_SEQUENCES[cdm]
    size, n_id = len(sequences), int(pdu["ScrambId"])
    # EPRE is per resource element (TS 38.214 §4.1), and the ports of a CDM group are on the same ones.
    beta = db_to_amplitude(float(pdu["powerControlOffsetSSDb"])) / math.sqrt(size)

    start = ctx.first_crb + int(pdu["StartRB"])
    blocks = range(start, start + int(pdu["NrOfRBs"]))
    if rho == 0.5:
        # Even or odd in common resource blocks (TS 38.214 §5.2.2.3.1).
        blocks = [n for n in blocks if n % 2 == (1 if pdu["FreqDensity"] == "dot5-odd" else 0)]

    for j, k_bar, l_bar in cdm_groups(pdu):
        for s, (w_f, w_t) in enumerate(sequences):
            for l_prime, over_time in enumerate(w_t):
                l = l_bar + l_prime
                c_init = (2**10 * (ctx.nof_symbols * ctx.slot + l + 1) * (2 * n_id + 1) + n_id) % 2**31
                r = qpsk_sequence(c_init, math.floor(blocks[-1] * alpha) + 12)
                for n in blocks:
                    for k_prime, over_frequency in enumerate(w_f):
                        m = math.floor(n * alpha) + k_prime + math.floor(k_bar * rho / 12)
                        value = beta * over_frequency * over_time * r[m]
                        # p = 3000 + s + jL, and port 3000 + i is transmit port i.
                        ctx.put(s + j * size, l, n, k_bar + k_prime, value, f"CSI-RS row {number}")
