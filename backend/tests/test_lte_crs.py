"""PDSCH next to an LTE carrier: which elements it leaves to LTE, and where its DM-RS go.

The editor turns the description of an LTE carrier into rate-match patterns. The
reference finds the same elements from TS 36.211, one by one instead of block by
block. That both generators then stay off them is `test_rust_generator.py`'s.
"""

from __future__ import annotations

import json
from typing import Any

import numpy as np
import pytest

from conftest import FIXTURE_DIR
from geniq_reference.lte import crs_elements, mbsfn_subframes
from geniq_reference.pdsch import allocated_symbols, physical_blocks, subcarriers_of, unavailable_elements
from geniq_reference.slot import slot_context

DOCUMENTS = ["lte-crs", "beyond-ocudu/lte-crs"]


def pdschs(name: str) -> tuple[dict[str, Any], list[tuple[dict[str, Any], dict[str, Any], dict[str, Any]]]]:
    """The document, and each slot with its PDSCH as drawn and as a PDU."""
    document = json.loads((FIXTURE_DIR / f"{name}.json").read_text())
    out = []
    for authored, slot in zip(document["waveform"]["slots"], document["fapi"]["slots"], strict=True):
        params = next(a["params"] for a in authored["allocations"] if a["type"] == "PDSCH")
        pdu = next(p for p in slot["dlTti"]["pdus"] if p["pduType"] == "PDSCH")
        out.append((slot, params, pdu))
    return document, out


@pytest.mark.parametrize("name", DOCUMENTS)
def test_the_patterns_are_ltes_elements(name: str) -> None:
    document, slots = pdschs(name)
    config = document["waveform"]["config"]
    with_crs = 0
    for slot, params, pdu in slots:
        ctx = slot_context(document, slot, 1)
        mine = np.zeros((14, 12 * config["nRB"]), dtype=bool)
        mine[np.ix_(list(allocated_symbols(ctx, pdu)), subcarriers_of(ctx, physical_blocks(ctx, pdu)))] = True

        crs = np.zeros_like(mine)
        for lte in config["lteCrs"] if params["avoidLteCrs"] else []:
            for symbol, k in crs_elements(lte, config["duplexMode"], slot["SFN"], slot["Slot"]):
                if 0 <= (at := k - 12 * config["offsetToCarrier"]) < mine.shape[1]:
                    crs[symbol, at] = True
        # The CORESET is reserved in whole blocks, and CSI-RS as its own PDU says.
        others = unavailable_elements(ctx, {"rateMatchPatterns": [p for p in pdu["rateMatchPatterns"] if p["reMask"] == "1" * 12]})
        for other in (p for p in slot["dlTti"]["pdus"] if p["pduType"] == "CSI-RS"):
            for symbol, k in csi_rs_elements(other):
                others[symbol, k] = True
        got = unavailable_elements(ctx, pdu)
        assert np.array_equal(got & mine, (crs | others) & mine), f"slot {slot['SFN']}.{slot['Slot']}"
        with_crs += bool((crs & mine).any())
    assert with_crs >= 6


def csi_rs_elements(pdu: dict[str, Any]) -> list[tuple[int, int]]:
    """Rows 3 and 4 with one bit set, over the whole carrier (TS 38.211 Table 7.4.1.5.3-1): two or four subcarriers in a row."""
    bit = pdu["FreqDomain"].index("1")
    first, count = {3: (2 * bit, 2), 4: (4 * bit, 4)}[pdu["Row"]]
    blocks = range(pdu["StartRB"], pdu["StartRB"] + pdu["NrOfRBs"])
    return [(pdu["SymbL0"], 12 * rb + first + i) for rb in blocks for i in range(count)]


def test_the_dmrs_clear_ltes_symbols() -> None:
    """TS 38.211 §7.4.1.1.2, by hand. LTE has CRS on symbols 0, 4, 7 and 11."""
    _, slots = pdschs("lte-crs")
    assert [[i for i, bit in enumerate(pdu["dlDmrsSymbPos"]) if bit == "1"] for _, _, pdu in slots] == [
        [3],
        [3, 12],  # additionalDMRS-DL-Alt: not on 11
        [5, 12],  # 10 symbols from 4: both would be on LTE's, so both move
        [5, 12],  # 9 symbols never move, and here they need not
        [2, 9],  # 10 symbols from 2 meet none
        [3],
        [3, 11],  # no such capability
        [3, 11],  # nobody told this UE of LTE
    ]


def test_mbsfn_subframes_by_hand() -> None:
    """TS 36.331: which bit is which subframe, and in which frames."""
    one = {"mbsfn": [{"period": 2, "offset": 1, "allocation1": "100001", "allocation2": "01"}]}
    assert [mbsfn_subframes(one, "FDD", frame) for frame in (0, 1, 3)] == [set(), {1, 8, 9}, {1, 8, 9}]
    four = {"mbsfn": [{"period": 8, "offset": 6, "allocation1": "00001" + "10000" + "0" * 5 + "01000" + "1111"}]}
    assert [mbsfn_subframes(four, "TDD", frame) for frame in (5, 6, 7, 8, 9, 10)] == [set(), {9}, {3}, set(), {4}, set()]


def test_crs_elements_by_hand() -> None:
    """Figure 6.10.1.2-1: every sixth subcarrier per port, moved by three from one symbol to the next."""
    cell = {"carrierFreqDL": 100, "carrierBandwidthDL": 6, "nrofCrsPorts": 1, "vShift": 1}
    got = crs_elements(cell, "FDD", 0, 0)
    # From subcarrier 64 up to the centre at 100, then from 101.
    assert sorted(k for symbol, k in got if symbol == 0) == [65, 71, 77, 83, 89, 95, 102, 108, 114, 120, 126, 132]
    assert sorted(k for symbol, k in got if symbol == 4) == [68, 74, 80, 86, 92, 98, 105, 111, 117, 123, 129, 135]
    assert {symbol for symbol, _ in got} == {0, 4, 7, 11}
    four = crs_elements(cell | {"nrofCrsPorts": 4}, "FDD", 0, 0)
    assert {symbol for symbol, _ in four} == {0, 1, 4, 7, 8, 11}
    assert np.unique([symbol for symbol, _ in four], return_counts=True)[1].tolist() == [24] * 6
    mbsfn = cell | {"nrofCrsPorts": 4, "mbsfn": [{"period": 1, "offset": 0, "allocation1": "100000"}]}
    assert {symbol for symbol, _ in crs_elements(mbsfn, "FDD", 0, 1)} == {0, 1}
    assert {symbol for symbol, _ in crs_elements(mbsfn | {"nrofCrsPorts": 2}, "FDD", 0, 1)} == {0}
    assert {symbol for symbol, _ in crs_elements(cell, "FDD", 0, 0, nof_symbols=12)} == {0, 3, 6, 9}
