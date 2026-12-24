"""The DCIs the editor writes, against ocudu's packer.

A DCI has no redundancy a receiver could notice a mistake by: every bit string is
a valid grant of something. So the payloads are compared with ones that ocudu
packs from the same grants. What each device was configured with, and the value
of every field, are written out here from TS 38.212 §7.3.1 and TS 38.214, not read
from the document. What ocudu cannot pack (OD-039) is worked out bit by bit in
``src/domain/dci.test.ts``.
"""

from __future__ import annotations

import json

import ocudu_py
import pytest
from conftest import FIXTURE_DIR


def riv(size: int, start: int, length: int) -> int:
    """TS 38.214 §5.1.2.2.2."""
    if length - 1 <= size // 2:
        return size * (length - 1) + start
    return size * (size - length + 1) + (size - 1 - start)


# An initial bandwidth part of 24 resource blocks and an active one of 51 in each link.
CELL = {"dl_initial": 24, "dl_active": 51, "ul_initial": 24, "ul_active": 51, "dl_bwps": 2, "ul_bwps": 2}
OWN_FALLBACK = {**CELL, "own_fallback": True}
CODEBOOK = {
    **CELL, "non_fallback": True, "srs_ports": 4, "max_rank": 2, "hopping": True, "csi_request_bits": 1, "interleaver": True,
}
EVERYTHING = {**CELL, "own_fallback": True, "non_fallback": True, "srs_resources": 1}
# 51 blocks from common resource block 5 on are 13 groups of four, the first and last of them cut.
GROUPS = {
    **CELL, "non_fallback": True, "srs_resources": 1, "ul_allocation": "dynamic", "dl_allocation": "dynamic", "ul_rbgs": 13, "dl_rbgs": 13,
    "ul_dmrs_type": 2, "dl_dmrs_type": 2, "zp_sets": 2,
}
OWN_TIMES = {**CELL, "non_fallback": True, "srs_resources": 1, "transform_precoding": True, "ul_time_rows": 2, "dl_time_rows": 2}

# What 0_1 and 1_1 always have here: the second bandwidth part, new data, no HARQ-ACK (TS 38.213 §9.1.3).
UL = {"bwp": 1, "ndi": True, "dai": 3, "ul_sch": 1}
DL = {"bwp": 1, "ndi": True}

