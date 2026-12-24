"""The Rust generator in `tx/` against its two oracles.

ocudu wherever it implements what a document asks for: every resource element
has to be the same number, once ours is stored the way ocudu stores its own. And
the reference implementation everywhere, which is what covers the rest.
"""

from __future__ import annotations

import itertools
import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

import geniq_reference
from conftest import FIXTURE_DIR, fixture_paths
from geniq_backend import load_document
from geniq_backend.fapi import codec
from geniq_backend.fapi.schema import PROJECTION
from geniq_backend.generate import GridGenerator, generate_iq, iq_file_names
from geniq_backend.ofh import generate_ofh_capture, write_ofh_capture
from geniq_backend.pcap import encode_pcap, iter_packets, parse_frame
from geniq_reference.coreset0_tables import CORESET_ZERO, N_SYMB, SEARCH_SPACE_ZERO, SEARCH_SPACE_ZERO_X
from geniq_reference.mib import pdcch_config_sib1
from geniq_reference.ssb import candidate_first_symbols

TX = Path(__file__).resolve().parents[2] / "tx"
SEED = 11
BEYOND_OCUDU = sorted((FIXTURE_DIR / "beyond-ocudu").glob("*.json"))
#: Uplink on interlaces, with PRACH.
SHARED_SPECTRUM = sorted((FIXTURE_DIR / "shared-spectrum").glob("*.json"))
UPLINK = [*sorted((FIXTURE_DIR / "uplink").glob("*.json")), *SHARED_SPECTRUM]


@pytest.fixture(scope="session")
def geniq_tx(tmp_path_factory: pytest.TempPathFactory):
    """Runs the generator's native front end, building it first."""
    subprocess.run(["cargo", "build", "--release", "--quiet"], cwd=TX, check=True)
    program = TX / "target" / "release" / "geniq-tx"

    def run(command: str, document: Path, output: Path, **options) -> subprocess.CompletedProcess[str]:
        arguments = [program, command, document, output, json.dumps({"seed": SEED, **options})]
        return subprocess.run(arguments, capture_output=True, text=True)

    return run


def rust_grids(geniq_tx, path: Path, tmp_path: Path) -> np.ndarray:
    """[slot, port, symbol, subcarrier], as the generator computed it."""
    document = json.loads(path.read_text())
    cell = document["fapi"]["cellConfig"]
    output = tmp_path / "grids"
    result = geniq_tx("grid", path, output)
    assert result.returncode == 0, result.stderr
    symbols = 12 if cell["CyclicPrefix"] == "extended" else 14
    slots = len(document["fapi"]["slots"])
    return np.fromfile(output, np.complex64).reshape(slots, -1, symbols, 12 * cell["carrierBandwidthRb"])


def bf16(values: np.ndarray) -> np.ndarray:
    """Rounded to the 16-bit float ocudu keeps its grid in, half to even."""
    bits = values.astype(np.complex64).view(np.uint32)
    return ((bits + 0x7FFF + (bits >> 16 & 1)) & 0xFFFF0000).view(np.complex64)


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_every_resource_element_is_ocudus(geniq_tx, path: Path, tmp_path: Path) -> None:
    ours = bf16(rust_grids(geniq_tx, path, tmp_path))
    slots = list(GridGenerator(load_document(path), seed=SEED).generate())
    assert np.count_nonzero(ours)
    for grid, ocudu in zip(ours, slots, strict=True):
        wrong = np.argwhere(grid != ocudu.grid)
        assert len(wrong) == 0, f"slot {ocudu.sfn}.{ocudu.slot}: {len(wrong)} differ, first (port, symbol, k) {wrong[0]}"


