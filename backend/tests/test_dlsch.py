"""DL-SCH decoding: resource grid in, transport block out.

Every test here closes the loop through the real transmitter. A PDSCH is
rendered into a resource grid by ``ocudu_py.DownlinkProcessor``, then decoded
back, and the assertion is that the transport block comes out byte for byte. A
24-bit CRC stands between a correct decode and a wrong one, so a passing test is
not a coincidence.
"""

from __future__ import annotations

import hashlib
from dataclasses import replace

import numpy as np
import pytest

from conftest import render_pdsch
from geniq_backend.pdsch import PdschConfig
from geniq_backend.receiver.dlsch import (
    codeword_bits,
    decode_pdsch,
    dmrs_re_offsets,
    pdsch_data_positions,
    pdsch_dmrs_positions,
)


import ocudu_py

MU = 1
N_RB = 106
SFN = 2
SLOT = 5

#: A configuration that decodes comfortably: 48 RBs, twelve symbols, one DM-RS
#: symbol, QPSK at roughly rate 1/3 after rate matching.
BASE = dict(
    rnti=0xFFFF,
    n_id=17,
    bwp_start_rb=0,
    bwp_size_rb=N_RB,
    rb_start=0,
    rb_size=48,
    start_symbol_index=2,
    nof_symbols=12,
    modulation="QPSK",
    tbs_bytes=600,
    target_code_rate=0.45,
    dmrs_symbol_mask="00100000000000",
)


def config(**overrides) -> PdschConfig:
    return PdschConfig(**{**BASE, **overrides})


def transmit(cfg: PdschConfig, *, seed: int = 3, sfn: int = SFN, slot: int = SLOT) -> tuple[np.ndarray, bytes]:
    """Render one PDSCH and return (grid, the transport block that went in)."""
    rng = np.random.default_rng(seed)
    transport_block = bytes(rng.integers(0, 256, cfg.tbs_bytes, dtype=np.uint8))

    return render_pdsch(cfg, transport_block, n_rb=N_RB, sfn=sfn, slot=slot, mu=MU)[0], transport_block


def add_noise(grid: np.ndarray, snr_db: float, seed: int) -> tuple[np.ndarray, float]:
    """AWGN at a given SNR relative to the occupied resource elements."""
    rng = np.random.default_rng(seed)
    occupied = grid != 0
    signal_power = float(np.mean(np.abs(grid[occupied]) ** 2))
    sigma = np.sqrt(signal_power / (2 * 10 ** (snr_db / 10)))
    noise = (rng.normal(size=grid.shape) + 1j * rng.normal(size=grid.shape)).astype(np.complex64) * sigma
    return grid + noise, float(2 * sigma**2)


# ---- Geometry ----


def test_dmrs_comb_follows_the_configuration_type() -> None:
    """TS 38.211 Tables 7.4.1.1.2-1 and -2.

    Type 1 is a comb of two per CDM group; type 2 is two adjacent subcarriers
    every six. Getting these wrong shifts every data RE by one and the codeword
    is scrambled beyond recovery.
    """
    assert dmrs_re_offsets(1, 1) == (0, 2, 4, 6, 8, 10)
    assert dmrs_re_offsets(1, 2) == tuple(range(12))
    assert dmrs_re_offsets(2, 1) == (0, 1, 6, 7)
    assert dmrs_re_offsets(2, 2) == (0, 1, 2, 3, 6, 7, 8, 9)
    assert dmrs_re_offsets(2, 3) == tuple(range(12))


def test_an_impossible_cdm_group_count_is_refused() -> None:
    with pytest.raises(ValueError, match="two CDM groups"):
        dmrs_re_offsets(1, 3)
    with pytest.raises(ValueError, match="type must be 1 or 2"):
        dmrs_re_offsets(3, 1)


