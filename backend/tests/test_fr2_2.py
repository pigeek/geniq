"""Carriers above 52.6 GHz: 480 and 960 kHz, and 120 kHz with another CORESET#0.

ocudu stops at 240 kHz (OD-003) and has no tables for FR2-2 (OD-036), so the reference implementation checks
these, and a plain demodulator written here from TS 38.211 §5.3.1 checks the samples.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

import geniq_reference
from conftest import FIXTURE_DIR
from geniq_backend import load_document
from geniq_backend.fapi import codec
from geniq_backend.generate import EngineRefusal, GridGenerator
from geniq_backend.receiver.pbch import decode_pbch
from test_prach import sent_by_the_reference
from test_rust_generator import SEED, geniq_tx  # noqa: F401  (geniq_tx is a fixture)

FIXTURES = sorted((FIXTURE_DIR / "fr2-2").glob("*.json"))
#: What a device finds in the MIB of each: subCarrierSpacingCommon, k_SSB and pdcch-ConfigSIB1. The last is the
#: row of Table 13-10A, then that of Table 13-12 or 13-12A (TS 38.213 §13).
# In shared spectrum the first says that there are 32 blocks (TS 38.213 Table 4.1-2).
MIB = {"120khz": (1, 11, 0x42), "120khz-shared": (0, 11, 0x42), "480khz": (1, 7, 0x17), "960khz": (1, 0, 0x02)}
LINKS = {"grid": geniq_reference.generate_slot, "uplink-grid": geniq_reference.generate_uplink_slot}

pytestmark = pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)


def grids(geniq_tx, command: str, path: Path, output: Path) -> np.ndarray:  # noqa: F811
    """[slot][port][symbol][subcarrier]."""
    fapi = json.loads(path.read_text())["fapi"]
    result = geniq_tx(command, path, output)
    assert result.returncode == 0, result.stderr
    return np.fromfile(output, np.complex64).reshape(len(fapi["slots"]), -1, 14, 12 * fapi["cellConfig"]["carrierBandwidthRb"])


@pytest.mark.parametrize("command", LINKS)
def test_rust_and_the_reference_agree(geniq_tx, path: Path, command: str, tmp_path: Path) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    ours = grids(geniq_tx, command, path, tmp_path / "grid")
    assert np.count_nonzero(ours)
    for grid, slot in zip(ours, document["fapi"]["slots"], strict=True):
        expected = LINKS[command](document, slot, seed=SEED)
        ports = max(len(grid), len(expected))
        np.testing.assert_allclose(
            np.pad(grid, ((0, ports - len(grid)), (0, 0), (0, 0))),
            np.pad(expected, ((0, ports - len(expected)), (0, 0), (0, 0))), atol=2e-5, err_msg=f"slot {slot['Slot']}",
        )


def test_a_device_reads_where_sib1_is(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """PBCH decoded with ocudu's parts, and its fields against the tables of the specification."""
    fapi = json.loads(path.read_text())["fapi"]
    grid = grids(geniq_tx, "grid", path, tmp_path / "grid")
    decoded = 0
    for slot, received in zip(fapi["slots"], grid[:, 0], strict=True):
        for pdu in slot["dlTti"]["pdus"]:
            if pdu["pduType"] != "SSB":
                continue
            first = 12 * pdu["rbStart"] + pdu["SsbSubcarrierOffset"]
            block = received[pdu["StartSymbolIndex"] :, first : first + 240][:4]
            # The spacing is not in the block, so ocudu's 120 kHz will do.
            index = pdu["SsbBlockIndex"]
            result = decode_pbch(block, 700, l_max=64, ssb_index=index, mu=3, case="D")
            assert result.crc_ok, f"block {index}"
            bits = "".join(map(str, result.mib_bits))
            assert (int(bits[7]), int(bits[8:12], 2), int(bits[13:21], 2)) == MIB[path.stem]
            decoded += 1
    assert decoded == 4


def symbol_starts(mu: int, count: int) -> tuple[np.ndarray, np.ndarray]:
    """Where the useful part of each symbol begins, and its prefix, in T_c (TS 38.211 §5.3.1)."""
    of_subframe = np.arange(count) % (14 * 2**mu)
    prefix = 144 * 64 // 2**mu + 16 * 64 * (of_subframe % (7 * 2**mu) == 0)
    useful = 2048 * 64 // 2**mu
    return np.cumsum(prefix + useful) - useful, prefix


def test_the_samples_carry_the_grid(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    cell = document["fapi"]["cellConfig"]
    result = geniq_tx("generate", path, tmp_path, name="w", iq=True)
    assert result.returncode == 0, result.stderr
    for command, link in (("grid", ""), ("uplink-grid", ".uplink")):
        grid = grids(geniq_tx, command, path, tmp_path / command)[:, 0]
        [file] = [f for f in (tmp_path / f"w{link}.iq", tmp_path / f"w{link}.port0.iq") if f.exists()]
        about = json.loads(Path(f"{file}.json").read_text())
        samples = np.fromfile(file, np.complex64) / about["modulatorScale"]
        if link:
            samples = samples - sent_by_the_reference(document, about["sampleRateHz"], len(samples))
        starts, prefix = symbol_starts(cell["mu"], 14 * len(grid))
        rate, size = about["sampleRateHz"], round(about["sampleRateHz"] / (15e3 * 2 ** cell["mu"]))
        starts, prefix = ((t * rate / (480e3 * 4096)) for t in (starts, prefix))
        assert np.array_equal(starts, starts.round()) and np.array_equal(prefix, prefix.round())
        assert len(samples) == starts[-1] + size
        nof_subcarriers = grid.shape[-1]
        for start, cp, expected in zip(starts.astype(int), prefix.astype(int), grid.reshape(-1, nof_subcarriers), strict=True):
            np.testing.assert_allclose(samples[start - cp : start], samples[start + size - cp : start + size], atol=2e-4)
            spectrum = np.fft.fftshift(np.fft.fft(samples[start : start + size])) / size
            carrier = spectrum[size // 2 - nof_subcarriers // 2 :][:nof_subcarriers]
            np.testing.assert_allclose(carrier, expected, atol=2e-5)


def test_the_fapi_artifact_is_the_backends(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    result = geniq_tx("generate", path, tmp_path, name="w", fapi=True)
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "w.fapi").read_bytes() == codec.encode(load_document(path).fapi)


def test_the_fronthaul_has_no_such_spacing(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """The codes of frameStructure stop at 240 kHz (ETSI TS 103 859 §7.4.4.13)."""
    result = geniq_tx("generate", path, tmp_path, name="w", fronthaul=True)
    if path.stem.startswith("120khz"):
        assert result.returncode == 0, result.stderr
    else:
        khz = path.stem.removesuffix("khz")
        assert result.returncode != 0 and f"no subcarrier spacing of {khz} kHz" in result.stderr


def test_ocudu_refuses(path: Path) -> None:
    with pytest.raises(EngineRefusal, match="OD-036" if path.stem.startswith("120khz") else "OD-003"):
        GridGenerator(load_document(path))
