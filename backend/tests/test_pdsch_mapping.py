"""Where ocudu puts a PDSCH and its control channel, against the specification.

Our receiver and our generator share one description of a PDSCH, so a mistake in
it round-trips perfectly. These expectations are therefore worked out here from
the clauses alone: a Gold sequence, a mapping formula and an amplitude, none of
them borrowed from the code under test.
"""

from __future__ import annotations

import itertools
import json

import numpy as np
import pytest

import ocudu_py
from conftest import FIXTURE_DIR as FIXTURES, render_pdsch
from geniq_backend import load_document
from geniq_backend.coreset import CoresetConfig
from geniq_backend.generate import EngineRefusal, GridGenerator
from geniq_backend.pdsch import PdschConfig, Ptrs, RateMatchRegion
from geniq_backend.receiver.dlsch import decode_pdsch
from geniq_backend.receiver.pdcch import candidate_prbs
from geniq_backend.validate import common_grant_blocks

SLOT = 3
N_ID = 77


def gold(c_init: int, length: int) -> np.ndarray:
    """c(n), TS 38.211 §5.2.1."""
    total = 1600 + length + 31
    x1, x2 = np.zeros(total, dtype=int), np.zeros(total, dtype=int)
    x1[0] = 1
    x2[:31] = [(c_init >> i) & 1 for i in range(31)]
    for n in range(total - 31):
        x1[n + 31] = (x1[n + 3] + x1[n]) % 2
        x2[n + 31] = (x2[n + 3] + x2[n + 2] + x2[n + 1] + x2[n]) % 2
    return (x1[1600 : 1600 + length] + x2[1600 : 1600 + length]) % 2


def qpsk(bits: np.ndarray) -> np.ndarray:
    return ((1 - 2 * bits[0::2]) + 1j * (1 - 2 * bits[1::2])) / np.sqrt(2)


def pdsch_dmrs(symbol: int, nof_rb: int) -> np.ndarray:
    """r(n) for port 1000 from the reference point up, type 1, n_SCID = 0 (TS 38.211 §7.4.1.1.1)."""
    c_init = (2**17 * (14 * SLOT + symbol + 1) * (2 * N_ID + 1) + 2 * N_ID) % 2**31
    return qpsk(gold(c_init, 2 * 6 * nof_rb))


def sib1(coreset0_start: int, **overrides) -> PdschConfig:
    fields = dict(
        rnti=0xFFFF, n_id=N_ID, bwp_start_rb=coreset0_start, bwp_size_rb=24, rb_start=0, rb_size=24,
        start_symbol_index=2, nof_symbols=12, modulation="QPSK", tbs_bytes=100, target_code_rate=0.3,
        trans_type="interleavedCoreset0", initial_bwp_size=24, scrambling_id=N_ID, ref_point_prb0=True,
        dmrs_symbol_mask="00100001000100",
    )
    return PdschConfig(**{**fields, **overrides})


# ---- VRB-to-PRB, TS 38.211 §7.3.1.6 ----


@pytest.mark.parametrize("start", [16, 17])
def test_sib1_bundles_count_from_coreset0_whatever_block_it_starts_on(start: int) -> None:
    """Twelve bundles of two in two rows: VRB bundle j lands on 0, 6, 1, 7, 2, 8, ...

    The bundles of every other PDSCH sit on the common grid. Applying that rule
    here shifts them by one when CORESET#0 starts on an odd block, which used to
    move 11 of the 24.
    """
    bundles = [0, 6, 1, 7, 2, 8, 3, 9, 4, 10, 5, 11]
    assert sib1(start).crbs == tuple(start + 2 * b + i for b in bundles for i in (0, 1))


