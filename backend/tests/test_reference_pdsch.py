"""The reference's PDSCH, against values worked out from the clauses by hand.

``test_reference.py`` compares the reference with ocudu. This file covers what that cannot confirm: DM-RS
configuration type 2, PT-RS on ports other than 1000, and every place where ocudu and the reference could
share a misreading. Clauses are of TS 38.211 unless they say otherwise.
"""

from __future__ import annotations

import itertools
from typing import Any

import numpy as np
import pytest

from geniq_reference import ldpc, pdsch
from geniq_reference.ldpc_tables import BASE_GRAPHS, LIFTING_SIZES
from geniq_reference.sequences import bits_of, gold, qpsk_sequence
from geniq_reference.slot import SlotContext, filler_payload

ALL_LIFTING_SIZES = sorted(z for sizes in LIFTING_SIZES for z in sizes)


def make_pdu(**changes: Any) -> dict[str, Any]:
    """One layer of QPSK on 10 blocks and symbols 2 to 13, DM-RS type 1 on symbol 2."""
    pdu = dict(
        pduType="PDSCH", pduIndex=0, BWPStart=0, BWPSize=20, RNTI=7, NrOfCodewords=1,
        targetCodeRate=0.3, qamModOrder=2, modulation="QPSK", rvIndex=0, TBSize=640, tbsLbrm=200000, nIdPdsch=5,
        nrOfLayers=1, refPoint=0, dlDmrsSymbPos="00100000000000", dmrsConfigType=1, dlDmrsScramblingId=0,
        dlDmrsScramblingId1=77, SCID=0, lowPaprDmrs=False, numDmrsCdmGrpsNoData=2, dmrsPorts=0b1, numFrontLoadDmrsSymbols=1,
        resourceAlloc=1, rbStart=0, rbSize=10, pdschTransType="nonInterleavedOther", coresetStartPoint=0,
        initialDlBwpSize=20, VRBtoPRBBundleSize=2, StartSymbolIndex=2, NrOfSymbols=12, rateMatchPatterns=[],
        powerControlOffsetSSDb=0,
    )
    return pdu | changes


SECOND_CODEWORD = dict(targetCodeRate=0.3, qamModOrder=4, modulation="16QAM", rvIndex=0, TBSize=1928)


def make_ctx(ports: int = 1, *, first_crb: int = 0, nof_rb: int = 20, slot: int = 0) -> SlotContext:
    return SlotContext(
        cell={}, sfn=0, slot=slot, mu=1, nof_symbols=14, first_crb=first_crb, nof_rb=nof_rb, cell_id=0,
        grid=np.zeros((ports, 14, 12 * nof_rb), dtype=complex),
    )


def payloads_of(pdu: dict[str, Any]) -> list[bytes]:
    codewords = [pdu] + ([pdu["secondCodeword"]] if "secondCodeword" in pdu else [])
    return [filler_payload(codeword["TBSize"], 1, 0, 0, q) for q, codeword in enumerate(codewords)]


def grid_of(pdu: dict[str, Any], **where: int) -> np.ndarray:
    ctx = make_ctx(pdu["nrOfLayers"], **where)
    pdsch.map_pdsch(ctx, pdu, payloads_of(pdu))
    return ctx.grid


# --- LDPC ------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(("bg", "rows", "columns", "elements"), [(1, 46, 68, 316), (2, 42, 52, 197)])
def test_base_graph_tables_have_the_shape_of_the_clause(bg: int, rows: int, columns: int, elements: int) -> None:
    graph, k_b = BASE_GRAPHS[bg], ldpc.INFORMATION_COLUMNS[bg]
    assert (len(graph), sum(map(len, graph))) == (rows, elements)
    assert max(j for row in graph for j, _ in row) == columns - 1
    for i, row in enumerate(graph):
        assert [j for j, _ in row] == sorted({j for j, _ in row})
        for _, shifts in row:
            assert len(shifts) == 8
            assert all(v < max(sizes) for v, sizes in zip(shifts, LIFTING_SIZES))
        parity = [(j - k_b, shifts) for j, shifts in row if j >= k_b]
        if i >= 4:
            # The extension part: row i ends in a single identity, in a column no other row has.
            assert [p for p in parity if p[0] >= 4] == [(i, (0,) * 8)]
    # The core: columns 1 to 3 are a double diagonal of identities, column 0 is in three of the rows.
    core = [(i, j - k_b) for i in range(4) for j, _ in graph[i] if j > k_b]
    assert core == [(0, 1), (1, 1), (1, 2), (2, 2), (2, 3), (3, 3)]
    assert sum(j == k_b for row in graph[:4] for j, _ in row) == 3


def test_base_graph_values_are_unchanged() -> None:
    # Any value would pass the parity checks below, so an edit to the tables has to be caught here. The sums were
    # taken from the numbers in the PDF, not from ldpc_tables.py.
    sums = {
        1: [34730, 49099, 42436, 29665, 31271, 47538, 20577, 34191],
        2: [18025, 14069, 7888, 15505, 11140, 13530, 16802, 17943],
    }
    for bg, graph in BASE_GRAPHS.items():
        assert np.sum([shifts for row in graph for _, shifts in row], axis=0).tolist() == sums[bg]


