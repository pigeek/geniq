"""The reference's control side against expectations worked out by hand from the clauses.

``test_reference.py`` compares it with ocudu on the fixtures. This file is about what they
cannot confirm: branches no fixture reaches, and ones ocudu itself gets wrong or lacks.
"""

from __future__ import annotations

from fractions import Fraction
from typing import Any

import numpy as np
import pytest

from geniq_reference import SlotContext, UnsupportedPdu
from geniq_reference import coreset0_tables, mib, pdcch, polar, polar_tables, ssb
from geniq_reference.sequences import crc, gold, modulate, qpsk_sequence

RNG = np.random.default_rng(38212)


def random_bits(length: int) -> np.ndarray:
    return RNG.integers(0, 2, length, dtype=np.uint8)


# --- Polar coding: tables ------------------------------------------------------------------------


def test_polar_tables_are_permutations_with_the_entries_of_the_text() -> None:
    q, pi, p = polar_tables.POLAR_SEQUENCE, polar_tables.INPUT_INTERLEAVER, polar_tables.SUB_BLOCK_INTERLEAVER
    assert sorted(q) == list(range(1024)) and sorted(pi) == list(range(164)) and sorted(p) == list(range(32))
    # Read off the tables by eye: the first row, both sides of the page break, the last row.
    for i, value in {0: 0, 7: 3, 86: 56, 87: 27, 127: 274, 128: 518, 384: 214, 512: 364, 767: 868, 768: 819,
                     895: 945, 896: 966, 982: 998, 983: 766, 1016: 991, 1023: 1023}.items():
        assert q[i] == value
    for m, value in {0: 0, 4: 9, 27: 66, 28: 67, 65: 140, 66: 1, 107: 6, 111: 30, 139: 18, 163: 163}.items():
        assert pi[m] == value
    assert p[:4] == (0, 1, 2, 4) and p[8:12] == (8, 16, 9, 17) and p[27:29] == (28, 27)


def test_the_polar_sequence_respects_domination() -> None:
    """Turning a 0 of the index into a 1 always makes a polar bit channel more reliable.

    A property of the code, not of the table: a digit lost or moved in extraction would break it.
    """
    place = {q: i for i, q in enumerate(polar_tables.POLAR_SEQUENCE)}
    assert all(place[j] < place[j | 1 << b] for j in range(1024) for b in range(10) if not j >> b & 1)


# --- Polar coding: §5.3.1 ------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("k", "e", "n_max", "n"),
    [
        # PBCH: ⌈log2 864⌉ = 10 and 864 > 9/8 · 512, so n1 = 10; n2 = ⌈log2 448⌉ = 9.
        (56, 864, 9, 512),
        # ⌈log2 108⌉ = 7 and 108 > 9/8 · 64, so n1 = 7.
        (64, 108, 9, 128),
        # 72 = 9/8 · 64 exactly, and 40/72 < 9/16: one size down.
        (40, 72, 9, 64),
        # 41/72 > 9/16: the rate is too high for that.
        (41, 72, 9, 128),
        # 40.5/72 would be exactly 9/16; 81/144 is, and "less than" is meant.
        (81, 144, 9, 256),
        # One bit more than 9/8 · 64.
        (40, 73, 9, 128),
        # E a power of two: 9/8 · 2^(n1 - 1) is below it.
        (64, 128, 9, 128),
        # n2 = ⌈log2 (8 · 18)⌉ = 8 is the smallest.
        (18, 8192, 10, 256),
        # n_max.
        (500, 8192, 10, 1024),
        (164, 1728, 9, 512),
        # n_min = 5.
        (2, 20, 10, 32),
    ],
)
def test_code_size(k: int, e: int, n_max: int, n: int) -> None:
    assert polar.code_size(k, e, n_max) == n


def test_input_interleaver() -> None:
    assert polar.input_interleaver(5, 0) == [0, 1, 2, 3, 4]
    # K = 5 keeps the entries of the table from 159 up, which come last and in order.
    assert polar.input_interleaver(5, 1) == [0, 1, 2, 3, 4]
    # K = 24 keeps those from 140 up: 140 at m = 65, 141 at 106, 142 at 127, 143 at 137, then
    # 144, 145, 146 at 141, 143, 145 with 38 … 41 between them, and 147 on.
    assert polar.input_interleaver(24, 1) == list(range(24))
    # K = 30, from 134 up. In the table's order: 134, 138, 139, 140, 135, 141, 136, 142, 137, 143, 144, …
    assert polar.input_interleaver(30, 1)[:11] == [0, 4, 5, 6, 1, 7, 2, 8, 3, 9, 10]
    assert polar.input_interleaver(164, 1) == list(polar_tables.INPUT_INTERLEAVER)
    with pytest.raises(ValueError, match="164"):
        polar.input_interleaver(165, 1)


def test_transform_is_the_kronecker_power() -> None:
    g2 = np.array([[1, 0], [1, 1]])
    g = np.array([[1]])
    for _ in range(5):
        g = np.kron(g, g2)
    u = random_bits(32)
    assert polar.transform(u).tolist() == (u @ g % 2).tolist()
    # The last row is all ones, row 1 has ones in columns 0 and 1.
    assert polar.transform(np.eye(32, dtype=np.uint8)[31]).tolist() == [1] * 32
    assert polar.transform(np.eye(32, dtype=np.uint8)[1]).tolist() == [1, 1] + [0] * 30


@pytest.mark.parametrize("n", [32, 512, 1024])
def test_transform_is_its_own_inverse(n: int) -> None:
    u = random_bits(n)
    assert polar.transform(polar.transform(u)).tolist() == u.tolist()


# --- Polar coding: §5.4.1 ------------------------------------------------------------------------


def test_sub_block_interleaver() -> None:
    """N = 64: 32 blocks of two bits, in the order of P(i)."""
    j = polar.sub_block_interleaver(64)
    assert j[:10] == [0, 1, 2, 3, 4, 5, 8, 9, 6, 7]  # blocks 0, 1, 2, 4, 3
    assert j[-2:] == [62, 63] and sorted(j) == list(range(64))
    assert polar.sub_block_interleaver(32) == list(polar_tables.SUB_BLOCK_INTERLEAVER)


def test_frozen_bits_of_each_rate_matching_mode() -> None:
    # Repetition freezes nothing by itself.
    assert polar.frozen_by_rate_matching(12, 32, 32) == set()
    # 12/28 <= 7/16, so punctured. J(0 … 3) = 0, 1, 2, 4. And 28 >= 24: ⌈24 - 14⌉ = 10 more from the bottom.
    assert polar.frozen_by_rate_matching(12, 28, 32) == set(range(10))
    # 8/20. J(0 … 11) = 0, 1, 2, 4, 3, 5, 6, 7, 8, 16, 9, 17. And 20 < 24: ⌈18 - 5⌉ = 13.
    assert polar.frozen_by_rate_matching(8, 20, 32) == set(range(13)) | {16, 17}
    # An odd E rounds up: ⌈24 - 27/2⌉ = 11, ⌈18 - 21/4⌉ = 13.
    assert polar.frozen_by_rate_matching(4, 27, 32) == set(range(11))
    assert polar.frozen_by_rate_matching(4, 21, 32) == set(range(13)) | {16}
    # 12/24 > 7/16, so shortened. J(24 … 31) = 24, 25, 26, 28, 27, 29, 30, 31.
    assert polar.frozen_by_rate_matching(12, 24, 32) == set(range(24, 32))
    # Exactly 7/16 is still puncturing.
    assert polar.rate_matching_mode(7, 16, 32) == "puncturing"
    assert polar.rate_matching_mode(49, 112, 128) == "puncturing"
    assert polar.rate_matching_mode(50, 112, 128) == "shortening"


def test_information_set() -> None:
    """The polar sequence below 32, from the table: 0 1 2 4 8 16 3 5 9 6 17 10 18 12 20 24 7 11 19 13
    14 21 26 25 22 28 15 23 27 29 30 31."""
    assert polar.information_set(6, 0, 32, 32) == [15, 23, 27, 29, 30, 31]
    # Shortened by eight: the most reliable left are the end of the same list without 24 … 31.
    assert polar.information_set(12, 0, 24, 32) == [18, 12, 20, 7, 11, 19, 13, 14, 21, 22, 15, 23]
    with pytest.raises(ValueError, match="do not fit"):
        polar.information_set(30, 3, 32, 32)


