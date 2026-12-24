"""The shared channels: a transport block to coded bits (TS 38.212 §7.2 and §6.2, with §5.2.2, §5.3.2, §5.4.2, §5.5).

UL-SCH is coded as DL-SCH is, but for the circular buffer, which is only limited when RRC says so (§6.2.5).
"""

from __future__ import annotations

import numpy as np

from .ldpc_tables import BASE_GRAPHS, LIFTING_SIZES, Row
from .sequences import crc

#: The <NULL> of §5.2.2: a filler bit, encoded as 0 and never sent.
NULL = 2

#: Largest code block K_cb, information columns of H_BG (K = 22 Z_c or 10 Z_c), and N / Z_c, by base graph.
MAX_CODE_BLOCK = {1: 8448, 2: 3840}
INFORMATION_COLUMNS = {1: 22, 2: 10}
CODED_COLUMNS = {1: 66, 2: 50}

#: Table 5.4.2.1-2: k_0 = ⌊a·N_cb / (66 Z_c)⌋·Z_c, or 50 for base graph 2. This is a, by base graph and rv_id.
RV_START = {1: (0, 17, 33, 56), 2: (0, 13, 25, 43)}


def transport_block_crc_length(a: int) -> int:
    """L of §7.2.1, for a transport block of A bits."""
    return 24 if a > 3824 else 16


def attach_transport_block_crc(bits: np.ndarray) -> np.ndarray:
    """b = a followed by its parity bits (§7.2.1)."""
    kind = "24A" if transport_block_crc_length(len(bits)) == 24 else "16"
    return np.concatenate([bits, crc(bits, kind)])


def select_base_graph(a: int, code_rate: float) -> int:
    """The base graph, from the payload size and the code rate the MCS names (§7.2.2)."""
    if a <= 292 or (a <= 3824 and code_rate <= 0.67) or code_rate <= 0.25:
        return 2
    return 1