def test_data_and_dmrs_fill_the_allocation_exactly() -> None:
    """Every RE of the rectangle is either data or a reserved DM-RS position."""
    cfg = config()
    total = cfg.rb_size * 12 * cfg.nof_symbols
    reserved_per_symbol = cfg.rb_size * len(dmrs_re_offsets(1, cfg.nof_cdm_groups_without_data))
    assert len(pdsch_data_positions(cfg)) == total - reserved_per_symbol * len(cfg.dmrs_symbols)
    assert len(set(pdsch_data_positions(cfg))) == len(pdsch_data_positions(cfg))
    assert not set(pdsch_data_positions(cfg)) & set(pdsch_dmrs_positions(cfg))


def test_positions_are_symbol_major() -> None:
    """The mapper writes a whole symbol before moving on.

    Reading back subcarrier-major would produce a perfectly plausible-looking
    stream of LLRs that decodes to nothing.
    """
    positions = pdsch_data_positions(config())
    symbols = [s for s, _ in positions]
    assert symbols == sorted(symbols)
    first_symbol = [k for s, k in positions if s == positions[0][0]]
    assert first_symbol == sorted(first_symbol)


def test_the_allocation_is_bwp_relative() -> None:
    """``rb_start`` is an offset into the BWP, never a carrier resource block."""
    cfg = config(bwp_start_rb=20, bwp_size_rb=60, rb_start=8, rb_size=30)
    assert cfg.crbs == tuple(range(28, 58))
    assert min(k for _, k in pdsch_data_positions(cfg)) == 28 * 12


# ---- Decoding ----


def test_a_clean_grid_recovers_the_transport_block() -> None:
    cfg = config()
    grid, transport_block = transmit(cfg)
    result = decode_pdsch(grid, cfg, sfn=SFN, slot_index=SLOT, numerology=MU)
    assert result.crc_ok
    assert result.transport_block == transport_block


@pytest.mark.parametrize(
    ("modulation", "tbs_bytes", "rate", "expected_codeblocks"),
    [
        ("QPSK", 600, 0.45, 1),
        ("16QAM", 1800, 0.5, 2),
        ("64QAM", 3600, 0.55, 4),
        ("256QAM", 4200, 0.6, 4),
    ],
)
def test_every_modulation_and_a_growing_number_of_codeblocks(
    modulation: str, tbs_bytes: int, rate: float, expected_codeblocks: int
) -> None:
    """Segmentation is where a DL-SCH receiver usually breaks.

    A transport block longer than one codeblock gains a CRC24B per codeblock and
    a CRC24A over the whole thing (TS 38.212 §5.2.2, §7.2.1), and the last
    codeblock carries the transport block CRC ahead of its own. Sweeping the
    codeblock count exercises all of that; sweeping the modulation exercises the
    rate matcher's bit interleaving, which is modulation-order dependent.
    """
    cfg = config(modulation=modulation, tbs_bytes=tbs_bytes, target_code_rate=rate)
    grid, transport_block = transmit(cfg)
    result = decode_pdsch(grid, cfg, sfn=SFN, slot_index=SLOT, numerology=MU)
    assert result.crc_ok, f"{modulation} with {tbs_bytes} bytes failed"
    assert result.transport_block == transport_block
    assert result.nof_codeblocks == expected_codeblocks


@pytest.mark.parametrize("rv", [0, 1, 2, 3])
def test_every_redundancy_version_decodes(rv: int) -> None:
    """The redundancy version picks the starting point in the circular buffer.

    A receiver that assumed rv 0 would dematch the wrong bits into the wrong
    positions and decode nothing.

    Data shares the DM-RS symbol so that rv 1, which starts past every systematic
    bit, reaches round to the first of them; it does not decode on its own without.
    """
    cfg = config(rv=rv, tbs_bytes=400, target_code_rate=0.3, nof_cdm_groups_without_data=1)
    grid, transport_block = transmit(cfg)
    result = decode_pdsch(grid, cfg, sfn=SFN, slot_index=SLOT, numerology=MU)
    assert result.crc_ok
    assert result.transport_block == transport_block


