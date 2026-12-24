"""PBCH decoding: SS/PBCH block in, MIB out.

ocudu encodes PBCH but never decodes it, so the decode chain is assembled here
from its polar primitives. These tests are what stands behind the claim that the
assembly is right — the strongest of them recovers a MIB the transmitter chose,
bit for bit, through a CRC that would fail on any error.
"""

from __future__ import annotations

import numpy as np
import pytest

from geniq_backend.generate.mib import build_mib
from geniq_backend.receiver.pbch import (
    PBCH_E,
    SSB_SUBCARRIERS,
    SSB_SYMBOLS,
    decode_pbch,
    pbch_data_positions,
    pbch_dmrs_positions,
)


import ocudu_py

MU = 1
N_RB = 52
CASE = "C"
L_MAX = 8


def transmit(pci: int, *, sfn: int = 0, ssb_index: int = 0, l_max: int = L_MAX, k_ssb: int = 0,
             pdcch_config_sib1: int = 0, slot_index: int = 0):
    """Render one SS/PBCH block and return (block, source MIB).

    The half-frame flag is not an argument: it is a *timing* bit that ocudu
    derives from the slot, so it is driven by `slot_index` rather than by
    anything in the MIB.
    """
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=N_RB * 12)
    mib = build_mib(
        sfn=sfn, ssb_block_index=ssb_index, scs_common_khz=15 * (2**MU), k_ssb=k_ssb,
        pdcch_config_sib1=pdcch_config_sib1,
    )
    ocudu_py.DownlinkProcessor().ssb(
        grid=grid, sfn=sfn, slot_index=slot_index, numerology=MU, pci=pci, beta_pss_db=0.0,
        ssb_idx=ssb_index, l_max=l_max, common_scs_khz=15 * (2**MU), subcarrier_offset=0,
        offset_to_point_a=0, pattern_case=CASE, mib_payload=list(mib.bits), ports=[0],
        cell_bandwidth_prb=N_RB,
    )
    full = grid.to_numpy()[0]
    base = int(np.flatnonzero(np.abs(full).sum(axis=1) > 0)[0])
    return full[base : base + SSB_SYMBOLS, 0:SSB_SUBCARRIERS].copy(), mib


# ---- Geometry ----


def test_the_block_splits_into_the_counts_the_spec_gives() -> None:
    """576 PBCH resource elements: 144 DMRS and 432 QPSK data.

    432 QPSK symbols carry 864 bits, which is exactly E for the polar rate
    matcher. If this arithmetic is wrong nothing downstream can work.
    """
    for pci in (0, 1, 2, 3, 17, 335):
        assert len(pbch_dmrs_positions(pci)) == 144
        assert len(pbch_data_positions(pci)) == 432
        assert len(pbch_data_positions(pci)) * 2 == PBCH_E


def test_dmrs_comb_offset_follows_the_cell_identity(pci: int = 17) -> None:
    # TS 38.211 §7.4.1.4.1: the DMRS shift is N_ID_cell mod 4.
    for pci in range(4):
        assert all(k % 4 == pci % 4 for _, k in pbch_dmrs_positions(pci))
        assert all(k % 4 != pci % 4 for _, k in pbch_data_positions(pci))


def test_data_and_dmrs_positions_are_disjoint_and_complete() -> None:
    data, dmrs = set(pbch_data_positions(7)), set(pbch_dmrs_positions(7))
    assert not (data & dmrs)
    assert len(data | dmrs) == 576


def test_symbol_two_carries_only_the_bands_either_side_of_sss() -> None:
    """SSS occupies the middle 127 subcarriers, with a guard band each side."""
    middle = {k for s, k in pbch_data_positions(0) + pbch_dmrs_positions(0) if s == 2}
    assert max(k for k in middle if k < 120) < 48
    assert min(k for k in middle if k > 120) >= 192


# ---- Decoding ----


def test_a_clean_block_recovers_the_transmitted_mib() -> None:
    block, mib = transmit(pci=17, sfn=5, pdcch_config_sib1=0x12)
    result = decode_pbch(block, 17, mu=MU, n_rb=N_RB, case=CASE)
    assert result.crc_ok
    assert result.mib_bits == mib.bits
    assert result.sfn == 5


@pytest.mark.parametrize("pci", [0, 1, 2, 3, 17, 100, 335, 503])
def test_every_cell_identity_decodes(pci: int) -> None:
    """PCI drives the DMRS comb offset, the scrambling and the payload CRC.

    Sweeping pci mod 4 and pci mod 3 catches a comb or scrambling offset that
    happens to be right for one cell.
    """
    block, mib = transmit(pci=pci, sfn=3)
    result = decode_pbch(block, pci, mu=MU, n_rb=N_RB, case=CASE)
    assert result.crc_ok, f"PCI {pci} failed to decode"
    assert result.mib_bits == mib.bits


@pytest.mark.parametrize("sfn", [0, 1, 5, 15, 16, 511, 1023])
def test_the_full_frame_number_survives(sfn: int) -> None:
    """Six SFN bits live in the MIB and four outside it, permuted separately.

    A receiver that reassembles them wrongly still passes CRC — the bits are all
    present — but reports the wrong frame. Only comparing the value catches it.
    """
    block, _ = transmit(pci=41, sfn=sfn)
    result = decode_pbch(block, 41, mu=MU, n_rb=N_RB, case=CASE)
    assert result.crc_ok
    assert result.sfn == sfn