@pytest.mark.parametrize("bg", [1, 2])
@pytest.mark.parametrize("z_c", ALL_LIFTING_SIZES)
def test_codewords_satisfy_every_parity_check(bg: int, z_c: int) -> None:
    # Row m of I(P) has its one in column (m + P) mod Z_c. The parity part of H is invertible, so a word that
    # satisfies H·[c w] = 0 and contains c is the only right answer.
    rng = np.random.default_rng(z_c)
    k = ldpc.INFORMATION_COLUMNS[bg] * z_c
    c = rng.integers(0, 2, (2, k), dtype=np.uint8)
    c[1, k - z_c // 2 :] = ldpc.NULL
    d = ldpc.encode(c.copy(), bg, z_c)
    assert d.shape == (2, ldpc.CODED_COLUMNS[bg] * z_c)
    assert np.array_equal(d[:, : k - 2 * z_c], c[:, 2 * z_c :])
    assert (d[:, k - 2 * z_c :] < 2).all()

    word = np.concatenate([c[:, : 2 * z_c], d], axis=1) % 2  # NULL counts as 0
    i_ls = next(i for i, sizes in enumerate(LIFTING_SIZES) if z_c in sizes)
    m = np.arange(z_c)
    for row in BASE_GRAPHS[bg]:
        checks = sum(word[:, j * z_c + (m + shifts[i_ls]) % z_c].astype(int) for j, shifts in row)
        assert (checks % 2 == 0).all()


@pytest.mark.parametrize(
    ("a", "rate", "expected"),
    [
        (24, 0.9, (2, 1, 40, 7)),  # B = 24 + 16; K_b = 6, and 6·7 is the first to reach 40
        (184, 0.5, (2, 1, 200, 26)),  # B = 200 > 192, K_b = 8: 8·24 = 192 is short, 8·26 = 208 is not
        (552, 0.5, (2, 1, 568, 64)),  # B = 568 > 560, K_b = 9: 9·60 = 540, 9·64 = 576
        (640, 0.5, (2, 1, 656, 72)),  # B = 656 > 640, K_b = 10: 10·64 = 640, 10·72 = 720
        (3824, 0.6, (2, 1, 3840, 384)),  # CRC16, just inside K_cb = 3840
        (3824, 0.7, (1, 1, 3840, 176)),  # base graph 1: 22·160 = 3520, 22·176 = 3872
        (3848, 0.25, (2, 2, 1960, 208)),  # B = 3872, C = ⌈3872/3816⌉ = 2, K' = (3872 + 48)/2; 10·192 is short
        (8424, 0.6, (1, 1, 8448, 384)),  # B = K_cb exactly: one block and no CRC of its own
        (8456, 0.6, (1, 2, 4264, 208)),  # B = 8480, C = ⌈8480/8424⌉ = 2, K' = 8528/2; 22·192 = 4224 is short
    ],
)
def test_segmentation(a: int, rate: float, expected: tuple[int, int, int, int]) -> None:
    bg = ldpc.select_base_graph(a, rate)
    assert (bg, *ldpc.code_block_layout(a + ldpc.transport_block_crc_length(a), bg)) == expected


def test_base_graph_boundaries() -> None:
    # TS 38.212 §7.2.2: 2 for A <= 292, for A <= 3824 with R <= 0.67, and for R <= 0.25.
    expected = {(288, 0.9): 2, (304, 0.9): 1, (304, 0.67): 2, (3832, 0.67): 1, (3832, 0.25): 2}
    assert {(a, r): ldpc.select_base_graph(a, r) for a, r in expected} == expected


def test_code_blocks_carry_their_own_crc_and_filler() -> None:
    b = ldpc.attach_transport_block_crc(np.ones(8456, dtype=np.uint8))
    blocks, z_c = ldpc.segment(b, 1)
    assert blocks.shape == (2, 22 * 208) and z_c == 208
    assert np.array_equal(blocks[:, :4240].reshape(-1), b)
    assert (blocks[:, 4264:] == ldpc.NULL).all() and (blocks[:, :4264] < 2).all()
    # A block followed by its CRC leaves no remainder when divided by g_CRC24B = D^24 + D^23 + D^6 + D^5 + D + 1.
    g = np.zeros(25, dtype=np.uint8)
    g[[0, 1, 18, 19, 23, 24]] = 1
    for block in blocks:
        rest = block[:4264].copy()
        for i in range(4240):
            if rest[i]:
                rest[i : i + 25] ^= g
        assert not rest.any()


def test_coded_bits_are_shared_between_code_blocks() -> None:
    # TS 38.212 §5.4.2.1 with G = 800, N_L = 2, Q_m = 4, C = 3: 100 symbols per layer, 100 mod 3 = 1, so the
    # first two blocks get ⌊100/3⌋ = 33 of them and the last one 34.
    assert ldpc.rate_matched_lengths(800, 3, 2, 4) == [264, 264, 272]
    with pytest.raises(ValueError):
        ldpc.rate_matched_lengths(16, 3, 2, 4)


def test_limited_buffer_and_redundancy_version_starts() -> None:
    # Base graph 1, Z_c = 384, N = 25344, two code blocks. TBS_LBRM = 26000 gives N_ref = ⌊26000/(2·2/3)⌋ = 19500.
    n_cb = ldpc.circular_buffer(25344, 2, 26000)
    assert n_cb == 19500
    # ⌊17·19500/25344⌋ = 13, ⌊33·19500/25344⌋ = 25, ⌊56·19500/25344⌋ = 43, each times 384.
    assert [ldpc.redundancy_version_start(1, rv, n_cb, 384) for rv in range(4)] == [0, 4992, 9600, 16512]
    assert [ldpc.redundancy_version_start(1, rv, 25344, 384) for rv in range(4)] == [0, 17 * 384, 33 * 384, 56 * 384]
    assert [ldpc.redundancy_version_start(2, rv, 50 * 8, 8) for rv in range(4)] == [0, 13 * 8, 25 * 8, 43 * 8]
    assert ldpc.circular_buffer(25344, 1, 26000) == 25344  # N_ref = 39000 does not limit
    assert ldpc.circular_buffer(25344, 5, 26007) == 7802  # ⌊7802.1⌋, rounded down once and at the end


@pytest.mark.parametrize(("n_cb", "k_0"), [(100, 0), (100, 60), (77, 40), (45, 40), (30, 10)])
def test_bit_selection_is_the_loop_of_the_clause(n_cb: int, k_0: int) -> None:
    rng = np.random.default_rng(3)
    d = rng.integers(0, 2, 100, dtype=np.uint8)
    d[35:50] = ldpc.NULL  # so that some buffers end, or start, among the filler bits
    expected, k, j = [], 0, 0
    while k < 250:
        if d[(k_0 + j) % n_cb] != ldpc.NULL:
            expected.append(d[(k_0 + j) % n_cb])
            k += 1
        j += 1
    assert np.array_equal(ldpc.select_bits(d, 250, n_cb, k_0), expected)


def test_redundancy_versions_are_windows_of_one_circular_buffer() -> None:
    rng = np.random.default_rng(4)
    blocks, z_c = ldpc.segment(rng.integers(0, 2, 1000, dtype=np.uint8), 2)
    (d,) = ldpc.encode(blocks, 2, z_c)
    n_cb = 41 * z_c + 5
    nof_filler = np.count_nonzero(d[:n_cb] == ldpc.NULL)
    assert nof_filler > 0
    around = n_cb - nof_filler
    long_read = ldpc.select_bits(d, 3 * around, n_cb, 0)
    for rv in (1, 2, 3):
        k_0 = ldpc.redundancy_version_start(2, rv, n_cb, z_c)
        skipped = np.count_nonzero(d[:k_0] == ldpc.NULL)
        read = ldpc.select_bits(d, 2 * around, n_cb, k_0)
        assert np.array_equal(read, long_read[k_0 - skipped :][: 2 * around])


def test_bit_interleaver() -> None:
    # TS 38.212 §5.4.2.2 with E = 12, Q_m = 4: rows of three written across, columns of four read down.
    assert ldpc.interleave_bits(np.arange(12), 4).tolist() == [0, 3, 6, 9, 1, 4, 7, 10, 2, 5, 8, 11]


# --- Resource blocks -------------------------------------------------------------------------------------------


def test_type_0_groups_sit_on_the_common_grid() -> None:
    # The part starts at CRB 6 + 4 = 10 and has 25 blocks; P = 4. The first group has 4 - 10 mod 4 = 2 blocks,
    # the last (10 + 25) mod 4 = 3, and there are ⌈(25 + 2)/4⌉ = 7: 0-1, 2-5, 6-9, 10-13, 14-17, 18-21, 22-24.
    pdu = make_pdu(BWPStart=4, BWPSize=25, resourceAlloc=0, rbgSize=4, rbBitmap="1010001", rbSize=9)
    ctx = make_ctx(first_crb=6, nof_rb=40)
    assert pdsch.physical_blocks(ctx, pdu) == [10, 11, 16, 17, 18, 19, 32, 33, 34]
    for wrong in ({"rbBitmap": "101000"}, {"rbSize": 8}, {"pdschTransType": "interleavedOther"}):
        with pytest.raises(ValueError):
            pdsch.physical_blocks(ctx, pdu | wrong)


def test_interleaver_over_a_bandwidth_part() -> None:
    # The part is CRB 3 to 16, L = 4: bundles of 1, 4, 4, 4 and (3 + 14) mod 4 = 1 blocks. C = ⌊5/2⌋ = 2, so
    # f(0) = 0, f(1) = 2, f(2) = 1, f(3) = 3, and bundle 4 stays last.
    pdu = make_pdu(BWPStart=1, BWPSize=14, pdschTransType="interleavedOther", VRBtoPRBBundleSize=4, rbSize=14)
    expected = [0, 5, 6, 7, 8, 1, 2, 3, 4, 9, 10, 11, 12, 13]
    assert pdsch.physical_blocks(make_ctx(first_crb=2), pdu) == [3 + n for n in expected]
    part = pdu | {"rbStart": 3, "rbSize": 4}
    assert pdsch.physical_blocks(make_ctx(first_crb=2), part) == [3 + n for n in (7, 8, 1, 2)]


def test_interleaver_of_a_common_search_space() -> None:
    # The CORESET starts at CRB 4 + 3 = 7 and 9 blocks are mapped: bundles of 1, 2, 2, 2, 2 whatever
    # VRBtoPRBBundleSize says, and f = 0, 2, 1, 3, 4.
    pdu = make_pdu(BWPStart=4, BWPSize=14, coresetStartPoint=3, initialDlBwpSize=9, rbSize=9)
    interleaved = pdu | {"pdschTransType": "interleavedCommon", "VRBtoPRBBundleSize": 4}
    assert pdsch.physical_blocks(make_ctx(), interleaved) == [7 + n for n in (0, 3, 4, 1, 2, 5, 6, 7, 8)]
    plain = pdu | {"pdschTransType": "nonInterleavedCommon", "rbStart": 2, "rbSize": 3}
    assert pdsch.physical_blocks(make_ctx(), plain) == [9, 10, 11]


def test_interleaver_of_coreset_0_ignores_the_common_grid() -> None:
    # CORESET#0 at CRB 5, 24 blocks: 12 bundles of 2 from its own first block. C = 6, so bundle j = 2c + r goes
    # to 6r + c: blocks 2 and 3 (j = 1) to 12 and 13, blocks 4 and 5 (j = 2) to 2 and 3.
    pdu = make_pdu(BWPStart=5, BWPSize=24, initialDlBwpSize=24, pdschTransType="interleavedCoreset0", rbSize=24)
    blocks = pdsch.physical_blocks(make_ctx(nof_rb=30), pdu)
    assert blocks[:8] == [5 + n for n in (0, 1, 12, 13, 2, 3, 14, 15)]
    assert blocks[-2:] == [5 + 22, 5 + 23]
    assert sorted(blocks) == list(range(5, 29))


def test_data_is_mapped_over_virtual_blocks() -> None:
    # §7.3.1.5: the same symbols in the same order, whichever physical blocks the virtual ones are on.
    changes = dict(BWPSize=14, rbStart=1, rbSize=10, VRBtoPRBBundleSize=4)
    plain, interleaved = make_pdu(**changes), make_pdu(**changes, pdschTransType="interleavedOther")
    blocks = pdsch.physical_blocks(make_ctx(), interleaved)
    assert blocks != sorted(blocks)
    in_order = (grid_of(pdu)[0, 3:] for pdu in (plain, interleaved))
    a, b = (grid.reshape(11, 20, 12) for grid in in_order)
    assert np.count_nonzero(a) == 11 * 120
    assert np.array_equal(a[:, 1:11], b[:, blocks])


# --- DM-RS -----------------------------------------------------------------------------------------------------


def test_type_2_positions_and_cover_codes() -> None:
    # Slot 3, l = 2, n_SCID = 1, N_ID^1 = 77: c_init = 2^17·(14·3 + 2 + 1)·(2·77 + 1) + 2·77 + 1 = 914227355.
    # k = 6n + k' + Δ with r(2n + k'): block b holds n = 2b and 2b + 1, so r(4b) to r(4b + 3).
    r = qpsk_sequence(914227355, 4 * 20)
    pdu = make_pdu(
        BWPStart=3, rbStart=1, rbSize=3, BWPSize=10, dmrsConfigType=2, SCID=1, nrOfLayers=4, TBSize=1032,
        numDmrsCdmGrpsNoData=3, dmrsPorts=0b111001,
    )
    grid = grid_of(pdu, first_crb=2, slot=3)
    beta = 10 ** (4.77 / 20) / 2  # four layers share the power
    expected = {  # by layer, ports in ascending order: subcarriers of Δ, w_f
        0: ((0, 1, 6, 7), (1, 1, 1, 1)),  # port 1000
        1: ((2, 3, 8, 9), (1, -1, 1, -1)),  # port 1003
        2: ((4, 5, 10, 11), (1, 1, 1, 1)),  # port 1004
        3: ((4, 5, 10, 11), (1, -1, 1, -1)),  # port 1005
    }
    for layer, (subcarriers, signs) in expected.items():
        for crb in (6, 7, 8):  # 2 + 3 + 1 onwards
            block = np.zeros(12, dtype=complex)
            block[list(subcarriers)] = beta * np.array(signs) * r[4 * crb : 4 * crb + 4]
            np.testing.assert_allclose(grid[layer, 2, 12 * (crb - 2) :][:12], block, atol=1e-12)
        assert np.count_nonzero(grid[layer, 2]) == 12


def test_type_1_positions_from_coreset_0() -> None:
    # k = 4n + 2k' + 1 for port 1003, counted from the first block of CORESET#0 instead of CRB 0.
    pdu = make_pdu(
        BWPStart=6, BWPSize=12, initialDlBwpSize=12, refPoint=1, rbStart=2, rbSize=1, dmrsPorts=0b1000,
        pdschTransType="interleavedCoreset0", TBSize=80,
    )
    # Blocks 2 and 3 are bundle 1, which goes to bundle 3: CORESET#0's blocks 6 and 7, CRB 12.
    grid = grid_of(pdu)
    r = qpsk_sequence(2**17 * 3, 6 * 7)[36:42] * [1, -1, 1, -1, 1, -1]
    np.testing.assert_allclose(grid[0, 2, 144:156][1::2], 10 ** (3 / 20) * r, atol=1e-12)


def test_dmrs_sequence_with_extended_cyclic_prefix() -> None:
    # Twelve symbols per slot: c_init = 2^17·(12·3 + 2 + 1) for slot 3, l = 2 and N_ID = 0.
    ctx = make_ctx(slot=3)
    ctx.nof_symbols = 12
    assert np.array_equal(pdsch.dmrs_sequence(ctx, make_pdu(), 2, 0, 60), qpsk_sequence(2**17 * 39, 60))


def test_each_cdm_group_has_a_low_papr_sequence_of_its_own() -> None:
    # Symbol 2 of slot 0 with N_ID = 7 for n_SCID = 0 and 9 for 1. Group 1 has n_SCID = 1, group 2 adds 2^17.
    pdu = make_pdu(dmrsConfigType=2, dlDmrsScramblingId=7, dlDmrsScramblingId1=9, SCID=0, lowPaprDmrs=True)
    seeds = {0: 2**17 * 3 * 15 + 14, 2: 2**17 * 3 * 19 + 18 + 1, 4: 2**17 * (3 * 15 + 1) + 14}
    for port, seed in seeds.items():
        assert np.array_equal(pdsch.dmrs_sequence(make_ctx(), pdu, 2, port + 1, 60), qpsk_sequence(seed, 60))
        assert np.array_equal(pdsch.dmrs_sequence(make_ctx(), pdu | {"lowPaprDmrs": False}, 2, port, 60), qpsk_sequence(seeds[0], 60))


def test_elements_left_for_data_beside_dmrs() -> None:
    # Type 2: with 1, 2 and 3 CDM groups kept clear, subcarriers {0,1,6,7}, then {2,3,8,9}, then {4,5,10,11} go.
    left = {1: [2, 3, 4, 5, 8, 9, 10, 11], 2: [4, 5, 10, 11], 3: []}
    for groups, data in left.items():
        clear = pdsch.elements_without_data(
            make_ctx(), make_pdu(dmrsConfigType=2, numDmrsCdmGrpsNoData=groups), [4]
        )
        assert np.flatnonzero(~clear[2, 48:60]).tolist() == data
        assert not clear[3].any()
        grid = grid_of(make_pdu(dmrsConfigType=2, numDmrsCdmGrpsNoData=groups))
        assert np.flatnonzero(grid[0, 2, :12]).tolist() == sorted([0, 1, 6, 7] + data)


def test_double_symbol_dmrs() -> None:
    # Each symbol has its own c_init, and w_t(1) = -1 from port 1004 of type 1 and 1006 of type 2.
    first, second = (qpsk_sequence(2**17 * (l + 1), 60) for l in (2, 3))
    double = dict(numFrontLoadDmrsSymbols=2, dlDmrsSymbPos="00110000001100")
    grid = grid_of(make_pdu(**double, dmrsPorts=1 << 5))  # 1005: Δ = 0, w_f = +-, w_t = +-
    signs = np.tile([1, -1], 30)
    np.testing.assert_allclose(grid[0, 2, 0:120:2], 10 ** (3 / 20) * signs * first, atol=1e-12)
    np.testing.assert_allclose(grid[0, 3, 0:120:2], -(10 ** (3 / 20)) * signs * second, atol=1e-12)
    # The second occasion starts again with l' = 0.
    third = qpsk_sequence(2**17 * 11, 60)
    np.testing.assert_allclose(grid[0, 10, 0:120:2], 10 ** (3 / 20) * signs * third, atol=1e-12)

    grid = grid_of(make_pdu(**double, dmrsConfigType=2, numDmrsCdmGrpsNoData=3, dmrsPorts=1 << 8))  # 1008: Δ = 2
    where = (12 * np.arange(10)[:, None] + [2, 3, 8, 9]).reshape(-1)
    np.testing.assert_allclose(grid[0, 2, where], 10 ** (4.77 / 20) * first[:40], atol=1e-12)
    np.testing.assert_allclose(grid[0, 3, where], -(10 ** (4.77 / 20)) * second[:40], atol=1e-12)


@pytest.mark.parametrize(
    ("config_type", "ports"),
    [(1, (0, 1, 4, 5)), (1, (2, 3, 6, 7)), (2, (0, 1, 6, 7)), (2, (2, 3, 8, 9)), (2, (4, 5, 10, 11))],
)
def test_ports_of_one_cdm_group_are_orthogonal(config_type: int, ports: tuple[int, ...]) -> None:
    pdu = make_pdu(
        dmrsConfigType=config_type, numDmrsCdmGrpsNoData=config_type + 1, nrOfLayers=4, TBSize=1032,
        dmrsPorts=sum(1 << p for p in ports), numFrontLoadDmrsSymbols=2, dlDmrsSymbPos="00110000000000",
    )
    dmrs = grid_of(pdu)[:, 2:4]
    used = np.flatnonzero(dmrs[0, 0])
    assert len(used) == (60 if config_type == 1 else 40)
    for a, b in itertools.combinations(dmrs[:, :, used], 2):
        # Over every pair of subcarriers k' = 0, 1 and both symbols.
        correlation = (a * b.conj()).reshape(2, -1, 2).sum(axis=(0, 2))
        np.testing.assert_allclose(correlation, 0, atol=1e-12)


# --- PT-RS -----------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("pdsch_symbols", "dmrs", "l_ptrs", "expected"),
    [
        # 1 comes first; 2 to 5 meets the DM-RS on 2, so counting restarts there: 6, 10. 14 is outside, and the
        # DM-RS on 11 is never looked at.
        (range(1, 14), [(2,), (11,)], 4, [1, 6, 10]),
        # The restart at 7 moves PT-RS off the grid of the first one: 6, then 11.
        (range(0, 14), [(2,), (7,)], 4, [0, 6, 11]),
        (range(0, 14), [(2,), (11,)], 2, [0, 4, 6, 8, 10, 13]),
        # Double-symbol DM-RS restarts from its second symbol: 3 + 2, and 11 + 2.
        (range(0, 14), [(2, 3), (10, 11)], 2, [0, 5, 7, 9, 13]),
        (range(2, 9), [(2,), (7,)], 1, [3, 4, 5, 6, 8]),
        # DM-RS on the first symbol: i = 0 meets it at once.
        (range(5, 12), [(5,)], 4, [9]),
        (range(5, 9), [(5,)], 4, []),
    ],
)
def test_ptrs_symbols(pdsch_symbols: range, dmrs: list[tuple[int, ...]], l_ptrs: int, expected: list[int]) -> None:
    symbols = [(symbol, l_prime) for occasion in dmrs for l_prime, symbol in enumerate(occasion)]
    assert pdsch.ptrs_symbols(pdsch_symbols, symbols, len(dmrs[0]), l_ptrs) == expected


