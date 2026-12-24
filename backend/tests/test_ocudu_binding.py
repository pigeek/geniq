"""The ocudu bindings.

These are not tests of ocudu — upstream has its own suite. They test the
*boundary*: that arguments cross into C++ with the meaning we think they have,
that ocudu's rejections surface as Python exceptions, and that what comes back
is the array shape the rest of the backend assumes.
"""

from __future__ import annotations

import numpy as np
import pytest

import ocudu_py

# A 100 MHz carrier at 30 kHz — the widest fixture, so grid indexing bugs that
# only show up past 12 bits of subcarrier index have somewhere to appear.
N_RB = 273
N_SUBC = N_RB * 12
N_SYM = 14


@pytest.fixture
def grid() -> "ocudu_py.ResourceGrid":
    return ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=N_SYM, nof_subc=N_SUBC)


@pytest.fixture
def ssb() -> "ocudu_py.DownlinkProcessor":
    return ocudu_py.DownlinkProcessor()


def place_ssb(grid, ssb, **overrides):
    params = dict(
        sfn=0,
        slot_index=0,
        numerology=1,
        pci=1,
        beta_pss_db=0.0,
        ssb_idx=0,
        l_max=8,
        common_scs_khz=30,
        subcarrier_offset=0,
        # In 15 kHz resource blocks per TS 38.211 §7.4.3.1, so on a 30 kHz
        # carrier this should land at carrier RB 63.
        offset_to_point_a=126,
        pattern_case="C",
        mib_payload=[0] * 24,
        ports=[0],
        cell_bandwidth_prb=N_RB,
    )
    params.update(overrides)
    ssb.ssb(grid=grid, **params)


# ---- Resource grid ----


def test_a_new_grid_is_zero(grid) -> None:
    assert grid.is_empty
    assert not grid.to_numpy().any()


def test_grid_reports_its_geometry(grid) -> None:
    assert (grid.nof_ports, grid.nof_symbols, grid.nof_subc) == (1, N_SYM, N_SUBC)
    assert grid.to_numpy().shape == (1, N_SYM, N_SUBC)
    assert grid.to_numpy().dtype == np.complex64


def test_set_all_zero_clears_a_written_grid(grid, ssb) -> None:
    place_ssb(grid, ssb)
    assert not grid.is_empty
    grid.set_all_zero()
    assert grid.is_empty


def test_to_numpy_returns_a_copy(grid, ssb) -> None:
    place_ssb(grid, ssb)
    first = grid.to_numpy()
    first[:] = 0
    # Mutating the returned array must not reach back into ocudu's grid.
    assert grid.to_numpy().any()


# ---- SSB placement ----


def test_ssb_occupies_four_consecutive_symbols(grid, ssb) -> None:
    place_ssb(grid, ssb)
    symbols = sorted({int(s) for s, _ in np.argwhere(np.abs(grid.to_numpy()[0]) > 0)})
    # TS 38.211 §7.4.3.1: the block spans four OFDM symbols. Case C, candidate 0
    # in slot 0 starts at symbol 2.
    assert symbols == [2, 3, 4, 5]


def test_ssb_spans_twenty_resource_blocks(grid, ssb) -> None:
    place_ssb(grid, ssb)
    subc = np.argwhere(np.abs(grid.to_numpy()[0]) > 0)[:, 1]
    assert subc.max() - subc.min() + 1 == 20 * 12 - 12 + 1 or (subc.max() // 12 - subc.min() // 12 + 1) == 20


def test_offset_to_point_a_is_interpreted_in_15khz_blocks(grid, ssb) -> None:
    """The offset is in 15 kHz RBs regardless of the carrier's numerology.

    Passing 126 on a 30 kHz carrier must land the block at carrier RB 63, not
    126. Getting this wrong puts the SSB at twice its intended frequency and is
    exactly the sort of numerology slip that is invisible until a UE fails to
    find the cell.
    """
    place_ssb(grid, ssb, offset_to_point_a=126)
    subc = np.argwhere(np.abs(grid.to_numpy()[0]) > 0)[:, 1]
    assert subc.min() // 12 == 63


def test_ssb_re_count_matches_the_spec(grid, ssb) -> None:
    """PSS 127 + SSS 127 + PBCH 576 = 830 resource elements.

    Per TS 38.211 §7.4.3.1: PSS and SSS each occupy 127 subcarriers of one
    symbol; PBCH with its DMRS fills symbols 1 and 3 entirely (240 each) plus
    the two 48-subcarrier side bands either side of SSS in symbol 2.
    """
    place_ssb(grid, ssb)
    assert int(np.count_nonzero(grid.to_numpy()[0])) == 127 + 127 + (240 + 240 + 96)


def test_a_different_pci_gives_a_different_signal(grid, ssb) -> None:
    place_ssb(grid, ssb, pci=1)
    first = grid.to_numpy().copy()
    grid.set_all_zero()
    place_ssb(grid, ssb, pci=2)
    # PSS depends on N_ID_2 = PCI mod 3, so 1 and 2 must differ.
    assert not np.array_equal(first, grid.to_numpy())


def test_generation_is_deterministic(grid, ssb) -> None:
    place_ssb(grid, ssb)
    first = grid.to_numpy().copy()
    grid.set_all_zero()
    place_ssb(grid, ssb)
    assert np.array_equal(first, grid.to_numpy())


# ---- Rejections surface as exceptions ----


def test_an_unknown_pattern_case_is_rejected(grid, ssb) -> None:
    with pytest.raises(ValueError, match="Unknown SSB pattern case"):
        place_ssb(grid, ssb, pattern_case="Z")


def test_an_unsupported_scs_is_rejected(grid, ssb) -> None:
    with pytest.raises(ValueError, match="Unsupported subcarrier spacing"):
        place_ssb(grid, ssb, common_scs_khz=45)


def test_a_beta_pss_outside_the_spec_is_rejected(grid, ssb) -> None:
    # TS 38.213 §4.1 permits 0 dB and 3 dB only.
    with pytest.raises(ValueError, match="beta_pss must be 0 or 3"):
        place_ssb(grid, ssb, beta_pss_db=1.5)


def test_a_wrong_length_mib_is_rejected(grid, ssb) -> None:
    with pytest.raises(ValueError, match="MIB payload must be 24 bits"):
        place_ssb(grid, ssb, mib_payload=[0] * 23)


def test_ocudu_rejects_a_block_that_would_fall_outside_the_carrier(grid, ssb) -> None:
    """ocudu's own PDU validator runs before processing.

    Without it an out-of-range offset would write past the grid or be silently
    clipped; instead it comes back as a Python exception naming the reason.
    """
    with pytest.raises(ValueError, match="ocudu rejected the SSB PDU"):
        place_ssb(grid, ssb, offset_to_point_a=2000)
