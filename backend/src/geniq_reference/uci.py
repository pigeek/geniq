"""Uplink control information: its channel coding, and its share of a PUSCH (TS 38.212 §5.3.3, §6.2.7, §6.3)."""

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from math import ceil, floor

import numpy as np

from . import polar

#: Coded "bits" that are not bits: placeholders for the scrambling of TS 38.211 §6.3.1.1.
X, Y = 2, 3

#: Table 5.3.3.3-1: the basis sequences M_{i,k}, a row for each i.
BASIS = np.array([[int(b) for b in row] for row in """
11000000001 11100000011 10010010111 10110000101 11110001001 11001011101 10101010111 10011001101
11011001011 10111010011 10100111011 11100110101 10010101111 11010101011 10001101001 11001111011
11101110010 10011100100 11011111000 10000110000 10100010001 11010000011 10001001101 11101000111
11111011110 11000111001 10110100110 11110101110 10101110100 10111111100 11111111111 10000000000
""".split()], dtype=np.uint8)


def crc_length(a: int) -> int:
    """L for A bits of UCI, in each code block (§6.3.1.2.1, §6.3.1.2.2)."""
    return 0 if a <= 11 else 6 if a <= 19 else 11


def encode_small_block(c: np.ndarray, q_m: int) -> np.ndarray:
    """d for up to 11 bits (§5.3.3), with placeholders."""
    k = len(c)
    if k == 1:
        return np.array([c[0], Y, *[X] * q_m][: q_m], dtype=np.uint8)
    if k == 2:
        code = [c[0], c[1], c[0] ^ c[1]]
        if q_m == 1:
            return np.array(code, dtype=np.uint8)
        pairs = [(code[2 * i % 3], code[(2 * i + 1) % 3]) for i in range(3)]
        return np.array([bit for pair in pairs for bit in (*pair, *[X] * (q_m - 2))], dtype=np.uint8)
    return BASIS[:, :k] @ np.asarray(c, dtype=np.uint8) % 2


def encode(a: np.ndarray, e: int, q_m: int) -> np.ndarray:
    """E coded bits of a field of UCI (§6.3.1.2 to §6.3.1.5, which §6.3.2.2 to §6.3.2.5 take over)."""
    size = len(a)
    if size <= 11:
        d = encode_small_block(a, q_m)
        return d[np.arange(e) % len(d)]  # §5.4.3
    i_seg = 1 if (size >= 360 and e >= 1088) or size >= 1013 else 0
    blocks = polar.segment(np.asarray(a, dtype=np.uint8), i_seg, {6: "6", 11: "11"}[crc_length(size)])
    e_r = e // len(blocks)
    coded = []
    for c in blocks:
        k = len(c)
        n_pc = 3 if 18 <= k <= 25 else 0
        n_pc_wm = 1 if n_pc and e_r - k + 3 > 192 else 0
        coded.append(polar.encode(c, e_r, n_max=10, i_il=0, n_pc=n_pc, n_pc_wm=n_pc_wm, i_bil=1))
    # E_r is rounded down, so there may be an odd bit at the end, which the clauses give no value.
    return np.concatenate([*coded, np.zeros(e - e_r * len(blocks), dtype=np.uint8)])


# --- How many resource elements each field gets ----------------------------------------------------------------