@pytest.mark.parametrize("start,size,bundle_size", [(0, 24, 2), (1, 24, 2), (3, 51, 4), (6, 52, 4), (5, 273 - 8, 2)])
def test_ue_specific_bundles_sit_on_the_common_grid(start: int, size: int, bundle_size: int) -> None:
    first = start % bundle_size
    edges = [0, *range(bundle_size - first, size, bundle_size), size]
    bundles = [range(a, b) for a, b in zip(edges, edges[1:]) if b > a]
    n = len(bundles)
    order = list(range(n))
    for j in range(n - 1):
        c, r = divmod(j, 2)
        if c < n // 2:
            order[j] = r * (n // 2) + c
    expected = {}
    for j, bundle in enumerate(bundles):
        for i, vrb in enumerate(bundle):
            expected[vrb] = start + bundles[order[j]][0] + i

    cfg = sib1(start, rnti=1, bwp_size_rb=size, rb_size=size, trans_type="interleavedOther",
               initial_bwp_size=size, bundle_size=bundle_size, ref_point_prb0=False)
    assert cfg.crbs == tuple(expected[v] for v in range(size))


def test_a_common_grant_counts_its_blocks_from_the_coreset() -> None:
    cfg = sib1(4, rnti=0x4601, bwp_size_rb=48, rb_start=3, rb_size=5, coreset_start=10,
               trans_type="nonInterleavedCommon", ref_point_prb0=False)
    assert cfg.crbs == tuple(range(4 + 10 + 3, 4 + 10 + 3 + 5))


def test_interleaved_data_follows_the_virtual_blocks() -> None:
    """Data fills REs in VRB order (TS 38.211 §7.3.1.5), so frequency order must not decode."""
    cfg = sib1(17)
    payload = bytes(range(100))
    grid = render_pdsch(cfg, payload, n_rb=48, slot=SLOT)[0]
    assert decode_pdsch(grid, cfg, slot_index=SLOT, numerology=1).transport_block == payload

    # The same blocks in ascending order, as a non-interleaved PDSCH reads them.
    ascending = sib1(17, trans_type="nonInterleavedOther")
    assert sorted(cfg.crbs) == list(ascending.crbs)
    assert not decode_pdsch(grid, ascending, slot_index=SLOT, numerology=1).crc_ok


# ---- Where the DMRS sequence starts ----


@pytest.mark.parametrize("start", [16, 17])
@pytest.mark.parametrize("coreset0", [True, False])
def test_pdsch_dmrs_reference_point(start: int, coreset0: bool) -> None:
    """Subcarrier 0 of the sequence is CORESET#0's first for SIB1, Point A for the rest (§7.4.1.1.2)."""
    grid = render_pdsch(sib1(start, ref_point_prb0=coreset0), bytes(100), n_rb=48, slot=SLOT)[0]
    sent = grid[7, start * 12 : (start + 24) * 12 : 2]
    first = 0 if coreset0 else 6 * start
    expected = pdsch_dmrs(7, start + 24)[first : first + 6 * 24]
    # w_f is +1 on port 1000, and DMRS is 3 dB above the data with two CDM groups.
    np.testing.assert_allclose(sent, expected * 10 ** (3 / 20), rtol=5e-3)


@pytest.mark.parametrize("kind,origin", [("coreset0", 17), ("nonInterleaved", 0)])
def test_pdcch_dmrs_reference_point(kind: str, origin: int) -> None:
    """CORESET#0 counts from its own first block, any other from Point A (TS 38.211 §7.4.1.3.2)."""
    start = 17 if kind == "coreset0" else 18
    coreset = CoresetConfig(
        bwp_start_rb=start, bwp_size_rb=24, start_symbol_index=0, duration=2, cce_to_reg_mapping=kind,
        shift_index=0, frequency_resources=(1,) * 4, n_id_dmrs=N_ID, n_id_data=N_ID,
    )
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=48 * 12)
    ocudu_py.DownlinkProcessor().pdcch(
        grid=grid, sfn=0, slot_index=SLOT, numerology=1, **coreset.ocudu_args(), rnti=0xFFFF,
        cce_index=0, aggregation_level=8, dmrs_power_offset_db=0.0, data_power_offset_db=0.0, payload_bits="0" * 39,
    )
    sent = grid.to_numpy()[0][1, start * 12 + 1 : (start + 24) * 12 : 4]
    c_init = (2**17 * (14 * SLOT + 1 + 1) * (2 * N_ID + 1) + 2 * N_ID) % 2**31
    r = qpsk(gold(c_init, 2 * 3 * 48))
    first = 3 * (start - origin)
    np.testing.assert_allclose(sent, r[first : first + 3 * 24], rtol=5e-3)


# ---- Power, TS 38.214 §4.1 ----


@pytest.mark.parametrize("groups,boost", [(1, 0.0), (2, 3.0)])
@pytest.mark.parametrize("offset", [-6.0, 0.0, 3.0])
def test_a_power_offset_raises_the_data_and_dmrs_follows_it(groups: int, boost: float, offset: float) -> None:
    cfg = sib1(16, power_offset_db=offset, nof_cdm_groups_without_data=groups)
    grid = render_pdsch(cfg, bytes(100), n_rb=48, slot=SLOT)[0]
    span = slice(16 * 12, 40 * 12)
    data = np.mean(np.abs(grid[3, span]) ** 2)
    dmrs = np.mean(np.abs(grid[7, span][::2]) ** 2)
    assert 10 * np.log10(data) == pytest.approx(offset, abs=0.05)
    assert 10 * np.log10(dmrs) == pytest.approx(offset + boost, abs=0.05)