def ptrs(**changes: int) -> dict[str, int]:
    return dict(PTRSTimeDensity=1, PTRSFreqDensity=2, PTRSReOffset=0, PTRSPortIndex=0, PTRSEpreRatioDb=0) | changes


def test_ptrs_blocks_follow_the_rnti() -> None:
    # Type 2, port 1003, offset 01: k_ref^RE = 8. K = 4, n_RNTI = 7. With 10 blocks, 10 mod 4 = 2 and
    # k_ref^RB = 7 mod 2 = 1; with 8 it is 7 mod 4 = 3.
    pdu = make_pdu(
        dmrsConfigType=2, dmrsPorts=0b1000, ptrs=ptrs(PTRSFreqDensity=4, PTRSReOffset=1, PTRSPortIndex=3)
    )
    assert pdsch.ptrs_subcarriers(pdu, 10) == [(1, 8), (5, 8), (9, 8)]
    assert pdsch.ptrs_subcarriers(pdu, 8) == [(3, 8), (7, 8)]


def test_ptrs_lies_on_its_own_dmrs_port() -> None:
    # Every entry of Table 7.4.1.2.2-1 is one of the port's DM-RS subcarriers, and no two offsets are the same.
    for config_type, table in pdsch.PTRS_K_REF_RE.items():
        for p, offsets in enumerate(table):
            delta = pdsch.DMRS_PORTS[config_type][p][1]
            assert set(offsets) <= {k for k, _, _ in pdsch.dmrs_elements(config_type, delta, 0)}
            assert len(set(offsets)) == 4


