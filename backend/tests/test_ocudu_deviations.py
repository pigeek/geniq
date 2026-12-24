"""Pins what ocudu does today for each entry in docs/conformance/ocudu-deviations.md.

These are not requirements on geniq. A failure means ocudu no longer behaves the
way the record says, most likely after an update, so the entry needs another look.

Where the binding reaches the behaviour, the test exercises it. Where it does not,
the test reads ocudu's source, which is enough to notice a change.
"""

from __future__ import annotations

import json
import multiprocessing
import re
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

import ocudu_py
from conftest import FIXTURE_DIR, render_pdsch
from geniq_backend.coreset import CoresetConfig
from geniq_backend.pdsch import PdschConfig, Ptrs, RateMatchRegion
from geniq_backend.receiver.pbch import decode_pbch
from geniq_reference import prach
from geniq_reference import pucch as reference_pucch
from geniq_reference import ssb as reference_ssb
from geniq_reference.coreset0_tables import CORESET_ZERO
from geniq_reference.pdcch import map_pdcch
from geniq_reference.slot import SlotContext, generate_uplink_slot
import uplink
from uplink import differences, ocudu_measures, ocudu_receives, sent_content, srs_problems

REPO = Path(__file__).resolve().parents[2]
OCUDU = REPO / "third_party" / "ocudu"
RECORD = REPO / "docs" / "conformance" / "ocudu-deviations.md"
GAPS = REPO / "docs" / "conformance" / "known-gaps.md"


def read_source(path: str) -> str:
    """One of ocudu's files with line breaks collapsed, so reformatting cannot matter."""
    return re.sub(r"\s+", " ", (OCUDU / path).read_text())


# ---- The record itself ----


def test_every_entry_is_pinned_and_every_pin_has_an_entry() -> None:
    entries = re.findall(r"^### OD-(\d{3}) ", RECORD.read_text(), flags=re.M)
    pins = [m[1] for name in globals() if (m := re.match(r"test_od_(\d{3})_", name))]
    assert entries, "no entries found; has the heading format changed?"
    assert len(entries) == len(set(entries)), "an entry number is used twice"
    assert set(entries) == set(pins)


def test_cross_references_resolve() -> None:
    record, gaps = RECORD.read_text(), GAPS.read_text()
    defined = {f"OD-{n}" for n in re.findall(r"^### OD-(\d{3}) ", record, flags=re.M)}
    defined |= {f"GAP-{n}" for n in re.findall(r"^(?:### |\| )GAP-(\d{2}) ", gaps, flags=re.M)}
    mentioned = set(re.findall(r"\b(?:OD-\d{3}|GAP-\d{2})\b", record + gaps))
    assert mentioned <= defined, f"undefined: {sorted(mentioned - defined)}"


# ---- One pin per entry ----


def write_pdsch(**overrides) -> np.ndarray:
    fields = dict(
        rnti=1, n_id=0, bwp_start_rb=0, bwp_size_rb=52, rb_start=0, rb_size=10, start_symbol_index=2,
        nof_symbols=12, modulation="QPSK", tbs_bytes=40, target_code_rate=0.3,
    )
    return render_pdsch(PdschConfig(**{**fields, **overrides}), bytes(40), n_rb=52, mu=0)


def test_od_001_pdsch_refuses_dmrs_type_2() -> None:
    assert np.any(write_pdsch(dmrs_config_type=1)), "the same PDSCH with type 1 must generate"
    with pytest.raises(ValueError, match="Only DM-RS Type 1 is currently supported"):
        write_pdsch(dmrs_config_type=2)


def test_od_002_ptrs_requires_dmrs_port_1000() -> None:
    validator = read_source("lib/phy/upper/channel_processors/pdsch/pdsch_processor_validator_impl.cpp")
    assert "if (pdu.ptrs.has_value() && (pdu.dmrs_ports.find_lowest() != 0))" in validator


def test_od_003_subcarrier_spacing_stops_at_240_khz() -> None:
    header = read_source("include/ocudu/ran/subcarrier_spacing.h")
    spacings = re.search(r"enum class subcarrier_spacing[^{]*\{([^}]*)\}", header)
    assert spacings is not None
    assert re.findall(r"kHz(\d+)", spacings[1]) == ["15", "30", "60", "120", "240"]


def transmit_headers(channel: str) -> list[str]:
    """Headers in ocudu's upper PHY that build a channel rather than receive it."""
    found = []
    for kind in ("channel_processors", "signal_processors"):
        directory = OCUDU / "include/ocudu/phy/upper" / kind / channel
        names = [p.name for p in directory.glob("*.h")] if directory.is_dir() else []
        found += [n for n in names if re.search(r"(?<!de)modulator|encoder|generator", n)]
    return found


def test_od_004_only_prach_has_an_uplink_transmitter() -> None:
    assert transmit_headers("pdsch"), "the search must find the downlink transmitter it is modelled on"
    assert transmit_headers("prach") == ["prach_generator.h"]
    for channel in ("pusch", "pucch", "srs"):
        assert transmit_headers(channel) == [], channel


# ocudu ends the process on an unsupported method, so each attempt gets its own.
COMPRESS_ONE_SYMBOL = """
import sys, numpy, ocudu_py
codec = ocudu_py.OfhCodec(compression=sys.argv[1], iq_width=9, ru_nof_prbs=52, scs_khz=15)
codec.build_uplane(iq=numpy.zeros(624, dtype=numpy.complex64), sfn=0, slot=0, numerology=0,
                   symbol_id=0, start_prb=0, nof_prb=52)
"""


