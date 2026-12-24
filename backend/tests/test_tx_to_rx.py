"""From the Rust generator to the Rust receiver.

The receiver was written against ocudu's signals and shares no signal processing
with the generator, only the tables of the LDPC and polar codes. What it recovers
is compared with what the *backend* (or, where ocudu cannot, the reference)
generated for the same document, so all three have to agree on every bit.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

import ocudu_py
from conftest import FIXTURE_DIR

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="session")
def programs() -> tuple[Path, Path]:
    for crate in ("tx", "rx"):
        subprocess.run(["cargo", "build", "--release", "--quiet", "--bins"], cwd=ROOT / crate, check=True)
    return ROOT / "tx/target/release/geniq-tx", ROOT / "rx/target/release"


def received(
    programs, document: Path, directory: Path, validator: str, *, antennas: int = 1, reference: bool = False
) -> str:
    """What `validator` says about the capture; it fails unless all of it was recovered.

    The answers come from the backend, or from the reference for what ocudu cannot do.
    """
    geniq_tx, receiver = programs
    dump = [sys.executable, ROOT / "rx/tools/dump_reference.py", document, "--out", directory]
    dump += ["--mimo-rx", str(antennas), *(["--reference"] if reference else [])]
    environment = os.environ | {"PYTHONPATH": os.pathsep.join(sys.path)}
    subprocess.run(dump, check=True, capture_output=True, env=environment)
    (directory / "capture.iq").unlink()
    subprocess.run([geniq_tx, "generate", document, directory, '{"name": "tx", "iq": true}'], check=True)
    files = sorted(directory.glob("tx*.iq"))
    samples = np.stack([np.fromfile(file, np.complex64) for file in files])
    if antennas > 1:
        rng = np.random.default_rng(5)
        channel = rng.normal(size=(antennas, len(files))) + 1j * rng.normal(size=(antennas, len(files)))
        samples = (channel / np.sqrt(2) @ samples).astype(np.complex64)
    samples.tofile(directory / "capture.iq")
    sidecar = json.loads(files[0].with_suffix(".iq.json").read_text())
    (directory / "capture.iq.json").write_text(json.dumps(sidecar | {"nofRx": antennas}))

    result = subprocess.run([receiver / validator, directory], capture_output=True, text=True)
    assert result.returncode == 0, result.stdout[-800:] + result.stderr[-400:]
    return result.stdout


@pytest.mark.parametrize(
    ("name", "blocks"),
    [
        ("blind-corpus", 20),
        ("blind-corpus-dci11", 20),
        ("blind-corpus-interleaved", 20),
        ("blind-corpus-multicb", 20),
        ("blind-corpus-qam", 20),
        ("fdd-64qam", 10),
        ("full-band-qpsk", 4),
    ],
)
def test_every_transport_block_is_found_blind(programs, tmp_path: Path, name: str, blocks: int) -> None:
    said = received(programs, FIXTURE_DIR / f"{name}.json", tmp_path, "validate_e2e")
    assert f"{blocks}/{blocks} transport blocks recovered" in said


@pytest.mark.parametrize(("name", "blocks"), [("fdd-qpsk-ssb-si", 4), ("full-band-64qam-ssb-si", 3)])
def test_the_mib_is_read(programs, tmp_path: Path, name: str, blocks: int) -> None:
    said = received(programs, FIXTURE_DIR / f"{name}.json", tmp_path, "validate_ssb")
    assert f"{blocks}/{blocks} blocks recovered" in said


@pytest.mark.parametrize(
    ("name", "blocks", "antennas"),
    [
        ("pdsch-layers", 4, 4),
        ("pdsch-dmrs", 12, 8),
        ("reference-signals", 17, 8),
        ("mu-mimo", 12, 4),
        ("beyond-ocudu/mu-mimo", 8, 12),
        ("beyond-ocudu/pdsch", 11, 8),
        ("beyond-ocudu/shared-coreset", 4, 4),
        ("beyond-ocudu/csi-rs", 10, 4),
    ],
)
def test_layers_through_a_mixing_channel(programs, tmp_path: Path, name: str, blocks: int, antennas: int) -> None:
    document = json.loads((FIXTURE_DIR / f"{name}.json").read_text())
    # The receiver takes the carrier to start at Point A.
    cell = document["fapi"]["cellConfig"]
    odd, cell["offsetToCarrier"] = cell["offsetToCarrier"] % 2, 0
    if odd:  # what was an even common resource block is now an odd one
        swap = {"dot5-even": "dot5-odd", "dot5-odd": "dot5-even"}
        for pdu in (p for slot in document["fapi"]["slots"] for p in slot["dlTti"]["pdus"]):
            if pdu["pduType"] == "CSI-RS":
                pdu["FreqDensity"] = swap.get(pdu["FreqDensity"], pdu["FreqDensity"])
    path = tmp_path / "document.json"
    path.write_text(json.dumps(document))
    beyond = name.startswith("beyond-ocudu/")
    said = received(programs, path, tmp_path, "validate_mimo", antennas=antennas, reference=beyond)
    assert f"{blocks}/{blocks} transport blocks recovered" in said


#: The receiver takes the carrier to start at Point A, and these start at common resource block 9.
SHARED_SPECTRUM_SSBS = ("ssb-shared-15khz", "ssb-shared-30khz")


def at_point_a(document: dict) -> dict:
    """The same SSBs and SIB1, whose places all count from each other, on a carrier that starts at Point A.

    The PBCH does not depend on where the carrier starts, so for that it may have other channels too.
    """
    cell = document["fapi"]["cellConfig"]
    blocks, cell["offsetToCarrier"] = cell["offsetToCarrier"], 0
    ssbs = [pdu for slot in document["fapi"]["slots"] for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB"]
    for pdu in [cell["ssbConfig"], *ssbs]:
        pdu["ssbOffsetPointA"] -= blocks * cell["SubcarrierSpacing"] // 15
    return document


@pytest.mark.parametrize(("name", "reference"), [("redcap-ssb", False), ("beyond-ocudu/redcap-ssb", True)])
def test_the_mib_of_an_ssb_for_redcap_devices_is_read(programs, tmp_path: Path, name: str, reference: bool) -> None:
    """Two SSBs at different frequencies, with the same index and different MIBs (TS 38.213 §17.1)."""
    document = at_point_a(json.loads((FIXTURE_DIR / f"{name}.json").read_text()))
    (tmp_path / "document.json").write_text(json.dumps(document))
    said = received(programs, tmp_path / "document.json", tmp_path, "validate_ssb", reference=reference)
    assert "8/8 blocks recovered" in said
    # ssb-SubcarrierOffset is bits 8 to 11, and pdcch-ConfigSIB1 the eight from 13 on.
    mibs = {line.split("MIB ")[1].split()[0] for line in said.splitlines() if "MIB " in line and "✓" in line}
    assert {(mib[8:12], mib[13:21]) for mib in mibs} == {("0000", "00000010" if name == "redcap-ssb" else "00000000"), ("1111", "00000000")}


@pytest.mark.parametrize("name", SHARED_SPECTRUM_SSBS)
def test_the_mib_is_read_in_shared_spectrum(programs, tmp_path: Path, name: str) -> None:
    """With 10 or 20 places for a block, more of the index is in the payload and less of that is scrambled."""
    document = at_point_a(json.loads((FIXTURE_DIR / "beyond-ocudu" / f"{name}.json").read_text()))
    (tmp_path / "document.json").write_text(json.dumps(document))
    said = received(programs, tmp_path / "document.json", tmp_path, "validate_ssb", reference=True)
    sent = sum(pdu["pduType"] == "SSB" for slot in document["fapi"]["slots"] for pdu in slot["dlTti"]["pdus"])
    assert f"{sent}/{sent} blocks recovered" in said


def test_the_mib_of_an_ssb_for_redcap_devices_is_read_in_shared_spectrum(programs, tmp_path: Path) -> None:
    """The last bit of the cell's ssb-SubcarrierOffset says N_SSB^QCL = 4 with scs30or120 (TS 38.213 Table 4.1-1). In the
    other's MIB it is a bit of k_SSB = 31, which is no place (TS 38.211 §7.4.3.1)."""
    document = at_point_a(json.loads((FIXTURE_DIR / "beyond-ocudu/redcap-ssb-shared.json").read_text()))
    (tmp_path / "document.json").write_text(json.dumps(document))
    said = received(programs, tmp_path / "document.json", tmp_path, "validate_ssb", reference=True)
    assert "8/8 blocks recovered" in said
    mibs = {line.split("MIB ")[1].split()[0] for line in said.splitlines() if "MIB " in line and "✓" in line}
    assert {(mib[7], mib[8:12], mib[13:21]) for mib in mibs} == {("1", "1110", "00000000"), ("1", "1111", "00000000")}


