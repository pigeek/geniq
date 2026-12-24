"""Refusing a projection that would otherwise abort the process.

The waveform document is a plain JSON file, and nothing between the editor and
the generator re-checks it. That would be a mild problem if a bad value produced
an exception — but ocudu asserts rather than throwing, so an out-of-range field
takes the whole interpreter down with a core dump and no indication of which
slot or PDU was at fault.

These tests are the guarantee that a hand-edited document produces a *sentence*
instead. Each one names a field a person could plausibly mistype, and asserts
both that it is refused and that the message says where and why.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, Callable

import pytest

from conftest import FIXTURE_DIR
from geniq_backend import load_document
from geniq_backend.validate import (
    ProjectionError,
    errors,
    raise_for_errors,
    validate_projection,
)

FIXTURE = FIXTURE_DIR / "fdd-qpsk.json"


@pytest.fixture
def projection() -> dict[str, Any]:
    return json.loads(FIXTURE.read_text())["fapi"]


def first_pdsch(fapi: dict[str, Any]) -> dict[str, Any]:
    for slot in fapi["slots"]:
        for pdu in slot["dlTti"]["pdus"]:
            if pdu["pduType"] == "PDSCH":
                return pdu
    raise AssertionError("the fixture has no PDSCH")


def first_pdcch(fapi: dict[str, Any]) -> dict[str, Any]:
    for slot in fapi["slots"]:
        for pdu in slot["dlTti"]["pdus"]:
            if pdu["pduType"] == "PDCCH":
                return pdu
    raise AssertionError("the fixture has no PDCCH")


# ---- A good document passes ----


def test_every_shipped_fixture_is_clean(any_document_path: Path) -> None:
    """Whatever the editor exports must survive its own backend's checks."""
    fapi = json.loads(any_document_path.read_text())["fapi"]
    assert errors(validate_projection(fapi)) == []


def test_a_clean_projection_raises_nothing(projection: dict[str, Any]) -> None:
    assert raise_for_errors(projection) is not None


# ---- Each mistake is named ----