def test_coded_bit_interleaver() -> None:
    """E = 7 needs T = 4. Written by rows, read by columns, the last three places empty:

    0 1 2 3
    4 5 6
    - -
    -
    """
    assert polar.coded_bit_interleaver(7, 1) == [0, 4, 1, 5, 2, 6, 3]
    assert polar.coded_bit_interleaver(7, 0) == list(range(7))
    # E = 6 fills T = 3 exactly.
    assert polar.coded_bit_interleaver(6, 1) == [0, 3, 5, 1, 4, 2]


def test_which_coded_bits_are_sent() -> None:
    """Bits of a N = 32 code after rate matching, as indices of d."""
    c = random_bits(12)
    j = polar_tables.SUB_BLOCK_INTERLEAVER

    def coded(e: int) -> np.ndarray:
        q_i = polar.information_set(12, 0, e, 32)
        return polar.transform(polar.place_bits(c, q_i, set(), 32))

    # Repetition: E = 36 = 9/8 · 32 and 12/36 < 9/16, so N stays 32 and y_0 … y_3 = d_0, d_1, d_2, d_4 come twice.
    d = coded(36)
    assert polar.encode(c, 36, n_max=9, i_il=0).tolist() == [d[x] for x in (*j, 0, 1, 2, 4)]
    # Puncturing: the first four of y are left out.
    d = coded(28)
    assert polar.encode(c, 28, n_max=9, i_il=0).tolist() == [d[x] for x in j[4:]]
    # Shortening: the last eight are, and a receiver knows them to be zero.
    d = coded(24)
    assert polar.encode(c, 24, n_max=9, i_il=0).tolist() == [d[x] for x in j[:24]]
    assert not any(d[x] for x in j[24:])


# --- Polar coding: parity check bits and segmentation, for uplink control information -------------


def test_where_parity_check_bits_go() -> None:
    """Nine most reliable of 32, least first: 25 22 28 15 23 27 29 30 31.

    n_PC^wm = 0: the three least reliable. n_PC^wm = 1: the two least reliable, and one of the six
    most reliable. Of those 15, 23, 27, 29 and 30 have four ones and so the lowest row weight, 16;
    30 is the most reliable of them.
    """
    q_i = polar.information_set(6, 3, 32, 32)
    assert q_i == [25, 22, 28, 15, 23, 27, 29, 30, 31]
    assert polar.parity_check_set(q_i, 3, 0) == {25, 22, 28}
    assert polar.parity_check_set(q_i, 3, 1) == {25, 22, 30}
    assert polar.parity_check_set(q_i, 0, 0) == set()


def test_what_parity_check_bits_say() -> None:
    """The register has five places and turns once per bit, so a parity bit is the sum of the
    information bits a multiple of five below it."""
    c = np.array([1, 0, 1, 1, 0, 1], dtype=np.uint8)
    q_i = polar.information_set(6, 3, 32, 32)
    # Parity at 22, 25, 30. Information in 15, 23, 27, 28, 29, 31 = 1 0 1 1 0 1.
    u = polar.place_bits(c, q_i, polar.parity_check_set(q_i, 3, 1), 32)
    # 22: nothing at 17 or 12. 25: 15. 30: 15 (25 and 20 carry no information).
    assert [int(u[i]) for i in (22, 25, 30)] == [0, 1, 1]
    assert [int(u[i]) for i in (15, 23, 27, 28, 29, 31)] == c.tolist()
    # Parity at 22, 25, 28. Information in 15, 23, 27, 29, 30, 31 = 1 0 1 1 0 1.
    u = polar.place_bits(c, q_i, polar.parity_check_set(q_i, 3, 0), 32)
    # 28: 23.
    assert [int(u[i]) for i in (22, 25, 28)] == [0, 1, 0]
    assert np.count_nonzero(u) == np.count_nonzero(c) + 1


@pytest.mark.parametrize(("a", "e", "wm"), [(12, 40, 0), (12, 300, 1), (19, 54, 0), (19, 288, 1)])
def test_uplink_chain_can_be_undone(a: int, e: int, wm: int) -> None:
    """UCI of 12 to 19 bits: CRC6, three parity bits, the coded bit interleaver (TS 38.212 §6.3.1).

    Shortened and repeated codes, which the transform alone can undo."""
    block, = polar.segment(random_bits(a), 0, "6")
    k = len(block)
    assert k == a + 6 and wm == int(e - k + 3 > 192)
    f = polar.encode(block, e, n_max=10, i_il=0, n_pc=3, n_pc_wm=wm, i_bil=1)
    selected = np.zeros(e, dtype=np.uint8)
    selected[polar.coded_bit_interleaver(e, 1)] = f

    n = polar.code_size(k, e, 10)
    assert polar.rate_matching_mode(k, e, n) == ("shortening" if e < 64 else "repetition")
    y = np.zeros(n, dtype=np.uint8)  # what shortening left out is zero
    y[:e] = selected[:n]
    assert all(selected[i] == y[i % n] for i in range(e))
    d = np.zeros(n, dtype=np.uint8)
    d[polar.sub_block_interleaver(n)] = y
    q_i = polar.information_set(k, 3, e, n)
    q_pc = polar.parity_check_set(q_i, 3, wm)
    u = polar.transform(d)
    assert [int(u[i]) for i in sorted(set(q_i) - q_pc)] == block.tolist()
    assert not any(u[i] for i in range(n) if i not in q_i)
    for i in q_pc:
        assert u[i] == sum(int(u[m]) for m in range(i % 5, i, 5) if m in q_i and m not in q_pc) % 2


def test_segmentation() -> None:
    a = np.array([1, 0, 1, 1, 1], dtype=np.uint8)
    whole, = polar.segment(a, 0, "11")
    assert whole.tolist() == [1, 0, 1, 1, 1, *crc(a, "11")]
    # Two blocks of ⌈5/2⌉ = 3, the odd place filled by a zero in front. Each has its own CRC.
    first, second = polar.segment(a, 1, "11")
    assert first.tolist() == [0, 1, 0, *crc(np.array([0, 1, 0]), "11")]
    assert second.tolist() == [1, 1, 1, *crc(np.array([1, 1, 1]), "11")]


# --- PDCCH: the DCI ------------------------------------------------------------------------------


def remainder(bits: list[int], powers: tuple[int, ...]) -> int:
    """Of the bits as a polynomial, by long division in integers."""
    g = sum(1 << p for p in powers)
    value = int("".join(map(str, bits)), 2)
    while value.bit_length() >= g.bit_length():
        value ^= g << (value.bit_length() - g.bit_length())
    return value


def test_dci_crc() -> None:
    """24 ones, payload and parity are divisible by g_CRC24C (TS 38.212 §5.1, §7.3.2)."""
    powers = (24, 23, 21, 20, 17, 15, 13, 12, 8, 4, 2, 1, 0)
    a = random_bits(39)
    c = pdcch.attach_crc(a, 0)
    assert len(c) == 63 and remainder([1] * 24 + c.tolist(), powers) == 0
    # The RNTI goes over the last 16 bits, its most significant bit first.
    masked = pdcch.attach_crc(a, 0x8003)
    assert np.nonzero(masked ^ c)[0].tolist() == [47, 61, 62]


