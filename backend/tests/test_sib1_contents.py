"""What SIB1 says, read by ocudu's RRC decoder.

The editor writes SIB1 (`src/domain/sib1.ts`) with an encoder of its own. ocudu's comes from the ASN.1 of
TS 38.331 and shares nothing with it, so whatever it reads has to be what was meant, to the last field.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

import ocudu_py
from geniq_backend import load_document

FIXTURES = Path(__file__).parent / "fixtures"
CELLS = json.loads((FIXTURES / "tables" / "sib1.json").read_text())
SI_RNTI = 0xFFFF


def read(message: bytes) -> dict[str, Any]:
    return json.loads(ocudu_py.bcch_dl_sch_to_json(message))[0]["BCCH-DL-SCH-Message"]


def as_ocudu_prints(value: Any) -> Any:
    """Bit strings are left-aligned hex there, and "0" and "1" in the editor. Absent fields are in neither."""
    if isinstance(value, dict):
        return {name: as_ocudu_prints(v) for name, v in value.items()}
    if isinstance(value, list):
        return [as_ocudu_prints(v) for v in value]
    if isinstance(value, str) and set(value) <= {"0", "1"}:
        padded = value.ljust((len(value) + 7) // 8 * 8, "0")
        return "".join(f"{int(padded[i:i + 8], 2):02x}" for i in range(0, len(padded), 8))
    return value


def test_the_table_has_cells_of_every_kind() -> None:
    text = json.dumps(CELLS)
    assert len(CELLS) > 120
    for field in ("redCap-ConfigCommon-r17", "initialUplinkBWP-RedCap-r17", "featureCombinationPreamblesList-r17", "pei-Config-r17", "searchSpaceMCCH-r17",
                  "channelAccessMode-r16", "semiStatic", "groupPresence", "monitoringSlotsWithinSlotGroup-r17", "monitoringSlotPeriodicityAndOffset-v1710",
                  "pusch-TimeDomainAllocationList", "pdsch-TimeDomainAllocationList", "msg3-transformPrecoder", "commonControlResourceSet", "duration-r17",
                  "firstPDCCH-MonitoringOccasionOfPO", "discoveryBurstWindowLength-r16", "discoveryBurstWindowLength-v1700",
                  "dl-UL-TransmissionPeriodicity-v1530", "pattern2", "prach-RootSequenceIndex-r16", "useInterlacePUCCH-PUSCH-r16"):
        assert f'"{field}"' in text, field


@pytest.mark.parametrize("cell", CELLS, ids=lambda cell: cell["name"])
def test_ocudu_reads_what_was_meant(cell: dict[str, Any]) -> None:
    message = bytes.fromhex(cell["hex"])
    assert read(message) == as_ocudu_prints(cell["value"])
    # A transport block has zeros after it.
    assert read(message + bytes(7)) == as_ocudu_prints(cell["value"])


def test_sib1_describes_the_signal_that_carries_it() -> None:
    """The numbers of SIB1 against those of the PDUs, which come from other code."""
    doc = load_document(FIXTURES / "sib1.json")
    cell = doc.fapi["cellConfig"]
    pdus = [(slot, p) for slot in doc.slots for part in ("dlTti", "ulTti") for p in slot[part]["pdus"]]
    payloads = [p["payloadHex"] for slot in doc.slots for p in slot["txData"]["pdus"] if p["RNTI"] == SI_RNTI and p["payloadHex"]]
    assert len(payloads) >= 2 and len(set(payloads)) == 1
    sib1 = read(bytes.fromhex(payloads[0]))["message"]["c1"]["systemInformationBlockType1"]
    common = sib1["servingCellConfigCommon"]
    downlink, uplink = common["downlinkConfigCommon"], common["uplinkConfigCommon"]
    red_cap = {"DL": downlink["initialDownlinkBWP-RedCap-r17"], "UL": common["uplinkConfigCommon-v1700"]["initialUplinkBWP-RedCap-r17"]}

    ssbs = [p for _, p in pdus if p["pduType"] == "SSB"]
    assert downlink["frequencyInfoDL"]["offsetToPointA"] == ssbs[0]["ssbOffsetPointA"]
    assert int(common["ssb-PositionsInBurst"]["inOneGroup"], 16) == sum(0x80 >> i for i in {p["SsbBlockIndex"] for p in ssbs})

    parts = {b["label"]: b["locationAndBandwidth"] for b in cell["bwps"]}
    for link, part in (("DL", downlink["initialDownlinkBWP"]), ("UL", uplink["initialUplinkBWP"])):
        assert part["genericParameters"]["locationAndBandwidth"] == parts[f"Initial {link} BWP"]
        assert red_cap[link]["genericParameters"]["locationAndBandwidth"] == parts[f"{link}-R0"]

    # Each kind of device sends its preamble where, and with one of those that, SIB1 tells it to.
    normal, own = (p["rach-ConfigCommon"]["setup"] for p in (uplink["initialUplinkBWP"], red_cap["UL"]))
    starts = {b["label"]: b["BWPStart"] for b in cell["bwps"]}
    preambles: dict[int, set[tuple[int, int]]] = {}
    for _, p in pdus:
        if p["pduType"] == "PRACH":
            preambles.setdefault(p["preambleIndex"], set()).add((p["rbStart"], p["rootSequenceIndex"]))
    partition = own["featureCombinationPreamblesList-r17"][0]["startPreambleForThisPartition-r17"]
    assert min(preambles) < partition <= max(preambles)
    assert normal["ssb-perRACH-OccasionAndCB-PreamblesPerSSB"] == {"one": f"n{partition}"}
    for index, rach, label in ((min(preambles), normal, "Initial UL BWP"), (max(preambles), own, "UL-R0")):
        generic = rach["rach-ConfigGeneric"]
        occasions = {"one": 1, "two": 2, "four": 4, "eight": 8}[generic["msg1-FDM"]]
        first = starts[label] + generic["msg1-FrequencyStart"]
        assert preambles[index] == {(first + 12 * i, rach["prach-RootSequenceIndex"]["l139"]) for i in range(occasions)}

    # The PDCCHs for paging and its early indication are where devices look.
    spaces = {s["searchSpaceId"]: s for s in downlink["initialDownlinkBWP"]["pdcch-ConfigCommon"]["setup"]["commonSearchSpaceList"]}
    control = {d["RNTI"]: (slot, p) for slot, p in pdus if p["pduType"] == "PDCCH" for d in p["dci"]}
    config = downlink["initialDownlinkBWP"]["pdcch-ConfigCommon"]["setup"]
    for rnti, space in ((0xFFFE, config["pagingSearchSpace"]), (0x1008, config["pei-ConfigBWP-r17"]["pei-SearchSpace-r17"]), (0xFFFD, config["searchSpaceMCCH-r17"])):
        slot, _ = control[rnti]
        ((period, offset),) = spaces[space]["monitoringSlotPeriodicityAndOffset"].items()
        assert (slot["absoluteSlot"] - (offset or 0)) % int(period[2:]) < spaces[space].get("duration", 1), hex(rnti)

    # TS 38.213 §10.4A: so many symbols after a frame that is so many frames before the paging frame. Those are even here.
    slot, pdcch = control[0x1008]
    assert downlink["pcch-Config"]["nAndPagingFrameOffset"] == {"halfT": 0}
    ((_, (first,)),) = config["pei-ConfigBWP-r17"]["firstPDCCH-MonitoringOccasionOfPEI-O-r17"].items()
    reference = 2 - downlink["pei-Config-r17"]["pei-FrameOffset-r17"]
    assert (reference * 20 * 14 + first) % (2 * 20 * 14) == slot["absoluteSlot"] * 14 + pdcch["StartSymbolIndex"]