CASES: list[tuple[str, Callable[[dict[str, Any]], None], str]] = [
    ("rbSize past the carrier", lambda f: first_pdsch(f).__setitem__("rbSize", 5000), "runs past the 52-block bandwidth part"),
    ("negative rbStart", lambda f: first_pdsch(f).__setitem__("rbStart", -1), "positive extent"),
    ("symbols past the slot", lambda f: first_pdsch(f).__setitem__("NrOfSymbols", 40), "run past the 14"),
    ("unknown modulation", lambda f: first_pdsch(f).__setitem__("modulation", "3QAM"), "unknown modulation"),
    ("TBS not byte-aligned", lambda f: first_pdsch(f).__setitem__("TBSize", 1001), "whole number of bytes"),
    ("TBS zero", lambda f: first_pdsch(f).__setitem__("TBSize", 0), "positive bit count"),
    ("DMRS mask not binary", lambda f: first_pdsch(f).__setitem__("dlDmrsSymbPos", "abcd"), "bitmap of the slot's 14 symbols"),
    ("DMRS mask empty of pilots", lambda f: first_pdsch(f).__setitem__("dlDmrsSymbPos", "0" * 14), "no channel estimate"),
    ("DMRS mask too long", lambda f: first_pdsch(f).__setitem__("dlDmrsSymbPos", "1" * 20), "bitmap of the slot's 14 symbols"),
    ("bad DMRS config type", lambda f: first_pdsch(f).__setitem__("dmrsConfigType", 7), "must be 1 or 2"),
    ("too many CDM groups", lambda f: first_pdsch(f).__setitem__("numDmrsCdmGrpsNoData", 3), "must be 1..2"),
    ("unknown PDU type", lambda f: first_pdsch(f).__setitem__("pduType", "PDQQ"), "unknown downlink PDU type"),
    ("bad aggregation level", lambda f: first_pdcch(f)["dci"][0].__setitem__("AggregationLevel", 5), "must be one of"),
    ("DCI payload not binary", lambda f: first_pdcch(f)["dci"][0].__setitem__("Payload", "hello"), "binary string"),
    ("DCI length disagrees", lambda f: first_pdcch(f)["dci"][0].__setitem__("PayloadSizeBits", 999), "carries"),
    ("mu and SCS disagree", lambda f: f["cellConfig"].__setitem__("SubcarrierSpacing", 120), "does not match mu"),
    ("carrier too wide", lambda f: f["cellConfig"].__setitem__("carrierBandwidthRb", 400), "must be 1..275"),
    ("PCI out of range", lambda f: f["cellConfig"].__setitem__("physCellId", 5000), "must be 0..1007"),
    ("BWP past the carrier", lambda f: first_pdsch(f).__setitem__("BWPSize", 60), "runs past the 52-block carrier"),
    ("code rate above one", lambda f: first_pdsch(f).__setitem__("targetCodeRate", 1.5), "between 0 and 1"),
    ("unknown VRB mapping", lambda f: first_pdsch(f).__setitem__("pdschTransType", "shuffled"), "transmission type"),
    ("bundle of three", lambda f: first_pdsch(f).__setitem__("VRBtoPRBBundleSize", 3), "must be 2 or 4"),
    ("CORESET#0 outside the BWP", lambda f: first_pdsch(f).update(pdschTransType="interleavedCommon", coresetStartPoint=50),
     "not inside the 52-block bandwidth part"),
    ("CORESET#0 starting outside the BWP", lambda f: first_pdsch(f).update(
        pdschTransType="interleavedCommon", coresetStartPoint=60), "do not describe a grant"),
    # Interleaving moves VRB 46 to block 52, the first one outside. ocudu lets it through (OD-010).
    ("one interleaved block past the BWP", lambda f: first_pdsch(f).update(
        pdschTransType="interleavedCommon", coresetStartPoint=4, initialDlBwpSize=52, rbStart=46, rbSize=1),
     "not inside the 52-block bandwidth part"),
    ("common grant past the initial BWP", lambda f: first_pdsch(f).update(
        pdschTransType="nonInterleavedCommon", initialDlBwpSize=24, rbStart=20, rbSize=5), "24 blocks a common grant"),
    ("short RBG bitmap", lambda f: first_pdsch(f).update(resourceAlloc=0, rbgSize=4, rbBitmap="101"),
     "13 resource block groups"),
    ("two ports for one layer", lambda f: first_pdsch(f).__setitem__("dmrsPorts", 3), "selects 2 port(s) for 1 layer(s)"),
    ("port beyond single-symbol DMRS", lambda f: first_pdsch(f).__setitem__("dmrsPorts", 16), "4 ports of DMRS type 1"),
    ("two codewords on one layer", lambda f: first_pdsch(f).__setitem__(
        "secondCodeword", {k: first_pdsch(f)[k] for k in ("modulation", "TBSize", "targetCodeRate", "rvIndex")}),
     "1 layers take one codeword"),
    ("rate matching past the carrier", lambda f: first_pdsch(f).__setitem__(
        "rateMatchPatterns", [{"rbStart": 40, "rbSize": 20, "rbStep": 1, "reMask": "1" * 12, "symbPos": "0" * 14}]),
     "not inside the 52-block carrier"),
    ("PT-RS density three", lambda f: first_pdsch(f).__setitem__(
        "ptrs", {"PTRSTimeDensity": 3, "PTRSFreqDensity": 2, "PTRSReOffset": 0}), "PTRSTimeDensity"),
    ("CORESET bitmap in hex", lambda f: first_pdcch(f).__setitem__("FreqDomainResource", "FF"), "45 bits"),
    ("empty CORESET", lambda f: first_pdcch(f).__setitem__("FreqDomainResource", "0" * 45), "selects no resource blocks"),
    ("CCEs past the CORESET", lambda f: first_pdcch(f)["dci"][0].__setitem__("CceIndex", 4), "run past the 4"),
    ("REGs that do not interleave", lambda f: first_pdcch(f).__setitem__("InterleaverSize", 3), "do not divide"),
    ("L_max of five", lambda f: f["cellConfig"].update(ssbConfig={**f["cellConfig"]["ssbConfig"], "enabled": True, "Lmax": 5}),
     "4, 8 or 64"),
    ("DMRS type A position", lambda f: f["cellConfig"].__setitem__("dmrsTypeAPosition", 4), "2 or 3"),
    ("bad cyclic prefix", lambda f: f["cellConfig"].__setitem__("CyclicPrefix", "short"), "'normal' or 'extended'"),
]


@pytest.mark.parametrize("label,mutate,expected", CASES, ids=[c[0] for c in CASES])
def test_a_hand_edit_is_refused_by_name(
    projection: dict[str, Any], label: str, mutate: Callable[[dict[str, Any]], None], expected: str
) -> None:
    mutate(projection)
    with pytest.raises(ProjectionError) as excinfo:
        raise_for_errors(projection)
    assert expected in str(excinfo.value), f"{label}: message did not explain the problem"