@pytest.mark.parametrize(
    ("config_type", "port", "offset", "k", "index"),
    [
        (1, 1, 0, 2, 1),  # 4n + 2k' = 2: n = 0, k' = 1
        (1, 2, 2, 7, 3),  # 4n + 2k' + 1 = 7: n = 1, k' = 1
        (1, 3, 3, 11, 5),
        (2, 0, 1, 1, 1),  # 6n + k' = 1
        (2, 3, 1, 8, 2),  # 6n + k' + 2 = 8: n = 1, k' = 0
        (2, 3, 2, 9, 3),
        (2, 5, 3, 4, 0),
        (2, 5, 0, 5, 1),
    ],
)
def test_ptrs_values(config_type: int, port: int, offset: int, k: int, index: int) -> None:
    # r_k = r(2m + k') of the first DM-RS symbol: no w_f, so no change of sign on odd ports, and no DM-RS boost.
    pdu = make_pdu(
        dmrsConfigType=config_type, dmrsPorts=1 << port, numDmrsCdmGrpsNoData=config_type + 1, RNTI=2,
        dlDmrsSymbPos="00100000000100", powerControlOffsetSSDb=-3,
        ptrs=ptrs(PTRSTimeDensity=2, PTRSReOffset=offset, PTRSPortIndex=port),
    )
    grid = grid_of(pdu)
    r = qpsk_sequence(2**17 * 3, 6 * 10)  # l_0 = 2, whichever symbol PT-RS is on
    per_block = 6 if config_type == 1 else 4
    # DM-RS on 2 and 11: symbols 4, 6, 8, 10 and 13. n_RNTI mod 2 = 0: even blocks.
    for symbol, block in itertools.product((4, 6, 8, 10, 13), (0, 2, 4, 6, 8)):
        expected = 10 ** (-3 / 20) * r[per_block * block + index]
        np.testing.assert_allclose(grid[0, symbol, 12 * block + k], expected, atol=1e-12)


