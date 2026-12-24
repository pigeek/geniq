"""Pseudo-random sequences, CRCs and modulation: what every channel shares."""

from __future__ import annotations

import functools

import numpy as np

NC = 1600


def gold(c_init: int, length: int) -> np.ndarray:
    """c(n) for n = 0 … length-1 (TS 38.211 §5.2.1)."""
    total = NC + length
    x1 = np.zeros(total + 31, dtype=np.uint8)
    x2 = np.zeros(total + 31, dtype=np.uint8)
    x1[0] = 1
    x2[:31] = [(c_init >> i) & 1 for i in range(31)]
    # Each new bit depends on ones at least 28 places back, so 28 go at a time.
    for n in range(0, total, 28):
        m = slice(n, min(n + 28, total))
        at = np.arange(m.start, m.stop)
        x1[at + 31] = x1[at + 3] ^ x1[at]
        x2[at + 31] = x2[at + 3] ^ x2[at + 2] ^ x2[at + 1] ^ x2[at]
    return x1[NC:total] ^ x2[NC:total]


def qpsk_sequence(c_init: int, length: int) -> np.ndarray:
    """r(n) = ((1 - 2c(2n)) + j(1 - 2c(2n+1))) / √2, the form most reference signals take."""
    c = gold(c_init, 2 * length).astype(float)
    return ((1 - 2 * c[0::2]) + 1j * (1 - 2 * c[1::2])) / np.sqrt(2)


@functools.cache
def _pn23_period() -> np.ndarray:
    """One period of the 23-stage register that ITU-T O.150 §5.6 describes, starting from all ones."""
    period = 2**23 - 1
    o = np.ones(period, dtype=np.uint8)
    n, reach = 23, 1
    while n < period:
        # o(t) = o(t - 23) + o(t - 18). Squaring the polynomial again and again gives the same
        # rule with both distances doubled, so every round can fill in twice as much at once.
        while 23 * 2 * reach <= n:
            reach *= 2
        at = np.arange(n, min(n + 18 * reach, period))
        o[at] = o[at - 23 * reach] ^ o[at - 18 * reach]
        n = at[-1] + 1
    return o


def pn23(start: int, length: int) -> np.ndarray:
    """`length` bits of the test sequence from bit `start` on. It is sent inverted ("longest sequence of zeros: 23")."""
    o = _pn23_period()
    return 1 - o[(start + np.arange(length)) % len(o)]


#: Generator polynomials of TS 38.212 §5.1, highest power first, without the leading term.
CRC_POLYNOMIALS = {
    "24A": (24, (23, 18, 17, 14, 11, 10, 7, 6, 5, 4, 3, 1, 0)),
    "24B": (24, (23, 6, 5, 1, 0)),
    "24C": (24, (23, 21, 20, 17, 15, 13, 12, 8, 4, 2, 1, 0)),
    "16": (16, (12, 5, 0)),
    "11": (11, (10, 9, 5, 0)),
    "6": (6, (5, 0)),
}


def crc(bits: np.ndarray, kind: str) -> np.ndarray:
    """Parity bits p_0 … p_{L-1} of a bit sequence, first bit first (TS 38.212 §5.1)."""
    length, powers = CRC_POLYNOMIALS[kind]
    polynomial = sum(1 << p for p in powers)
    top, mask = 1 << (length - 1), (1 << length) - 1
    register = 0
    for bit in bits:
        feedback = bool(register & top) ^ bool(bit)
        register = (register << 1) & mask
        if feedback:
            register ^= polynomial
    return np.array([(register >> (length - 1 - i)) & 1 for i in range(length)], dtype=np.uint8)


def modulate(bits: np.ndarray, qm: int) -> np.ndarray:
    """Complex symbols from bits, Q_m at a time (TS 38.211 §5.1.1 and §5.1.3 to §5.1.7). Q_m = 1 is π/2-BPSK.

    The clauses write each axis out in full; every one of them is the same nesting,
    I = (1-2b_0)[2^{n-1} - (1-2b_2)[2^{n-2} - (1-2b_4)[… 1]]], with n bits per axis.
    """
    b = 1.0 - 2.0 * np.asarray(bits, dtype=float).reshape(-1, qm)
    if qm == 1:
        return np.where(np.arange(len(b)) % 2, 1j, 1) * b[:, 0] * (1 + 1j) / np.sqrt(2)
    scale = {2: 2, 4: 10, 6: 42, 8: 170, 10: 682}[qm]
    axes = []
    for offset in (0, 1):
        level = b[:, qm - 2 + offset].copy()
        for i in range(qm // 2 - 2, -1, -1):
            level = b[:, 2 * i + offset] * (2 ** (qm // 2 - 1 - i) - level)
        axes.append(level)
    return (axes[0] + 1j * axes[1]) / np.sqrt(scale)


def bits_of(data: bytes) -> np.ndarray:
    """Bytes as bits, most significant first."""
    return np.unpackbits(np.frombuffer(data, dtype=np.uint8))


def db_to_amplitude(ratio_db: float) -> float:
    return 10.0 ** (ratio_db / 20.0)