def test_the_message_locates_the_slot(projection: dict[str, Any]) -> None:
    """"Something is wrong" is not useful on a twenty-slot waveform."""
    slot = projection["slots"][3]
    pdu = next(p for p in slot["dlTti"]["pdus"] if p["pduType"] == "PDSCH")
    pdu["rbSize"] = 9999
    with pytest.raises(ProjectionError) as excinfo:
        raise_for_errors(projection)
    assert f"slot {slot['SFN']}.{slot['Slot']}" in str(excinfo.value)


def test_all_problems_are_reported_at_once(projection: dict[str, Any]) -> None:
    """Fixing a document one error per run is a miserable loop."""
    first_pdsch(projection)["rbSize"] = 9999
    projection["cellConfig"]["physCellId"] = 5000
    with pytest.raises(ProjectionError) as excinfo:
        raise_for_errors(projection)
    assert len(excinfo.value.findings) >= 2


# ---- CSI-RS and PRS ----


@pytest.mark.parametrize(
    ("kind", "field", "value"),
    [
        ("CSI-RS", "CSIType", "SRS"),
        ("CSI-RS", "Row", 19),
        ("CSI-RS", "CDMType", "cdm8-FD2-TD4"),
        ("CSI-RS", "FreqDensity", "dot5-even"),  # row 1 is always 3
        ("CSI-RS", "FreqDomain", "0110"),  # one bit of four
        ("CSI-RS", "FreqDomain", "010000"),
        ("CSI-RS", "SymbL0", 14),
        ("CSI-RS", "ScrambId", 1024),
        ("CSI-RS", "NrOfRBs", 300),
        ("PRS", "CombSize", 3),
        ("PRS", "NrOfSymbols", 6),  # not with comb size 2 from symbol 9 on
        ("PRS", "CombOffset", 12),
        ("PRS", "SequenceId", 4096),
        ("PRS", "symbPos", "11"),
        ("PRS", "StartRB", 40),
    ],
)
def test_reference_signals_are_checked_against_their_tables(kind: str, field: str, value: Any) -> None:
    """Most of these end the process if they reach ocudu, which only asserts on them."""
    projection = json.loads((FIXTURE_DIR / "reference-signals.json").read_text())["fapi"]
    assert not raise_for_errors(projection)
    pdu = next(p for slot in projection["slots"] for p in slot["dlTti"]["pdus"] if p["pduType"] == kind)
    pdu[field] = value
    if field == "NrOfSymbols":
        pdu["StartSymbolIndex"] = 9
    with pytest.raises(ProjectionError, match={"CombSize": "comb size", "StartRB": "NrOfRBs"}.get(field, field)):
        raise_for_errors(projection)


# ---- Warnings inform without refusing ----


def test_a_missing_transport_block_warns(projection: dict[str, Any]) -> None:
    for slot in projection["slots"]:
        slot["txData"]["pdus"] = []
    warnings = raise_for_errors(projection)
    assert any("filled deterministically" in str(w) for w in warnings)


# ---- Test bits instead of a transport block or a DCI ----


def with_test_bits(fapi: dict[str, Any]) -> dict[str, Any]:
    first_pdsch(fapi).update(pn23Start=0, TBSize=0)
    first_pdcch(fapi)["dci"][0].update(pn23Start=0, Payload="", PayloadSizeBits=0)
    fapi["slots"][0]["txData"] = {"nPDUs": 0, "pdus": []}
    return fapi


def test_test_bits_need_no_transport_block(projection: dict[str, Any]) -> None:
    assert validate_projection(with_test_bits(projection)) == []


@pytest.mark.parametrize(
    ("pdu", "field", "value"),
    [("PDSCH", "pn23Start", -1), ("PDSCH", "TBSize", 1672), ("DCI", "pn23Start", -1), ("DCI", "Payload", "0101")],
)
def test_test_bits_leave_nothing_else_to_send(projection: dict[str, Any], pdu: str, field: str, value: Any) -> None:
    fapi = with_test_bits(projection)
    (first_pdsch(fapi) if pdu == "PDSCH" else first_pdcch(fapi)["dci"][0])[field] = value
    assert [f.field.rsplit(".")[-1] for f in errors(validate_projection(fapi))] == [field]