def test_od_005_fronthaul_compresses_with_bfp_only() -> None:
    methods = ("BFP", "block_scaling", "mu_law", "modulation")
    path = str(Path(ocudu_py.__file__).parent)
    running = {
        method: subprocess.Popen(
            [sys.executable, "-c", f"import sys; sys.path.insert(0, {path!r})\n{COMPRESS_ONE_SYMBOL}", method],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        for method in methods
    }
    results = {method: (process.communicate(timeout=60)[0], process.returncode) for method, process in running.items()}

    assert results["BFP"][1] == 0, results["BFP"][0]
    for method in methods[1:]:
        output, code = results[method]
        assert code != 0 and "is not supported" in output, f"{method}: exit {code}, {output!r}"


def test_od_006_uplane_decoder_accepts_uplink_only() -> None:
    codec = ocudu_py.OfhCodec(compression="BFP", iq_width=9, ru_nof_prbs=52, scs_khz=15)
    message = codec.build_uplane(
        iq=np.zeros(52 * 12, dtype=np.complex64), sfn=0, slot=0, numerology=0,
        symbol_id=0, start_prb=0, nof_prb=52, downlink=True,
    )
    assert codec.decode_uplane(message, force_uplink=True)["downlink"] is True
    with pytest.raises(ValueError, match="could not decode the U-plane message"):
        codec.decode_uplane(message, force_uplink=False)


def test_od_007_a_positive_power_ratio_lowers_the_power() -> None:
    """Named "ratio PDSCH data to SSS", applied as its inverse."""
    args = PdschConfig(
        rnti=1, n_id=0, bwp_start_rb=0, bwp_size_rb=52, rb_start=0, rb_size=10, start_symbol_index=2,
        nof_symbols=12, modulation="QPSK", tbs_bytes=40, target_code_rate=0.3,
    ).ocudu_args([bytes(40)])
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=52 * 12)
    ocudu_py.DownlinkProcessor().pdsch(
        grid=grid, sfn=0, slot_index=0, numerology=0, **{**args, "ratio_pdsch_data_to_sss_db": 6.0}
    )
    data = np.mean(np.abs(grid.to_numpy()[0][3, :120]) ** 2)
    assert 10 * np.log10(data) == pytest.approx(-6.0, abs=0.05)


def test_od_008_coreset_groups_count_from_the_bandwidth_part() -> None:
    """The first group of six starts where the bandwidth part does, aligned or not."""
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=52 * 12)
    coreset = CoresetConfig(
        bwp_start_rb=4, bwp_size_rb=40, start_symbol_index=0, duration=1, cce_to_reg_mapping="nonInterleaved",
        shift_index=0, frequency_resources=(1,), n_id_dmrs=0, n_id_data=0,
    )
    args = {**coreset.ocudu_args(), "bwp_start_rb": 4}
    ocudu_py.DownlinkProcessor().pdcch(
        grid=grid, sfn=0, slot_index=0, numerology=0, **args, rnti=1, cce_index=0, aggregation_level=1,
        dmrs_power_offset_db=0.0, data_power_offset_db=0.0, payload_bits="0" * 39,
    )
    used = np.flatnonzero(np.any(grid.to_numpy()[0] != 0, axis=0)) // 12
    assert (used.min(), used.max()) == (4, 9), "TS 38.213 §10.1 puts the first group on common blocks 6 to 11"


def test_od_009_pdsch_data_is_mapped_across_ptrs() -> None:
    """The codeword is shortened for PT-RS, yet its symbols still land there.

    So the data runs out early: the allocation ends in as many empty REs as PT-RS
    took. Mapped as TS 38.211 §7.3.1.5 says, none would be empty.
    """
    cfg = PdschConfig(
        rnti=5, n_id=0, bwp_start_rb=0, bwp_size_rb=52, rb_start=0, rb_size=10, start_symbol_index=2,
        nof_symbols=12, modulation="QPSK", tbs_bytes=40, target_code_rate=0.3, ptrs=Ptrs(4, 4, 0),
    )
    nof_ptrs = len(cfg.ptrs_symbols) * len(cfg.ptrs_regions)

    def empty(reserved: list) -> int:
        grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=52 * 12)
        ocudu_py.DownlinkProcessor().pdsch(
            grid=grid, sfn=0, slot_index=0, numerology=0, **{**cfg.ocudu_args([bytes(40)]), "reserved": reserved}
        )
        symbols = [s for s in range(2, 14) if s not in cfg.dmrs_symbols]
        return int(np.sum(grid.to_numpy()[0][symbols, :120] == 0))

    # PT-RS that happens to sit among the last REs fills some of them again.
    assert 0 < empty([]) <= nof_ptrs
    assert empty(cfg.ocudu_args([bytes(40)])["reserved"]) == 0

    generator = read_source("lib/phy/upper/signal_processors/ptrs/ptrs_pdsch_generator_impl.cpp")
    assert "reserved" not in generator, "PT-RS now avoids reserved REs; pdsch.py need not refuse the overlap"


def test_od_010_common_grants_are_bounded_by_virtual_block() -> None:
    """With the CORESET 7 blocks into a 51-block bandwidth part, by the clause:

    VRB 49 is the second block of bundle 24, an even one of 26, so it goes to
    bundle 12: block 7 + 25 = 32, inside. VRB 43 is in bundle 21, an odd one, which
    goes to bundle 13 + 10 = 23: block 7 + 47 = 54, outside.
    """
    def crbs(vrb: int) -> list[int]:
        return ocudu_py.pdsch_crbs(
            vrbs=[0] * vrb + [1], trans_type="interleavedCoreset0", bwp_start_rb=0, bwp_size_rb=51,
            coreset_start=7, initial_bwp_size=51, bundle_size=2,
        )

    with pytest.raises(ValueError):
        crbs(49)
    assert crbs(43) == [54]


def test_od_011_pdcch_dmrs_follows_the_pdcch_only() -> None:
    header = read_source("include/ocudu/phy/upper/channel_processors/pdcch/pdcch_processor.h")
    assert "shift_index" in header, "the CORESET description has moved"
    assert "granularity" not in header.lower()


PDCCH = dict(
    pduType="PDCCH", BWPStart=0, BWPSize=48, SubcarrierSpacing=15, CyclicPrefix="normal", StartSymbolIndex=0,
    DurationSymbols=2, FreqDomainResource="1" * 8, CceRegMappingType="nonInterleaved", RegBundleSize=6,
    InterleaverSize=2, ShiftIndex=0, CoreSetType="other", precoderGranularity="sameAsREG-bundle", dmrsScramblingId=1,
)


