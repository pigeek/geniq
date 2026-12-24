"""Polar coding, from code block segmentation to rate matching (TS 38.212 §5.2.1, §5.3.1, §5.4.1).

K is the number of bits to encode, CRC included, E the number of bits after rate
matching and N = 2^n the size of the code. The settings of the clauses that use it:

=====================  =====  ====  ====  =======  =====  =======================
Channel                n_max  I_IL  n_PC  n_PC^wm  I_BIL  Clause of TS 38.212
=====================  =====  ====  ====  =======  =====  =======================
PBCH                   9      1     0     0        0      §7.1.4, §7.1.5
PDCCH                  9      1     0     0        0      §7.3.3, §7.3.4
UCI, 18 <= K <= 25     10     0     3     0 or 1   1      §6.3.1.3.1, §6.3.1.4.1
UCI, K > 30            10     0     0     0        1      §6.3.1.3.1, §6.3.1.4.1
=====================  =====  ====  ====  =======  =====  =======================
"""

from __future__ import annotations

import numpy as np

from .polar_tables import INPUT_INTERLEAVER, POLAR_SEQUENCE, SUB_BLOCK_INTERLEAVER
from .sequences import crc


def segment(a: np.ndarray, i_seg: int, crc_kind: str) -> list[np.ndarray]:
    """Code block segmentation and CRC attachment: c_r for r = 0 … C-1 (§5.2.1)."""
    nof_blocks = 2 if i_seg else 1
    padded = -(-len(a) // nof_blocks) * nof_blocks
    a_padded = np.concatenate([np.zeros(padded - len(a), dtype=np.uint8), np.asarray(a, dtype=np.uint8)])
    return [np.concatenate([block, crc(block, crc_kind)]) for block in np.split(a_padded, nof_blocks)]


def ceil_log2(value: int) -> int:
    """⌈log2(value)⌉, in integers."""
    return (value - 1).bit_length()


def code_size(k: int, e: int, n_max: int) -> int:
    """N = 2^n (§5.3.1). Fractions are cross-multiplied, so every comparison is exact."""
    n1 = ceil_log2(e)
    if 8 * e <= 9 * 2 ** (n1 - 1) and 16 * k < 9 * e:
        n1 -= 1
    n2 = ceil_log2(8 * k)  # K / R_min with R_min = 1/8
    return 2 ** max(min(n1, n2, n_max), 5)


def input_interleaver(k: int, i_il: int) -> list[int]:
    """Π(k): bit k of the encoder's input is bit Π(k) of the code block (§5.3.1.1)."""
    if not i_il:
        return list(range(k))
    k_max = len(INPUT_INTERLEAVER)
    if k > k_max:
        raise ValueError(f"The interleaver of TS 38.212 §5.3.1.1 takes at most {k_max} bits, not {k}.")
    return [m - (k_max - k) for m in INPUT_INTERLEAVER if m >= k_max - k]


def sub_block_interleaver(n: int) -> list[int]:
    """J(n): bit n after the sub-block interleaver is coded bit J(n) (§5.4.1.1)."""
    size = n // 32
    return [SUB_BLOCK_INTERLEAVER[32 * i // n] * size + i % size for i in range(n)]


def rate_matching_mode(k: int, e: int, n: int) -> str:
    """The three branches of §5.4.1.1 and §5.4.1.2."""
    if e >= n:
        return "repetition"
    return "puncturing" if 16 * k <= 7 * e else "shortening"


def frozen_by_rate_matching(k: int, e: int, n: int) -> set[int]:
    """Q_F,tmp^N: bits that cannot carry information, given which coded bits are not sent (§5.4.1.1)."""
    j, mode = sub_block_interleaver(n), rate_matching_mode(k, e, n)
    if mode == "repetition":
        return set()
    if mode == "shortening":
        return set(j[e:])
    # ⌈3N/4 - E/2⌉ and ⌈9N/16 - E/4⌉, over a common denominator.
    first = -((2 * e - 3 * n) // 4) if 4 * e >= 3 * n else -((4 * e - 9 * n) // 16)
    return set(j[: n - e]) | set(range(first))


def information_set(k: int, n_pc: int, e: int, n: int) -> list[int]:
    """Q_I^N: the K + n_PC most reliable of the bits left, least reliable first (§5.3.1.2, §5.4.1.1)."""
    unusable = frozen_by_rate_matching(k, e, n)
    usable = [q for q in POLAR_SEQUENCE if q < n and q not in unusable]
    if k + n_pc > min(e, len(usable)):
        raise ValueError(f"{k} bits and {n_pc} parity bits do not fit {e} coded bits (TS 38.212 §5.3.1).")
    return usable[len(usable) - (k + n_pc):]


def parity_check_set(q_i: list[int], n_pc: int, n_pc_wm: int) -> set[int]:
    """Q_PC^N: where the parity check bits go (§5.3.1.2).

    Row j of G_N has 2^(number of ones in j) ones: each factor G_2 contributes a
    row of weight 1 or 2, chosen by one bit of j.
    """
    least_reliable = q_i[: n_pc - n_pc_wm]
    others = q_i[n_pc:]
    by_weight = sorted(reversed(others), key=lambda j: j.bit_count())  # stable: most reliable first
    return set(least_reliable) | set(by_weight[:n_pc_wm])


def place_bits(c: np.ndarray, q_i: list[int], q_pc: set[int], n: int) -> np.ndarray:
    """u: information, parity check and frozen bits in their places (§5.3.1.2)."""
    u = np.zeros(n, dtype=np.uint8)
    information, bits, y = set(q_i), iter(c), [0, 0, 0, 0, 0]
    for i in range(n):
        y = y[1:] + y[:1]
        if i in q_pc:
            u[i] = y[0]
        elif i in information:
            u[i] = next(bits)
            y[0] ^= int(u[i])
    return u


def transform(u: np.ndarray) -> np.ndarray:
    """d = u G_N over GF(2), with G_N the n-th Kronecker power of [[1, 0], [1, 1]] (§5.3.1.2).

    For one factor, [u_0, u_1] G_2 = [u_0 + u_1, u_1]; the power applies that along
    every bit of the index in turn.
    """
    d = np.array(u, dtype=np.uint8)
    half = 1
    while half < len(d):
        pairs = d.reshape(-1, 2, half)
        pairs[:, 0] ^= pairs[:, 1]
        half *= 2
    return d


def select_bits(y: np.ndarray, k: int, e: int) -> np.ndarray:
    """e_k: which bits of the circular buffer are sent (§5.4.1.2)."""
    n = len(y)
    mode = rate_matching_mode(k, e, n)
    if mode == "repetition":
        return y[np.arange(e) % n]
    return y[n - e:] if mode == "puncturing" else y[:e]


def coded_bit_interleaver(e: int, i_bil: int) -> list[int]:
    """Bit k of the output is bit interleaver[k] of the bits selected (§5.4.1.3).

    A triangle of side T, written row by row, row i having T-i places, and read by columns.
    """
    if not i_bil:
        return list(range(e))
    t = 0
    while t * (t + 1) // 2 < e:
        t += 1
    row_start = [sum(t - r for r in range(i)) for i in range(t)]
    return [row_start[i] + j for j in range(t) for i in range(t - j) if row_start[i] + j < e]


def encode(
    c: np.ndarray, e: int, *, n_max: int, i_il: int, n_pc: int = 0, n_pc_wm: int = 0, i_bil: int = 0
) -> np.ndarray:
    """One code block, CRC included, to its E rate matched bits (§5.3.1 and §5.4.1)."""
    k = len(c)
    n = code_size(k, e, n_max)
    q_i = information_set(k, n_pc, e, n)
    q_pc = parity_check_set(q_i, n_pc, n_pc_wm)
    u = place_bits(np.asarray(c, dtype=np.uint8)[input_interleaver(k, i_il)], q_i, q_pc, n)
    y = transform(u)[sub_block_interleaver(n)]
    return select_bits(y, k, e)[coded_bit_interleaver(e, i_bil)]