@pytest.mark.parametrize("half", [0, 1])
def test_all_eight_ssbs_of_a_cell_are_read(programs, tmp_path: Path, half: int) -> None:
    """TS 38.211 §7.4.1.4.1: with more than four, the third bit of the index is in the DM-RS, and the half frame is not."""
    document = json.loads((FIXTURE_DIR / "fdd-qpsk-ssb-si.json").read_text())
    fapi = document["fapi"]
    template = next(pdu for slot in fapi["slots"] for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB")
    fapi["cellConfig"]["ssbConfig"]["Lmax"] = 8
    fapi["slots"] = fapi["slots"][:4]
    first = [2, 8, 16, 22, 30, 36, 44, 50]
    for index, slot in enumerate(fapi["slots"]):
        pdus = [{**template, "SsbBlockIndex": i, "StartSymbolIndex": s % 14} for i, s in enumerate(first) if s // 14 == index]
        slot.update(Slot=index + 10 * half, absoluteSlot=index + 10 * half)
        slot["dlTti"], slot["txData"] = {"nPDUs": len(pdus), "pdus": pdus}, {"nPDUs": 0, "pdus": []}
    (tmp_path / "document.json").write_text(json.dumps(document))
    assert "8/8 blocks recovered" in received(programs, tmp_path / "document.json", tmp_path, "validate_ssb")


@pytest.mark.parametrize(
    ("name", "beams"), [("fdd-qpsk-ssb-si", 4), ("fdd-qpsk-ssb-si-odd", 4), ("sib1-on-its-pdcch", 4), ("full-band-64qam-ssb-si", 3), *((n, None) for n in SHARED_SPECTRUM_SSBS)],
)
def test_sib1_is_found_from_the_mib(programs, tmp_path: Path, name: str, beams: int | None) -> None:
    shared = beams is None
    document = json.loads((FIXTURE_DIR / ("beyond-ocudu" if shared else "") / f"{name}.json").read_text())
    (tmp_path / "document.json").write_text(json.dumps(at_point_a(document)))
    said = received(programs, tmp_path / "document.json", tmp_path, "validate_sib1", reference=shared)
    if shared:
        beams = sum(pdu["pduType"] == "SSB" for slot in document["fapi"]["slots"] for pdu in slot["dlTti"]["pdus"])
    assert f"{beams}/{beams} read" in said

    # What a phone has now is an RRC message, and ocudu can tell what it says of the cell.
    blocks = {bytes.fromhex(line.split("✓ ")[1]) for line in said.splitlines() if "SIB1 ✓" in line}
    for block in blocks:
        [message] = json.loads(ocudu_py.bcch_dl_sch_to_json(block))
        common = message["BCCH-DL-SCH-Message"]["message"]["c1"]["systemInformationBlockType1"]["servingCellConfigCommon"]
        cell, info = document["fapi"]["cellConfig"], common["downlinkConfigCommon"]["frequencyInfoDL"]
        assert info["scs-SpecificCarrierList"][0]["carrierBandwidth"] == cell["carrierBandwidthRb"]
        assert common["ssb-PeriodicityServingCell"] == f"ms{cell['ssbConfig']['ssbPeriodicityMs']}"
        assert ("channelAccessMode-r16" in common) == shared
    assert blocks