def render_dci(bits: int, level: int) -> tuple[np.ndarray, np.ndarray]:
    """One DCI by ocudu and by the reference."""
    payload = ("10110" * 28)[:bits]
    dci = dict(RNTI=1, ScramblingId=1, ScramblingRNTI=0, CceIndex=0, AggregationLevel=level,
               powerControlOffsetSSDb=0, PayloadSizeBits=bits, Payload=payload)
    pdu = {**PDCCH, "dci": [dci]}
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=48 * 12)
    ocudu_py.DownlinkProcessor().pdcch(
        grid=grid, sfn=0, slot_index=0, numerology=0, **CoresetConfig.from_pdu(pdu, dci).ocudu_args(), rnti=1,
        cce_index=0, aggregation_level=level, dmrs_power_offset_db=0.0, data_power_offset_db=0.0, payload_bits=payload,
    )
    cell = {"SubcarrierSpacing": 15, "CyclicPrefix": "normal", "dmrsTypeAPosition": 2}
    ctx = SlotContext(
        cell=cell, sfn=0, slot=0, mu=0, nof_symbols=14, first_crb=0, nof_rb=48, cell_id=1,
        grid=np.zeros((1, 14, 48 * 12), dtype=complex),
    )
    map_pdcch(ctx, pdu)
    return grid.to_numpy()[0], ctx.grid[0]


def test_od_012_long_dcis_are_encoded_wrongly() -> None:
    for bits, agree in ((128, True), (129, False), (140, False)):
        ocudu, reference = render_dci(bits, 8)
        assert np.allclose(ocudu, reference, atol=0.008) is agree, bits
    # 84 bits and the CRC are exactly the 108 one CCE holds. That ends the process, so the
    # condition behind it is what is pinned.
    assert "ocudu_assert(K + nPC < E" in read_source("lib/phy/upper/channel_coding/polar/polar_code_impl.cpp")


# ---- CSI-RS and PRS ----


def csi_rs(nof_ports: int = 8, **overrides) -> np.ndarray:
    fields = dict(
        sfn=0, slot_index=0, numerology=0, cyclic_prefix="normal", start_rb=0, nof_rb=24, row=4, k_indexes=[0],
        symbol_l0=5, symbol_l1=0, cdm_type="fd-CDM2", density="one", scrambling_id=0, amplitude=1.0,
    )
    grid = ocudu_py.ResourceGrid(nof_ports=nof_ports, nof_symbols=14, nof_subc=24 * 12)
    ocudu_py.DownlinkProcessor().csi_rs(grid=grid, **{**fields, **overrides})
    return grid.to_numpy()


def test_od_013_csi_rs_amplitude_is_split_over_all_ports() -> None:
    """Our binding passes unit weights. ocudu's own identity matrix has 1/sqrt(ports)."""
    identity = read_source("lib/ran/precoding/precoding_codebooks.cpp").split("ocudu::make_identity(")[1]
    assert "normalised_weight = 1.0F / std::sqrt(static_cast<float>(nof_streams));" in identity
    translator = read_source("lib/fapi_adaptor/phy/p7/pdu_translators/csi_rs.cpp")
    assert "make_wideband(make_identity(nof_ports))" in translator
    # Four ports in CDM groups of two: each resource element carries two of them.
    grid = csi_rs()
    np.testing.assert_allclose(np.abs(grid[:4, 5]).max(axis=1), 1.0, atol=0.01)
    assert (np.count_nonzero(grid[:, 5, :12], axis=0) == [2, 2, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0]).all()


def test_od_014_prs_does_not_skip_ssb_symbols() -> None:
    configuration = read_source("include/ocudu/phy/upper/signal_processors/prs/prs_generator_configuration.h")
    generator = read_source("lib/phy/upper/signal_processors/prs/prs_generator_impl.cpp")
    assert "start_symbol" in configuration, "the PRS configuration has moved"
    assert "ssb" not in (configuration + generator).lower()


def test_od_015_csi_rs_stops_at_eight_ports() -> None:
    assert np.any(csi_rs(row=6, k_indexes=[0, 2, 4, 6])), "eight ports must generate"
    with pytest.raises(ValueError, match="up to 8 ports"):
        csi_rs(nof_ports=12, row=9, k_indexes=[0, 2, 4, 6, 8, 10])
    assert "constexpr unsigned MAX_NOF_PORTS = 8;" in read_source("include/ocudu/ran/precoding/precoding_constants.h")


def test_od_016_reserved_elements_may_not_share_a_symbol_with_dmrs() -> None:
    """Neither in the CDM group that this PDSCH leaves free, nor in blocks it does not use."""
    cfg = PdschConfig(
        rnti=1, n_id=0, bwp_start_rb=0, bwp_size_rb=52, rb_start=0, rb_size=10, start_symbol_index=2, nof_symbols=12,
        modulation="QPSK", tbs_bytes=40, target_code_rate=0.3, dmrs_ports=(0,), nof_cdm_groups_without_data=2,
    )
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=52 * 12)
    for region in ((0, 24, 1, "010000000000", "00100000000000"), (30, 40, 1, "1" * 12, "00100000000000")):
        arguments = cfg.ocudu_args([bytes(40)]) | {"reserved": [region]}
        with pytest.raises(ValueError, match="Reserved REs collide with DM-RS"):
            ocudu_py.DownlinkProcessor().pdsch(grid=grid, sfn=0, slot_index=0, numerology=0, **arguments)
        # What we hand over instead.
        start, end, step, re_mask, symbols = region
        ours = replace(cfg, reserved=(RateMatchRegion(start, end - start, symbols, re_mask, step),))
        assert ours.ocudu_args([bytes(40)])["reserved"] == []


def test_od_017_a_pdsch_is_mapped_around_three_patterns_at_most() -> None:
    """The DMRS takes the fourth place. One more corrupts memory, so the binding refuses it first."""
    assert "MAX_RE_PATTERN = 4;" in read_source("include/ocudu/phy/support/re_pattern.h")

    def regions(count: int) -> tuple[RateMatchRegion, ...]:
        def bit(at: int, length: int) -> str:
            return "".join("1" if i == at else "0" for i in range(length))

        return tuple(RateMatchRegion(i, 1, bit(4 + i, 14), bit(i, 12)) for i in range(count))

    assert np.any(write_pdsch(reserved=regions(3)))
    with pytest.raises(ValueError, match="at most 3 different patterns"):
        write_pdsch(reserved=regions(4))