# ---- PT-RS, TS 38.211 §7.4.1.2.2 ----


def test_ptrs_sits_where_the_rnti_and_offset_put_it() -> None:
    """L=2, K=2 over 10 blocks from RB 20, RNTI 5, offset 01.

    Time: symbols 2, 4, 6, ... until the DMRS on 11 is within reach of 10; then 13.
    Frequency: 10 mod 2 = 0, so the first block is 5 mod 2 = 1; port 1000 at
    offset 01 is subcarrier 2.
    """
    cfg = sib1(20, rnti=5, rb_size=10, tbs_bytes=60, trans_type="nonInterleavedOther", ref_point_prb0=False,
               dmrs_symbol_mask="00100000000100", ptrs=Ptrs(time_density=2, freq_density=2, re_offset=1))
    grid = render_pdsch(cfg, bytes(60), n_rb=48, slot=SLOT)[0]
    # PT-RS repeats the DMRS value of its subcarrier on every symbol; data does not.
    reference = grid[2]
    blocks = [21, 23, 25, 27, 29]
    for symbol in (4, 6, 8, 10, 13):
        for rb in blocks:
            k = rb * 12 + 2
            np.testing.assert_allclose(grid[symbol, k] * 10 ** (3 / 20), reference[k], rtol=1e-2)
    assert decode_pdsch(grid, cfg, slot_index=SLOT, numerology=1).crc_ok


# ---- Rate matching ----


def test_a_pattern_that_takes_some_subcarriers_is_mapped_around() -> None:
    """RE-level patterns are how CSI-RS is avoided (TS 38.214 §5.1.4.2)."""
    region = RateMatchRegion(18, 10, "00000100000000", re_mask="001000000000", rb_step=2)
    cfg = sib1(16, reserved=(region,))
    payload = bytes(range(100))
    grid = render_pdsch(cfg, payload, n_rb=48, slot=SLOT)[0].copy()
    taken = [rb * 12 + 2 for rb in range(18, 28, 2)]
    assert not np.any(grid[5, taken])
    assert np.all(grid[5, 19 * 12 : 20 * 12]), "a block the step skips still carries data"
    grid[5, taken] = 1
    assert decode_pdsch(grid, cfg, slot_index=SLOT, numerology=1).transport_block == payload


def test_the_buffer_limit_changes_a_large_codeword() -> None:
    """TS 38.212 §5.4.2.1: a one-layer UE's soft buffer is smaller than a four-layer one's.

    52 RB, 64QAM, one layer: TBS_LBRM comes from 66 blocks of 156 REs at rate
    948/1024. The transmitter and receiver have to wrap at the same place.
    """
    fields = dict(
        rnti=1, bwp_start_rb=0, bwp_size_rb=52, rb_size=52, trans_type="nonInterleavedOther", ref_point_prb0=False,
        modulation="64QAM", tbs_bytes=4481, target_code_rate=948 / 1024, rv=2, dmrs_symbol_mask="00100000000000",
    )
    one_layer = sib1(0, **fields, tbs_lbrm_bits=57376)
    payload = bytes(i % 251 for i in range(4481))
    limited = render_pdsch(one_layer, payload, n_rb=52, slot=SLOT)[0]
    unlimited = render_pdsch(sib1(0, **fields), payload, n_rb=52, slot=SLOT)[0]
    assert not np.array_equal(limited, unlimited)