@pytest.mark.parametrize("path", [*fixture_paths(), *BEYOND_OCUDU], ids=lambda p: f"{p.parent.name}-{p.stem}")
def test_it_agrees_with_the_reference(geniq_tx, path: Path, tmp_path: Path) -> None:
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_grids(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        reference = geniq_reference.generate_slot(document, slot, seed=SEED)
        np.testing.assert_allclose(grid, reference, atol=2e-6, err_msg=f"slot {slot['SFN']}.{slot['Slot']}")


@pytest.mark.parametrize(
    ("mu", "mhz", "case", "l_max", "coreset_table", "space_table"),
    [
        (0, 2140, "A", 4, "13-1", "13-11"), (1, 3500, "C", 8, "13-4", "13-11"), (1, 4700, "C", 8, "13-6", "13-11"),
        (3, 28000, "D", 64, "13-8", "13-12"), (3, 60480, "D", 64, "13-10A", "13-12"), (5, 60480, "F", 64, "13-10A", "13-12A"),
        (6, 60480, "G", 64, "13-10A", "13-12A"),
        # Shared spectrum.
        (0, 5500, "A", 10, "13-1A", "13-11"), (1, 5500, "C", 20, "13-4A", "13-11"),
    ],
)
def test_the_mib_can_point_to_every_sib1(
    geniq_tx, tmp_path: Path, mu: int, mhz: float, case: str, l_max: int, coreset_table: str, space_table: str,
) -> None:
    """Every row of the tables of TS 38.213 §13, sent and compared with the reference's."""
    document = json.loads((FIXTURE_DIR / "fdd-qpsk-ssb-si.json").read_text())
    fapi, scs, first = document["fapi"], 15 * 2**mu, 4 if case == "D" else 2
    fapi["cellConfig"].update(mu=mu, SubcarrierSpacing=scs, carrierCentreFrequencyMHz=mhz, offsetToCarrier=0)
    fapi["cellConfig"]["ssbConfig"].update(ssbCase=case, Lmax=l_max, ssbSubcarrierSpacing=scs)
    shared = l_max in (10, 20)
    if shared:
        fapi["cellConfig"]["ssbConfig"]["ssbPositionQcl"] = 2
    fapi["slots"] = fapi["slots"][:1]
    [ssb, *_] = [pdu for pdu in fapi["slots"][0]["dlTti"]["pdus"] if pdu["pduType"] == "SSB"]
    ssb.update(ssbSubcarrierSpacing=scs, StartSymbolIndex=first, ssbOffsetPointA=ssb["rbStart"] * scs // (15 if mu < 2 else 60))
    fapi["slots"][0]["dlTti"] = {"nPDUs": 1, "pdus": [ssb]}
    fapi["slots"][0]["txData"] = {"nPDUs": 0, "pdus": []}

    def coreset(row: tuple, k_ssb: int) -> dict[str, int]:
        pattern, blocks, symbols, offset = row
        offset = offset[k_ssb > 0] if isinstance(offset, tuple) else offset
        return {"muxPattern": pattern, "nRb": blocks, "nSymb": symbols, "rbOffset": offset}

    def space(row: tuple, symbols: int) -> dict[str, float]:
        o, sets, m, (_, odd) = row
        o = o[0] + o[1] * SEARCH_SPACE_ZERO_X[scs] if isinstance(o, tuple) else o
        return {"O": o, "M": m, "nSlots": sets, "firstSymbol": symbols if odd == N_SYMB else odd}

    coresets, spaces = CORESET_ZERO[coreset_table], SEARCH_SPACE_ZERO[space_table]
    cases = [(16 * i, coreset(row, k), space(spaces[0], row[2]), k) for i, row in enumerate(coresets) for k in (0, 4)]
    cases += [(i, coreset(coresets[0], 0), space(row, coresets[0][2]), 0) for i, row in enumerate(spaces)]
    for number, (value, coreset0, space0, k_ssb) in enumerate(cases):
        ssb["SsbSubcarrierOffset"] = fapi["cellConfig"]["ssbConfig"]["SsbSubcarrierOffset"] = k_ssb
        ssb["rbSize"] = 21 if k_ssb else 20
        sib1 = document["waveform"]["si"]["sib1"] = {"enabled": True, "coreset0": coreset0, "searchSpace0": space0}
        assert pdcch_config_sib1(sib1, scs, scs, k_ssb, mhz, shared) == (value, None)
        path = tmp_path / f"{number}.json"
        path.write_text(json.dumps(document))
        [ours] = rust_grids(geniq_tx, path, tmp_path)
        reference = geniq_reference.generate_slot(document, fapi["slots"][0], seed=SEED)
        np.testing.assert_allclose(ours, reference, atol=2e-6, err_msg=f"pdcch-ConfigSIB1 {value}")


@pytest.mark.parametrize(("case", "mu", "candidates"), [("A", 0, 10), ("C", 1, 20)])
def test_every_place_for_a_block_of_shared_spectrum(geniq_tx, tmp_path: Path, case: str, mu: int, candidates: int) -> None:
    """The candidate index, N_SSB^QCL and k_SSB are all in the PBCH, in places they share with others (TS 38.213 §4.1)."""
    document = json.loads((FIXTURE_DIR / "beyond-ocudu" / f"ssb-shared-{15 * 2**mu}khz.json").read_text())
    fapi, first = document["fapi"], candidate_first_symbols(case, candidates)
    template = next(pdu for slot in fapi["slots"] for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB")
    config, slots = fapi["cellConfig"]["ssbConfig"], fapi["slots"][: 5 * 2**mu]
    for number, (qcl, k_ssb) in enumerate(itertools.product((1, 2, 4, 8), (0, 6, 16, 22))):
        config.update(ssbPositionQcl=qcl, SsbSubcarrierOffset=k_ssb if case == "C" else k_ssb // 2 // 2 * 2)
        for index, slot in enumerate(slots):
            slot["SFN"] = 517 + 5 * number
            here = [i for i, symbol in enumerate(first) if symbol // 14 == index]
            pdus = [{**template, "SsbBlockIndex": i, "StartSymbolIndex": first[i] % 14,
                     "SsbSubcarrierOffset": config["SsbSubcarrierOffset"], "rbSize": 21 if config["SsbSubcarrierOffset"] else 20}
                    for i in here]
            slot["dlTti"], slot["txData"] = {"nPDUs": len(pdus), "pdus": pdus}, {"nPDUs": 0, "pdus": []}
        fapi["slots"] = slots
        path = tmp_path / f"{number}.json"
        path.write_text(json.dumps(document))
        for grid, slot in zip(rust_grids(geniq_tx, path, tmp_path), slots, strict=True):
            assert np.count_nonzero(grid)
            np.testing.assert_allclose(grid, geniq_reference.generate_slot(document, slot, seed=SEED), atol=2e-6)


@pytest.mark.parametrize("path", [*fixture_paths(), *BEYOND_OCUDU, *UPLINK], ids=lambda p: f"{p.parent.name}-{p.stem}")
def test_the_fapi_artifact_is_the_backends(geniq_tx, path: Path, tmp_path: Path) -> None:
    result = geniq_tx("generate", path, tmp_path, name="w", fapi=True)
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "w.fapi").read_bytes() == codec.encode(json.loads(path.read_text())["fapi"])


def test_the_copied_schema_is_current() -> None:
    """Regenerate it with `python -m geniq_backend.fapi.schema > ../tx/src/fapi.signature`."""
    assert (TX / "src" / "fapi.signature").read_text() == PROJECTION.signature


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_the_capture_is_the_backends(geniq_tx, path: Path, tmp_path: Path) -> None:
    """Byte for byte, once told to round like ocudu, whose grid keeps 16-bit floats."""
    result = geniq_tx("generate", path, tmp_path, name="w", fronthaul=True, likeOcudu=True)
    assert result.returncode == 0, result.stderr
    ocudu = write_ofh_capture(tmp_path / "ocudu.pcap", generate_ofh_capture(load_document(path), seed=SEED))
    ours = (tmp_path / "w.pcap").read_bytes()
    if any(slot["ulTti"]["pdus"] for slot in json.loads(path.read_text())["fapi"]["slots"]):
        # ocudu only sends the downlink. The direction is the first bit after eCPRI's header (O-RAN.WG4.CUS §7.5.2.1).
        packets = list(iter_packets(ours))
        downlink = [(at, frame) for at, frame in packets if parse_frame(frame).payload[8] & 0x80]
        assert 0 < len(downlink) < len(packets)
        ours = encode_pcap(downlink)
    assert ours == ocudu.read_bytes()


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_the_samples_are_ocudus(geniq_tx, path: Path, tmp_path: Path) -> None:
    """Every port, to within the rounding of ocudu's modulator, which writes 16-bit integers."""
    result = geniq_tx("generate", path, tmp_path, name="w", iq=True, likeOcudu=True)
    assert result.returncode == 0, result.stderr
    generator = GridGenerator(load_document(path), seed=SEED)
    slots = list(generator.generate())
    for port, name in enumerate(iq_file_names("w", generator.nof_ports)):
        waveform = generate_iq(load_document(path), generator=generator, slots=slots, port=port)
        ours = np.fromfile(tmp_path / name, np.float32)
        assert np.abs(ours - waveform.samples.view(np.float32)).max() * 32767 < 0.52
        sidecar = json.loads((tmp_path / f"{name}.json").read_text())
        expected = waveform.metadata()
        assert {key: sidecar[key] for key in expected if key != "warnings"} == {
            key: value for key, value in expected.items() if key != "warnings"
        }