def sent_to_ocudu(stem: str, wanted, **changes) -> tuple[dict, dict]:
    """The first PUSCH or PUCCH of a document that is `wanted`, sent alone: its content and what ocudu's receiver says."""
    document = json.loads((FIXTURE_DIR / "uplink" / f"{stem}.json").read_text())
    slot, pdu = next((slot, pdu) for slot in document["fapi"]["slots"] for pdu in slot["ulTti"]["pdus"] if wanted(pdu))
    pdu = pdu | changes
    slot = slot | {"ulTti": {"nPDUs": 1, "pdus": [pdu]}}
    received = ocudu_receives(document, slot, pdu, generate_uplink_slot(document, slot, seed=1))
    return sent_content(slot, pdu, 1), received


def lost_by_ocudu(stem: str, wanted, **changes) -> list[str]:
    """The parts of that content which do not arrive."""
    return differences(*sent_to_ocudu(stem, wanted, **changes))


def test_od_018_pusch_with_gaps_is_not_received() -> None:
    type_0 = lambda pdu: pdu["resourceAlloc"] == 0  # noqa: E731
    assert not lost_by_ocudu("pusch", type_0), "blocks without a gap must decode"
    assert lost_by_ocudu("pusch-beyond-ocudu", type_0) == ["the transport block"]


def test_od_019_pusch_ports_start_at_zero_with_two_cdm_groups() -> None:
    with pytest.raises(ValueError, match="must be consecutive, starting at port 0"):
        lost_by_ocudu("pusch-beyond-ocudu", lambda pdu: pdu["dmrsPorts"] == 0b101)
    with pytest.raises(ValueError, match="Only two CDM groups without data are currently supported"):
        lost_by_ocudu("pusch-beyond-ocudu", lambda pdu: pdu["dmrsPorts"] == 1 and pdu["numDmrsCdmGrpsNoData"] == 1)


def test_od_020_control_information_without_ul_sch() -> None:
    def alone(pdu) -> bool:
        return not pdu["ulSchPresent"]

    document = json.loads((FIXTURE_DIR / "uplink" / "pusch.json").read_text())
    uci = next(p for s in document["fapi"]["slots"] for p in s["ulTti"]["pdus"] if alone(p))["uci"] | {"harqAckBitLength": 4}
    blocks = {"resourceAlloc": 1, "rbStart": 0, "rbSize": 22, "transformPrecoding": False}
    assert not lost_by_ocudu("pusch", alone, uci=uci, **blocks)
    assert lost_by_ocudu("pusch", alone, uci=uci | {"csiPart2BitLength": 5}, **blocks) == ["csiPart1", "csiPart2"]
    # Exceeding this one corrupts memory, so it is read rather than tried.
    assert "static constexpr unsigned EMAX = 8192;" in read_source("include/ocudu/phy/upper/channel_coding/polar/polar_code.h")


def test_od_021_pusch_ptrs_is_read_as_data() -> None:
    for field in ("ptrs", "transformPtrs"):
        only_this = lambda pdu: pdu.get(field) and not pdu["frequencyHopping"] and not pdu.get("uci")  # noqa: B023, E731
        assert lost_by_ocudu("pusch-beyond-ocudu", only_this) == ["the transport block"]


def test_od_022_pusch_hopping_is_not_followed() -> None:
    def plain(pdu) -> bool:
        return not pdu.get("ptrs") and not pdu.get("transformPtrs") and not pdu.get("uci")

    assert lost_by_ocudu("pusch-beyond-ocudu", lambda p: plain(p) and p["frequencyHopping"]) == ["the transport block"]
    assert lost_by_ocudu(
        "pusch-beyond-ocudu", lambda p: plain(p) and not p["frequencyHopping"] and p["groupOrSequenceHopping"] == "groupHopping"
    ) == ["the transport block"]


def test_od_023_pucch_sequence_hopping_is_not_followed() -> None:
    # Format 1 does not show it: data and DM-RS have the same wrong sequence, which cancels when nothing else is sent.
    grouped = lambda pdu: pdu["FormatType"] == 0 and pdu["groupHopFlag"]  # noqa: E731
    assert lost_by_ocudu("pucch-beyond-ocudu", grouped)
    assert not lost_by_ocudu("pucch-beyond-ocudu", grouped, groupHopFlag=False)
    # A message may survive the wrong DM-RS by luck, so formats 3 and 4 are judged by how it finds the channel.
    for form, hopping in ((3, "groupHopFlag"), (3, "sequenceHopFlag"), (4, "groupHopFlag")):
        wanted = lambda pdu: pdu["FormatType"] == form and pdu[hopping]  # noqa: B023, E731
        followed, not_followed = (sent_to_ocudu("pucch-beyond-ocudu", wanted, **{hopping: on})[1]["sinr_db"] for on in (False, True))
        assert followed > 30 and not_followed < 10, f"format {form}, {hopping}: {followed} and {not_followed} dB"


def test_od_024_pucch_formats_0_1_and_4_have_one_block() -> None:
    header = read_source("include/ocudu/phy/upper/channel_processors/pucch/pucch_processor.h")
    for form in (0, 1, 4):
        fields = re.search(rf"struct format{form}_configuration.*?(?=struct format|class |virtual )", header)[0]
        assert "starting_prb" in fields and "prb_interval" not in fields, f"format {form}"
    format_0 = lambda pdu: pdu["FormatType"] == 0  # noqa: E731
    assert not lost_by_ocudu("pucch", format_0)
    assert lost_by_ocudu("pucch", format_0, prbSize=4)


def test_od_025_csi_part_2_is_not_taken_out_of_part_1(monkeypatch) -> None:
    def two_parts(pdu) -> bool:
        return pdu["BitLenCsiPart2"] > 0 and pdu["BitLenCsiPart1"] < 100

    assert lost_by_ocudu("pucch-beyond-ocudu", two_parts)
    # One part after the other is what it expects, whatever the symbols with DM-RS are.
    monkeypatch.setattr(reference_pucch, "multiplex", lambda parts, *_: np.concatenate(parts))
    assert not lost_by_ocudu("pucch-beyond-ocudu", two_parts)
    # From 360 bits on, it counts the CRC of both code blocks where the table has that of one.
    assert lost_by_ocudu("pucch-beyond-ocudu", lambda pdu: pdu["BitLenCsiPart1"] == 500)


def test_od_026_pucch_may_not_exceed_its_code_rate() -> None:
    with pytest.raises(ValueError, match="effective code rate .* exceeds the maximum allowed"):
        lost_by_ocudu("pucch", lambda pdu: pdu["BitLenHarq"] == 400, maxCodeRate=0.08)


