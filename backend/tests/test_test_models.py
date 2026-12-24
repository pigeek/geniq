"""The test models of TS 38.141-1 on air: read back from the grid, without either generator's help.

`presets.test.ts` holds the documents to the tables of the specification. Here it
is about what gets sent: test bits without coding, on every element of the carrier.
"""

from __future__ import annotations

import itertools
import json
from pathlib import Path

import numpy as np
import pytest

import geniq_reference
from conftest import FIXTURE_DIR
from geniq_backend import load_document
from geniq_backend.generate import EngineRefusal, GridGenerator
from geniq_reference import pdcch, pdsch
from geniq_reference.sequences import pn23
from test_pdsch_mapping import gold
from test_rust_generator import rust_grids, geniq_tx  # noqa: F401

MODELS = sorted((FIXTURE_DIR / "beyond-ocudu").glob("nr-fr1-tm*.json"))
N_ID = 1


def test_there_are_models() -> None:
    assert len(MODELS) == 6


def test_pn23_is_the_register_of_o_150() -> None:
    """x^23 + x^18 + 1, all ones to begin with, and inverted on the way out (ITU-T O.150 §5.6)."""
    register, expected = [1] * 23, []
    for _ in range(4000):
        expected.append(1 - register[-1])
        register = [register[17] ^ register[22], *register[:-1]]
    assert pn23(0, 4000).tolist() == expected
    assert expected[:24] == [0] * 23 + [1]
    # A slot can begin anywhere, past the end of the period included.
    np.testing.assert_array_equal(pn23(1234, 500), expected[1234:1734])
    np.testing.assert_array_equal(pn23(2**23 - 1 + 7, 500), expected[7:507])


def bits_on_air(symbols: np.ndarray) -> np.ndarray:
    """QPSK, first bit of each pair on the real part (TS 38.211 §5.1.3)."""
    return np.stack([symbols.real < 0, symbols.imag < 0], axis=1).reshape(-1).astype(int)


def test_the_pdcch_carries_test_bits(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """108 bits a slot, one sequence through the frame, scrambled with n_ID = 1 and n_RNTI = 0 (TS 38.211 §7.3.2.3)."""
    path = FIXTURE_DIR / "beyond-ocudu" / "nr-fr1-tm1-2.json"
    data = [k for k in range(36) if k % 4 != 1]
    for index, grid in enumerate(rust_grids(geniq_tx, path, tmp_path)):
        sent = bits_on_air(grid[0, :2][:, data].reshape(-1))
        np.testing.assert_array_equal(sent ^ gold(N_ID, 108), pn23(108 * index, 108), err_msg=f"slot {index}")


def test_the_block_beside_it_carries_test_bits(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """The PDSCH for n_RNTI = 2 on RB 0 to 2: from symbol 2, and between the DM-RS on symbols 2 and 11."""
    path = FIXTURE_DIR / "beyond-ocudu" / "nr-fr1-tm1-2.json"
    count = 0
    for index, grid in enumerate(rust_grids(geniq_tx, path, tmp_path)):
        elements = [(l, k) for l in range(2, 14) for k in range(36) if l not in (2, 11) or k % 2 == 1]
        sent = bits_on_air(np.array([grid[0, l, k] for l, k in elements]))
        scrambling = gold(2 * 2**15 + N_ID, len(sent))
        np.testing.assert_array_equal(sent ^ scrambling, pn23(count, len(sent)), err_msg=f"slot {index}")
        count += len(sent)


@pytest.mark.parametrize("path", [p for p in MODELS if "tm2" not in p.stem], ids=lambda p: p.stem)
def test_no_element_is_empty_and_the_power_is_constant(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """What the powers of TM1.2, TM3.2 and TM3.3 are for: the sum over the carrier stays that of equal blocks."""
    seen = 0
    for grid in rust_grids(geniq_tx, path, tmp_path):
        symbols = np.abs(grid) ** 2
        power = symbols.sum(axis=(0, 2))
        used = np.flatnonzero(power)
        if len(used) == 0:
            continue
        np.testing.assert_array_equal(used, np.arange(len(used)))
        assert symbols.sum(axis=0)[used].min() > 0
        # QAM varies from element to element, and a carrier has at least 300 of them.
        np.testing.assert_allclose(power[used] / grid.shape[2], 1, atol=0.15)
        seen += len(used)
    assert seen


def test_the_reference_asks_for_every_bit_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """Where the document says a slot begins in the sequence is where the slot before it ended."""
    for path in MODELS:
        document = json.loads(path.read_text())
        asked: list[tuple[int, int]] = []

        def recorded(start: int, length: int) -> np.ndarray:
            asked.append((start, length))
            return pn23(start, length)

        monkeypatch.setattr(pdsch, "pn23", recorded)
        monkeypatch.setattr(pdcch, "pn23", recorded)
        ends: dict[tuple[str, int], int] = {}
        for slot in document["fapi"]["slots"]:
            if slot["Slot"] == 0:
                ends = {}
            for pdu in slot["dlTti"]["pdus"]:
                user = (pdu["pduType"], pdu.get("RNTI", 0))
                asked.clear()
                geniq_reference.generate_slot(document, slot | {"dlTti": {"nPDUs": 1, "pdus": [pdu]}}, seed=0)
                assert asked[0][0] == ends.get(user, 0), f"{path.stem} slot {slot['Slot']} {user}"
                for (start, length), (following, _) in itertools.pairwise(asked):
                    assert start + length == following
                ends[user] = asked[-1][0] + asked[-1][1]


def test_ocudu_is_not_asked_for_them() -> None:
    document = load_document(FIXTURE_DIR / "beyond-ocudu" / "nr-fr1-tm2a.json")
    with pytest.raises(EngineRefusal, match="OD-047"):
        list(GridGenerator(document, seed=0).generate())
