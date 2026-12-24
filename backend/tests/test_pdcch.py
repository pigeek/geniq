"""PDCCH decoding: a CORESET in the grid, a DCI out of it.

Every test closes the loop through the real transmitter — a candidate is
rendered by ``ocudu_py.DownlinkProcessor``, then decoded back, and the assertion
is that the DCI payload matches bit for bit.

The tests that matter most are the negative ones. A blind search is only sound
if a candidate that carries nothing, or that carries someone else's DCI, is
rejected; without that, a receiver would happily report a DCI it invented.
"""

from __future__ import annotations

import numpy as np
import pytest

from geniq_backend.receiver.pdcch import (
    BITS_PER_CCE,
    SI_RNTI,
    CoresetConfig,
    blind_search,
    candidate_prbs,
    decode_candidate,
    pdcch_data_positions,
    pdcch_dmrs_positions,
    search_space_cce_indices,
)


import ocudu_py

MU = 1
N_RB = 48
PCI = 17
#: A plausible DCI format 1_0 size for a CORESET#0 of this width. The field
#: layout is the scheduler's business; what the decoder needs is the count.
DCI_BITS = 41

CORESET0 = CoresetConfig(
    bwp_start_rb=0,
    bwp_size_rb=N_RB,
    start_symbol_index=0,
    duration=2,
    cce_to_reg_mapping="coreset0",
    shift_index=PCI,
    n_id_dmrs=PCI,
    n_id_data=PCI,
    n_rnti=0,
)

