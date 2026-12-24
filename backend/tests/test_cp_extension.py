"""The extended cyclic prefix of the uplink in shared spectrum, TS 38.211 §5.3.1.

It is in the samples and nowhere else, so the reference gives the signal at each sample's time.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import numpy as np
import pytest

from conftest import FIXTURE_DIR
from geniq_reference import cp_extension
from test_rust_generator import SEED, geniq_tx  # noqa: F401  (geniq_tx is a fixture)

FIXTURES = sorted((FIXTURE_DIR / "shared-spectrum").glob("extended-prefix-*.json"))
#: κ·T_c in a subframe.
UNITS = 30720

#: T_symb is 70144 T_c at 30 kHz, 1024 more for the first of half a subframe, and 35072 at 60 kHz. 16 and 25 µs are
#: 31457.28 and 49152 T_c. By slot, channel and first symbol, what §5.3.1 gives:
LENGTHS = {
    "extended-prefix-30khz": {
        (1, "PUSCH", 3): [70144 - 49152, int(70144 - 31457.28 - 25600)],  # indexes 1, and 2 with C_2 = 1
        (2, "PUSCH", 0): [int(2 * 70144 - 31457.28), int(2 * 70144 - 43 * 1966.08)],  # configured grants, 0 and 3
        (2, "PUCCH", 12): [int(70144 - 31457.28 - 25600)],
        (3, "PUSCH", 1): [71168],  # C_3 = 28 is cut to the symbol before, which is a long one
        (3, "SRS", 13): [70144 - 49152],
        (6, "PUCCH", 0): [70144],
    },
    "extended-prefix-60khz": {
        (1, "PUSCH", 7): [int(3 * 35072 - 31457.28 - 40000)],  # C_2 = 3
        (2, "PUCCH", 4): [2 * 35072 - 49152],  # C_1 is 2 here
        (3, "PUSCH", 0): [int(4 * 35072 - 43 * 1966.08)],
        (3, "PUCCH", 13): [35072],
    },
}


def uplink_pdus(document: dict) -> list[tuple[dict, dict]]:
    return [(slot, pdu) for slot in document["fapi"]["slots"] for pdu in slot["ulTti"]["pdus"]]


def without_extensions(document: dict) -> dict:
    out = copy.deepcopy(document)
    for _, pdu in uplink_pdus(out):
        pdu.pop("cpExtensionTc", None)
    return out


def generated(geniq_tx, document: dict, directory: Path, **options) -> Path:  # noqa: F811
    directory.mkdir()
    (directory / "document").write_text(json.dumps(document))
    result = geniq_tx("generate", directory / "document", directory, name="w", seed=SEED, **options)
    assert result.returncode == 0, result.stderr
    return directory


def uplink_samples(directory: Path) -> tuple[np.ndarray, float]:
    """[port][sample] for a grid at amplitude 1, and the sample rate."""
    paths = sorted(directory.glob("w.uplink*.iq"))
    about = json.loads(Path(f"{paths[0]}.json").read_text())
    return np.array([np.fromfile(path, np.complex64) for path in paths]) / about["modulatorScale"], about["sampleRateHz"]


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_how_long_it_lasts(path: Path) -> None:
    found: dict[tuple[int, str, int], list[int]] = {}
    for slot, pdu in uplink_pdus(json.loads(path.read_text())):
        first = pdu["timeStartPosition"] if pdu["pduType"] == "SRS" else pdu["StartSymbolIndex"]
        found.setdefault((slot["absoluteSlot"], pdu["pduType"], first), []).append(pdu["cpExtensionTc"])
    assert found == LENGTHS[path.stem]


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_the_samples_are_the_references(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """What the extension adds, and that it adds nothing anywhere else."""
    document = json.loads(path.read_text())
    ours, rate = uplink_samples(generated(geniq_tx, document, tmp_path / "with", iq=True))
    plain, _ = uplink_samples(generated(geniq_tx, without_extensions(document), tmp_path / "without", iq=True))
    per_subframe = round(rate / 1000)
    expected = np.zeros_like(plain, dtype=complex)
    for slot, pdu in uplink_pdus(document):
        begin = slot["absoluteSlot"] // 2 ** document["fapi"]["cellConfig"]["mu"] * per_subframe
        # It can begin in the subframe before.
        part = expected[:, max(0, begin - per_subframe) : begin + per_subframe]
        times = (np.arange(part.shape[1]) - min(begin, per_subframe)) * UNITS / per_subframe
        added = cp_extension.signal(document, slot, pdu, times, seed=SEED)
        assert np.count_nonzero(np.abs(added).sum(axis=0)) == pdu["cpExtensionTc"] * per_subframe // (64 * UNITS)
        part[: len(added)] += added
    np.testing.assert_allclose(ours - plain, expected, atol=2e-4)


def test_it_joins_the_first_symbol(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """A symbol repeats after its useful part, so the extension does too: right up to where the prefix begins."""
    document = json.loads(FIXTURES[0].read_text())
    # The SRS alone: symbol 13 of slot 3, which is on for 20992 T_c before it.
    for slot in document["fapi"]["slots"]:
        kept = [pdu for pdu in slot["ulTti"]["pdus"] if pdu["pduType"] == "SRS"]
        slot["ulTti"], slot["txData"] = {"nPDUs": len(kept), "pdus": kept}, {"nPDUs": 0, "pdus": []}
    samples, rate = uplink_samples(generated(geniq_tx, document, tmp_path / "srs", iq=True))
    useful = round(rate / 30000)
    # Slot 3 ends with the second subframe, and the symbol with it.
    end = 2 * round(rate / 1000)
    prefix, extension = 144 * useful // 2048, 20992 * useful // (2048 * 64 // 2)
    first = end - useful - prefix - extension
    np.testing.assert_allclose(samples[0, first : first + prefix + extension], samples[0, first + useful : end], atol=1e-4)
    assert not samples[0, :first].any() and np.abs(samples[0, first : first + 50]).max() > 1


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_the_fronthaul_has_no_place_for_it(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    captures = [
        (generated(geniq_tx, each, tmp_path / name, fronthaul=True) / "w.pcap").read_bytes()
        for name, each in (("with", document), ("without", without_extensions(document)))
    ]
    assert captures[0] == captures[1]
