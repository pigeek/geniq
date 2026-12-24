"""The reference implementation against ocudu, wherever ocudu follows the specification.

`fixtures/beyond-ocudu` holds what ocudu does not do. There the reference checks
the Rust generator instead, in `test_rust_generator.py`.

Agreement is worth something only because the two were written apart, so that is
checked as well: the reference may import nothing of ours but itself.
"""

from __future__ import annotations

import ast
import json
from pathlib import Path

import numpy as np
import pytest

import geniq_reference
from conftest import fixture_paths
from geniq_backend import load_document
from geniq_backend.generate import GridGenerator
from geniq_backend.generate.mib import MibError, coreset0_band, solve_pdcch_config_sib1
from geniq_reference import coreset0_tables, mib

SEED = 11
#: ocudu stores its grid as bf16: eight significant bits, so up to 2^-8 of each value.
TOLERANCE = 0.008


def test_the_reference_stands_alone() -> None:
    allowed = {"__future__", "dataclasses", "fractions", "functools", "hashlib", "itertools", "math", "typing", "numpy"}
    for path in Path(geniq_reference.__file__).parent.glob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Import):
                roots = {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom) and node.level == 0:
                roots = {str(node.module).split(".")[0]}
            else:
                continue
            assert roots <= allowed, f"{path.name} imports {sorted(roots - allowed)}"


def first_difference(ours: np.ndarray, ocudu: np.ndarray) -> str | None:
    scale = np.maximum(np.abs(ours), np.abs(ocudu))
    wrong = np.argwhere(np.abs(ours - ocudu) > TOLERANCE * scale)
    if len(wrong) == 0:
        return None
    port, symbol, subcarrier = wrong[0]
    used = np.count_nonzero(scale)
    return (
        f"{len(wrong)} of {used} REs differ, first at port {port}, symbol {symbol}, RB {subcarrier // 12} "
        f"subcarrier {subcarrier % 12}: reference {ours[tuple(wrong[0])]:.4f}, ocudu {ocudu[tuple(wrong[0])]:.4f}"
    )


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_the_reference_matches_ocudu(path: Path) -> None:
    document = json.loads(path.read_text())
    generated = GridGenerator(load_document(path), seed=SEED).generate()
    occupied = 0
    for slot, ocudu in zip(document["fapi"]["slots"], generated, strict=True):
        ours = geniq_reference.generate_slot(document, slot, seed=SEED)
        assert ours.shape == ocudu.grid.shape
        problem = first_difference(ours, ocudu.grid)
        assert problem is None, f"slot {slot['SFN']}.{slot['Slot']}: {problem}"
        occupied += np.count_nonzero(ours)
    assert occupied > 0


@pytest.mark.parametrize(
    ("ssb_scs", "pdcch_scs", "mhz"),
    [(15, 15, 2100), (15, 30, 2100), (30, 15, 3500), (30, 30, 3500), (30, 30, 6000), (30, 30, 4700),
     (30, 15, 4700), (30, 30, 6800), (120, 60, 28000), (120, 120, 28000), (240, 60, 28000), (240, 120, 28000)],
)
def test_both_find_the_same_mib(ssb_scs: int, pdcch_scs: int, mhz: float) -> None:
    """Every CORESET#0 of the table that applies, found again by looking backwards."""
    table = mib.coreset_zero_table(ssb_scs, pdcch_scs, mhz)
    found = 0
    for k_ssb in (0, 4):
        for pattern, n_rb, n_symb, offset in coreset0_tables.CORESET_ZERO[table]:
            if isinstance(offset, tuple):
                offset = offset[k_ssb > 0]
            for o, m, sets, first in ((0, 1, 1, 0), (5, 0.5, 2, n_symb), (5, 0.5, 2, 7), (5, 0.5, 1, 0), (7, 3, 1, 0)):
                space = {"O": o, "M": m, "nSlots": sets, "firstSymbol": first}
                coreset0 = {"muxPattern": pattern, "nRb": n_rb, "nSymb": n_symb, "rbOffset": offset}
                sib1 = {"enabled": True, "coreset0": coreset0, "searchSpace0": space}
                ours, problem = mib.pdcch_config_sib1(sib1, ssb_scs, pdcch_scs, k_ssb, mhz)
                try:
                    ocudu = solve_pdcch_config_sib1(
                        band=coreset0_band(mhz * 1e6), ssb_scs_khz=ssb_scs, pdcch_scs_khz=pdcch_scs, k_ssb=k_ssb,
                        n_rb_coreset=n_rb, n_symb_coreset=n_symb, multiplexing_pattern=pattern, rb_offset=offset,
                        o=o, m=m, sets_per_slot=sets, first_symbol=first, is_fr2=mhz > 24250,
                    ).byte
                except MibError:
                    ocudu = None
                assert ocudu == (None if problem else ours), (coreset0, space, problem)
                found += ocudu is not None
    assert found