def measured_by_ocudu(stem: str, wanted, **changes) -> list[str]:
    """How ocudu's estimate of the first SRS of a document that is `wanted` differs from what was sent."""
    document = json.loads((FIXTURE_DIR / "uplink" / f"{stem}.json").read_text())
    slot, pdu = next((slot, pdu) for slot in document["fapi"]["slots"] for pdu in slot["ulTti"]["pdus"] if wanted(pdu))
    pdu = pdu | changes
    slot = slot | {"ulTti": {"nPDUs": 1, "pdus": [pdu]}}
    grid = generate_uplink_slot(document, slot, seed=1)
    return srs_problems(pdu, grid, ocudu_measures(document, slot, pdu, grid))


def test_od_027_srs_does_not_hop() -> None:
    short = lambda pdu: pdu["pduType"] == "SRS" and pdu["numSymbols"] <= 4 and pdu["combSize"] < 8  # noqa: E731
    with pytest.raises(ValueError, match="does not support frequency hopping"):
        measured_by_ocudu("srs-beyond-ocudu", lambda pdu: short(pdu) and pdu["frequencyHopping"] < pdu["bandwidthIndex"])
    for hopping in ("groupHopping", "sequenceHopping"):
        with pytest.raises(ValueError, match="does not support group or sequence hopping"):
            measured_by_ocudu("srs", short, groupOrSequenceHopping=hopping)


def test_od_028_srs_of_releases_16_and_17() -> None:
    """Its types stop at Release 15, so the binding refuses what they have no name for."""
    header = (OCUDU / "include/ocudu/ran/srs/srs_properties.h").read_text()
    assert re.search(r"enum class tx_comb_size : uint8_t \{ n2 = 2, n4 = 4 \};", header)
    counts = re.search(r"enum srs_nof_symbols : uint8_t \{(.*?)\}", header, re.S)[1]
    assert re.findall(r"= (\d+)", counts) == ["1", "2", "4"]
    resource = (OCUDU / "include/ocudu/ran/srs/srs_resource_configuration.h").read_text()
    assert "sequence_id" in resource and not re.search(r"scaling|partial|start_rb", resource, re.I)


def test_od_029_srs_counts_from_common_resource_block_0() -> None:
    plain = lambda pdu: pdu["pduType"] == "SRS"  # noqa: E731
    assert not measured_by_ocudu("srs", plain), "from common resource block 0 it must be right"
    # Less than the first block of the bandwidth part, 5, so it counts from there.
    assert measured_by_ocudu("srs", plain, frequencyShift=1)


def test_od_030_prach_formats_b1_to_b3_are_reserved() -> None:
    tables = json.loads((FIXTURE_DIR / "tables" / "prach-configurations.json").read_text())
    reserved = {}
    for (name, rows), (fr2, paired) in zip(tables.items(), [(False, True), (False, False), (True, False)], strict=True):
        # The binding's index has 8 bits, as ocudu's has.
        missing = [i for i, _ in enumerate(rows[:256]) if ocudu_py.prach_configuration(fr2=fr2, paired=paired, index=i) is None]
        assert missing == [i for i, row in enumerate(rows[:256]) if row["format"] in ("B1", "A1/B1", "A2/B2", "A3/B3")]
        reserved[name] = len(missing)
    assert list(reserved.values()) == [50, 57, 77] and len(tables["unpaired"]) == 263
    receiver = ocudu_py.PrachReceiver(numerology=1, sample_rate_hz=30_720_000)
    any_preamble = {"root_sequence_index": 0, "restricted_set": "unrestricted", "zero_correlation_zone": 0}
    assert receiver.detect(np.zeros((2, 139)), format="A1", **any_preamble) == []
    with pytest.raises(ValueError):
        receiver.detect(np.zeros((2, 139)), format="B1", **any_preamble)


def test_od_031_prach_sequences_have_839_or_139_elements() -> None:
    constants = read_source("include/ocudu/ran/prach/prach_constants.h")
    assert re.findall(r"(\w+)_SEQUENCE_LENGTH = (\d+)U", constants) == [("LONG", "839"), ("SHORT", "139")]


def test_od_032_prach_generator_has_no_restricted_sets() -> None:
    generator = read_source("lib/phy/upper/channel_processors/prach/prach_generator_impl.cpp")
    assert "ocudu_assert(config.restricted_set == restricted_set_config::UNRESTRICTED" in generator
    assert ocudu_py.prach_cyclic_shift(1.25, "typeA", 0) == 15, "it does have their N_CS"