def test_ptrs_is_sent_on_one_layer_and_the_others_are_silent() -> None:
    pdu = make_pdu(
        dmrsConfigType=2, dmrsPorts=0b1100, nrOfLayers=2, RNTI=1,
        ptrs=ptrs(PTRSPortIndex=2, PTRSReOffset=1, PTRSEpreRatioDb=3),
    )
    grid = grid_of(pdu)
    # Port 1002, offset 01: subcarrier 3 of blocks 1, 3, … on every symbol but the DM-RS one.
    where = 12 * np.arange(1, 10, 2) + 3
    # 3 dB over one of two layers that share the power, so no more than the PDSCH as a whole.
    np.testing.assert_allclose(np.abs(grid[0, 3:][:, where]), 10 ** (3 / 20) / 2**0.5, atol=1e-12)
    assert not grid[1, 3:][:, where].any()
    assert np.count_nonzero(grid[1, 3:]) == 11 * (120 - 5)


def test_ptrs_counts_physical_blocks_and_avoids_what_is_not_available() -> None:
    pdu = make_pdu(
        BWPSize=16, pdschTransType="interleavedOther", rbStart=2, rbSize=8, RNTI=1,
        ptrs=ptrs(PTRSReOffset=2, PTRSFreqDensity=4),
        rateMatchPatterns=[dict(rbStart=3, rbSize=1, rbStep=1, reMask="111111111111", symbPos="00001000000000")],
    )
    ctx = make_ctx()
    blocks = pdsch.physical_blocks(ctx, pdu)
    assert blocks == [8, 9, 2, 3, 10, 11, 4, 5]  # bundles 1 to 4 of eight go to 4, 1, 5 and 2
    elements = pdsch.ptrs_elements(ctx, pdu, blocks, pdsch.unavailable_elements(ctx, pdu))
    # k_ref^RB = 1: blocks 1 and 5 counted from the lowest frequency are 3 and 9, and from the lowest virtual
    # block they would be 9 and 11. Symbols 3 to 13, without block 3 on symbol 4.
    assert elements == [(l, crb, 6) for l in range(3, 14) for crb in (3, 9) if (l, crb) != (4, 3)]
    assert not grid_of(pdu)[0, 4, 36:48].any()