@pytest.mark.parametrize(
    ("label", "overrides"),
    [
        ("two DM-RS symbols", {"dmrs_symbol_mask": "00100000100000", "tbs_bytes": 550}),
        ("both CDM groups reserved", {"nof_cdm_groups_without_data": 2, "tbs_bytes": 520}),
        ("an offset bandwidth part", {"bwp_start_rb": 20, "bwp_size_rb": 60, "rb_start": 8, "rb_size": 30,
                                      "tbs_bytes": 350}),
        ("PRB0 as the DM-RS reference", {"bwp_start_rb": 12, "bwp_size_rb": 80, "ref_point_prb0": True,
                                         "tbs_bytes": 500}),
        ("a non-default DM-RS sequence", {"scrambling_id": 555, "n_scid": True}),
        ("data without its DM-RS boost", {"nof_cdm_groups_without_data": 1}),
        ("a power offset the receiver is not told", {"power_offset_db": -6.0, "modulation": "64QAM",
                                                     "tbs_bytes": 3000, "target_code_rate": 0.55}),
    ],
)
def test_configuration_variations(label: str, overrides: dict) -> None:
    """Each of these moves a different piece of the geometry or the sequence.

    The power cases are the subtle ones: the channel estimate divides out the
    DM-RS, which is stronger than the data by the boost of TS 38.214 Table 4.1-1.
    Getting that wrong hands the demapper a constellation of the wrong size —
    survivable for QPSK, fatal for anything with amplitude levels. The offset to
    the SSS, in contrast, is nothing a UE knows, so the receiver is not told it.
    """
    cfg = config(**overrides)
    grid, transport_block = transmit(cfg)
    result = decode_pdsch(grid, replace(cfg, power_offset_db=0.0), sfn=SFN, slot_index=SLOT, numerology=MU)
    assert result.crc_ok, f"{label} failed"
    assert result.transport_block == transport_block


def test_the_slot_seeds_the_dmrs_sequence() -> None:
    """TS 38.211 §7.4.1.1.1 seeds the DM-RS from the slot number.

    Decoding a slot with another slot's reference gives a channel estimate that
    is pure noise, so the check is that the *right* slot works where the wrong
    one does not.
    """
    cfg = config()
    grid, transport_block = transmit(cfg, sfn=1, slot=9)
    assert decode_pdsch(grid, cfg, sfn=1, slot_index=9, numerology=MU).transport_block == transport_block
    assert not decode_pdsch(grid, cfg, sfn=1, slot_index=8, numerology=MU).crc_ok


# ---- Wrong hypotheses and noise ----


def test_the_wrong_rnti_is_rejected() -> None:
    """The RNTI seeds the codeword scrambling, TS 38.211 §7.3.1.1.

    Descrambling with the wrong one leaves a codeword XORed with a pseudo-random
    sequence. Nothing but the CRC would tell a receiver it had guessed wrongly.
    """
    cfg = config()
    grid, _ = transmit(cfg)
    for wrong in (0x4601, 0xFFFE, 0x0000):
        result = decode_pdsch(grid, config(rnti=wrong), sfn=SFN, slot_index=SLOT, numerology=MU)
        assert not result.crc_ok, f"RNTI {wrong:#06x} should not have decoded"


def test_the_wrong_scrambling_identity_is_rejected() -> None:
    cfg = config()
    grid, _ = transmit(cfg)
    assert not decode_pdsch(grid, config(n_id=18), sfn=SFN, slot_index=SLOT, numerology=MU).crc_ok


def test_the_wrong_transport_block_size_is_rejected() -> None:
    """TBS drives segmentation, rate matching and the CRC length all at once."""
    cfg = config()
    grid, _ = transmit(cfg)
    assert not decode_pdsch(grid, config(tbs_bytes=601), sfn=SFN, slot_index=SLOT, numerology=MU).crc_ok


