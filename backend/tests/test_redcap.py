"""RedCap devices on a carrier with normal ones (TS 38.213 §17.1).

Each device knows its own bandwidth parts, so the same cell means DCIs of
different sizes to different devices. ocudu packs a DCI from what one device was
configured with. That is written out here from the fixture's description, and not
read from it, so the editor has to have found out the same.
"""

from __future__ import annotations

import json

import ocudu_py
import pytest
import geniq_reference
from conftest import FIXTURE_DIR
from geniq_backend import load_document
from geniq_backend.generate import EngineRefusal, GridGenerator
from test_dci_payloads import riv
from test_rust_generator import geniq_tx  # noqa: F401

# The sensor has an initial part of 24 blocks and one of 48, in both links.
SENSOR = {"dl_initial": 24, "dl_active": 48, "ul_initial": 24, "ul_active": 48, "dl_bwps": 2, "ul_bwps": 2}
# The phones have the cell's initial parts of 106 blocks. One has another of 80, one also a third of 50.
PHONE = {"dl_initial": 106, "dl_active": 80, "ul_initial": 106, "ul_active": 106, "dl_bwps": 2, "ul_bwps": 1}
THREE = {**PHONE, "dl_bwps": 3}

DL = {"ndi": True, "time": 0}
UL = {"ndi": True, "dai": 3, "ul_sch": 1, "time": 7, "n_scid": 0}
NON_FALLBACK = {"non_fallback": True}
UPLINK = {**NON_FALLBACK, "srs_resources": 1}
# Phone 200 has blocks to keep free in both groups of its part of 80 (TS 38.214 §5.1.4.1), and also uses the fallback
# format. Its PDSCHs are at two times, of which the default table has one, so it has a list of two.
RESERVED = {**PHONE, **NON_FALLBACK, "own_fallback": True, "rm_group1": True, "rm_group2": True, "dl_time_rows": 2}

# (file, slot, RNTI, format, in a common search space, RRC, fields)
GRANTS = [
    ("redcap", 0, 300, "1_1", False, {**SENSOR, **NON_FALLBACK}, {**DL, "bwp": 1, "frequency": riv(48, 0, 48), "mcs": 10, "ports": 3}),
    ("redcap", 0, 200, "1_1", False, {**PHONE, **NON_FALLBACK}, {**DL, "bwp": 1, "frequency": riv(80, 0, 25), "mcs": 12, "ports": 7}),
    ("redcap", 1, 201, "1_1", False, {**THREE, **NON_FALLBACK, "dl_active": 50}, {**DL, "bwp": 2, "frequency": riv(50, 30, 20), "mcs": 15, "ports": 3}),
    ("redcap", 1, 201, "1_1", False, {**THREE, **NON_FALLBACK}, {**DL, "bwp": 1, "frequency": riv(80, 0, 25), "mcs": 6, "ports": 3}),
    ("redcap", 2, 300, "1_0", True, SENSOR, {**DL, "frequency": riv(24, 2, 20), "mcs": 4}),
    # The phone's CORESET begins at block 1 of the initial part, and its PDSCH there too.
    ("redcap", 2, 200, "1_0", True, PHONE, {**DL, "frequency": riv(106, 0, 30), "mcs": 4}),
    ("redcap", 3, 300, "1_1", False, {**SENSOR, **NON_FALLBACK}, {**DL, "bwp": 1, "frequency": riv(48, 0, 48), "mcs": 24, "rv": 3, "ports": 7}),
    ("redcap", 3, 200, "1_1", False, {**PHONE, **NON_FALLBACK}, {**DL, "bwp": 1, "frequency": riv(80, 0, 25), "mcs": 24, "rv": 3, "ports": 7}),
    ("uplink/redcap", 0, 300, "0_1", False, {**SENSOR, **UPLINK}, {**UL, "bwp": 1, "frequency": riv(48, 0, 40), "mcs": 10, "ports": 2}),
    ("uplink/redcap", 0, 200, "0_1", False, {**PHONE, **UPLINK}, {**UL, "frequency": riv(106, 0, 30), "mcs": 12, "ports": 2}),
    ("uplink/redcap", 1, 300, "0_0", True, SENSOR, {"ndi": True, "time": 7, "frequency": riv(24, 3, 16), "mcs": 6}),
    ("uplink/redcap", 1, 200, "0_0", True, PHONE, {"ndi": True, "time": 7, "frequency": riv(106, 70, 20), "mcs": 6}),
    # The first bit of the rate matching indicator is group 1's (TS 38.212 §7.3.1.2.2).
    *(
        ("reserved-blocks", slot, 200, "1_1", False, RESERVED, {**DL, "bwp": 1, "frequency": riv(80, 0, 80), **fields})
        for slot, fields in [
            (0, {"mcs": 10, "ports": 3, "rate_matching": 0b10}),
            (1, {"mcs": 12, "ports": 7, "rate_matching": 0b01}),
            (2, {"mcs": 14, "ports": 3, "rate_matching": 0b00}),
            (3, {"mcs": 14, "ports": 3, "rate_matching": 0b11}),
        ]
    ),
    ("reserved-blocks", 4, 200, "1_0", False, RESERVED, {**DL, "frequency": riv(80, 0, 60), "mcs": 6}),
    # The part of 50 has none in a group, so the field is not there.
    ("reserved-blocks", 5, 201, "1_1", False, {**THREE, **NON_FALLBACK, "dl_active": 50}, {**DL, "bwp": 2, "frequency": riv(50, 0, 50), "mcs": 9, "ports": 3}),
    ("reserved-blocks", 6, 200, "1_1", False, RESERVED, {**DL, "bwp": 1, "frequency": riv(80, 0, 80), "mcs": 9, "ports": 3, "rate_matching": 0b01}),
    ("reserved-blocks", 6, 300, "1_1", False, {**SENSOR, **NON_FALLBACK, "dl_time_rows": 1}, {**DL, "bwp": 1, "frequency": riv(48, 9, 12), "mcs": 8, "ports": 3}),
    ("reserved-blocks", 10, 200, "1_1", False, RESERVED, {**DL, "bwp": 1, "time": 1, "frequency": riv(80, 0, 80), "mcs": 9, "ports": 7, "rate_matching": 0b00}),
]