def test_od_033_prach_at_120_khz_is_taken_too_early() -> None:
    cell = {"SubcarrierSpacing": 120, "carrierBandwidthRb": 66}
    rate = 122_880_000
    receiver = ocudu_py.PrachReceiver(numerology=3, sample_rate_hz=rate, fr2=True)
    late = {}
    for symbol in (0, 2, 14 + 2, 4 * 14 + 2):
        pdu = {
            "prachFormat": "A1", "prachSubcarrierSpacing": 120, "prachSequenceLength": 139, "prachStartSymbol": symbol,
            "rbStart": 20, "rbSize": 12, "rootSequenceIndex": 3, "numCs": 0, "restrictedSetConfig": "unrestricted",
            "preambleIndex": 7, "powerControlOffsetSSDb": -40,
        }
        slot = symbol // 14
        times = prach.symbol_start(3, 14 * slot) + np.arange(rate // 8000 + 100) * 30.72e6 / rate
        elements = receiver.demodulate(
            prach.signal(cell, pdu, times).astype(np.complex64), slot_index=slot, format="A1", nof_td_occasions=1,
            nof_fd_occasions=1, start_symbol=symbol % 14, rb_offset=20, nof_prb=66,
        )[0, 0]
        # A delay turns each subcarrier by more than the one before.
        turned = np.vdot(prach.frequency_domain(pdu)[:-1] * elements[0, 1:], prach.frequency_domain(pdu)[1:] * elements[0, :-1])
        late[symbol] = round(np.angle(turned) / (2 * np.pi * 120e3) * 30.72e6, 1)
    assert late == {0: 0, 2: 16, 14 + 2: 0, 4 * 14 + 2: 16}


def test_od_034_prach_formats_c0_and_c2_have_other_filters() -> None:
    header = read_source("include/ocudu/ofh/serdes/ofh_message_properties.h")
    for name, value in (("ul_prach_preamble_short", 3), ("ul_prach_preamble_short_15kHz", 6), ("ul_prach_preamble_short_30kHz", 7)):
        assert re.search(rf"\b{name} = {value},", header), name
    assert (
        "if (context.format == prach_format_type::C0 || context.format == prach_format_type::C2) { "
        "return (preamble_info.scs == prach_subcarrier_spacing::kHz15) ? filter_index_type::ul_prach_preamble_short_15kHz "
        ": filter_index_type::ul_prach_preamble_short_30kHz; }"
    ) in read_source("lib/ofh/transmitter/ofh_uplink_request_handler_impl.cpp")


def test_od_035_one_prach_occasion_in_frequency_on_the_fronthaul() -> None:
    handler = read_source("lib/ofh/transmitter/ofh_uplink_request_handler_impl.cpp")
    assert 'ocudu_assert(context.nof_fd_occasions == 1, "Only supporting one frequency domain occasion")' in handler
    builder = read_source("lib/ofh/serdes/ofh_cplane_message_builder_impl.cpp")
    prach_message = builder[builder.index("::build_prach_mixed_numerology_message(") :]
    assert "// Only 1 section (1 Byte). serializer.write(uint8_t(1U));" in prach_message


def test_od_036_ocudu_gives_band_n263_the_coreset0_of_fr2_1() -> None:
    def table(name: str) -> list[tuple[int, int, int, int]]:
        return [(p, rb, symbols, offset[0] if isinstance(offset, tuple) else offset) for p, rb, symbols, offset in CORESET_ZERO[name]]

    rows = [
        ocudu_py.coreset0_get(band=263, ssb_scs_khz=120, pdcch_scs_khz=120, coreset_zero_index=i, subcarrier_offset=0)
        for i in range(16)
    ]
    theirs = [(r.multiplexing_pattern, r.nof_rb_coreset, r.nof_symb_coreset, r.offset) for r in rows if r.is_valid]
    assert theirs == table("13-8")
    assert [i for i, row in enumerate(theirs) if row == table("13-10A")[i]] == [0, 1]


def test_od_037_ocudu_has_one_grid_for_the_carrier_and_its_ssb() -> None:
    validation = read_source("lib/du/du_cell_config_validation.cpp")
    assert '"SSB SCS must be equal to SCS common. Mixed numerologies are not supported."' in validation
    assert '"For SCS common 30kHz, k_SSB must be an even number."' in validation

    def first_subcarrier(k_ssb: int) -> int:
        grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=12 * 24)
        ocudu_py.DownlinkProcessor().ssb(
            grid=grid, sfn=0, slot_index=0, numerology=1, pci=1, beta_pss_db=0.0, ssb_idx=0, l_max=8, common_scs_khz=30,
            subcarrier_offset=k_ssb, offset_to_point_a=0, pattern_case="C", mib_payload=[0] * 24, ports=[0], cell_bandwidth_prb=24,
        )
        return int(np.flatnonzero(grid.to_numpy()[0, 2])[0]) - 56

    assert [first_subcarrier(k_ssb) for k_ssb in (6, 7, 8)] == [3, 3, 4]


def test_od_038_a_padding_bit_that_step_4_takes_back_stays() -> None:
    # DFT-s-OFDM with hopping gives format 0_1 39 bits, as many as 0_0 and 1_0 have over 51 resource blocks.
    rrc = {
        "dl_initial": 24, "dl_active": 51, "ul_initial": 24, "ul_active": 51, "dl_bwps": 2, "ul_bwps": 2, "non_fallback": True,
        "transform_precoding": True, "hopping": True,
    }
    fields = {"bwp": 1, "hopping_flag": 0, "dai": 3, "ul_sch": 1}

    def size(dci_format: str, **more: object) -> int:
        return len(ocudu_py.pack_dci(dci_format, False, {**rrc, **more}, {} if dci_format == "1_0" else fields))

    assert size("0_1") == 39
    # With 1_1 and the common size there are four, so step 4 makes 1_0 37 bits long. Step 4A gives 0_1 its 39 bits back; ocudu does not.
    assert size("1_0", own_fallback=True) == 37
    assert size("0_1", own_fallback=True) == 40


def test_od_039_grants_that_ocudu_cannot_pack() -> None:
    rrc = {"dl_initial": 51, "dl_active": 51, "ul_initial": 51, "ul_active": 51, "non_fallback": True}

    def refusal(**more: object) -> str:
        with pytest.raises(ValueError, match="ocudu refuses this DCI configuration") as refused:
            ocudu_py.pack_dci("0_1", False, {**rrc, **more}, {})
        return str(refused.value)

    assert "Multiple layers on PUSCH" in refusal(srs_resources=2)
    assert "PT-RS is not currently supported" in refusal(ptrs=True)
    assert "number of UL time domain resources 17 is out of range" in refusal(ul_time_rows=17)
    packers = re.findall(r"dci_payload dci_(\d_\d)_\w*?pack\(", read_source("include/ocudu/ran/pdcch/dci_packing.h"))
    assert set(packers) == {"0_0", "0_1", "1_0", "1_1"}
    # Nor does it know the RNTIs of multicast and broadcast services.
    assert not re.search(r"mcch|\bg_(cs_)?rnti|multicast|broadcast service", read_source("include/ocudu/ran/rnti.h"), re.IGNORECASE)


def test_od_040_ocudu_has_one_dmrs_sequence_for_all_cdm_groups() -> None:
    assert "low_papr_dmrs = false" in re.sub(r"\s+", " ", read_source("lib/scheduler/support/dmrs_helpers.h"))
    for channel in ("pdsch", "pusch"):
        header = read_source(f"include/ocudu/phy/upper/channel_processors/{channel}/{channel}_processor.h")
        assert "dmrs" in header and "papr" not in header.lower()
    # PUCCH and the DMRS with transform precoding only have the sequences of Release 15.
    assert "5.2.2" in read_source("include/ocudu/phy/upper/sequence_generators/low_papr_sequence_generator.h")
    document = json.loads((FIXTURE_DIR / "beyond-ocudu" / "low-papr.json").read_text())
    pdus = [pdu for slot in document["fapi"]["slots"] for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "PDSCH"]
    for pdu in pdus:
        with pytest.raises(ValueError, match="OD-040"):
            PdschConfig.from_pdu(pdu)