@dataclass(frozen=True)
class PuschUci:
    """What the sizes of §6.3.2.4 and the multiplexing of §6.2.7 depend on.

    ``elements[l]`` is Φ_l^UL-SCH: the elements of symbol l of the PUSCH that carry data, ascending. They
    are whatever the caller numbers them by. ``dmrs`` holds the symbols that carry DM-RS.
    """

    elements: list[list[int]]
    dmrs: set[int]
    #: First symbol of each hop.
    hops: list[int]
    n_l: int
    q_m: int
    code_rate: Fraction
    alpha: Fraction
    #: Σ K_r, or None without a transport block.
    ul_sch_bits: int | None
    beta_ack: Fraction
    beta_csi1: Fraction
    beta_csi2: Fraction
    #: N_s, the slots of a transport block over several.
    slots: int = 1
    #: Σ M_sc,nominal^UCI(l) of a repetition of type B with a transport block.
    nominal: int | None = None

    def of_uci(self, l: int) -> list[int]:
        """Φ_l^UCI."""
        return [] if l in self.dmrs else self.elements[l]

    def after_first_dmrs(self, hop: int) -> int:
        """l^(hop): the first symbol after the first consecutive DM-RS symbols of a hop."""
        l = self.hops[hop]
        while l not in self.dmrs:
            l += 1
        while l in self.dmrs:
            l += 1
        return l

    def first_without_dmrs(self, hop: int) -> int:
        """l_CSI^(hop)."""
        l = self.hops[hop]
        while l in self.dmrs:
            l += 1
        return l

    def nof_elements(self, start: int = 0, stop: int | None = None) -> int:
        """Σ M_sc^UCI(l) over a range of symbols."""
        return sum(len(self.of_uci(l)) for l in range(start, len(self.elements) if stop is None else stop))

    def wanted(self, bits: int, beta: Fraction) -> int:
        """The first term of every minimum in §6.3.2.4: what the field's own code rate asks for."""
        with_crc = bits + crc_length(bits)
        if self.ul_sch_bits is not None:
            elements = self.nof_elements() if self.nominal is None else self.nominal
            return ceil(with_crc * beta * elements / (self.slots * self.ul_sch_bits))
        return ceil(with_crc * beta / (self.code_rate * self.q_m))

    def ack_elements(self, bits: int) -> int:
        """Q'_ACK (§6.3.2.4.1.1), the same with and without UL-SCH but for the first term."""
        if self.nominal is not None:
            return min(self.wanted(bits, self.beta_ack), ceil(self.alpha * self.nominal), self.nof_elements())
        return min(self.wanted(bits, self.beta_ack), ceil(self.alpha * self.nof_elements(self.after_first_dmrs(0))))

    def csi_elements(self, ack: int, csi1: int, csi2: int) -> tuple[int, int]:
        """Q'_CSI-1 and Q'_CSI-2 for the given numbers of bits (§6.3.2.4.1.2, §6.3.2.4.1.3)."""
        everything = self.nof_elements()
        kept_from_1 = self.ack_elements(ack if ack > 2 else 2)
        kept_from_2 = self.ack_elements(ack) if ack > 2 else 0
        q1 = q2 = 0
        if self.ul_sch_bits is not None:
            limit = ceil(self.alpha * everything)
            if self.nominal is not None:
                limit = min(ceil(self.alpha * self.nominal), everything)
            if csi1:
                q1 = min(self.wanted(csi1, self.beta_csi1), limit - kept_from_1)
            if csi2:
                q2 = min(self.wanted(csi2, self.beta_csi2), limit - kept_from_2 - q1)
        elif csi2:
            q1 = min(self.wanted(csi1, self.beta_csi1), everything - kept_from_1)
            q2 = everything - kept_from_2 - q1
        elif csi1:
            q1 = everything - kept_from_1
        return q1, q2


# --- Where they go ---------------------------------------------------------------------------------------------


def halves(g: int, unit: int) -> list[int]:
    """G(1) and G(2): half each, in whole resource elements."""
    return [unit * floor(Fraction(g, 2 * unit)), unit * ceil(Fraction(g, 2 * unit))]


def hop_shares(s: PuschUci, ack: int, csi1: int, csi2: int, g_ack: int, g_csi1: int, g_csi2: int, g_rvd: int):
    """G_ACK, G_CSI-1, G_CSI-2 and G_rvd of each hop (§6.2.7)."""
    if len(s.hops) == 1:
        return [g_ack], [g_csi1], [g_csi2], [g_rvd]
    unit = s.n_l * s.q_m
    rvd = halves(g_rvd, unit)
    if s.ul_sch_bits is not None:
        return halves(g_ack, unit), halves(g_csi1, unit), halves(g_csi2, unit), rvd
    m1, m2 = s.nof_elements(0, s.hops[1]), s.nof_elements(s.hops[1])
    m3 = s.nof_elements(s.after_first_dmrs(0), s.hops[1])
    ack_1 = min(halves(g_ack, unit)[0], m3 * unit) if ack else 0
    acks = [ack_1, g_ack - ack_1]
    if not csi2:
        # "only HARQ-ACK and CSI part 1": §6.3.2.1.1 sees to it that there are always two bits of HARQ-ACK here.
        csi1_1 = m1 * unit - ack_1
        return acks, [csi1_1, g_csi1 - csi1_1], [0, 0], rvd
    csi1_1 = min(halves(g_csi1, unit)[0], m1 * unit - (ack_1 if ack > 2 else rvd[0]))
    csi1s = [csi1_1, g_csi1 - csi1_1]
    csi2s = [m * unit - csi1s[i] - (acks[i] if ack > 2 else 0) for i, m in enumerate((m1, m2))]
    return acks, csi1s, csi2s, rvd