def code_block_layout(b: int, bg: int) -> tuple[int, int, int]:
    """C, K' and Z_c for B bits (§5.2.2)."""
    k_cb = MAX_CODE_BLOCK[bg]
    if b <= k_cb:
        c, b_prime = 1, b
    else:
        c = -(-b // (k_cb - 24))
        b_prime = b + c * 24
    if b_prime % c:
        raise ValueError(f"{b} bits do not divide into {c} equal code blocks: not a size of TS 38.214 §5.1.3.2.")
    k_prime = b_prime // c
    if bg == 1:
        k_b = 22
    elif b > 640:
        k_b = 10
    elif b > 560:
        k_b = 9
    elif b > 192:
        k_b = 8
    else:
        k_b = 6
    return c, k_prime, min(z for sizes in LIFTING_SIZES for z in sizes if k_b * z >= k_prime)


def coded_information_bits(a: int, code_rate: float) -> int:
    """Σ K_r: the bits that enter the encoder for a transport block of A bits, CRCs and filler included."""
    bg = select_base_graph(a, code_rate)
    c, _, z_c = code_block_layout(a + transport_block_crc_length(a), bg)
    return c * INFORMATION_COLUMNS[bg] * z_c


def segment(b: np.ndarray, bg: int) -> tuple[np.ndarray, int]:
    """Code blocks c_rk as [r][k], with their CRC and filler bits, and Z_c (§5.2.2)."""
    c, k_prime, z_c = code_block_layout(len(b), bg)
    blocks = np.full((c, INFORMATION_COLUMNS[bg] * z_c), NULL, dtype=np.uint8)
    if c == 1:
        blocks[0, :k_prime] = b
        return blocks, z_c
    for r, part in enumerate(b.reshape(c, k_prime - 24)):
        blocks[r, :k_prime] = np.concatenate([part, crc(part, "24B")])
    return blocks, z_c


def set_index(z_c: int) -> int:
    """i_LS: the row of Table 5.3.2-1 that contains Z_c."""
    return next(i for i, sizes in enumerate(LIFTING_SIZES) if z_c in sizes)


def _row_sum(row: Row, i_ls: int, columns: range, word: np.ndarray) -> np.ndarray:
    """Σ_j I(P_ij)·word_j over the given columns of one row of H, for every code block.

    I(P) is the identity shifted right P times, so its row m has the 1 in column (m + P) mod Z_c.
    """
    z_c = word.shape[2]
    total = np.zeros((word.shape[0], z_c), dtype=np.uint8)
    for j, v in row:
        if j in columns:
            total ^= np.roll(word[:, j], -(v[i_ls] % z_c), axis=1)
    return total


def encode(blocks: np.ndarray, bg: int, z_c: int) -> np.ndarray:
    """Coded bits d_rk as [r][k], filler bits still NULL (§5.3.2)."""
    rows, i_ls, k_b = BASE_GRAPHS[bg], set_index(z_c), INFORMATION_COLUMNS[bg]
    nof_blocks = len(blocks)

    # Step 3: w such that H·[c w] = 0. word[r][j] is the j-th group of Z_c bits of [c w].
    word = np.zeros((nof_blocks, k_b + len(rows), z_c), dtype=np.uint8)
    word[:, :k_b] = np.where(blocks == NULL, 0, blocks).reshape(nof_blocks, k_b, z_c)

    # Rows 0 to 3 share four parity groups. Added up, groups 1 to 3 cancel, each being in two rows with
    # shift 0, and so do two of the three shifts of group 0. What is left is I(shift)·w_0.
    shifts = [v[i_ls] % z_c for row in rows[:4] for j, v in row if j == k_b]
    (shift,) = [s for s in set(shifts) if shifts.count(s) % 2]
    total = np.bitwise_xor.reduce([_row_sum(row, i_ls, range(k_b), word) for row in rows[:4]])
    word[:, k_b] = np.roll(total, shift, axis=1)
    # Rows 0, 1 and 2 then give groups 1, 2 and 3 in turn, and every row from 4 on the group it ends with.
    for i, row in enumerate(rows):
        if i != 3:
            unknown = k_b + i + 1 if i < 3 else k_b + i
            word[:, unknown] = _row_sum(row, i_ls, range(unknown), word)

    # Steps 2 and 4: d is [c w] without its first 2 Z_c bits.
    d = word.reshape(nof_blocks, -1)
    d[:, : k_b * z_c][blocks == NULL] = NULL
    return d[:, 2 * z_c :]


def rate_matched_lengths(g: int, c: int, n_l: int, q_m: int) -> list[int]:
    """E_r of every code block, for G coded bits on N_L layers (§5.4.2.1, without CBGTI)."""
    if g % (n_l * q_m):
        raise ValueError(f"{g} coded bits do not fill {n_l} layers of {q_m}-bit symbols.")
    symbols = g // (n_l * q_m)
    if symbols < c:
        raise ValueError(f"{g} coded bits leave some of the {c} code blocks without any.")
    return [n_l * q_m * (symbols // c if r <= c - symbols % c - 1 else -(-symbols // c)) for r in range(c)]


def circular_buffer(n: int, c: int, tbs_lbrm: int | None) -> int:
    """N_cb (§5.4.2.1): all of the coded bits, or no more than the limit with R_LBRM = 2/3 (§7.2.5)."""
    return n if tbs_lbrm is None else min(n, 3 * tbs_lbrm // (2 * c))


def select_bits(d: np.ndarray, e: int, n_cb: int, k_0: int) -> np.ndarray:
    """e_k: E bits read around the circular buffer from k_0, stepping over NULL (§5.4.2.1)."""
    once_around = np.roll(d[:n_cb], -k_0)
    sent = once_around[once_around != NULL]
    if len(sent) == 0:
        raise ValueError(f"A circular buffer of {n_cb} bits holds nothing to send: TBS_LBRM is too small.")
    return sent[np.arange(e) % len(sent)]


def start_in_next_slot(d: np.ndarray, h: int, n_cb: int, k_0: int) -> int:
    """k_0 of the slot after one that sent H bits from k_0, for a transport block over several slots (§6.2.5)."""
    sent = skipped = 0
    while sent < h:
        null = d[(k_0 + sent + skipped) % n_cb] == NULL
        sent, skipped = sent + (not null), skipped + bool(null)
    return (k_0 + h + skipped) % n_cb


def redundancy_version_start(bg: int, rv: int, n_cb: int, z_c: int) -> int:
    """k_0 of Table 5.4.2.1-2."""
    return RV_START[bg][rv] * n_cb // (CODED_COLUMNS[bg] * z_c) * z_c


def interleave_bits(e: np.ndarray, q_m: int) -> np.ndarray:
    """f_{i + j·Q_m} = e_{i·E/Q_m + j} (§5.4.2.2)."""
    return e.reshape(q_m, -1).T.reshape(-1)


def encode_transport_block(
    a: np.ndarray, *, code_rate: float, q_m: int, n_l: int, rv: int, g: int, tbs_lbrm: int | None,
    slots_before: int = 0, h: int = 0,
) -> np.ndarray:
    """The G coded bits of a transport block (§7.2, §6.2).

    One that is spread over several slots has ``slots_before`` of them before this one, with H coded bits each.
    """
    bg = select_base_graph(len(a), code_rate)
    blocks, z_c = segment(attach_transport_block_crc(a), bg)
    d = encode(blocks, bg, z_c)
    c, n = d.shape
    n_cb = circular_buffer(n, c, tbs_lbrm)
    k_0 = redundancy_version_start(bg, rv, n_cb, z_c)
    if slots_before and c != 1:
        raise ValueError(f"A transport block over several slots has one code block, not {c} (§6.2.3).")
    for _ in range(slots_before):
        k_0 = start_in_next_slot(d[0], h, n_cb, k_0)
    return np.concatenate(
        [interleave_bits(select_bits(d[r], e_r, n_cb, k_0), q_m)
         for r, e_r in enumerate(rate_matched_lengths(g, c, n_l, q_m))]
    )
