"""CSI-RS and PRS against values worked out from TS 38.211 §7.4.1.5 and §7.4.1.7.

ocudu checks the reference and the Rust generator on what it can do (see
``test_rust_generator.py``). It has no CSI-RS of more than eight ports, so for
those what the tables say is spelled out here.
"""

from __future__ import annotations

import json
from typing import Any

import numpy as np
import pytest

import geniq_reference
from conftest import FIXTURE_DIR


def slots_with(name: str, kind: str) -> list[tuple[dict[str, Any], np.ndarray]]:
    """Each PDU of `kind` with [port, symbol, subcarrier] of its slot, from a document holding nothing else."""
    document = json.loads((FIXTURE_DIR / f"{name}.json").read_text())
    out = []
    for slot in document["fapi"]["slots"]:
        pdus = [pdu for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == kind]
        for pdu in pdus:
            alone = {**slot, "dlTti": {**slot["dlTti"], "pdus": [pdu]}}
            out.append((pdu, geniq_reference.generate_slot(document, alone, seed=0)))
    return out


MANY_PORTS = {pdu["Row"]: (pdu, grid) for pdu, grid in slots_with("beyond-ocudu/csi-rs", "CSI-RS")}
#: The carrier of the fixtures starts at this common resource block.
FIRST_CRB = 5

#: Row: ports, then subcarriers of a resource block and symbols the fixture's bitmap and l0 = 5 come to.
#: Bit i of the bitmap puts a pair of subcarriers at 2i (Table 7.4.1.5.3-1).
EXPECTED = {
    9: (12, range(12), [5]),
    10: (12, [0, 1, 4, 5, 8, 9], [5, 6]),
    11: (16, [0, 1, 4, 5, 6, 7, 10, 11], [5, 6]),
    12: (16, [2, 3, 4, 5, 8, 9, 10, 11], [5, 6]),
    13: (24, range(6), [5, 6, 8, 9]),
    14: (24, [2, 3, 6, 7, 10, 11], [5, 6, 7, 8]),
    15: (24, [4, 5, 6, 7, 10, 11], [5, 6, 7, 8]),
    16: (32, [0, 1, 2, 3, 8, 9, 10, 11], [5, 6, 9, 10]),
    17: (32, range(8), [5, 6, 8, 9]),
    18: (32, range(4, 12), [5, 6, 7, 8]),
}


@pytest.mark.parametrize("row", EXPECTED)
def test_many_ports_are_where_the_table_puts_them(row: int) -> None:
    pdu, grid = MANY_PORTS[row]
    ports, subcarriers, symbols = EXPECTED[row]
    # Common resource block 6 is even, 5 is odd.
    block = 12 * ((5 if pdu["FreqDensity"] == "dot5-odd" else 6) - FIRST_CRB)
    used = np.argwhere(grid[:, :, block : block + 12])
    assert set(used[:, 0]) == set(range(ports))
    assert {(l, k) for _, l, k in used} == {(l, k) for l in symbols for k in subcarriers}
    if pdu["FreqDensity"].startswith("dot5"):
        assert not grid[:, :, 12 - block : 24 - block].any()


@pytest.mark.parametrize("row", EXPECTED)
def test_every_resource_element_has_the_configured_energy(row: int) -> None:
    """EPRE is what a resource element carries, over all ports on it (TS 38.214 §4.1, §5.2.2.3.1)."""
    pdu, grid = MANY_PORTS[row]
    energy = (np.abs(grid) ** 2).sum(axis=0)
    np.testing.assert_allclose(energy[energy > 0], 10 ** (pdu["powerControlOffsetSSDb"] / 10), rtol=1e-6)


#: Tables 7.4.1.5.3-4 and -5, as the sign of each port of a CDM group over the first: k' = 0, 1 for each l'.
CDM4 = ["++ ++", "+- +-", "++ --", "+- -+"]
CDM8 = [
    "++ ++ ++ ++", "+- +- +- +-", "++ -- ++ --", "+- -+ +- -+",
    "++ ++ -- --", "+- +- -+ -+", "++ -- -- ++", "+- -+ -+ +-",
]  # fmt: skip


@pytest.mark.parametrize(("row", "signs"), [(10, CDM4), (12, CDM4), (14, CDM4), (17, CDM4), (15, CDM8), (18, CDM8)])
def test_ports_of_a_group_differ_by_their_cover_codes(row: int, signs: list[str]) -> None:
    _, grid = MANY_PORTS[row]
    ports, _, symbols = EXPECTED[row]
    size = len(signs)
    for group in range(ports // size):
        first = grid[group * size]
        l0, k0 = np.argwhere(first)[0]
        assert l0 in symbols
        for s, code in enumerate(signs):
            other = grid[group * size + s]
            for l_prime, pair in enumerate(code.split()):
                ratio = other[l0 + l_prime, k0 : k0 + 2] / first[l0 + l_prime, k0 : k0 + 2]
                np.testing.assert_allclose(ratio, [1 if c == "+" else -1 for c in pair], atol=1e-9)


def test_prs_skips_the_symbols_of_the_ssb_and_staggers_through_them() -> None:
    """Comb 6 with offset 5 from symbol 1: k' is 0, 3, 1, 4, 2, 5 and again, whether or not a symbol is sent."""
    pdu, grid = slots_with("beyond-ocudu/prs", "PRS")[0]
    assert (pdu["CombSize"], pdu["CombOffset"], pdu["StartSymbolIndex"], pdu["NrOfSymbols"]) == (6, 5, 1, 12)
    first_subcarrier = {}
    for symbol in range(14):
        used = np.flatnonzero(grid[0, symbol])
        if len(used):
            assert (np.diff(used) == 6).all()
            first_subcarrier[symbol] = used[0] % 6
    # SS/PBCH blocks of case C are on symbols 2 to 5 and 8 to 11 of the slot.
    k_prime = dict(zip(range(1, 13), [0, 3, 1, 4, 2, 5] * 2))
    assert first_subcarrier == {l: (5 + k_prime[l]) % 6 for l in (1, 6, 7, 12)}