def test_od_041_ocudu_repeats_whole_slots_only() -> None:
    row = read_source("include/ocudu/ran/pusch/pusch_time_domain_resource.h")
    fields = re.findall(r"[\w:<>]+ (\w+);", row.split("struct pusch_time_domain_resource_allocation {")[1].split("bool operator")[0])
    assert fields == ["k2", "map_type", "symbols", "nof_repetitions"]
    codeword = read_source("include/ocudu/phy/upper/channel_processors/pusch/pusch_processor.h")
    assert "last_repetition" in codeword
    for text in (row, codeword, read_source("include/ocudu/fapi/p7/messages/ul_pusch_pdu.h")):
        assert not re.search(r"tboms|type[ _]?b\b.*repetition|repetition.*type[ _]?b\b|nominal", text, re.IGNORECASE)


def test_od_042_ocudu_has_no_interlaces() -> None:
    assert "shared spectrum channel access" in read_source("include/ocudu/ran/band_helper.h")
    # Only the messages of RRC and F1 mention them, which are generated from the specification.
    mentions = [
        path for folder in ("include", "lib") for path in (OCUDU / folder).rglob("*")
        if path.suffix in (".h", ".cpp") and "asn1" not in str(path) and "interlace" in path.read_text().lower()
    ]
    assert mentions == []
    for packing in ("include/ocudu/ran/pdcch/dci_packing.h", "lib/ran/pdcch/dci_packing.cpp"):
        assert not re.search("channel ?access-?cpext|cp extension", read_source(packing), re.IGNORECASE)

    document = json.loads((FIXTURE_DIR / "shared-spectrum" / "interlaces-30khz.json").read_text())
    [slot] = [slot for slot in document["fapi"]["slots"] if slot["Slot"] == 6]
    [pdu] = slot["ulTti"]["pdus"]
    assert pdu["transformPrecoding"]
    with pytest.raises(ValueError, match="only possible with contiguous allocations"):
        ocudu_receives(document, slot, pdu, generate_uplink_slot(document, slot, seed=1))


def test_od_043_ocudu_knows_harq_ack_and_csi_only() -> None:
    folders = ("phy/upper/channel_processors/pusch", "phy/upper/channel_processors/pucch", "ran/pusch", "ran/pucch", "ran/uci")
    for path in (path for folder in folders for path in (OCUDU / "include" / "ocudu" / folder).rglob("*.h")):
        assert not re.search(r"cg[_-]?uci|configured[_ -]grant|priority", path.read_text(), re.IGNORECASE), path


def test_od_043_ocudu_does_not_pad_harq_ack(monkeypatch) -> None:
    """Told of two bits where the device padded none, ocudu decodes. Told of none, it can get stuck."""
    assert "if (config.nof_harq_ack_bits < 2_bits) {" in read_source("lib/ran/pusch/ulsch_info.cpp")
    # One resource block of QPSK where two bits need every element after the DMRS.
    uci = {
        "harqAckBitLength": 0, "csiPart1BitLength": 4, "csiPart2BitLength": 0, "betaOffsetHarqAck": 20, "betaOffsetCsi1": 1,
        "betaOffsetCsi2": 1, "alphaScaling": 1, "harqAckPayload": None, "csiPart1Payload": None, "csiPart2Payload": None, "nominalElements": 0,
    }
    sent = {
        "wanted": lambda pdu: pdu["nrOfLayers"] == 1 and not pdu["transformPrecoding"], "uci": uci, "ulSchPresent": False, "TBSize": 0,
        "resourceAlloc": 1, "rbStart": 3, "rbSize": 1, "modulation": "QPSK", "qamModOrder": 2, "targetCodeRate": 123 / 1024,
        "ulDmrsSymbPos": "00100000000100",
    }

    def returns() -> bool:
        receiver = multiprocessing.get_context("fork").Process(target=lost_by_ocudu, args=("pusch",), kwargs=sent)
        receiver.start()
        receiver.join(timeout=5)
        stuck = receiver.is_alive()
        receiver.kill()
        receiver.join()
        return not stuck

    assert not lost_by_ocudu("pusch", **sent)
    monkeypatch.setattr(uplink, "sent_content", lambda *given: sent_content(*given) | {"harqAck": None})
    assert not returns()


def test_od_043_harq_ack_of_two_priorities_as_csi_of_two_parts(monkeypatch) -> None:
    """ocudu confirms both codewords of a PUCCH and their sizes if they are sent one after the other (OD-025)."""
    def as_csi(slot: dict, _: dict, seed: int) -> dict:
        content = sent_content(slot, slot["ulTti"]["pdus"][0], seed)
        first = [bit for name in ("harqAck", "sr") if content[name] is not None for bit in content[name]]
        return {"csiPart1": first, "csiPart2": content["lowPriorityHarq"]}

    monkeypatch.setattr(uplink, "sent_content", as_csi)
    monkeypatch.setattr(reference_pucch, "multiplex", lambda parts, *_: np.concatenate(parts))
    document = json.loads((FIXTURE_DIR / "uplink" / "uci-priorities-beyond-ocudu.json").read_text())
    confirmed = []
    for slot in document["fapi"]["slots"]:
        for pdu in slot["ulTti"]["pdus"]:
            # ocudu has no part of less than three bits, and counts the CRC wrongly from 360 on.
            if pdu.get("BitLenLowPriorityHarq", 0) < 3 or not 3 <= pdu["BitLenHarq"] + pdu["SrBitLen"] < 360:
                continue
            alone = slot | {"ulTti": {"nPDUs": 1, "pdus": [pdu]}}
            received = ocudu_receives(document, alone, pdu | {"SrBitLen": 0}, generate_uplink_slot(document, alone, seed=1))
            assert not differences(as_csi(alone, pdu, 1), received), pdu
            confirmed.append(pdu["FormatType"])
    assert set(confirmed) == {2, 3, 4}