def test_a_carrier_above_point_a_keeps_its_sequences_counted_from_point_a() -> None:
    """The whole chain, on a document whose carrier starts at common resource block 9.

    PDSCH and PDCCH DMRS count from common resource block 0 (TS 38.211 §7.4.1.1.2,
    §7.4.1.3.2), so the carrier's own first block carries element 6·9 or 3·9 on.
    """
    doc = load_document(FIXTURES / "fdd-qpsk-ssb-si-offset.json")
    generator = GridGenerator(doc)
    assert generator.first_crb == 9
    # Slot 7 has neither an SS/PBCH block nor SIB1.
    slot = next(s for s in generator.generate() if s.slot == 7)
    pdus = {p["pduType"]: p for p in doc.slots[7]["dlTti"]["pdus"]}
    assert set(pdus) == {"PDCCH", "PDSCH"}

    pdsch = pdus["PDSCH"]
    symbol = pdsch["dlDmrsSymbPos"].index("1")
    c_init = (2**17 * (14 * 7 + symbol + 1) * (2 * doc.pci + 1) + 2 * doc.pci) % 2**31
    reference = qpsk(gold(c_init, 2 * 6 * (9 + generator.n_rb)))
    for crb in PdschConfig.from_pdu(pdsch, first_crb=9).crbs:
        got = slot.grid[0][symbol, (crb - 9) * 12 : (crb - 8) * 12 : 2]
        np.testing.assert_allclose(got / abs(got[0]), reference[6 * crb : 6 * crb + 6], atol=1e-2)

    dci = pdus["PDCCH"]["dci"][0]
    c_init = (2**17 * (14 * 7 + 0 + 1) * (2 * doc.pci + 1) + 2 * doc.pci) % 2**31
    reference = qpsk(gold(c_init, 2 * 3 * (9 + generator.n_rb)))
    coreset = CoresetConfig.from_pdu(pdus["PDCCH"], dci, first_crb=9)
    crbs = candidate_prbs(coreset, dci["AggregationLevel"], dci["CceIndex"])
    # The first group of six starts on a multiple of six: 12, not 9 (TS 38.213 §10.1).
    assert min(crbs) % 6 == 0 and min(crbs) >= 12
    for crb in crbs:
        got = slot.grid[0][0, (crb - 9) * 12 + 1 : (crb - 8) * 12 : 4]
        np.testing.assert_allclose(got / abs(got[0]), reference[3 * crb : 3 * crb + 3], atol=1e-2)


def test_ptrs_on_reserved_elements_is_named_as_an_ocudu_limit() -> None:
    """Legal, and ocudu cannot do it (OD-009): the user is told which channel and why."""
    doc = json.loads((FIXTURES / "fdd-qpsk.json").read_text())
    pdsch = next(p for p in doc["fapi"]["slots"][0]["dlTti"]["pdus"] if p["pduType"] == "PDSCH")
    pdsch["ptrs"] = {
        "PTRSTimeDensity": 1, "PTRSFreqDensity": 2, "PTRSReOffset": 0, "PTRSPortIndex": 0, "PTRSEpreRatioDb": 0,
    }
    pdsch["rateMatchPatterns"] = [
        {"rbStart": pdsch["BWPStart"], "rbSize": 24, "rbStep": 1, "reMask": "1" * 12, "symbPos": "00000011000000"}
    ]
    with pytest.raises(EngineRefusal, match="PDSCH.*OD-009"):
        list(GridGenerator(load_document(doc)).generate())


@pytest.mark.parametrize(
    ("change", "deviation"),
    [
        (lambda pdu, dci: pdu.update(precoderGranularity="allContiguousRBs"), "OD-011"),
        (lambda pdu, dci: dci.update(Payload="1" * 129, PayloadSizeBits=129, CceIndex=0, AggregationLevel=4), "OD-012"),
        (lambda pdu, dci: dci.update(Payload="1" * 84, PayloadSizeBits=84, AggregationLevel=1), "OD-012"),
    ],
    ids=["wide DMRS", "129 bits", "no parity left"],
)
def test_a_pdcch_ocudu_would_get_wrong_is_named(change, deviation: str) -> None:
    doc = json.loads((FIXTURES / "fdd-qpsk.json").read_text())
    pdu = next(p for p in doc["fapi"]["slots"][0]["dlTti"]["pdus"] if p["pduType"] == "PDCCH")
    change(pdu, pdu["dci"][0])
    with pytest.raises(EngineRefusal, match=f"PDCCH.*{deviation}"):
        list(GridGenerator(load_document(doc)).generate())


@pytest.mark.parametrize("trans_type", ["interleavedCommon", "interleavedCoreset0", "nonInterleavedCommon"])
def test_common_grant_blocks_match_ocudus_mapping(trans_type: str) -> None:
    """The validator finds a grant's blocks itself, because ocudu's bound is wrong (OD-010)."""
    compared = 0
    for bwp_start, coreset_start, initial in itertools.product((0, 5), range(4), (24, 47, 48)):
        for vrb in range(min(initial, 51 - coreset_start)):
            [ocudu] = ocudu_py.pdsch_crbs(
                vrbs=[0] * vrb + [1], trans_type=trans_type, bwp_start_rb=bwp_start, bwp_size_rb=51,
                coreset_start=coreset_start, initial_bwp_size=initial, bundle_size=2,
            )
            assert [ocudu - bwp_start] == common_grant_blocks(vrb, 1, trans_type, coreset_start, initial, bwp_start)
            compared += 1
    assert compared > 800