NON_INTERLEAVED = CoresetConfig(
    bwp_start_rb=0,
    bwp_size_rb=N_RB,
    start_symbol_index=1,
    duration=2,
    cce_to_reg_mapping="nonInterleaved",
    frequency_resources=tuple([1] * (N_RB // 6)),
    n_id_dmrs=PCI,
    n_id_data=PCI,
    n_rnti=0,
)


def a_payload(nof_bits: int = DCI_BITS, seed: int = 0) -> str:
    rng = np.random.default_rng(seed)
    return "".join(str(b) for b in rng.integers(0, 2, nof_bits))


def transmit(
    coreset: CoresetConfig,
    aggregation_level: int,
    cce_index: int,
    payload: str,
    *,
    rnti: int = SI_RNTI,
    sfn: int = 0,
    slot: int = 0,
    grid: object | None = None,
) -> np.ndarray:
    """Render one PDCCH candidate, into ``grid`` when one is supplied."""
    frequency_resources = list(coreset.frequency_resources) or [1] * (coreset.bwp_size_rb // 6)
    if grid is None:
        grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=N_RB * 12)
    ocudu_py.DownlinkProcessor().pdcch(
        grid=grid,
        sfn=sfn,
        slot_index=slot,
        numerology=MU,
        cyclic_prefix="normal",
        bwp_start_rb=coreset.bwp_start_rb,
        bwp_size_rb=coreset.bwp_size_rb,
        start_symbol_index=coreset.start_symbol_index,
        duration=coreset.duration,
        frequency_resources=frequency_resources,
        cce_to_reg_mapping=coreset.cce_to_reg_mapping,
        reg_bundle_size=6,
        interleaver_size=2,
        shift_index=coreset.shift_index,
        rnti=rnti,
        n_id_pdcch_dmrs=coreset.n_id_dmrs,
        n_id_pdcch_data=coreset.n_id_data,
        n_rnti=coreset.n_rnti,
        cce_index=cce_index,
        aggregation_level=aggregation_level,
        dmrs_power_offset_db=0.0,
        data_power_offset_db=0.0,
        payload_bits=payload,
    )
    return grid.to_numpy()[0]


def add_noise(grid: np.ndarray, snr_db: float, seed: int) -> tuple[np.ndarray, float]:
    rng = np.random.default_rng(seed)
    occupied = grid != 0
    signal_power = float(np.mean(np.abs(grid[occupied]) ** 2))
    sigma = np.sqrt(signal_power / (2 * 10 ** (snr_db / 10)))
    noise = (rng.normal(size=grid.shape) + 1j * rng.normal(size=grid.shape)).astype(np.complex64) * sigma
    return grid + noise, float(2 * sigma**2)


# ---- Geometry ----


def test_a_cce_is_six_resource_blocks_and_a_hundred_and_eight_bits() -> None:
    """TS 38.211 §7.3.2: six REGs of nine data REs, QPSK.

    108 bits per CCE is E for aggregation level 1. If this arithmetic is wrong
    nothing downstream can work.
    """
    assert BITS_PER_CCE == 108
    for aggregation_level in (1, 2, 4, 8, 16):
        prbs = candidate_prbs(CORESET0, aggregation_level, 0)
        # Two symbols, so six REGs per CCE come from three resource blocks.
        assert len(prbs) == aggregation_level * 6 // CORESET0.duration
        positions = pdcch_data_positions(CORESET0, prbs)
        assert len(positions) * 2 == aggregation_level * BITS_PER_CCE


def test_dmrs_sits_on_every_fourth_subcarrier() -> None:
    """TS 38.211 §7.4.1.3.2: offsets 1, 5 and 9 within each resource block."""
    prbs = candidate_prbs(CORESET0, 4, 0)
    assert all(k % 4 == 1 for _, k in pdcch_dmrs_positions(CORESET0, prbs))
    assert all(k % 4 != 1 for _, k in pdcch_data_positions(CORESET0, prbs))
    assert not set(pdcch_data_positions(CORESET0, prbs)) & set(pdcch_dmrs_positions(CORESET0, prbs))


def test_positions_are_symbol_major() -> None:
    prbs = candidate_prbs(CORESET0, 4, 0)
    symbols = [s for s, _ in pdcch_data_positions(CORESET0, prbs)]
    assert symbols == sorted(symbols)


def test_the_coreset0_interleaver_scatters_a_candidate() -> None:
    """CORESET#0 uses the interleaved mapping with the cell identity as shift.

    A candidate is therefore *not* a contiguous block of resource blocks, and a
    receiver that assumed it was would read the right number of REs from the
    wrong places.
    """
    prbs = candidate_prbs(CORESET0, 2, 0)
    assert prbs != list(range(min(prbs), min(prbs) + len(prbs)))
    # A different cell identity shifts the interleaver, so the candidate moves.
    other_cell = CoresetConfig(**{**CORESET0.__dict__, "shift_index": PCI + 1})
    assert candidate_prbs(other_cell, 2, 0) != prbs


def test_candidates_of_a_search_space_are_spread_over_the_coreset() -> None:
    """TS 38.213 §10.1 with Y_p = 0, the common search space case."""
    assert CORESET0.nof_cce == 16
    assert search_space_cce_indices(16, 4, 4) == [0, 4, 8, 12]
    assert search_space_cce_indices(16, 8, 2) == [0, 8]
    assert search_space_cce_indices(16, 16, 1) == [0]
    # A CORESET too small for the aggregation level offers no candidates at all.
    assert search_space_cce_indices(8, 16, 1) == []


# ---- Decoding ----


@pytest.mark.parametrize("aggregation_level", [1, 2, 4, 8, 16])
def test_every_aggregation_level_decodes(aggregation_level: int) -> None:
    """Aggregation level sets E, which sets the polar code's rate matching.

    Each level is a different code, so one working says nothing about the rest.
    """
    payload = a_payload()
    grid = transmit(CORESET0, aggregation_level, 0, payload)
    result = decode_candidate(
        grid,
        CORESET0,
        rnti=SI_RNTI,
        aggregation_level=aggregation_level,
        cce_index=0,
        payload_size_bits=DCI_BITS,
    )
    assert result.crc_ok
    assert result.payload_string == payload


@pytest.mark.parametrize("cce_index", [0, 4, 8, 12])
def test_every_candidate_position_decodes(cce_index: int) -> None:
    payload = a_payload(seed=cce_index)
    grid = transmit(CORESET0, 4, cce_index, payload)
    result = decode_candidate(
        grid, CORESET0, rnti=SI_RNTI, aggregation_level=4, cce_index=cce_index, payload_size_bits=DCI_BITS
    )
    assert result.crc_ok
    assert result.payload_string == payload


@pytest.mark.parametrize("nof_bits", [20, 39, 41, 64, 100])
def test_dci_sizes_from_short_to_long(nof_bits: int) -> None:
    """The DCI size is a hypothesis the receiver has to get right.

    It sets K for the polar code, so a wrong guess shifts the whole codeword.
    """
    payload = a_payload(nof_bits, seed=nof_bits)
    grid = transmit(CORESET0, 4, 0, payload)
    result = decode_candidate(
        grid, CORESET0, rnti=SI_RNTI, aggregation_level=4, cce_index=0, payload_size_bits=nof_bits
    )
    assert result.crc_ok
    assert result.payload_string == payload


@pytest.mark.parametrize("aggregation_level", [1, 2, 4, 8])
def test_the_non_interleaved_mapping_decodes(aggregation_level: int) -> None:
    """A CORESET configured by dedicated signalling maps CCEs straight through."""
    payload = a_payload(seed=aggregation_level)
    cce_index = aggregation_level
    grid = transmit(NON_INTERLEAVED, aggregation_level, cce_index, payload)
    result = decode_candidate(
        grid,
        NON_INTERLEAVED,
        rnti=SI_RNTI,
        aggregation_level=aggregation_level,
        cce_index=cce_index,
        payload_size_bits=DCI_BITS,
    )
    assert result.crc_ok
    assert result.payload_string == payload


def test_a_three_symbol_coreset_in_a_later_slot_decodes() -> None:
    """DM-RS is seeded from the slot (TS 38.211 §7.4.1.3.1), so the slot matters."""
    coreset = CoresetConfig(**{**CORESET0.__dict__, "duration": 3})
    payload = a_payload(seed=99)
    grid = transmit(coreset, 4, 4, payload, sfn=3, slot=9)
    result = decode_candidate(
        grid, coreset, rnti=SI_RNTI, aggregation_level=4, cce_index=4, payload_size_bits=DCI_BITS,
        sfn=3, slot_index=9,
    )
    assert result.crc_ok
    assert result.payload_string == payload


# ---- Blind search ----


@pytest.mark.parametrize(("aggregation_level", "cce_index"), [(4, 0), (4, 8), (8, 8), (16, 0)])
def test_the_blind_search_finds_the_candidate_that_was_sent(
    aggregation_level: int, cce_index: int
) -> None:
    """Nothing tells the receiver where the DCI is; the CRC alone finds it."""
    payload = a_payload(seed=aggregation_level + cce_index)
    grid = transmit(CORESET0, aggregation_level, cce_index, payload)
    hits = blind_search(grid, CORESET0, payload_size_bits=DCI_BITS)
    assert [(h.aggregation_level, h.cce_index) for h in hits] == [(aggregation_level, cce_index)]
    assert hits[0].payload_string == payload


def test_the_blind_search_finds_nothing_in_an_empty_coreset() -> None:
    grid = np.zeros((14, N_RB * 12), dtype=np.complex64)
    assert blind_search(grid, CORESET0, payload_size_bits=DCI_BITS) == []


def test_the_blind_search_finds_nothing_in_noise() -> None:
    """Twenty-four CRC bits per candidate, seven candidates: a false hit here
    would be roughly a one-in-two-million event, not bad luck."""
    rng = np.random.default_rng(0)
    noise = (rng.normal(size=(14, N_RB * 12)) + 1j * rng.normal(size=(14, N_RB * 12))).astype(np.complex64)
    assert blind_search(noise, CORESET0, payload_size_bits=DCI_BITS) == []


def test_the_search_looks_for_the_rnti_it_was_given() -> None:
    """A DCI for another UE occupies the candidate but must not be reported."""
    grid = transmit(CORESET0, 4, 0, a_payload(), rnti=0x4601)
    assert blind_search(grid, CORESET0, payload_size_bits=DCI_BITS, rnti=SI_RNTI) == []
    hits = blind_search(grid, CORESET0, payload_size_bits=DCI_BITS, rnti=0x4601)
    assert [(h.aggregation_level, h.cce_index) for h in hits] == [(4, 0)]


# ---- Wrong hypotheses ----


@pytest.mark.parametrize("wrong_rnti", [0x0000, 0x4601, 0xFFFE, 0x1234])
def test_the_wrong_rnti_fails_the_crc(wrong_rnti: int) -> None:
    """This is the property the whole blind search rests on.

    TS 38.212 §7.3.2 XORs the RNTI onto the last sixteen CRC parity bits, so a
    candidate decoded under the wrong RNTI fails on sixteen bits of mismatch.
    """
    grid = transmit(CORESET0, 4, 0, a_payload())
    result = decode_candidate(
        grid, CORESET0, rnti=wrong_rnti, aggregation_level=4, cce_index=0, payload_size_bits=DCI_BITS
    )
    assert not result.crc_ok
    assert result.payload_bits == ()


def test_the_wrong_dci_size_fails_the_crc() -> None:
    grid = transmit(CORESET0, 4, 0, a_payload(41))
    for wrong in (40, 42):
        result = decode_candidate(
            grid, CORESET0, rnti=SI_RNTI, aggregation_level=4, cce_index=0, payload_size_bits=wrong
        )
        assert not result.crc_ok


def test_the_wrong_scrambling_identity_fails_the_crc() -> None:
    """n_id seeds the coded-bit scrambling of TS 38.211 §7.3.2.3."""
    grid = transmit(CORESET0, 4, 0, a_payload())
    wrong = CoresetConfig(**{**CORESET0.__dict__, "n_id_data": PCI + 1})
    assert not decode_candidate(
        grid, wrong, rnti=SI_RNTI, aggregation_level=4, cce_index=0, payload_size_bits=DCI_BITS
    ).crc_ok


def test_the_wrong_candidate_position_fails_the_crc() -> None:
    grid = transmit(CORESET0, 4, 8, a_payload())
    assert not decode_candidate(
        grid, CORESET0, rnti=SI_RNTI, aggregation_level=4, cce_index=4, payload_size_bits=DCI_BITS
    ).crc_ok


# ---- Noise ----


@pytest.mark.parametrize(
    ("aggregation_level", "snr_db"),
    [(1, 20), (1, 6), (2, 10), (2, 4), (4, 10), (4, 2), (8, 5), (8, 0)],
)
def test_decoding_survives_noise(aggregation_level: int, snr_db: float) -> None:
    """Doubling the aggregation level halves the code rate, worth roughly 3 dB.

    Measured first failures, with a least-squares channel estimate: about 2 dB
    at level 1, 0 dB at 2, -2 dB at 4 and -4 dB at 8. The points asserted here
    keep margin on those.
    """
    payload = a_payload(seed=aggregation_level)
    grid = transmit(CORESET0, aggregation_level, 0, payload)
    noisy, noise_var = add_noise(grid, snr_db, seed=aggregation_level * 10 + int(snr_db))
    result = decode_candidate(
        noisy,
        CORESET0,
        rnti=SI_RNTI,
        aggregation_level=aggregation_level,
        cce_index=0,
        payload_size_bits=DCI_BITS,
        noise_var=noise_var,
    )
    assert result.crc_ok, f"aggregation level {aggregation_level} failed at {snr_db} dB"
    assert result.payload_string == payload


def test_a_phase_rotation_is_removed_by_the_channel_estimate() -> None:
    payload = a_payload()
    grid = transmit(CORESET0, 4, 0, payload)
    rotated = grid * np.exp(1j * 1.3) * 0.2
    result = decode_candidate(
        rotated, CORESET0, rnti=SI_RNTI, aggregation_level=4, cce_index=0, payload_size_bits=DCI_BITS
    )
    assert result.crc_ok
    assert result.payload_string == payload


# ---- The SIB1 path end to end ----


def test_a_dci_and_the_pdsch_it_schedules_both_decode_from_one_slot() -> None:
    """What the whole exercise is for: control and data out of the same grid.

    The PDCCH occupies the first two symbols and the PDSCH the rest, both under
    SI-RNTI, exactly as a SIB1 occasion looks. The receiver finds the DCI by
    blind search and then reads the transport block it points at.
    """
    from conftest import render_pdsch
    from geniq_backend.pdsch import PdschConfig
    from geniq_backend.receiver.dlsch import decode_pdsch

    payload = a_payload(seed=7)
    sib1 = bytes(np.random.default_rng(5).integers(0, 256, 120, dtype=np.uint8))

    pdsch = PdschConfig(
        rnti=SI_RNTI,
        n_id=PCI,
        bwp_start_rb=0,
        bwp_size_rb=N_RB,
        rb_start=0,
        rb_size=24,
        start_symbol_index=2,
        nof_symbols=12,
        modulation="QPSK",
        tbs_bytes=len(sib1),
        target_code_rate=0.3,
        dmrs_symbol_mask="00100000000000",
    )

    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=N_RB * 12)
    transmit(CORESET0, 4, 4, payload, grid=grid)
    received = render_pdsch(pdsch, sib1, n_rb=N_RB, mu=MU, grid=grid)[0]

    hits = blind_search(received, CORESET0, payload_size_bits=DCI_BITS)
    assert [(h.aggregation_level, h.cce_index) for h in hits] == [(4, 4)]
    assert hits[0].payload_string == payload

    result = decode_pdsch(received, pdsch, sfn=0, slot_index=0, numerology=MU)
    assert result.crc_ok
    assert result.transport_block == sib1


# ---- Interface ----


def test_a_candidate_too_large_for_the_coreset_is_refused() -> None:
    small = CoresetConfig(**{**CORESET0.__dict__, "bwp_size_rb": 24})
    with pytest.raises(ValueError, match="too small"):
        decode_candidate(
            np.zeros((14, N_RB * 12), dtype=np.complex64),
            small,
            rnti=SI_RNTI,
            aggregation_level=16,
            cce_index=0,
            payload_size_bits=DCI_BITS,
        )


def test_an_unknown_mapping_is_refused() -> None:
    coreset = CoresetConfig(**{**CORESET0.__dict__, "cce_to_reg_mapping": "spiral"})
    with pytest.raises(ValueError, match="Unknown CCE-to-REG mapping"):
        candidate_prbs(coreset, 4, 0)


def test_the_general_interleaved_mapping_is_supported() -> None:
    """The generator emits it, so the receiver has to read it.

    `fapi.ts` marks a full-bandwidth CORESET as `interleaved`, not
    `coreset0` — every authored PDCCH is one. A receiver that refused it
    could not decode a single DCI the editor actually generates.
    """
    coreset = CoresetConfig(
        bwp_start_rb=0, bwp_size_rb=48, start_symbol_index=0, duration=2,
        cce_to_reg_mapping="interleaved", shift_index=1, reg_bundle_size=6, interleaver_size=2,
        frequency_resources=tuple([1] * 8),
    )
    prbs = candidate_prbs(coreset, aggregation_level=4, cce_index=0)
    # Four CCEs are 24 REGs; over a two-symbol CORESET that is 12 resource blocks.
    assert len(prbs) == 12
    assert len(set(prbs)) == len(prbs), "the interleaver must not repeat a resource block"
    assert all(0 <= prb < 48 for prb in prbs)


def test_a_coreset_past_the_end_of_the_slot_is_refused() -> None:
    coreset = CoresetConfig(**{**CORESET0.__dict__, "start_symbol_index": 13, "duration": 2})
    with pytest.raises(ValueError, match="past the end of the slot"):
        decode_candidate(
            np.zeros((14, N_RB * 12), dtype=np.complex64),
            coreset,
            rnti=SI_RNTI,
            aggregation_level=4,
            cce_index=0,
            payload_size_bits=DCI_BITS,
        )


def test_the_decoder_rejects_a_candidate_that_is_not_a_whole_number_of_cces() -> None:
    """Validate at the boundary: a bad argument is an exception, not a decode."""
    with pytest.raises(ValueError, match="whole number of CCEs"):
        ocudu_py.DciDecoder().decode(
            llrs=np.zeros(107), rnti=SI_RNTI, n_id=0, n_rnti=0, payload_size_bits=40
        )


def test_the_decoder_rejects_a_dci_that_cannot_fit() -> None:
    with pytest.raises(ValueError, match="does not fit"):
        ocudu_py.DciDecoder().decode(
            llrs=np.zeros(108), rnti=SI_RNTI, n_id=0, n_rnti=0, payload_size_bits=100
        )


def test_the_decoder_rejects_an_empty_dci() -> None:
    with pytest.raises(ValueError, match="payload size"):
        ocudu_py.DciDecoder().decode(
            llrs=np.zeros(432), rnti=SI_RNTI, n_id=0, n_rnti=0, payload_size_bits=0
        )