# (slot, RNTI, format, in a common search space, RRC, fields)
GRANTS = [
    (0, 100, "0_0", False, OWN_FALLBACK, {"frequency": riv(51, 5, 20), "time": 7, "mcs": 10, "ndi": True, "rv": 2, "harq": 3}),
    (0, 100, "1_0", False, OWN_FALLBACK, {"frequency": riv(51, 0, 30), "time": 0, "mcs": 9, "ndi": False, "harq": 7}),
    # Two layers with TPMI 7: Table 7.3.1.1.2-2 has 20 to 27 for two layers with TPMI 6 to 13.
    (1, 101, "0_1", False, CODEBOOK, {
        **UL, "frequency": riv(51, 0, 25), "time": 7, "hopping_flag": 0, "mcs": 12, "precoding": 21, "ports": 2,
        "csi_request": 0, "n_scid": 0,
    }),
    (1, 101, "1_1", False, CODEBOOK, {
        **DL, "frequency": riv(51, 10, 20), "time": 0, "interleaved": True, "mcs": 14, "ports": 7, "tci": 5, "n_scid": 1,
    }),
    # One layer with TPMI 13: 32 to 47 are TPMI 12 to 27. The first of four hopping offsets.
    (2, 101, "0_1", False, CODEBOOK, {
        **UL, "frequency": riv(51, 3, 9), "hop_bits": 2, "hop": 0, "time": 7, "hopping_flag": 1, "mcs": 6, "harq": 9, "precoding": 33,
        "ports": 2, "csi_request": 0, "n_scid": 1,
    }),
    # Six HARQ-ACK bits are 2 modulo 4, which the index says as 1. A CSI report.
    (3, 101, "0_1", False, CODEBOOK, {
        **UL, "frequency": riv(51, 0, 51), "time": 7, "hopping_flag": 0, "mcs": 8, "dai": 1, "precoding": 0, "ports": 2,
        "csi_request": 1, "n_scid": 0,
    }),
    (3, 101, "1_1", False, CODEBOOK, {**DL, "frequency": riv(51, 24, 20), "time": 0, "interleaved": False, "mcs": 5, "rv": 3, "ports": 3}),
    # Counted over the 24 blocks of the initial bandwidth part; 1_0 from the CORESET's first block, which is 1.
    (4, 102, "0_0", True, CELL, {"frequency": riv(24, 2, 4), "hop_bits": 2, "hop": 0, "time": 7, "mcs": 4, "ndi": True}),
    (4, 102, "1_0", True, CELL, {"frequency": riv(24, 1, 20), "time": 0, "interleaved": True, "mcs": 4, "ndi": True}),
    # Two active blocks for each initial one (TS 38.214 §5.1.2.2.2, §6.1.2.2.2).
    (5, 103, "0_0", False, EVERYTHING, {"frequency": riv(24, 2, 8), "time": 10, "mcs": 7, "ndi": True}),
    (5, 103, "1_0", False, EVERYTHING, {"frequency": riv(24, 4, 15), "time": 0, "mcs": 3, "ndi": True}),
    (6, 103, "0_1", False, EVERYTHING, {**UL, "frequency": riv(51, 0, 40), "time": 0, "mcs": 11, "ports": 2, "n_scid": 0}),
    (6, 103, "1_1", False, EVERYTHING, {**DL, "frequency": riv(51, 2, 40), "time": 0, "mcs": 11, "ports": 7}),
    # B248 and 6D00, of which the first 13 bits count.
    (7, 104, "0_1", False, GROUPS, {
        **UL, "dynamic_type": 0, "frequency": 0b1011001001001, "time": 7, "mcs": 9, "ports": 2, "n_scid": 0,
    }),
    (7, 104, "1_1", False, GROUPS, {**DL, "dynamic_type": 0, "frequency": 0b0110110100000, "time": 0, "mcs": 9, "zp_trigger": 0, "ports": 6}),
    (8, 104, "0_1", False, GROUPS, {**UL, "dynamic_type": 1, "frequency": riv(51, 7, 9), "time": 7, "mcs": 9, "ports": 10, "n_scid": 0}),
    (8, 104, "1_1", False, GROUPS, {**DL, "dynamic_type": 1, "frequency": riv(51, 7, 9), "time": 0, "mcs": 9, "zp_trigger": 2, "ports": 13}),
    # Two rows of a list each, in the order they come: K0 = 1, then 0; K2 = 4, then 3.
    (9, 105, "1_1", False, OWN_TIMES, {**DL, "frequency": riv(51, 0, 25), "time": 0, "mcs": 7, "ports": 3}),
    (9, 105, "0_1", False, OWN_TIMES, {**UL, "frequency": riv(51, 0, 25), "time": 0, "mcs": 7, "ports": 0}),
    (11, 105, "1_1", False, OWN_TIMES, {**DL, "frequency": riv(51, 0, 25), "time": 1, "mcs": 7, "ports": 3}),
    (11, 105, "0_1", False, OWN_TIMES, {**UL, "frequency": riv(51, 25, 25), "time": 1, "mcs": 7, "ports": 0}),
]


@pytest.fixture(scope="module")
def payloads() -> dict[tuple[int, int, str], str]:
    document = json.loads((FIXTURE_DIR / "uplink" / "grants.json").read_text())
    return {
        (slot["absoluteSlot"], dci["RNTI"], dci["dciFormat"]): dci["Payload"]
        for slot in document["fapi"]["slots"]
        for pdu in slot["dlTti"]["pdus"]
        for dci in pdu.get("dci", [])
    }


@pytest.mark.parametrize("slot,rnti,dci_format,common,rrc,fields", GRANTS, ids=lambda v: str(v) if isinstance(v, (int, str)) else "")
def test_a_grant_is_packed_like_ocudu_packs_it(payloads, slot, rnti, dci_format, common, rrc, fields) -> None:
    assert payloads[slot, rnti, dci_format] == ocudu_py.pack_dci(dci_format, common, rrc, fields)


def test_every_grant_that_ocudu_can_pack_is_compared(payloads) -> None:
    compared = {(slot, rnti, dci_format) for slot, rnti, dci_format, *_ in GRANTS}
    beyond = {(12, 106, "0_2"), (12, 106, "1_2"), (13, 106, "1_2"), (13, 107, "0_1")}
    assert payloads.keys() == compared | beyond