def test_noise_alone_does_not_pass_the_crc() -> None:
    """A 24-bit CRC admits about one random codeword in sixteen million."""
    cfg = config()
    rng = np.random.default_rng(0)
    noise = (rng.normal(size=(14, N_RB * 12)) + 1j * rng.normal(size=(14, N_RB * 12))).astype(np.complex64)
    result = decode_pdsch(noise, cfg, sfn=SFN, slot_index=SLOT, numerology=MU)
    assert not result.crc_ok
    assert result.transport_block == b""


@pytest.mark.parametrize(
    ("modulation", "tbs_bytes", "rate", "snr_db"),
    [
        # Measured working points, with margin. The limit is the channel
        # estimator rather than the code — see the next test.
        ("QPSK", 600, 0.45, 20),
        ("QPSK", 600, 0.45, 10),
        ("QPSK", 600, 0.45, 7),
        ("16QAM", 1800, 0.5, 20),
        ("16QAM", 1800, 0.5, 12),
        ("64QAM", 3600, 0.55, 30),
        ("64QAM", 3600, 0.55, 21),
    ],
)
def test_decoding_survives_noise(modulation: str, tbs_bytes: int, rate: float, snr_db: float) -> None:
    cfg = config(modulation=modulation, tbs_bytes=tbs_bytes, target_code_rate=rate)
    grid, transport_block = transmit(cfg)
    noisy, noise_var = add_noise(grid, snr_db, seed=int(snr_db) + len(modulation))
    result = decode_pdsch(noisy, cfg, sfn=SFN, slot_index=SLOT, numerology=MU, noise_var=noise_var)
    assert result.crc_ok, f"{modulation} failed at {snr_db} dB"
    assert result.transport_block == transport_block


def test_the_channel_estimator_and_not_the_code_sets_the_noise_floor() -> None:
    """Pins the cost of estimating the channel from unsmoothed pilots.

    At 1 dB the least-squares estimate is too noisy to equalise with, and the
    decode fails. Handing the same receiver noiseless pilots — everything else
    identical — decodes. So the working points above measure the estimator, not
    the LDPC code, which is worth knowing before anyone tries to improve the
    decoder to move them.
    """
    cfg = config()
    grid, transport_block = transmit(cfg)
    noisy, noise_var = add_noise(grid, 1.0, seed=11)

    assert not decode_pdsch(noisy, cfg, sfn=SFN, slot_index=SLOT, numerology=MU, noise_var=noise_var).crc_ok

    with_clean_pilots = noisy.copy()
    for symbol, k in pdsch_dmrs_positions(cfg):
        with_clean_pilots[symbol, k] = grid[symbol, k]
    result = decode_pdsch(
        with_clean_pilots, cfg, sfn=SFN, slot_index=SLOT, numerology=MU, noise_var=noise_var
    )
    assert result.crc_ok
    assert result.transport_block == transport_block


def test_a_phase_rotation_is_removed_by_the_channel_estimate() -> None:
    """The DM-RS is there so the receiver need not know the channel."""
    cfg = config()
    grid, transport_block = transmit(cfg)
    rotated = grid * np.exp(1j * 2.1) * 0.35
    result = decode_pdsch(rotated, cfg, sfn=SFN, slot_index=SLOT, numerology=MU)
    assert result.crc_ok
    assert result.transport_block == transport_block


# ---- Interface ----


def test_the_codeword_length_matches_what_the_transmitter_produced() -> None:
    """Every data RE carries exactly one modulation symbol.

    If this were wrong the segmenter would be handed a codeword of the wrong
    length and reject it, so it is worth stating separately from a decode.
    """
    cfg = config(modulation="16QAM", tbs_bytes=1800, target_code_rate=0.5)
    assert codeword_bits(cfg) == len(pdsch_data_positions(cfg)) * 4


def test_an_allocation_off_the_end_of_the_grid_is_refused() -> None:
    cfg = config(bwp_start_rb=100, bwp_size_rb=6, rb_start=0, rb_size=6, tbs_bytes=40)
    small = np.zeros((14, 24), dtype=np.complex64)
    with pytest.raises(ValueError, match="reaches subcarrier"):
        decode_pdsch(small, cfg)


