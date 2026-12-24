"""Low-PAPR sequences: the reference signals of a transform-precoded PUSCH, PUCCH and SRS (TS 38.211 §5.2.2, §5.2.3)."""

from __future__ import annotations

import numpy as np

from .low_papr_tables import PHI, TYPE_2_B, TYPE_2_PHI
from .sequences import gold, modulate


def largest_prime_below(m: int) -> int:
    return next(n for n in range(m - 1, 1, -1) if all(n % d for d in range(2, int(n**0.5) + 1)))


def base_sequence(u: int, v: int, m_zc: int) -> np.ndarray:
    """r̄_{u,v}(n) for n = 0 … M_ZC - 1 (§5.2.2.1, §5.2.2.2)."""
    if not 0 <= u < 30 or v not in ((0, 1) if m_zc >= 72 else (0,)):
        raise ValueError(f"There is no base sequence u = {u}, v = {v} of length {m_zc}.")
    n = np.arange(m_zc)
    if m_zc >= 36:
        n_zc = largest_prime_below(m_zc)
        # q̄ = N_ZC (u+1)/31, kept as a fraction: ⌊q̄ + 1/2⌋ + v·(-1)^⌊2q̄⌋.
        numerator = n_zc * (u + 1)
        q = (2 * numerator + 31) // 62 + v * (-1) ** (2 * numerator // 31)
        at = n % n_zc
        # The exponent is reduced modulo 2 N_ZC while it is still an integer.
        return np.exp(-1j * np.pi * (q * at * (at + 1) % (2 * n_zc)) / n_zc)
    if m_zc == 30:
        return np.exp(-1j * np.pi * ((u + 1) * (n + 1) * (n + 2) % 62) / 31)
    if m_zc not in PHI:
        raise ValueError(f"There is no low-PAPR sequence of length {m_zc}.")
    return np.exp(1j * np.pi * np.array(PHI[m_zc][u]) / 4)


def low_papr_sequence(u: int, v: int, alpha: float, m_zc: int) -> np.ndarray:
    """r_{u,v}^{(α,δ)}(n) = e^{jαn} r̄_{u,v}(n)."""
    return np.exp(1j * alpha * np.arange(m_zc)) * base_sequence(u, v, m_zc)


def low_papr_type_2(u: int, c_init: int, m: int) -> np.ndarray:
    """r̄_{u,0}(n) of type 2, whose values are a transform-precoded π/2-BPSK sequence (§5.2.3)."""
    if m == 6:
        r = np.exp(1j * np.pi * np.array(TYPE_2_PHI[u]) / 8)
    elif m >= 30:
        r = modulate(gold(c_init % 2**31, m), 1)
    else:
        r = modulate(np.array([int(b) for b in TYPE_2_B[m][u]]), 1)
    n = np.arange(m)
    return np.exp(-2j * np.pi * (np.outer(n, n) % m) / m) @ r / np.sqrt(m)


def group_hopping_term(c_init: int, position: int) -> int:
    """f_gh = (Σ_m 2^m c(8·position + m)) mod 30, as PUSCH, PUCCH and SRS all have it, each with a position of its own."""
    c = gold(c_init, 8 * position + 8)[8 * position:]
    return sum(int(bit) << m for m, bit in enumerate(c)) % 30