def test_od_044_csi_part_2_is_looked_for_too_late() -> None:
    """Part 1 fills more than a symbol, so part 2 has begun before it ends: on what is kept for two bits of HARQ-ACK."""
    blocks = {"resourceAlloc": 1, "rbStart": 0, "rbSize": 9}
    uci = {
        "harqAckBitLength": 1, "csiPart1BitLength": 60, "csiPart2BitLength": 5, "betaOffsetHarqAck": 2, "betaOffsetCsi1": 6.25,
        "betaOffsetCsi2": 6.25, "alphaScaling": 1, "harqAckPayload": None, "csiPart1Payload": None, "csiPart2Payload": None, "nominalElements": 0,
    }
    wanted = lambda pdu: pdu["ulSchPresent"] and pdu.get("uci") and not pdu["transformPrecoding"] and pdu["nrOfLayers"] == 1  # noqa: E731
    assert lost_by_ocudu("pusch", wanted, uci=uci, TBSize=1480, **blocks) == ["csiPart2"]
    # It finds it when part 1 is short, or when HARQ-ACK is long enough to have elements of its own.
    assert not lost_by_ocudu("pusch", wanted, uci=uci | {"csiPart1BitLength": 4}, TBSize=1480, **blocks)
    assert not lost_by_ocudu("pusch", wanted, uci=uci | {"harqAckBitLength": 3}, TBSize=1480, **blocks)


def test_od_045_the_pbch_has_no_index_of_10_or_20_candidates() -> None:
    encoder = read_source("lib/phy/upper/channel_processors/ssb/pbch_encoder_impl.cpp")
    assert "bool is_ssb_idx = (i == G[11] || i == G[12] || i == G[13]) && msg.L_max == 64;" in encoder
    assert "unsigned M = A - 3; if (msg.L_max == 64) { M = A - 6; }" in encoder

    def pbch(index: int) -> np.ndarray:
        grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=12 * 20)
        ocudu_py.DownlinkProcessor().ssb(
            grid=grid, sfn=0, slot_index=0, numerology=0, pci=1, beta_pss_db=0.0, ssb_idx=index, l_max=10, common_scs_khz=15,
            subcarrier_offset=0, offset_to_point_a=0, pattern_case="A", mib_payload=[0] * 24, ports=[0], cell_bandwidth_prb=20,
        )
        elements = grid.to_numpy()[0]
        first = int(np.flatnonzero(np.abs(elements).sum(axis=1))[0])
        return elements[first : first + 4]

    def reference(index: int) -> np.ndarray:
        mib = np.zeros(24, np.uint8)
        return reference_ssb.ssb_block(1, mib, sfn=0, half_frame=0, block_index=index, l_max=10, k_ssb=0)

    with pytest.raises(ValueError, match="out of range for SSB pattern A"):
        pbch(9)
    # PSS and SSS are right, and the PBCH is scrambled as one of 8 candidates.
    ours, theirs = reference(1), pbch(1)
    np.testing.assert_allclose(theirs[[0, 2], 56:183], ours[[0, 2], 56:183], atol=2**-8)
    assert not np.allclose(theirs[1], ours[1], atol=0.1)


def test_od_046_nothing_uses_the_channel_access_of_rrc() -> None:
    names = re.compile(r"cp_ext_c[23]|ul_access_cfg_list|channel_access_mode2|channel_?access_?cpext", re.IGNORECASE)
    using = {
        str(path.relative_to(OCUDU)) for folder in ("include", "lib", "apps") for path in (OCUDU / folder).rglob("*")
        if path.suffix in (".h", ".cpp") and names.search(path.read_text(errors="replace"))
    }
    assert using and all("asn1" in Path(path).parts for path in using), sorted(using)


def test_od_047_nothing_sends_test_bits() -> None:
    """No generator of PN sequences anywhere, and a transport block of no bits is not taken."""
    names = re.compile(r"pn_?(9|15|23)\b|test_?model|uncoded_bits", re.IGNORECASE)
    folders = ("include", "lib", "apps")
    using = [
        str(path.relative_to(OCUDU)) for folder in folders for path in (OCUDU / folder).rglob("*")
        if path.suffix in (".h", ".cpp") and names.search(path.read_text(errors="replace"))
    ]
    assert using == []


def test_od_048_redcap_needs_a_narrow_carrier() -> None:
    """The cell configuration refuses the rest, and nothing but the messages of RRC has initial parts for RedCap."""
    rules = " ".join((OCUDU / "lib/du/du_cell_config_validation.cpp").read_text().split())
    assert '"RedCap requires FR1"' in rules
    assert "ran.dl_carrier.carrier_bw <= bs_channel_bandwidth::MHz20" in rules
    own_parts = re.compile(r"init(ial)?_?(dl|ul|downlink|uplink)_?bwp_?red_?cap", re.IGNORECASE)
    using = [
        str(path.relative_to(OCUDU)) for folder in ("include", "lib", "apps") for path in (OCUDU / folder).rglob("*")
        if path.suffix in (".h", ".cpp") and "asn1" not in path.parts and own_parts.search(path.read_text(errors="replace"))
    ]
    assert using == []


def test_od_049_one_k_ssb_for_the_place_and_for_what_pbch_says() -> None:
    def place_and_fifth_bit(k_ssb: int) -> tuple[int, int]:
        grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=12 * 24)
        ocudu_py.DownlinkProcessor().ssb(
            grid=grid, sfn=0, slot_index=0, numerology=1, pci=1, beta_pss_db=0.0, ssb_idx=0, l_max=8, common_scs_khz=30,
            subcarrier_offset=k_ssb, offset_to_point_a=0, pattern_case="C", mib_payload=[0] * 24, ports=[0], cell_bandwidth_prb=24,
        )
        elements = grid.to_numpy()[0]
        first = int(np.flatnonzero(elements[2])[0]) - 56
        read = decode_pbch(elements[2:6, first : first + 240], 1, l_max=8, ssb_index=0, mu=1, n_rb=24, case="C")
        assert read.crc_ok
        return first, int(read.k_ssb_msb)

    assert [place_and_fifth_bit(k_ssb) for k_ssb in (0, 14, 16, 22)] == [(0, 0), (7, 0), (8, 1), (11, 1)]
    assert "class ssb_subcarrier_offset : public bounded_integer<uint8_t, 0, 23>" in read_source("include/ocudu/ran/ssb/ssb_properties.h")