# ---- The generator refuses too ----


def test_the_generator_refuses_rather_than_aborting(tmp_path: Path) -> None:
    """The point of the whole module.

    Before this check existed, an oversized ``rbSize`` reached ocudu's resource
    grid, tripped ``report_fatal_error`` and killed the interpreter with a core
    dump — no traceback, no field name, nothing to act on.
    """
    from geniq_backend.generate import GenerationError, GridGenerator

    document = json.loads(FIXTURE.read_text())
    first_pdsch(document["fapi"])["rbSize"] = 5000
    path = tmp_path / "broken.json"
    path.write_text(json.dumps(document))

    with pytest.raises(GenerationError, match="runs past the 52-block bandwidth part"):
        GridGenerator(load_document(path), seed=0)


def test_a_good_document_still_generates() -> None:
    from geniq_backend.generate import GridGenerator

    generator = GridGenerator(load_document(FIXTURE), seed=0)
    assert list(generator.generate())


@pytest.mark.parametrize(("bits", "level", "fits"), [(84, 1, True), (85, 1, False), (140, 2, True), (141, 8, False), (11, 1, False)])
def test_a_dci_has_to_fit_its_control_channel_elements(projection, bits: int, level: int, fits: bool) -> None:
    pdcch = first_pdcch(projection)
    pdcch["dci"][0].update(Payload="1" * bits, PayloadSizeBits=bits, AggregationLevel=level)
    assert any(f.field == "DCI.Payload" for f in validate_projection(projection)) is not fits


@pytest.mark.parametrize(("mhz", "mu", "offset", "legal"), [(3500, 1, 3, False), (3500, 1, 4, True), (28000, 3, 3, False), (28000, 3, 2, True), (28000, 2, 3, True),
                                                       (3500, 2, 3, True), (60000, 3, 6, False), (60000, 3, 8, True)])
def test_the_ssb_offset_has_a_unit_per_frequency_range(projection, mhz: float, mu: int, offset: int, legal: bool) -> None:
    """15 kHz blocks in FR1 and 60 kHz blocks in FR2 (TS 38.211 §4.4.4.2).

    The common grid of a 60 kHz carrier in FR1 has 15 kHz, and that above 52.6 GHz the SSB's own, here 480 (§7.4.3.1).
    """
    projection["cellConfig"].update(carrierCentreFrequencyMHz=mhz, mu=mu)
    if mhz == 60000:
        projection["cellConfig"]["ssbConfig"]["ssbCase"] = "F"
    projection["cellConfig"]["ssbConfig"]["ssbOffsetPointA"] = offset
    projection["cellConfig"]["ssbConfig"]["enabled"] = True
    findings = [f for f in validate_projection(projection) if f.field == "ssbOffsetPointA"]
    assert not findings if legal else findings


@pytest.mark.parametrize(
    ("carrier", "spacing", "slot", "start", "count", "field"),
    [
        (15, 30, 0, 2, 2, None), (30, 15, 0, 4, 8, None), (60, 15, 0, 8, 16, None), (120, 960, 1, 0.25, 0.5, None),
        (15, 30, 0, 2.25, 2, "SSB.StartSymbolIndex"), (30, 15, 0, 5, 8, "SSB.StartSymbolIndex"), (15, 30, 0, 14, 2, "SSB.StartSymbolIndex"),
        (15, 30, 0, 2, 4, "SSB.NrOfSymbols"),
        # The last slot of a subframe has no next one to go on in.
        (60, 15, 3, 2, 16, "SSB.NrOfSymbols"), (15, 60, 0, 2, 1, "SSB.ssbSubcarrierSpacing"),
    ],
)
def test_an_ssb_has_symbols_of_its_own(projection, carrier, spacing, slot, start, count, field) -> None:
    mu = (carrier // 15).bit_length() - 1
    projection["cellConfig"].update(mu=mu, SubcarrierSpacing=carrier)
    projection["slots"] = projection["slots"][:1]
    projection["slots"][0]["Slot"] = slot
    projection["slots"][0]["dlTti"]["pdus"] = [{
        "pduType": "SSB", "ssbSubcarrierSpacing": spacing, "StartSymbolIndex": start, "NrOfSymbols": count, "rbStart": 0, "rbSize": 20,
    }]
    found = {f.field for f in validate_projection(projection) if f.field.startswith("SSB")}
    assert found == ({field} if field else set())