def spread(available: list[int], nof_wanted: int) -> list[int]:
    """The elements of one symbol that a field with this many still to place takes: all, or evenly spaced ones."""
    if nof_wanted >= len(available):
        return list(available)
    d = len(available) // nof_wanted
    return [available[j * d] for j in range(nof_wanted)]


def multiplex(
    s: PuschUci, ack: np.ndarray | None, csi1: np.ndarray | None, csi2: np.ndarray | None, encode_ul_sch
) -> np.ndarray:
    """g_0 … g_{G-1} of §6.2.7 for uncoded UCI fields, placeholders included.

    ``encode_ul_sch(G)`` gives the coded bits of the transport block.
    """
    unit = s.n_l * s.q_m
    if s.ul_sch_bits is None and csi1 is not None and csi2 is None:
        # §6.3.2.1.1: no HARQ-ACK is sent as "00", and one bit is followed by a 0.
        given = [] if ack is None else list(ack)
        ack = np.array(given + [0] * (2 - len(given)), dtype=np.uint8)
    size = [0 if f is None else len(f) for f in (ack, csi1, csi2)]
    q_ack = s.ack_elements(size[0]) if size[0] else 0
    q_csi1, q_csi2 = s.csi_elements(*size)
    q_rvd = s.ack_elements(2) if size[0] <= 2 else 0
    acks, csi1s, csi2s, rvds = hop_shares(s, *size, q_ack * unit, q_csi1 * unit, q_csi2 * unit, q_rvd * unit)

    symbols = range(len(s.elements))
    data = [list(s.elements[l]) for l in symbols]  # Φ_l^UL-SCH, as it shrinks
    control = [list(s.of_uci(l)) for l in symbols]  # Φ_l^UCI, likewise
    reserved: list[list[int]] = [[] for _ in symbols]  # Φ_l^rvd
    g: dict[tuple[int, int], np.ndarray] = {}

    def place(coded: np.ndarray, shares: list[int], first, choices, keep: bool) -> None:
        """One field's coded bits: hop by hop, symbol by symbol, over what `choices` offers."""
        at = 0
        for hop, share in enumerate(shares):
            l, left = first(hop), share // unit
            while left > 0:
                if l not in symbols:
                    raise ValueError("The UCI does not fit in the PUSCH.")
                offered = choices(l)
                taken = spread(offered, left) if offered else []
                for k in taken:
                    g[l, k] = coded[at : at + unit]
                    at += unit
                if not keep:
                    control[l] = [k for k in control[l] if k not in set(taken)]
                    data[l] = [k for k in data[l] if k not in set(taken)]
                left -= len(taken)
                l += 1

    # Step 1: elements for one or two HARQ-ACK bits are reserved, whether or not there are any.
    for hop, share in enumerate(rvds):
        l, left = s.after_first_dmrs(hop) if share else 0, share // unit
        while left > 0:
            if l not in symbols:
                raise ValueError("The reserved elements do not fit in the PUSCH.")
            if control[l]:
                taken = spread(control[l], left)
                reserved[l] += taken
                left -= len(taken)
            l += 1
    # Step 2: more HARQ-ACK bits than that have elements of their own.
    if size[0] > 2:
        place(encode(ack, sum(acks), s.q_m), acks, s.after_first_dmrs, lambda l: control[l], keep=False)
    # Step 3: CSI part 1 stays clear of the reserved elements, part 2 does not.
    if size[1]:
        clear = lambda l: [k for k in control[l] if k not in set(reserved[l])]  # noqa: E731
        place(encode(csi1, sum(csi1s), s.q_m), csi1s, s.first_without_dmrs, clear, keep=False)
    if size[2]:
        place(encode(csi2, sum(csi2s), s.q_m), csi2s, s.first_without_dmrs, lambda l: control[l], keep=False)
    # Step 4: the transport block has what is left.
    if s.ul_sch_bits is not None:
        coded = encode_ul_sch(unit * sum(map(len, data)))
        left_for_data = [(l, k) for l in symbols for k in data[l]]
        for i, element in enumerate(left_for_data):
            g[element] = coded[i * unit : (i + 1) * unit]
    # Step 5: one or two HARQ-ACK bits are written over whatever the reserved elements hold.
    if 0 < size[0] <= 2:
        place(encode(ack, sum(acks), s.q_m), acks, s.after_first_dmrs, lambda l: reserved[l], keep=True)
    # Step 6: read out in the order of the resource elements.
    empty = np.zeros(unit, dtype=np.uint8)
    return np.concatenate([g.get((l, k), empty) for l in symbols for k in s.elements[l]])