def test_the_half_frame_flag_follows_the_slot() -> None:
    """The flag says which 5 ms of the frame the block sits in.

    It is a timing bit, so ocudu sets it from the slot rather than from the MIB
    — at mu=1 a frame is 20 slots, and slot 10 begins the second half.
    """
    for slot_index, expected in ((0, False), (10, True)):
        block, _ = transmit(pci=41, sfn=2, slot_index=slot_index)
        result = decode_pbch(block, 41, mu=MU, n_rb=N_RB, case=CASE)
        assert result.crc_ok
        assert result.half_radio_frame is expected


@pytest.mark.parametrize("ssb_index", [0, 1, 5, 7])
def test_each_ssb_candidate_decodes(ssb_index: int) -> None:
    """The scrambling is offset by the SSB index's low three bits.

    Decoding candidate n with the sequence for candidate 0 gives a codeword
    XORed with pseudo-random noise, so this fails loudly if the offset is lost.
    """
    block, mib = transmit(pci=23, sfn=1, ssb_index=ssb_index)
    result = decode_pbch(block, 23, ssb_index=ssb_index, mu=MU, n_rb=N_RB, case=CASE)
    assert result.crc_ok
    assert result.mib_bits == mib.bits


def test_pdcch_config_sib1_reaches_the_receiver() -> None:
    """The field the whole SIB1 search depends on must survive intact."""
    block, mib = transmit(pci=17, sfn=0, pdcch_config_sib1=0xA5)
    result = decode_pbch(block, 17, mu=MU, n_rb=N_RB, case=CASE)
    assert result.crc_ok
    # pdcch-ConfigSIB1 is MIB bits 13..20 (TS 38.331 §6.2.2), but rather than
    # re-deriving the offset here, compare the whole payload.
    assert result.mib_bits == mib.bits


# ---- Wrong hypotheses and noise ----


def test_the_wrong_cell_identity_is_rejected() -> None:
    """A blind receiver tries many PCIs; the CRC is what rules them out.

    If a wrong PCI could pass, cell search would lock onto a phantom cell.
    """
    block, _ = transmit(pci=17, sfn=0)
    for wrong in (16, 18, 21, 100):
        assert not decode_pbch(block, wrong, mu=MU, n_rb=N_RB, case=CASE).crc_ok


def test_the_wrong_ssb_candidate_is_rejected() -> None:
    block, _ = transmit(pci=17, sfn=0, ssb_index=2)
    assert not decode_pbch(block, 17, ssb_index=3, mu=MU, n_rb=N_RB, case=CASE).crc_ok


def test_noise_alone_does_not_produce_a_confident_mib() -> None:
    rng = np.random.default_rng(0)
    noise = (rng.normal(size=(SSB_SYMBOLS, SSB_SUBCARRIERS))
             + 1j * rng.normal(size=(SSB_SYMBOLS, SSB_SUBCARRIERS))).astype(np.complex64)
    # A 24-bit CRC lets roughly one in 16 million random codewords through, so a
    # single trial passing would be extraordinary rather than merely unlucky.
    assert not decode_pbch(noise, 17, mu=MU, n_rb=N_RB, case=CASE).crc_ok


@pytest.mark.parametrize("snr_db", [20, 10, 5])
def test_decoding_survives_noise(snr_db: float) -> None:
    """PBCH is a rate-1/15 polar code; it should be robust well below 10 dB."""
    block, mib = transmit(pci=17, sfn=7)
    rng = np.random.default_rng(snr_db)
    occupied = block != 0
    signal_power = float(np.mean(np.abs(block[occupied]) ** 2))
    sigma = np.sqrt(signal_power / (2 * 10 ** (snr_db / 10)))
    noisy = block + (rng.normal(size=block.shape) + 1j * rng.normal(size=block.shape)).astype(np.complex64) * sigma

    result = decode_pbch(noisy, 17, mu=MU, n_rb=N_RB, case=CASE, noise_var=float(2 * sigma**2))
    assert result.crc_ok, f"failed at {snr_db} dB"
    assert result.mib_bits == mib.bits


def test_a_phase_rotation_is_removed_by_the_channel_estimate() -> None:
    """The DMRS is there so the receiver need not know the channel.

    A flat phase and gain must be divided out; if the estimate were ignored the
    QPSK constellation would rotate into the wrong quadrants.
    """
    block, mib = transmit(pci=17, sfn=4)
    rotated = block * np.exp(1j * 2.1) * 0.35
    result = decode_pbch(rotated, 17, mu=MU, n_rb=N_RB, case=CASE)
    assert result.crc_ok
    assert result.mib_bits == mib.bits


# ---- Interface ----


def test_a_wrongly_shaped_block_is_refused() -> None:
    with pytest.raises(ValueError, match="Expected a"):
        decode_pbch(np.zeros((3, 240), dtype=np.complex64), 17, mu=MU, n_rb=N_RB, case=CASE)


def test_a_failed_decode_reports_no_payload() -> None:
    block, _ = transmit(pci=17, sfn=0)
    result = decode_pbch(block, 18, mu=MU, n_rb=N_RB, case=CASE)
    assert not result.crc_ok and result.mib_bits == () and result.mib_string == ""