# --- Codewords and layers --------------------------------------------------------------------------------------


def test_layers_of_two_codewords() -> None:
    # Table 7.3.1.3-1. Symbols of codeword 1 are 100 and up.
    expected = {
        5: [[0, 2], [1, 3], [100, 103], [101, 104], [102, 105]],
        6: [[0, 3], [1, 4], [2, 5], [100, 103], [101, 104], [102, 105]],
        7: [[0, 3], [1, 4], [2, 5], [100, 104], [101, 105], [102, 106], [103, 107]],
        8: [[0, 4], [1, 5], [2, 6], [3, 7], [100, 104], [101, 105], [102, 106], [103, 107]],
    }
    for nof_layers, layers in expected.items():
        first, second = pdsch.LAYERS_PER_CODEWORD[nof_layers]
        x = pdsch.map_layers([np.arange(2 * first), 100 + np.arange(2 * second)], (first, second))
        assert x.tolist() == layers


def test_both_codewords_can_be_read_back() -> None:
    # Five layers, on ports 1000 to 1004 of type 1. At rv 0 the coded bits start with d_0 = c_{2 Z_c}, so the
    # payload from bit 2 Z_c on is there to be read, once modulation, scrambling and interleaving are undone.
    pdu = make_pdu(
        nrOfLayers=5, NrOfCodewords=2, dmrsPorts=0b11111, numFrontLoadDmrsSymbols=2,
        dlDmrsSymbPos="00110000000000", secondCodeword=SECOND_CODEWORD,
    )
    grid = grid_of(pdu)
    data = grid[:, 4:, :120].reshape(5, -1)  # symbols 2 and 3 carry DM-RS only
    for q, (layers, q_m, payload, z_c) in enumerate(
        # B = 656: 10·72 = 720. B = 1944: 10·192 = 1920 is short, 208.
        [((0, 1), 2, payloads_of(pdu)[0], 72), ((2, 3, 4), 4, payloads_of(pdu)[1], 208)]
    ):
        symbols = data[list(layers)].T.reshape(-1)
        axes = np.stack([symbols.real, symbols.imag], axis=1)
        bits = (axes < 0).astype(np.uint8)
        if q_m == 4:  # §5.1.4: the third and fourth bits are the outer points, |axis| = 3/√10
            bits = np.concatenate([bits, (np.abs(axes) > 2 / np.sqrt(10)).astype(np.uint8)], axis=1)
        bits = bits.reshape(-1) ^ gold(7 * 2**15 + q * 2**14 + 5, bits.size)
        e = bits.reshape(-1, q_m).T.reshape(-1)
        sent = bits_of(payload)[2 * z_c :]
        assert np.array_equal(e[: len(sent)], sent)