@pytest.mark.parametrize(("a", "level"), [(84, 1), (140, 2), (140, 8), (140, 16)])
def test_pdcch_coding_can_be_undone(a: int, level: int) -> None:
    """At the ends of the range: a DCI may have 140 bits (TS 38.212 §7.3.1.5.3), and K = E = 108 is allowed (§5.3.1).

    ocudu cannot confirm either. It garbles more than 128 bits and crashes on 84 bits at level 1."""
    payload, rnti = random_bits(a), 0x1234
    b = pdcch.coded_bits(payload, rnti, level)
    k, e = a + 24, 108 * level
    n = polar.code_size(k, e, 9)
    assert len(b) == e and polar.rate_matching_mode(k, e, n) != "puncturing"
    y = np.zeros(n, dtype=np.uint8)
    y[: min(e, n)] = b[:n]
    d = np.zeros(n, dtype=np.uint8)
    d[polar.sub_block_interleaver(n)] = y
    u = polar.transform(d)
    q_i = set(polar.information_set(k, 0, e, n))
    assert not any(u[i] for i in range(n) if i not in q_i)
    c = np.zeros(k, dtype=np.uint8)
    c[polar.input_interleaver(k, 1)] = u[sorted(q_i)]
    assert c.tolist() == pdcch.attach_crc(payload, rnti).tolist()


def test_a_dci_too_large_for_its_level() -> None:
    with pytest.raises(ValueError, match="do not fit"):
        pdcch.coded_bits(random_bits(85), 1, 1)


def test_pdcch_scrambling() -> None:
    """c_init = n_RNTI · 2^16 + n_ID, kept to 31 bits (TS 38.211 §7.3.2.3)."""
    zeros = np.zeros(20, dtype=np.uint8)
    assert np.array_equal(pdcch.pdcch_symbols(zeros, 5, 3), modulate(gold(3 * 65536 + 5, 20), 2))
    assert np.array_equal(pdcch.pdcch_symbols(zeros, 1, 0x8001), modulate(gold(0x10001, 20), 2))


# --- PDCCH: the CORESET --------------------------------------------------------------------------


def coreset(**changes: Any) -> dict[str, Any]:
    pdu = {
        "pduType": "PDCCH", "BWPStart": 0, "BWPSize": 48, "SubcarrierSpacing": 30, "CyclicPrefix": "normal",
        "StartSymbolIndex": 0, "DurationSymbols": 1, "FreqDomainResource": "11" + "0" * 43,
        "CceRegMappingType": "interleaved", "RegBundleSize": 6, "InterleaverSize": 2, "ShiftIndex": 0,
        "CoreSetType": "other", "precoderGranularity": "sameAsREG-bundle", "dmrsScramblingId": 0,
        "dci": [dci()],
    }
    return pdu | changes


def dci(**changes: Any) -> dict[str, Any]:
    return {
        "RNTI": 1, "ScramblingId": 0, "ScramblingRNTI": 0, "CceIndex": 0, "AggregationLevel": 1,
        "powerControlOffsetSSDb": 0, "PayloadSizeBits": 12, "Payload": "101100111000",
    } | changes


def context(*, mu: int = 1, nof_rb: int = 60, first_crb: int = 0, ports: int = 1, slot: int = 0, sfn: int = 0,
            cell_id: int = 0, **cell: Any) -> SlotContext:
    config = {"SubcarrierSpacing": 15 * 2**mu, "CyclicPrefix": "normal", "dmrsTypeAPosition": 2,
              "carrierCentreFrequencyMHz": 3500.0, "mu": mu, "ssbConfig": {"Lmax": 8, "ssbCase": "C"}} | cell
    return SlotContext(cell=config, sfn=sfn, slot=slot, mu=mu, nof_symbols=14, first_crb=first_crb, nof_rb=nof_rb,
                       cell_id=cell_id, grid=np.zeros((ports, 14, 12 * nof_rb), dtype=complex))


def test_where_a_coreset_starts() -> None:
    """The first group is the first multiple of 6 on the common grid (TS 38.213 §10.1)."""
    pdu = coreset(BWPStart=2, FreqDomainResource="101" + "0" * 42)
    assert pdcch.coreset_blocks(pdu, 7) == [*range(12, 18), *range(24, 30)]
    assert pdcch.coreset_blocks(pdu, 4)[0] == 6
    # CORESET#0 starts where the bandwidth part does, which is where the MIB puts it.
    pdu = coreset(BWPStart=2, BWPSize=24, CoreSetType="coreset0", FreqDomainResource="1111" + "0" * 41)
    assert pdcch.coreset_blocks(pdu, 7) == [*range(9, 33)]
    with pytest.raises(ValueError, match="past the bandwidth part"):
        pdcch.coreset_blocks(coreset(BWPSize=11), 0)
    with pytest.raises(ValueError, match="24 blocks wide"):
        pdcch.coreset_blocks(pdu | {"FreqDomainResource": "111" + "0" * 42}, 7)


def regs(first_cce: int, level: int = 1, nof_rb: int = 12, **changes: Any) -> list[tuple[int, int]]:
    return pdcch.pdcch_regs(
        dci(CceIndex=first_cce, AggregationLevel=level), coreset(**changes), list(range(nof_rb)), 0
    )


def test_cce_to_reg_without_interleaving() -> None:
    """REGs count up in time first: with two symbols CCE 1 is REGs 6 to 11, blocks 3 to 5 of both."""
    plain = {"CceRegMappingType": "nonInterleaved", "RegBundleSize": 2, "InterleaverSize": 3, "ShiftIndex": 9}
    assert regs(1, DurationSymbols=1, **plain) == [(0, b) for b in range(6, 12)]
    assert regs(1, DurationSymbols=2, **plain) == [(0, 3), (0, 4), (0, 5), (1, 3), (1, 4), (1, 5)]
    assert regs(1, DurationSymbols=3, **plain) == [(0, 2), (0, 3), (1, 2), (1, 3), (2, 2), (2, 3)]
    assert regs(0, DurationSymbols=1, StartSymbolIndex=5, **plain)[0] == (5, 0)


def test_cce_to_reg_interleaved_over_one_symbol() -> None:
    """12 REGs, L = 2, R = 3, n_shift = 1: six bundles, C = 2.

    x = 0 … 5 is (r, c) = (0,0) (1,0) (2,0) (0,1) (1,1) (2,1), so f = 2r + c + 1 mod 6 = 1 3 5 2 4 0.
    """
    changes = {"DurationSymbols": 1, "RegBundleSize": 2, "InterleaverSize": 3, "ShiftIndex": 1}
    assert [pdcch.bundle_interleaver(x, 2, 3, 1, 12) for x in range(6)] == [1, 3, 5, 2, 4, 0]
    assert regs(0, **changes) == [(0, b) for b in (2, 3, 6, 7, 10, 11)]
    assert regs(1, **changes) == [(0, b) for b in (0, 1, 4, 5, 8, 9)]


def test_cce_to_reg_interleaved_over_two_symbols() -> None:
    """24 REGs in 12 blocks."""
    # L = 6, R = 2, n_shift = 1: four bundles, C = 2, f = 2r + c + 1 mod 4 = 1 3 2 0.
    # CCE 0 is bundle 1: REGs 6 to 11, blocks 3 to 5. CCE 1 is bundle 3: blocks 9 to 11.
    changes = {"DurationSymbols": 2, "RegBundleSize": 6, "InterleaverSize": 2, "ShiftIndex": 1}
    assert regs(0, **changes) == [(l, b) for l in (0, 1) for b in (3, 4, 5)]
    assert regs(1, **changes) == [(l, b) for l in (0, 1) for b in (9, 10, 11)]
    # Together their blocks are taken in ascending order, not CCE by CCE.
    assert regs(0, 2, **changes)[:6] == [(0, b) for b in (3, 4, 5, 9, 10, 11)]
    # L = 2, R = 2: twelve bundles, C = 6, f = 6r + c. CCE 0 is bundles 0, 6, 1, each one block of both symbols.
    changes = {"DurationSymbols": 2, "RegBundleSize": 2, "InterleaverSize": 2, "ShiftIndex": 0}
    assert regs(0, **changes) == [(l, b) for l in (0, 1) for b in (0, 1, 6)]