def payloads(file: str) -> list[tuple[int, int, str, str]]:
    document = json.loads((FIXTURE_DIR / f"{file}.json").read_text())
    return [
        (slot["absoluteSlot"], dci["RNTI"], dci["dciFormat"], dci["Payload"])
        for slot in document["fapi"]["slots"]
        for pdu in slot["dlTti"]["pdus"]
        for dci in pdu.get("dci", [])
    ]


@pytest.mark.parametrize("file", ["redcap", "uplink/redcap", "reserved-blocks"])
def test_every_device_gets_dcis_of_its_own_size(file) -> None:
    expected = [
        (slot, rnti, dci_format, ocudu_py.pack_dci(dci_format, common, rrc, fields))
        for name, slot, rnti, dci_format, common, rrc, fields in GRANTS
        if name == file
    ]
    assert payloads(file) == expected


def test_the_receive_buffer_is_that_of_the_device() -> None:
    """TBS_LBRM from TS 38.212 §5.4.2.1, worked out by hand: 66 blocks and two layers against 107 and four."""
    document = json.loads((FIXTURE_DIR / "redcap.json").read_text())
    pdus = [pdu for slot in document["fapi"]["slots"] for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "PDSCH"]
    assert {(pdu["RNTI"], pdu["tbsLbrm"]) for pdu in pdus} == {(300, 114776), (200, 368872), (201, 368872)}
    # In the last slot it matters: fewer coded bits are kept than there are, so N_ref < N, and version 3 begins earlier.
    sensor = pdus[-2]
    assert (sensor["RNTI"], sensor["rvIndex"]) == (300, 3)
    code_blocks = -(-(sensor["TBSize"] + 24) // (8448 - 24))
    assert 3 * sensor["tbsLbrm"] // (2 * code_blocks) < 66 * 384 < 3 * 368872 // (2 * code_blocks)


def test_a_pdsch_keeps_off_what_its_device_was_told_to() -> None:
    """The blocks and symbols are those of the patterns in the fixture's description, on in the slots it says."""
    document = json.loads((FIXTURE_DIR / "reserved-blocks.json").read_text())
    avoided = {
        (slot["absoluteSlot"], pdu["RNTI"]): sorted((p["rbStart"], p["rbSize"], p["symbPos"]) for p in pdu["rateMatchPatterns"])
        for slot in document["fapi"]["slots"]
        for pdu in slot["dlTti"]["pdus"]
        if pdu["pduType"] == "PDSCH"
    }
    even = [(10, 5, "00000000111000"), (20, 1, "00000000111000")]
    odd = [(10, 5, "00000000000011"), (20, 1, "00000000000011")]
    second = [(40, 12, "00011110000000")]
    assert avoided == {
        (0, 200): even, (1, 200): second, (2, 200): [], (3, 200): odd + second, (4, 200): even + second, (5, 201): [],
        (6, 200): second, (6, 300): [], (10, 200): [(33, 21, "00111100111100")],
    }


def only_ssbs(document: dict) -> list[dict]:
    """Takes all other channels away, and returns the SSBs that are for RedCap devices."""
    own = []
    for slot in document["fapi"]["slots"]:
        pdus = [pdu for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB"]
        slot["dlTti"] = {"nPDUs": len(pdus), "pdus": pdus}
        own += [pdu for pdu in pdus if "MibSubcarrierOffset" in pdu]
    return own


def test_the_backend_leaves_an_ssb_that_ocudu_cannot_send(tmp_path) -> None:
    document = json.loads((FIXTURE_DIR / "beyond-ocudu/redcap-ssb.json").read_text())
    assert {pdu["SsbSubcarrierOffset"] for pdu in only_ssbs(document)} == {0, 4}
    (tmp_path / "document.json").write_text(json.dumps(document))
    with pytest.raises(EngineRefusal, match="OD-049"):
        list(GridGenerator(load_document(tmp_path / "document.json"), seed=1).generate())


@pytest.mark.parametrize(("name", "right", "wrong"), [("redcap-ssb", 31, (0, 15, 24, 30)), ("redcap-ssb-fr2", 15, (3, 12, 14, 31))])
def test_an_ssb_without_sib1_can_say_nothing_else(geniq_tx, tmp_path, name, right, wrong) -> None:  # noqa: F811
    """Other values say where another SSB is, or are reserved (TS 38.213 §13)."""
    document = json.loads((FIXTURE_DIR / f"{name}.json").read_text())
    own = only_ssbs(document)
    assert {pdu["MibSubcarrierOffset"] for pdu in own} == {right}
    slot = next(slot for slot in document["fapi"]["slots"] if own[0] in slot["dlTti"]["pdus"])
    for value in (right, *wrong):
        own[0]["MibSubcarrierOffset"] = value
        (tmp_path / "document.json").write_text(json.dumps(document))
        result = geniq_tx("grid", tmp_path / "document.json", tmp_path / "grid")
        if value == right:
            assert result.returncode == 0, result.stderr
            geniq_reference.generate_slot(document, slot)
            continue
        assert result.returncode != 0 and "MibSubcarrierOffset" in result.stderr
        with pytest.raises(ValueError, match="MibSubcarrierOffset"):
            geniq_reference.generate_slot(document, slot)