def test_an_allocation_past_the_end_of_the_slot_is_refused() -> None:
    cfg = config(start_symbol_index=10, nof_symbols=6)
    with pytest.raises(ValueError, match="past the end of the slot"):
        decode_pdsch(np.zeros((14, N_RB * 12), dtype=np.complex64), cfg)


def test_a_grid_of_the_wrong_rank_is_refused() -> None:
    with pytest.raises(ValueError, match="Expected a"):
        decode_pdsch(np.zeros(N_RB * 12, dtype=np.complex64), config())


def test_more_layers_than_receive_ports_are_refused() -> None:
    with pytest.raises(ValueError, match="2 layers need as many receive ports"):
        decode_pdsch(np.zeros((1, 14, N_RB * 12), dtype=np.complex64), config(dmrs_ports=(0, 1)))


def test_an_allocation_without_dmrs_is_refused() -> None:
    """Without a pilot there is nothing to estimate the channel from."""
    cfg = config(dmrs_symbol_mask="00000000000000")
    with pytest.raises(ValueError, match="no DM-RS"):
        decode_pdsch(np.zeros((14, N_RB * 12), dtype=np.complex64), cfg)


def test_the_decoder_rejects_a_nonsensical_codeword_length() -> None:
    """A bad argument should be a Python exception, not a corrupt decode."""
    with pytest.raises(ValueError, match="not a multiple"):
        ocudu_py.DlschDecoder().decode(
            llrs=np.zeros(101), tbs_bytes=10, modulation="QPSK", nof_layers=1, rv=0, target_code_rate=0.5
        )


def test_the_decoder_rejects_an_impossible_redundancy_version() -> None:
    with pytest.raises(ValueError, match="redundancy version"):
        ocudu_py.DlschDecoder().decode(
            llrs=np.zeros(1000), tbs_bytes=10, modulation="QPSK", nof_layers=1, rv=4, target_code_rate=0.5
        )


# ---- Limited-buffer rate matching ----


@pytest.mark.parametrize("tbs_bytes,expected_min_cb", [(9000, 8), (18000, 16), (30000, 25)])
def test_transport_blocks_far_past_four_code_blocks_survive(tbs_bytes: int, expected_min_cb: int) -> None:
    """N_ref is floor(3*tbs_lbrm / (2*C)), so tbs_lbrm bounds the code-block count.

    Setting it to a single code block's worth silently truncated the circular
    buffer once a transport block needed five or more code blocks: the waveform
    became undecodable by any receiver, and at some sizes ocudu's rate matcher
    wrote past its buffer and corrupted the heap. Both sides now use ocudu's own
    `tbs_lbrm_default`, which is what its headers point at for "maximum length".

    A 100 MHz carrier at 256QAM reaches these sizes in one slot, so this is an
    ordinary waveform rather than a contrived one.
    """
    n_rb, mu = 273, 1
    cfg = PdschConfig(
        rnti=0xFFFF, n_id=1, bwp_start_rb=0, bwp_size_rb=n_rb, rb_start=0, rb_size=n_rb,
        start_symbol_index=2, nof_symbols=12, modulation="256QAM", tbs_bytes=tbs_bytes,
        target_code_rate=0.6, nof_cdm_groups_without_data=1,
    )
    payload = (hashlib.sha256(str(tbs_bytes).encode()).digest() * (tbs_bytes // 32 + 2))[:tbs_bytes]

    grid = render_pdsch(cfg, payload, n_rb=n_rb, mu=mu)

    result = decode_pdsch(grid[0], cfg, sfn=0, slot_index=0, numerology=mu)
    assert result.nof_codeblocks >= expected_min_cb
    assert result.crc_ok, f"{result.nof_codeblocks} code blocks failed"
    assert result.transport_block == payload