def test_cce_to_reg_interleaved_over_three_symbols() -> None:
    """18 REGs in 6 blocks, L = 3, R = 3, n_shift = 2: six bundles, C = 2, f = 2r + c + 2 mod 6 = 2 4 0 3 5 1.

    CCE 0 is bundles 2 and 4, CCE 1 is 0 and 3, CCE 2 is 5 and 1; a bundle is one block of three symbols.
    """
    changes = {"DurationSymbols": 3, "RegBundleSize": 3, "InterleaverSize": 3, "ShiftIndex": 2}
    for cce, blocks in enumerate([(2, 4), (0, 3), (1, 5)]):
        assert regs(cce, nof_rb=6, **changes) == [(l, b) for l in (0, 1, 2) for b in blocks]


@pytest.mark.parametrize("nof_symbols", [1, 2, 3])
@pytest.mark.parametrize("r_size", [2, 3, 6])
def test_interleaving_uses_every_reg_once(nof_symbols: int, r_size: int) -> None:
    for l in {2 if nof_symbols == 1 else nof_symbols, 6}:
        nof_regs = 72 * nof_symbols
        used = [n for j in range(nof_regs // 6) for n in pdcch.regs_of_cce(j, l, r_size, 100, nof_regs)]
        assert sorted(used) == list(range(nof_regs))


@pytest.mark.parametrize(
    ("changes", "match"),
    [
        ({"dci": [dci(CceIndex=1, AggregationLevel=2)]}, "CCEs 1 to 2 do not fit"),
        ({"dci": [dci(AggregationLevel=3)]}, "no aggregation level 3"),
        ({"dci": [dci(PayloadSizeBits=13)]}, "PayloadSizeBits"),
        ({"dci": [dci(), dci()]}, "both use"),
        # 12 REGs in bundles of 6 over 3 rows: C = 2/3.
        ({"InterleaverSize": 3}, "not an integer"),
        ({"RegBundleSize": 3}, "bundles of 3"),
        ({"DurationSymbols": 2, "RegBundleSize": 3}, "bundles of 3"),
        ({"InterleaverSize": 4}, "2, 3 or 6"),
        ({"DurationSymbols": 3}, "dmrs-TypeA-Position"),
        ({"StartSymbolIndex": 14}, "does not fit the slot"),
        ({"CoreSetType": "coreset0", "BWPSize": 12, "ShiftIndex": 5}, "n_shift = 0"),
    ],
)
def test_a_coreset_that_contradicts_itself(changes: dict[str, Any], match: str) -> None:
    with pytest.raises(ValueError, match=match):
        pdcch.map_pdcch(context(), coreset(**changes))


def test_a_pdcch_of_another_numerology() -> None:
    with pytest.raises(UnsupportedPdu, match="grid of its own"):
        pdcch.map_pdcch(context(mu=0), coreset())


# --- PDCCH: resource elements --------------------------------------------------------------------


def test_pdcch_data_fills_frequency_first() -> None:
    """Six blocks of three subcarriers of DM-RS each leave 54 symbols, by k (TS 38.211 §7.3.2.5)."""
    ctx = context()
    pdcch.map_pdcch(ctx, coreset(CceRegMappingType="nonInterleaved", DurationSymbols=2))
    payload = np.array([int(bit) for bit in dci()["Payload"]], dtype=np.uint8)
    expected = pdcch.pdcch_symbols(pdcch.coded_bits(payload, 1, 1), 0, 0)
    data = [k for k in range(36) if k % 4 != 1]
    assert np.allclose(ctx.grid[0, 0, data], expected[:27]) and np.allclose(ctx.grid[0, 1, data], expected[27:])
    assert np.count_nonzero(ctx.grid) == 2 * 36


@pytest.mark.parametrize("kind", ["other", "coreset0"])
def test_dmrs_counts_from_its_reference_point(kind: str) -> None:
    """TS 38.211 §7.4.1.3. Slot 3, symbol 1, N_ID = 7: c_init = 2^17 (14·3 + 1 + 1)(15) + 14 = 86507534.

    The carrier starts at CRB 30 and the CORESET at its block 6, CRB 36. From common block 0 the
    DM-RS starts at r(3 · 36); from CORESET#0's own first block at r(0).
    """
    assert 2**17 * 44 * 15 + 14 == 86507534
    r = qpsk_sequence(86507534, 3 * 48)
    pdu = coreset(CoreSetType=kind, BWPStart=6, BWPSize=12, DurationSymbols=1, StartSymbolIndex=1, dmrsScramblingId=7,
                  dci=[dci(AggregationLevel=2)])
    ctx = context(first_crb=30, slot=3)
    pdcch.map_pdcch(ctx, pdu)
    start = 0 if kind == "coreset0" else 108
    assert np.allclose(ctx.grid[0, 1, 72 : 72 + 144][1::4], r[start : start + 36])


def test_c_init_of_the_dmrs_is_cut_to_31_bits() -> None:
    """Slot 159, symbol 13, N_ID = 65535: 2^17 · 2240 · (2^17 - 1) + 131070. The part with 2^34 goes,
    leaving 2^31 - 2^17 · 2240 + 131070 = 2147483648 - 293601280 + 131070 = 1854013438."""
    assert np.array_equal(pdcch.dmrs_sequence(13, 159, 14, 65535, 8), qpsk_sequence(1854013438, 8))


def test_power_applies_to_data_and_dmrs_and_only_port_0() -> None:
    ctx = context(ports=2)
    pdcch.map_pdcch(ctx, coreset(dci=[dci(AggregationLevel=2, powerControlOffsetSSDb=6)]))
    assert np.allclose(np.abs(ctx.grid[0, 0, :144]), 10 ** (6 / 20))
    assert not ctx.grid[1].any()


def test_wideband_precoding_sends_dmrs_in_whole_runs_of_blocks() -> None:
    """precoderGranularity "allContiguousRBs": DM-RS in all REGs of the contiguous blocks where the
    PDCCH is (TS 38.211 §7.4.1.3.2). Blocks 0 to 11 and 18 to 23, a PDCCH in blocks 0 to 2 of two symbols."""
    pdu = coreset(DurationSymbols=2, CceRegMappingType="nonInterleaved", FreqDomainResource="1101" + "0" * 41,
                  dci=[dci(powerControlOffsetSSDb=3)])
    narrow, wide = context(), context()
    pdcch.map_pdcch(narrow, pdu)
    pdcch.map_pdcch(wide, pdu | {"precoderGranularity": "allContiguousRBs"})
    comb = np.zeros(60 * 12, dtype=bool)
    comb[1:144:4] = True
    for symbol in (0, 1):
        assert np.array_equal(wide.grid[0, symbol, :36], narrow.grid[0, symbol, :36])
        assert np.array_equal(wide.grid[0, symbol, 36:] != 0, comb[36:])
        c_init = (2**17 * (symbol + 1)) % 2**31
        assert np.allclose(wide.grid[0, symbol, comb], 10 ** (3 / 20) * qpsk_sequence(c_init, 36))


# --- PSS and SSS ---------------------------------------------------------------------------------


def test_pss() -> None:
    """x = 0 1 1 0 1 1 1, then x(7) = x(4) + x(0) = 1, x(8) = x(5) + x(1) = 0, x(9) = 0, x(10) = x(7) + x(3) = 1."""
    assert ssb.pss(0)[:11].tolist() == [1, -1, -1, 1, -1, -1, -1, -1, 1, 1, -1]
    assert np.array_equal(ssb.pss(1), np.roll(ssb.pss(0), -43))
    assert np.array_equal(ssb.pss(5), np.roll(ssb.pss(0), -86))
    # Shifts of one m-sequence: 127 against itself, -1 against any other.
    d = np.array([ssb.pss(i) for i in range(3)])
    assert (d @ d.T).tolist() == [[127, -1, -1], [-1, 127, -1], [-1, -1, 127]]


def test_sss() -> None:
    """Cell 0 has m_0 = m_1 = 0. x_0 has ones at 0, 7, 10, 13, 14 of the first 15, x_1 at 0, 7, 13, 14."""
    assert ssb.sss(0)[:15].tolist() == [1] * 10 + [-1] + [1] * 4
    # Cell 1007: N_ID1 = 335 and N_ID2 = 2, so m_0 = 15 · 2 + 10 = 40 and m_1 = 335 - 224 = 111.
    n = np.arange(127)
    x0, x1 = ssb.m_sequence(4, (1, 0, 0, 0, 0, 0, 0)), ssb.m_sequence(1, (1, 0, 0, 0, 0, 0, 0))
    assert np.array_equal(ssb.sss(1007), (1 - 2 * x0[(n + 40) % 127]) * (1 - 2 * x1[(n + 111) % 127]))
    # Gold sequences of length 127 correlate to -1, -17 or 15, and no two cells share one.
    d = np.array([ssb.sss(cell_id) for cell_id in range(1008)])
    correlation = d @ d.T
    assert (np.diag(correlation) == 127).all()
    assert set(correlation[~np.eye(1008, dtype=bool)].tolist()) == {-1, -17, 15}


# --- PBCH ----------------------------------------------------------------------------------------

#: SFN 693 = 1010110101: its six most significant bits, 101011, are in the MIB.
SFN = 0b1010110101


def test_mib_bits() -> None:
    """TS 38.331 §6.2.2, field by field."""
    bits = mib.mib_bits(SFN, 30, 0b10110, 3, 0xA5, 3500)
    assert "".join(map(str, bits)) == "0" "101011" "1" "0110" "1" "1010" "0101" "1" "0" "0"
    assert mib.mib_bits(0, 15, 0, 2, 0, 3500).tolist() == [0] * 21 + [1, 0, 0]
    spacings = [(15, 3500), (30, 3500), (60, 28000), (120, 28000)]
    assert [int(mib.mib_bits(0, scs, 0, 2, 0, mhz)[7]) for scs, mhz in spacings] == [0, 1, 0, 1]
    # FR2-2 always has scs30or120 (TS 38.213 §4.1).
    assert [int(mib.mib_bits(0, scs, 0, 2, 0, 60000)[7]) for scs in (120, 480, 960)] == [1, 1, 1]


@pytest.mark.parametrize(
    ("l_max", "block_index", "k_ssb", "last_three"),
    [
        # FR1: the most significant of the five bits of k_SSB, and two reserved bits.
        (4, 3, 0b10110, [1, 0, 0]),
        (8, 7, 0b00110, [0, 0, 0]),
        # FR2: the 6th, 5th and 4th bits of the block index, 53 = 110101.
        (64, 53, 0b0110, [1, 1, 0]),
        (64, 8, 0b0110, [0, 0, 1]),
    ],
)
@pytest.mark.parametrize("half_frame", [0, 1])
def test_pbch_payload(l_max: int, block_index: int, k_ssb: int, last_three: list[int], half_frame: int) -> None:
    """TS 38.212 §7.1.1: where G(j) sends each bit.

    SFN, most significant first: 16 23 18 17 8 30 10 6 24 7. Half frame: 0. The last three: 5 3 2.
    The rest of the MIB in order: choice 1, spacing 4, k_SSB 9 11 12 13, dmrs 14, SIB1 15 19 20 21 22
    25 26 27, barred 28, reselection 29, spare 31.
    """
    timing = ssb.timing_bits(SFN, half_frame, block_index, l_max, k_ssb)
    assert timing == [0, 1, 0, 1, half_frame, *last_three]
    a = ssb.pbch_payload(mib.mib_bits(SFN, 30, k_ssb, 3, 0b10010110, 3500), timing)
    expected = np.zeros(32, dtype=int)
    expected[[16, 23, 18, 17, 8, 30, 10, 6, 24, 7]] = [1, 0, 1, 0, 1, 1, 0, 1, 0, 1]
    expected[0] = half_frame
    expected[[5, 3, 2]] = last_three
    expected[[1, 4]] = [0, 1]
    expected[[9, 11, 12, 13]] = [0, 1, 1, 0]
    expected[14] = 1
    expected[[15, 19, 20, 21, 22, 25, 26, 27]] = [1, 0, 0, 1, 0, 1, 1, 0]
    expected[[28, 29, 31]] = [1, 0, 0]
    assert a.tolist() == expected.tolist()


@pytest.mark.parametrize(
    ("l_max", "in_clear"),
    # Half frame at 0, 3rd and 2nd LSB of the SFN at G(7) = 6 and G(8) = 24; with 64 blocks also 5, 3, 2.
    [(4, {0, 6, 24}), (8, {0, 6, 24}), (64, {0, 6, 24, 5, 3, 2})],
)
@pytest.mark.parametrize(("sfn", "v"), [(0, 0), (1, 0), (2, 1), (4, 2), (7, 3), (8, 0), (1022, 3)])
def test_first_scrambling(l_max: int, in_clear: set[int], sfn: int, v: int) -> None:
    """TS 38.212 §7.1.2: M = 29 or 26 bits of the sequence, from vM, v being the 3rd and 2nd LSB of the SFN."""
    scrambled = ssb.scramble_payload(np.zeros(32, dtype=np.uint8), 321, sfn, l_max)
    m = 32 - len(in_clear)
    assert not any(scrambled[i] for i in in_clear)
    changed = [int(scrambled[i]) for i in range(32) if i not in in_clear]
    assert changed == gold(321, 4 * 29)[v * m : (v + 1) * m].tolist()


@pytest.mark.parametrize(
    ("l_max", "block_index", "v"), [(4, 3, 3), (8, 3, 3), (8, 7, 7), (64, 7, 7), (64, 8, 0), (64, 61, 5)]
)
def test_second_scrambling(l_max: int, block_index: int, v: int) -> None:
    """TS 38.211 §7.3.3.1: 864 bits from 864 v, v being two or three bits of the block index."""
    zeros = np.zeros(864, dtype=np.uint8)
    expected = modulate(gold(500, 8 * 864)[864 * v : 864 * (v + 1)], 2)
    assert np.array_equal(ssb.pbch_symbols(zeros, 500, block_index, l_max), expected)


@pytest.mark.parametrize(
    ("l_max", "half_frame", "block_index", "i_ssb"),
    # The half frame counts with four blocks only.
    [(4, 0, 2, 2), (4, 1, 2, 6), (8, 1, 2, 2), (8, 0, 7, 7), (64, 1, 42, 2)],
)
def test_pbch_dmrs(l_max: int, half_frame: int, block_index: int, i_ssb: int) -> None:
    """TS 38.211 §7.4.1.4.1. Cell 321: ⌊321/4⌋ + 1 = 81 and 321 mod 4 = 1, so for i_SSB = 6
    c_init = 2048 · 7 · 81 + 64 · 7 + 1 = 1161665."""
    c_init = 2048 * (i_ssb + 1) * 81 + 64 * (i_ssb + 1) + 1
    if i_ssb == 6:
        assert c_init == 1161665
    assert np.array_equal(ssb.pbch_dmrs(321, half_frame, block_index, l_max), qpsk_sequence(c_init, 144))


def block(cell_id: int = 2, **changes: Any) -> np.ndarray:
    settings = {"sfn": SFN, "half_frame": 0, "block_index": 0, "l_max": 8, "k_ssb": 0} | changes
    return ssb.ssb_block(cell_id, mib.mib_bits(SFN, 30, 0, 2, 0, 3500), **settings)


def test_the_block() -> None:
    """TS 38.211 Table 7.4.3.1-1, for cell 2, so ν = 2."""
    b = block(beta_pss=2.0)
    assert np.array_equal(b[0, 56:183], 2 * ssb.pss(2)) and np.array_equal(b[2, 56:183], ssb.sss(2))
    zeros = [(0, k) for k in (*range(56), *range(183, 240))] + [(2, k) for k in (*range(48, 56), *range(183, 192))]
    assert not any(b[l, k] for l, k in zeros)
    assert np.count_nonzero(b) == 4 * 240 - len(zeros)
    # 60 DM-RS in symbols 1 and 3, 12 on either side of the SSS in symbol 2: 144.
    r = ssb.pbch_dmrs(2, 0, 0, 8)
    assert np.array_equal(b[1, 2::4], r[:60]) and np.array_equal(b[3, 2::4], r[84:])
    assert np.array_equal(b[2, [*range(2, 48, 4), *range(194, 240, 4)]], r[60:84])
    # PBCH takes what is left by k, then l: 180 + 72 + 180 = 432.
    mib_and_timing = ssb.pbch_payload(mib.mib_bits(SFN, 30, 0, 2, 0, 3500), ssb.timing_bits(SFN, 0, 0, 8, 0))
    d = ssb.pbch_symbols(ssb.pbch_bits(ssb.scramble_payload(mib_and_timing, 2, SFN, 8)), 2, 0, 8)
    data = [k for k in range(240) if k % 4 != 2]
    assert len(d) == 432 and np.array_equal(b[1, data], d[:180]) and np.array_equal(b[3, data], d[252:])
    assert np.array_equal(b[2, [k for k in data if k < 48 or k >= 192]], d[180:252])


@pytest.mark.parametrize("l_max", [4, 8, 10, 20, 64])
def test_no_two_blocks_of_a_burst_are_alike(l_max: int) -> None:
    seen = {block(l_max=l_max, block_index=i, half_frame=h).tobytes() for i in range(l_max) for h in (0, 1)}
    assert len(seen) == 2 * l_max


def test_there_is_no_block_past_l_max() -> None:
    with pytest.raises(ValueError, match="no SS/PBCH block 8"):
        block(block_index=8)
    with pytest.raises(ValueError, match="candidate blocks, not 16"):
        block(l_max=16)


# --- The block on a carrier ----------------------------------------------------------------------


def ssb_pdu(**changes: Any) -> dict[str, Any]:
    return {
        "pduType": "SSB", "PhysCellId": 2, "BetaPssDb": 0, "SsbBlockIndex": 0, "SsbSubcarrierOffset": 0,
        "ssbOffsetPointA": 20, "StartSymbolIndex": 2, "NrOfSymbols": 4, "ssbSubcarrierSpacing": 30, "rbStart": 10,
        "rbSize": 20,
    } | changes


def map_ssb(ctx: SlotContext, pdu: dict[str, Any], slot: dict[str, int] | None = None) -> None:
    document = {"fapi": {"cellConfig": ctx.cell, "slots": []}, "waveform": {}}
    ssb.map_ssb(ctx, document, slot or {"SFN": ctx.sfn, "Slot": ctx.slot}, pdu)


def test_where_a_block_starts() -> None:
    """k_SSB is in units of 15 kHz in FR1, the common spacing in FR2-1, its own in FR2-2 (TS 38.211 §7.4.3.1)."""
    def above_point_a(k_ssb: int, spacing: int, scs: int, mhz: float, blocks: int = 0) -> int:
        cell = {"SubcarrierSpacing": scs, "carrierCentreFrequencyMHz": mhz}
        return ssb.lowest_frequency(cell, ssb_pdu(ssbSubcarrierSpacing=spacing, SsbSubcarrierOffset=k_ssb, ssbOffsetPointA=blocks))

    assert above_point_a(5, 15, 15, 3500) == 5 * 15
    assert above_point_a(7, 30, 30, 3500) == above_point_a(7, 30, 15, 3500) == 7 * 15
    assert above_point_a(23, 15, 30, 3500) == 23 * 15
    assert above_point_a(7, 120, 120, 28000) == 7 * 120
    assert above_point_a(7, 240, 60, 28000) == 7 * 60
    assert above_point_a(7, 480, 480, 60000) == above_point_a(7, 480, 120, 60000) == 7 * 480
    # offsetToPointA has blocks of 15 kHz in FR1 and 60 kHz in FR2.
    assert above_point_a(0, 30, 15, 3500, 9) == 9 * 180 and above_point_a(0, 240, 120, 28000, 6) == 6 * 720
    # In shared spectrum, the common blocks have the SS/PBCH block's own spacing.
    shared = {"SubcarrierSpacing": 30, "carrierCentreFrequencyMHz": 5500, "ssbConfig": {"ssbPositionQcl": 4}}
    at = {"ssbSubcarrierSpacing": 15, "ssbOffsetPointA": 9}
    assert ssb.lowest_frequency(shared, ssb_pdu(**at, SsbSubcarrierOffset=10)) == 9 * 180 + 10 * 15
    for k_ssb, why in ((7, "is odd"), (12, "out of the resource block")):
        with pytest.raises(ValueError, match=why):
            ssb.lowest_frequency(shared, ssb_pdu(**at, SsbSubcarrierOffset=k_ssb))
    # The block must start in the resource block named: 24 · 15 kHz is a whole one of 30 kHz.
    for k_ssb, spacing, scs, mhz in ((12, 30, 15, 3500), (24, 15, 30, 3500), (12, 15, 60, 3500), (12, 120, 120, 28000), (12, 480, 120, 60000)):
        with pytest.raises(ValueError, match="out of the resource block"):
            above_point_a(k_ssb, spacing, scs, mhz)
    # And that has to be one of the common spacing, which is the block's own above 52.6 GHz and 15 for 60 kHz in FR1.
    assert above_point_a(0, 15, 60, 3500, 3) == 540
    for spacing, scs, mhz, blocks in ((15, 30, 3500, 3), (120, 120, 28000, 3), (480, 120, 60000, 6)):
        with pytest.raises(ValueError, match="is not where a resource block"):
            above_point_a(0, spacing, scs, mhz, blocks)


@pytest.mark.parametrize(
    ("mu", "case", "l_max", "k_ssb", "offset", "point_a"),
    [
        # CRB 13 + 10 = 23, which is 23 blocks of 15 kHz, or 46 for a 30 kHz carrier.
        (0, "A", 4, 7, 7, 23),
        (1, "C", 8, 14, 7, 46),
        # In FR2 blocks are 60 kHz: two to each 120 kHz block.
        (3, "D", 64, 7, 7, 46),
        # Eight to each 480 kHz block, sixteen to each 960 kHz block.
        (5, "F", 64, 7, 7, 184),
        (6, "G", 64, 11, 11, 368),
    ],
)
def test_the_block_on_every_port(mu: int, case: str, l_max: int, k_ssb: int, offset: int, point_a: int) -> None:
    first = 4 if case == "D" else 2
    mhz = {0: 2140, 1: 3500, 3: 28000}.get(mu, 60000)
    ctx = context(mu=mu, first_crb=13, ports=2, sfn=SFN, slot=5 * 2**mu, ssbConfig={"Lmax": l_max, "ssbCase": case},
                  carrierCentreFrequencyMHz=mhz)
    pdu = ssb_pdu(ssbSubcarrierSpacing=15 * 2**mu, SsbSubcarrierOffset=k_ssb, ssbOffsetPointA=point_a,
                  StartSymbolIndex=first, BetaPssDb=3, rbSize=21)
    map_ssb(ctx, pdu)
    expected = ssb.ssb_block(2, mib.mib_bits(SFN, 15 * 2**mu, k_ssb, 2, 0, mhz), sfn=SFN, half_frame=1,
                             block_index=0, l_max=l_max, k_ssb=k_ssb, beta_pss=10 ** (3 / 20))
    start = 120 + offset
    for port in (0, 1):
        assert np.allclose(ctx.grid[port, first : first + 4, start : start + 240], expected)
    assert np.count_nonzero(ctx.grid) == 2 * np.count_nonzero(expected)
    # Zeros included, the 21 blocks it touches are not to be used by anything else.
    with pytest.raises(ValueError, match="both use"):
        ctx.put(0, first, 23, 0, 1, "PDSCH")
    with pytest.raises(ValueError, match="is not for 60 kHz"):
        map_ssb(ctx, pdu | {"ssbSubcarrierSpacing": 60, "SsbSubcarrierOffset": 0})
    with pytest.raises(ValueError, match="the document says otherwise"):
        map_ssb(ctx, pdu | {"rbSize": 20})


@pytest.mark.parametrize(
    ("changes", "slot", "match"),
    [
        ({"ssbOffsetPointA": 10}, 0, "the document says otherwise"),
        ({"ssbOffsetPointA": 21}, 0, "offsetToPointA"),
        ({"StartSymbolIndex": 8}, 0, "does not start at symbol 8"),
        ({"SsbBlockIndex": 2}, 0, "does not start at symbol 2"),
        ({}, 1, "does not start at symbol 16"),
    ],
)
def test_a_block_that_contradicts_itself(changes: dict[str, Any], slot: int, match: str) -> None:
    with pytest.raises(ValueError, match=match):
        map_ssb(context(slot=slot), ssb_pdu(**changes))


@pytest.mark.parametrize(
    ("mu", "extended", "case", "blocks", "k_ssb", "point_a", "crbs", "touched"),
    [
        # 30 kHz on 15: symbols 4 and 8 are two of the carrier's each. 480 + 3 subcarriers are 41 blocks.
        (0, False, "B", 2, 3, 20, range(20, 61), {0: {2, 3, 4, 5}}),
        # 15 kHz on 30: symbols 2 to 5 are 4 to 11, and 8 to 11 are 16 to 23.
        (1, False, "A", 2, 5, 40, range(20, 31), {0: {*range(4, 12)}, 1: {*range(2, 10)}}),
        # On 60 kHz they are 8 to 23 and 32 to 47, across the borders of slots.
        (2, False, "A", 2, 0, 41, range(10, 16), {0: {*range(8, 14)}, 1: {*range(10)}, 2: {*range(4, 14)}, 3: {*range(6)}}),
        # Symbols 8 to 15 of 240 kHz. An extended one of 60 kHz has 640 units, and eight blocks are 80.
        (2, True, "E", 2, 0, 20, range(20, 100), {0: {1, 2, 3}, 1: set()}),
    ],
)
def test_what_a_block_on_other_subcarriers_leaves_empty(
    mu: int, extended: bool, case: str, blocks: int, k_ssb: int, point_a: int, crbs: range, touched: dict[int, set[int]]
) -> None:
    """Every element of the resource blocks it overlaps, on every symbol it overlaps (TS 38.211 §7.4.3.1)."""
    spacing, scs = ssb.CASE_SPACING[case], 15 * 2**mu
    l_max, mhz = (64, 28000) if case == "E" else (4, 2600)
    first = [Fraction(s * scs, spacing) for s in ssb.candidate_first_symbols(case, l_max)[:blocks]]
    pdus = [(int(s // 14), ssb_pdu(
        ssbSubcarrierSpacing=spacing, SsbSubcarrierOffset=k_ssb, ssbOffsetPointA=point_a, SsbBlockIndex=i,
        StartSymbolIndex=float(s % 14), rbStart=crbs.start, rbSize=len(crbs),
    )) for i, s in enumerate(first)]
    for slot, symbols in touched.items():
        ctx = context(mu=mu, slot=slot, nof_rb=110, ssbConfig={"Lmax": l_max, "ssbCase": case}, carrierCentreFrequencyMHz=mhz)
        ctx.nof_symbols = 12 if extended else 14
        for start, pdu in pdus:
            map_ssb(ctx, pdu, {"SFN": 0, "Slot": start})
        assert ctx._owner.keys() == {(0, l, k) for l in symbols for k in range(12 * crbs.start, 12 * crbs.stop)}
        assert not ctx.grid.any()


def test_the_samples_of_a_block() -> None:
    """Each symbol's elements are what a transform over its useful part finds, wherever its subcarriers are."""
    cell = {"mu": 0, "SubcarrierSpacing": 15, "carrierCentreFrequencyMHz": 2600, "carrierBandwidthRb": 50, "offsetToCarrier": 7,
            "dmrsTypeAPosition": 2, "ssbConfig": {"Lmax": 4, "ssbCase": "B"}}
    pdu = ssb_pdu(ssbSubcarrierSpacing=30, SsbSubcarrierOffset=3, ssbOffsetPointA=9, SsbBlockIndex=2, StartSymbolIndex=8.0)
    document, slot = {"fapi": {"cellConfig": cell, "slots": []}, "waveform": {}}, {"SFN": SFN, "Slot": 0}
    times = np.arange(30720)
    samples = ssb.signal(document, slot, pdu, times, carrier_hz=1e9 + 1234)
    expected = ssb.block_of(document, slot, pdu)
    # Symbol 16 of 30 kHz, which is after both long prefixes.
    starts = [2 * 16 + 1096 * (16 + l) for l in range(4)]
    assert np.flatnonzero(samples)[[0, -1]].tolist() == [starts[0], starts[3] + 1095]
    # CRB 9 with k_SSB is 1665 kHz above Point A, and the carrier's centre is 5760.
    for l, start in enumerate(starts):
        useful = samples[start + 72 : start + 1096] * np.exp(-2j * np.pi * (1665 - 5760) * np.arange(1024) / 30720)
        turn = np.exp(-2j * np.pi * ((1e9 + 1234) * (start + 72) / 30720000 % 1))
        np.testing.assert_allclose(np.fft.fft(useful)[:240] / 1024, turn * expected[l], atol=1e-9)


def test_candidate_positions() -> None:
    """TS 38.213 §4.1."""
    assert ssb.candidate_first_symbols("A", 4) == [2, 8, 16, 22]
    assert ssb.candidate_first_symbols("B", 4) == [4, 8, 16, 20]
    assert ssb.candidate_first_symbols("B", 8) == [4, 8, 16, 20, 32, 36, 44, 48]
    assert ssb.candidate_first_symbols("C", 8) == [2, 8, 16, 22, 30, 36, 44, 50]
    # n skips 4: block 16 is the first of n = 5. The last is n = 18.
    d = ssb.candidate_first_symbols("D", 64)
    assert ssb.candidate_first_symbols("F", 64)[:3] == ssb.candidate_first_symbols("G", 64)[:3] == [2, 9, 16]
    assert ssb.candidate_first_symbols("G", 64)[63] == 14 * 31 + 9
    assert len(d) == 64 and d[16] == 4 + 28 * 5 and d[63] == 20 + 28 * 18
    e = ssb.candidate_first_symbols("E", 64)
    assert len(e) == 64 and e[4] == 32 and e[32] == 8 + 56 * 5 and e[63] == 44 + 56 * 8


# --- pdcch-ConfigSIB1, TS 38.213 §13 -------------------------------------------------------------


@pytest.mark.parametrize(
    ("table", "length", "rows"),
    # (pattern, blocks, symbols, offset) read off each page.
    [
        ("13-1", 15, {0: (1, 24, 2, 0), 5: (1, 24, 3, 4), 7: (1, 48, 1, 16), 14: (1, 96, 3, 38)}),
        ("13-2", 14, {0: (1, 24, 2, 5), 7: (1, 24, 3, 8), 9: (1, 48, 1, 20), 13: (1, 48, 3, 20)}),
        ("13-3", 9, {0: (1, 48, 1, 2), 3: (1, 48, 2, 6), 6: (1, 96, 1, 28), 8: (1, 96, 3, 28)}),
        ("13-4", 16, {0: (1, 24, 2, 0), 6: (1, 24, 3, 1), 11: (1, 48, 1, 14), 15: (1, 48, 2, 16)}),
        ("13-5", 9, {0: (1, 48, 1, 4), 3: (1, 96, 1, 0), 6: (1, 96, 2, 56), 8: (1, 96, 3, 56)}),
        ("13-6", 10, {1: (1, 24, 2, 4), 5: (1, 48, 1, 28), 6: (1, 48, 2, 0), 9: (1, 48, 3, 28)}),
        ("13-7", 12, {1: (1, 48, 1, 8), 7: (1, 96, 2, 28), 8: (2, 48, 1, (-41, -42)), 11: (2, 96, 1, 97)}),
        ("13-8", 8, {1: (1, 24, 2, 4), 2: (1, 48, 1, 14), 4: (3, 24, 2, (-20, -21)), 7: (3, 48, 2, 48)}),
        ("13-9", 4, {0: (1, 96, 1, 0), 1: (1, 96, 1, 16), 3: (1, 96, 2, 16)}),
        ("13-10", 8, {3: (1, 48, 2, 8), 4: (2, 24, 1, (-41, -42)), 5: (2, 24, 1, 25), 7: (2, 48, 1, 49)}),
        ("13-10A", 16, {1: (1, 24, 2, 4), 4: (1, 48, 1, 28), 9: (1, 96, 1, 76), 12: (3, 24, 2, (-20, -21)), 15: (3, 48, 2, 48)}),
    ],
)
def test_coreset_zero_tables(table: str, length: int, rows: dict[int, tuple[Any, ...]]) -> None:
    assert len(coreset0_tables.CORESET_ZERO[table]) == length
    assert {i: coreset0_tables.CORESET_ZERO[table][i] for i in rows} == rows


def test_search_space_zero_tables() -> None:
    """(O, search space sets per slot, M, first symbol for an even and an odd block)."""
    n = coreset0_tables.N_SYMB
    fr1, fr2 = coreset0_tables.SEARCH_SPACE_ZERO["13-11"], coreset0_tables.SEARCH_SPACE_ZERO["13-12"]
    assert (len(fr1), len(fr2)) == (16, 14)
    assert (fr1[0], fr1[3], fr1[6], fr1[9], fr1[15]) == (
        (0, 1, 1, (0, 0)), (2, 2, 0.5, (0, n)), (7, 1, 1, (0, 0)), (5, 1, 2, (0, 0)), (5, 1, 1, (2, 2)))
    assert (fr2[1], fr2[2], fr2[7], fr2[10], fr2[13]) == (
        (0, 2, 0.5, (0, 7)), (2.5, 1, 1, (0, 0)), (2.5, 2, 0.5, (0, n)), (7.5, 2, 0.5, (0, 7)), (5, 1, 2, (0, 0)))
    # Table 13-12A is Table 13-12 with X for 2.5, and 5 + X for 7.5.
    fr2_2 = coreset0_tables.SEARCH_SPACE_ZERO["13-12A"]
    assert [((a + 2.5 * b), *row) for (a, b), *row in fr2_2] == list(fr2)
    # Two search space sets share a slot exactly when M is 1/2.
    assert all((sets == 2) == (m == 0.5) for _, sets, m, _ in fr1 + fr2)
    # Block i = 5: 4k + 1 in Tables 13-13 and 13-15, 8k + 5 in 13-14, the slot before.
    occasions = coreset0_tables.MONITORING_OCCASIONS
    assert [occasions[table][5 % len(occasions[table])] for table in ("13-13", "13-14", "13-15")] == [
        (0, 1), (-1, 13), (0, 8)]
    assert [len(occasions[table]) for table in ("13-13", "13-14", "13-15")] == [4, 8, 4]


@pytest.mark.parametrize(
    ("ssb_scs", "pdcch_scs", "frequency_mhz", "table"),
    [
        (15, 15, 2140, "13-1"), (15, 30, 2140, "13-2"), (30, 15, 3500, "13-3"), (30, 30, 3500, "13-4"),
        (30, 15, 4700, "13-5"), (30, 30, 4700, "13-6"), (120, 60, 28000, "13-7"), (120, 120, 28000, "13-8"),
        (240, 60, 28000, "13-9"), (240, 120, 28000, "13-10"),
        (120, 120, 60000, "13-10A"), (480, 480, 60000, "13-10A"), (960, 960, 60000, "13-10A"),
        # No band with a minimum of 40 MHz has 15 kHz blocks. In FR2-2 both have the same spacing.
        (15, 15, 4700, None), (480, 120, 60000, None), (30, 60, 3500, None),
    ],
)
def test_choice_of_table_for_coreset_zero(ssb_scs: int, pdcch_scs: int, frequency_mhz: float, table: str) -> None:
    assert mib.coreset_zero_table(ssb_scs, pdcch_scs, frequency_mhz) == table


def test_choice_of_table_for_search_space_zero() -> None:
    assert mib.search_space_zero_table(1, 30, 30) == "13-11"
    assert mib.search_space_zero_table(1, 120, 120) == "13-12"
    assert mib.search_space_zero_table(2, 120, 60) == "13-13"
    assert mib.search_space_zero_table(2, 240, 120) == "13-14"
    assert mib.search_space_zero_table(3, 120, 120) == "13-15"
    assert mib.search_space_zero_table(1, 480, 480) == mib.search_space_zero_table(1, 960, 960) == "13-12A"
    assert mib.search_space_zero_table(3, 480, 480) == mib.search_space_zero_table(3, 960, 960) == "13-15A"
    assert mib.search_space_zero_table(3, 30, 30) is None


def sib1(pattern: int, nof_rb: int, nof_symbols: int, offset: int, o: float, m: float, first: int) -> dict[str, Any]:
    """`first` is the first symbol for an odd block."""
    return {
        "enabled": True,
        "coreset0": {"muxPattern": pattern, "nRb": nof_rb, "nSymb": nof_symbols, "rbOffset": offset},
        "searchSpace0": {"O": o, "M": m, "firstSymbol": first, "nSlots": 2 if m == 0.5 else 1},
    }


@pytest.mark.parametrize(
    ("authored", "ssb_scs", "pdcch_scs", "k_ssb", "frequency_mhz", "coreset_zero", "search_space_zero"),
    [
        (sib1(1, 48, 2, 16, 5, 1, 2), 15, 15, 0, 2140, 9, 15),
        (sib1(1, 24, 2, 4, 2, 0.5, 2), 30, 30, 0, 3500, 4, 3),
        # The same CORESET#0 where the minimum bandwidth is 40 MHz.
        (sib1(1, 24, 2, 4, 2, 0.5, 2), 30, 30, 0, 4700, 1, 3),
        # FR2, M = 1/2: rows 1 and 6 of Table 13-12 differ only for odd blocks.
        (sib1(1, 48, 2, 14, 0, 0.5, 7), 120, 120, 0, 28000, 3, 1),
        (sib1(1, 48, 2, 14, 0, 0.5, 2), 120, 120, 0, 28000, 3, 6),
        # FR2-2: 120 kHz still has O = 2.5 ms, 480 kHz 1.25 and 960 kHz 0.625.
        (sib1(1, 48, 2, 14, 7.5, 1, 0), 120, 120, 0, 60000, 6, 9),
        (sib1(1, 24, 2, 0, 1.25, 1, 0), 480, 480, 0, 60000, 0, 2),
        (sib1(1, 96, 1, 76, 5.625, 0.5, 1), 960, 960, 0, 60000, 9, 11),
        (sib1(3, 48, 2, -21, 0, 1, 0), 960, 960, 5, 60000, 14, 0),
        # An offset that depends on k_SSB, and a pattern that leaves search space zero no choice.
        (sib1(3, 24, 2, -20, 0, 1, 0), 120, 120, 0, 28000, 4, 0),
        (sib1(3, 24, 2, -21, 5, 1, 0), 120, 120, 3, 28000, 4, 0),
        (sib1(2, 48, 1, -42, 0, 1, 0), 240, 120, 1, 28000, 6, 0),
    ],
)
def test_pdcch_config_sib1(
    authored: dict[str, Any], ssb_scs: int, pdcch_scs: int, k_ssb: int, frequency_mhz: float, coreset_zero: int,
    search_space_zero: int,
) -> None:
    found = mib.pdcch_config_sib1(authored, ssb_scs, pdcch_scs, k_ssb, frequency_mhz)
    assert found == (16 * coreset_zero + search_space_zero, None)


@pytest.mark.parametrize(
    ("authored", "k_ssb", "why"),
    [
        (None, 0, "no SIB1"),
        (sib1(1, 24, 2, 0, 0, 1, 0) | {"enabled": False}, 0, "no SIB1"),
        (sib1(1, 24, 2, 5, 0, 1, 0), 0, "Table 13-8 has no CORESET#0"),
        (sib1(3, 24, 2, -20, 0, 1, 0), 1, "Table 13-8 has no CORESET#0"),
        (sib1(1, 24, 2, 0, 3, 1, 0), 0, "Table 13-12 has no search space"),
    ],
)
def test_when_no_table_gives_the_sib1_configuration(authored: dict[str, Any] | None, k_ssb: int, why: str) -> None:
    value, reason = mib.pdcch_config_sib1(authored, 120, 120, k_ssb, 28000)
    assert value == 0 and reason is not None and why in reason