# --- What a PDU may not say ------------------------------------------------------------------------------------


def test_rate_match_patterns() -> None:
    # Of the 7 blocks from carrier block 2, every third: 2, 5 and 8. Subcarriers 0, 4 and 8, symbols 5 and 6.
    pattern = dict(rbStart=2, rbSize=7, rbStep=3, reMask="100010001000", symbPos="00000110000000")
    pdu = make_pdu(rateMatchPatterns=[pattern])
    grid = grid_of(pdu, first_crb=4)
    used = np.ones((11, 120), dtype=bool)
    for symbol, block, k in itertools.product((5, 6), (2, 5, 8), (0, 4, 8)):
        used[symbol - 3, 12 * block + k] = False
    assert np.array_equal(grid[0, 3:, :120] != 0, used)


@pytest.mark.parametrize(
    "changes",
    [
        dict(nrOfLayers=2),  # one port
        dict(dmrsPorts=1 << 4),  # port 1004 needs two symbols with type 1
        dict(dmrsPorts=1 << 6, dmrsConfigType=2, numDmrsCdmGrpsNoData=3),  # and 1006 with type 2
        dict(dmrsPorts=1 << 2, numDmrsCdmGrpsNoData=1),  # a CDM group that carries data
        dict(numDmrsCdmGrpsNoData=3),  # type 1 has two groups
        dict(numFrontLoadDmrsSymbols=2),  # one symbol marked
        dict(numFrontLoadDmrsSymbols=2, dlDmrsSymbPos="00101000000000"),
        dict(dlDmrsSymbPos="01000000000000"),  # before the PDSCH
        dict(NrOfSymbols=13),
        dict(rbStart=15),  # past the bandwidth part
        dict(BWPStart=15),  # past the carrier
        dict(coresetStartPoint=2),  # with a mapping that does not count from a CORESET
        dict(pdschTransType="interleavedCommon", initialDlBwpSize=8),
        dict(pdschTransType="somethingElse"),
        dict(TBSize=648),  # not the payload's size
        dict(modulation="16QAM"),
        dict(rvIndex=4),
        dict(NrOfCodewords=2),
        dict(rbSize=1, NrOfSymbols=1),  # nothing left for data
        dict(ptrs=ptrs(PTRSPortIndex=1)),  # not a port of this PDSCH
        dict(ptrs=ptrs(PTRSTimeDensity=3)),
        dict(ptrs=ptrs(PTRSFreqDensity=1)),
        dict(ptrs=ptrs(PTRSTimeDensity=4), NrOfSymbols=4),  # TS 38.214 §5.1.6.3: not sent
        # Its own DM-RS on elements that are not available (TS 38.214 §5.1.4).
        dict(rateMatchPatterns=[dict(rbStart=9, rbSize=4, rbStep=1, reMask="1" * 12, symbPos="00100000000000")]),
    ],
)
def test_a_pdu_that_contradicts_itself_is_refused(changes: dict[str, Any]) -> None:
    pdu, payloads = make_pdu(**changes), payloads_of(make_pdu())
    with pytest.raises(ValueError):
        pdsch.map_pdsch(make_ctx(2), pdu, payloads)


def test_ptrs_needs_a_row_of_the_table() -> None:
    # Table 7.4.1.2.2-1 stops at port 1003 for type 1.
    pdu = make_pdu(
        numFrontLoadDmrsSymbols=2, dlDmrsSymbPos="00110000000000", dmrsPorts=1 << 4, ptrs=ptrs(PTRSPortIndex=4)
    )
    with pytest.raises(ValueError, match="7.4.1.2.2-1"):
        grid_of(pdu)


def test_a_pattern_beside_the_dmrs_is_fine() -> None:
    # Port 1000 leaves the odd subcarriers of its symbol empty, so nothing of the PDSCH's own is hit there.
    pattern = dict(rbStart=0, rbSize=20, rbStep=1, reMask="010101010101", symbPos="00100000000000")
    assert np.array_equal(grid_of(make_pdu(rateMatchPatterns=[pattern])), grid_of(make_pdu()))
