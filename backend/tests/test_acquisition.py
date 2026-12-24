"""Blind cell acquisition, driven with real generated signals.

Nothing here is synthetic: every record comes out of the same
``GridGenerator`` -> ``generate_iq`` path that writes the IQ artifact, and the
receiver is handed only the samples, the sample rate, the carrier bandwidth and
the numerology. The PCI, the SSB's position in the record and the applied timing
offset are all withheld — recovering them is what is being tested.

The "truth" a detection is compared against is derived, never written down: the
SSB's slot comes from the sidecar's slot offsets and its first symbol from the
projection's ``StartSymbolIndex``, with symbol lengths taken from ocudu's own
modulator so the long cyclic prefix of the first symbol in a half-subframe is
accounted for rather than approximated.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pytest

from geniq_backend import load_document
from geniq_backend.channel import apply_impairments, apply_tdl_fading
from geniq_backend.generate import GridGenerator, generate_iq
from geniq_backend.generate.iq import IqWaveform
from geniq_backend.receiver import (
    DETECTION_THRESHOLD,
    AcquisitionError,
    acquire,
    detect_pss,
    estimate_fractional_cfo,
    pss_reference,
    search_integer_cfo,
    sss_references,
)


import ocudu_py

FIXTURES = Path(__file__).parent / "fixtures"

#: 10 MHz, 15 kHz SCS, SSB enabled. A twentieth of the samples of the 100 MHz
#: test model and the same code paths, so it carries most of the suite.
SMALL = "fdd-qpsk-ssb-si.json"

#: 100 MHz, 30 kHz SCS. Needed for the offsets-larger-than-a-subcarrier case:
#: at 30 kHz spacing a 40 kHz offset is unambiguously more than one subcarrier.
WIDE = "full-band-64qam-ssb-si.json"


@dataclass
class Recording:
    """A generated waveform plus where its SS/PBCH blocks really start."""

    waveform: IqWaveform
    #: First sample of each SSB's first symbol, cyclic prefix included.
    ssb_starts: np.ndarray
    pci: int

    @property
    def samples(self) -> np.ndarray:
        return self.waveform.samples

    def timing_error(self, sample_index: int | None) -> int:
        """Distance to the nearest true SSB. Any of them is a correct answer."""
        if sample_index is None:
            return -1
        return int(np.min(np.abs(self.ssb_starts - sample_index)))

    def receiver_args(self) -> tuple:
        wf = self.waveform
        return (wf.sample_rate_hz, wf.n_rb, wf.mu)


def _record(fixture: str, *, pci: int | None = None, n_slots: int | None = None) -> Recording:
    raw = json.loads((FIXTURES / fixture).read_text())
    if pci is not None:
        # Both places the identity lives: the cell config the generator reads,
        # and every SSB PDU, which is what actually picks the sequences.
        raw["fapi"]["cellConfig"]["physCellId"] = pci
        for slot in raw["fapi"]["slots"]:
            for pdu in slot["dlTti"]["pdus"]:
                if pdu["pduType"] == "SSB":
                    pdu["PhysCellId"] = pci

    doc = load_document(raw)
    gen = GridGenerator(doc)
    chosen = doc.slots if n_slots is None else doc.slots[:n_slots]
    grids = [gen.generate_slot(slot) for slot in chosen]
    wf = generate_iq(doc, generator=gen, slots=grids)

    modulator = ocudu_py.OfdmModulator(
        numerology=wf.mu, bw_rb=wf.n_rb, dft_size=wf.dft_size, cyclic_prefix=wf.cyclic_prefix
    )
    starts: list[int] = []
    for entry, source in zip(wf.slot_offsets, chosen):
        first_symbols = {int(p["StartSymbolIndex"]) for p in source["dlTti"]["pdus"] if p["pduType"] == "SSB"}
        cursor = 0
        for symbol in range(14):
            if symbol in first_symbols:
                starts.append(entry["sampleOffset"] + cursor)
            # Symbol lengths are indexed within the subframe, not the frame.
            cursor += int(modulator.symbol_size(entry["slotInSubframe"] * 14 + symbol))
    assert starts, f"{fixture} carries no SSB; it cannot exercise acquisition"
    return Recording(waveform=wf, ssb_starts=np.array(starts), pci=doc.pci)


@pytest.fixture(scope="module")
def small() -> Recording:
    return _record(SMALL)


@pytest.fixture(scope="module")
def wide() -> Recording:
    """Eight slots is enough: the whole SSB burst lives in the first four."""
    return _record(WIDE, n_slots=8)


# ---- References ----


def test_the_three_pss_references_are_one_symbol_of_orthogonal_sequence(small: Recording) -> None:
    """Three sequences, TS 38.211 §7.4.2.2, selected by ``PCI mod 3``.

    They have to be close to orthogonal or the correlator cannot tell which cell
    it is looking at, and they have to be exactly one OFDM symbol long or the
    peak does not land on the symbol boundary.
    """
    wf = small.waveform
    refs = [pss_reference(i, *small.receiver_args()) for i in range(3)]
    expected = int(
        ocudu_py.OfdmModulator(
            numerology=wf.mu, bw_rb=wf.n_rb, dft_size=wf.dft_size, cyclic_prefix=wf.cyclic_prefix
        ).symbol_size(1)
    )
    assert {len(r) for r in refs} == {expected}

    energy = np.array([np.vdot(r, r).real for r in refs])
    for i in range(3):
        for j in range(i + 1, 3):
            cross = abs(np.vdot(refs[i], refs[j])) ** 2 / (energy[i] * energy[j])
            assert cross < 0.05, f"PSS {i} and {j} are not distinguishable enough ({cross:.3f})"


def test_pss_references_are_cached_not_rerendered(small: Recording) -> None:
    assert pss_reference(1, *small.receiver_args()) is pss_reference(1, *small.receiver_args())


def test_the_sss_bank_is_336_distinct_sequences(small: Recording) -> None:
    """One per ``N_ID_1``; ``PCI = 3*N_ID_1 + N_ID_2``, TS 38.211 §7.4.2.1."""
    bank = sss_references(0, small.waveform.mu)
    assert bank.shape == (336, 127)
    # BPSK, so every entry has the same magnitude; two identical rows would make
    # a pair of cell identities indistinguishable.
    assert len({row.tobytes() for row in np.sign(bank.real).astype(np.int8)}) == 336


def test_an_impossible_sample_rate_is_refused(small: Recording) -> None:
    """A rate that is not a whole number of subcarriers gives no DFT size."""
    with pytest.raises(AcquisitionError, match="whole number"):
        acquire(small.samples, 1_234_567.0, small.waveform.n_rb, small.waveform.mu)


# ---- The clean channel ----


def test_a_clean_record_gives_the_right_cell_and_the_right_sample(small: Recording) -> None:
    result = acquire(small.samples, *small.receiver_args())
    assert result.found, result.reason
    assert result.pci == small.pci
    assert result.pci == 3 * result.n_id_1 + result.n_id_2
    assert small.timing_error(result.sample_index) <= 2
    assert abs(result.cfo_hz) < 200.0


def test_the_wide_carrier_acquires_too(wide: Recording) -> None:
    """The same receiver at 30 kHz spacing over 100 MHz, with a different PCI."""
    result = acquire(wide.samples, *wide.receiver_args())
    assert result.found, result.reason
    assert result.pci == wide.pci
    assert wide.timing_error(result.sample_index) <= 2


@pytest.mark.parametrize("pci", [0, 17])
def test_different_cell_identities_are_told_apart(pci: int) -> None:
    """0 and 17 differ in ``PCI mod 3``, so both halves of the search move."""
    record = _record(SMALL, pci=pci)
    result = acquire(record.samples, *record.receiver_args())
    assert result.found, result.reason
    assert result.pci == pci
    assert result.n_id_2 == pci % 3
    assert result.n_id_1 == pci // 3


def test_leading_samples_do_not_move_the_answer(small: Recording) -> None:
    """The receiver is never told where the record starts relative to the frame."""
    rng = np.random.default_rng(20250808)
    offset = int(rng.integers(1, 40_000))
    shifted = np.concatenate([np.zeros(offset, dtype=np.complex64), small.samples])

    result = acquire(shifted, *small.receiver_args())
    assert result.found, result.reason
    assert result.pci == small.pci
    assert int(np.min(np.abs(small.ssb_starts + offset - result.sample_index))) <= 2


def test_the_metric_does_not_move_with_the_input_gain(small: Recording) -> None:
    """That is the point of normalising by the received window's energy.

    A record captured 40 dB hotter must produce the same detection and very
    nearly the same metric, or the threshold means a different thing on every
    capture.
    """
    base = acquire(small.samples, *small.receiver_args())
    loud = acquire(small.samples * 100.0, *small.receiver_args())
    assert (loud.found, loud.pci, loud.sample_index) == (base.found, base.pci, base.sample_index)
    assert loud.correlation_metric == pytest.approx(base.correlation_metric, rel=1e-3)


# ---- Frequency offset ----


def test_the_cyclic_prefix_gives_the_fractional_offset(small: Recording) -> None:
    """A third of a subcarrier, recovered from the CP alone.

    The CP is a copy of the symbol tail, so the phase of their correlation is
    ``-2*pi*f/SCS`` whatever the payload. It is handed the true SSB position so
    that this tests the estimator and not the search that precedes it.
    """
    scs_hz = 15e3 * (2**small.waveform.mu)
    applied = 0.3 * scs_hz
    impaired = apply_impairments(small.samples, small.waveform.sample_rate_hz, cfo_hz=applied)
    estimate = estimate_fractional_cfo(
        impaired, int(small.ssb_starts[0]), *small.receiver_args()
    )
    assert estimate == pytest.approx(applied, abs=0.02 * scs_hz)


def test_an_offset_of_one_and_a_third_subcarriers_is_resolved(wide: Recording) -> None:
    """40 kHz against a 30 kHz subcarrier spacing.

    Past half a subcarrier the offset aliases: the CP estimator can only see the
    10 kHz remainder, and the missing 30 kHz has to come out of the integer
    search. Both halves are checked, because a receiver that reported the right
    total by accident would be no use to the stage after it.
    """
    scs_hz = 15e3 * (2**wide.waveform.mu)
    applied = 40e3
    impaired = apply_impairments(wide.samples, wide.waveform.sample_rate_hz, cfo_hz=applied)

    result = acquire(impaired, *wide.receiver_args())
    assert result.found, result.reason
    assert result.pci == wide.pci
    assert result.integer_cfo_subcarriers == 1
    assert result.fractional_cfo_hz == pytest.approx(applied - scs_hz, abs=0.05 * scs_hz)
    assert result.cfo_hz == pytest.approx(applied, abs=500.0)
    assert wide.timing_error(result.sample_index) <= 2


@pytest.mark.parametrize("subcarriers", [-10, -1, 3, 10])
def test_the_integer_search_spans_its_whole_range(wide: Recording, subcarriers: int) -> None:
    scs_hz = 15e3 * (2**wide.waveform.mu)
    applied = subcarriers * scs_hz
    impaired = apply_impairments(wide.samples, wide.waveform.sample_rate_hz, cfo_hz=applied)

    result = acquire(impaired, *wide.receiver_args())
    assert result.found, result.reason
    assert result.pci == wide.pci
    assert result.integer_cfo_subcarriers == subcarriers
    assert result.cfo_hz == pytest.approx(applied, abs=200.0)


def test_search_integer_cfo_reads_a_shift_at_a_known_position(wide: Recording) -> None:
    """The stage on its own, given true timing and no fractional part."""
    scs_hz = 15e3 * (2**wide.waveform.mu)
    impaired = apply_impairments(wide.samples, wide.waveform.sample_rate_hz, cfo_hz=-2 * scs_hz)
    shift, metric = search_integer_cfo(
        impaired, int(wide.ssb_starts[0]), wide.pci % 3, *wide.receiver_args()
    )
    assert shift == -2
    assert metric > 10.0


# ---- Noise ----


# Measured on these two fixtures with the threshold at its default. The 100 MHz
# signal still acquires at -15 dB; the 10 MHz one gives out between -6 and
# -12 dB, because decimating a 52 RB carrier down to the synchronisation band
# leaves proportionally more of the carrier's own traffic inside the correlator.
@pytest.mark.parametrize("snr_db", [10, 0, -6])
def test_awgn_down_to_minus_six_decibels(small: Recording, snr_db: float) -> None:
    impaired = apply_impairments(small.samples, small.waveform.sample_rate_hz, snr_db=snr_db, seed=11)
    result = acquire(impaired, *small.receiver_args())
    assert result.found, f"{result.reason} (metric {result.correlation_metric:.1f})"
    assert result.pci == small.pci
    assert small.timing_error(result.sample_index) <= 4


@pytest.mark.parametrize("snr_db", [-12, -15])
def test_the_wide_carrier_survives_much_deeper_noise(wide: Recording, snr_db: float) -> None:
    impaired = apply_impairments(wide.samples, wide.waveform.sample_rate_hz, snr_db=snr_db, seed=3)
    result = acquire(impaired, *wide.receiver_args())
    assert result.found, f"{result.reason} (metric {result.correlation_metric:.1f})"
    assert result.pci == wide.pci
    assert wide.timing_error(result.sample_index) <= 4


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_noise_alone_is_not_reported_as_a_cell(small: Recording, seed: int) -> None:
    """Graceful failure, not a confident wrong answer.

    A blind receiver run on a band with nothing in it must say so. The
    normalised metric on noise is the peak-to-average of an exponential over the
    search surface, about ``ln(M) ~ 14``; the threshold sits at 25.
    """
    rng = np.random.default_rng(seed)
    noise = (rng.standard_normal(len(small.samples)) + 1j * rng.standard_normal(len(small.samples)))
    result = acquire(noise.astype(np.complex64), *small.receiver_args())
    assert not result.found
    assert result.pci is None and result.sample_index is None
    assert result.correlation_metric < DETECTION_THRESHOLD
    assert "threshold" in result.reason


def test_a_record_shorter_than_a_symbol_is_not_a_cell(small: Recording) -> None:
    result = acquire(small.samples[:100], *small.receiver_args())
    assert not result.found
    assert "shorter" in result.reason


# ---- Everything at once ----


def test_offset_frequency_error_and_noise_together(wide: Recording) -> None:
    """The combination a real capture presents, not one impairment at a time."""
    fs = wide.waveform.sample_rate_hz
    impaired = apply_impairments(
        wide.samples, fs, timing_offset_samples=1234.5, cfo_hz=40e3, snr_db=5.0, seed=2
    )
    result = acquire(impaired, *wide.receiver_args())
    assert result.found, result.reason
    assert result.pci == wide.pci
    # The impairment delays by a whole 1234 samples plus half a sample of
    # interpolation, so the SSB moved with it.
    assert int(np.min(np.abs(wide.ssb_starts + 1234 - result.sample_index))) <= 2
    assert result.cfo_hz == pytest.approx(40e3, abs=1000.0)


# ---- Multipath ----


# Measured behaviour, reported rather than tuned around: acquisition succeeds on
# every TDL profile carried by the channel package, at Doppler rates from 5 Hz to
# 400 Hz, at 10 dB SNR. What degrades with delay spread is *timing*, not
# identification — the correlator locks onto the channel's energy centroid rather
# than its first path, so the reported index drifts later by roughly the delay
# spread. At TDLC300 that is about 5 samples at 15.36 MHz; at a 1 us spread it
# reaches ~76 samples at 122.88 MHz. Both stay well inside the cyclic prefix, and
# the SSS still resolves because the residual timing error shows up as a phase
# ramp that the PSS-derived channel estimate removes.
@pytest.mark.parametrize(
    "profile,delay_spread_ns,doppler_hz",
    [
        ("TDLA30", None, 5.0),
        ("TDLC300", None, 100.0),
        ("TDLB100", None, 400.0),
        ("TDL-C", 1000.0, 300.0),
    ],
)
def test_acquisition_survives_tdl_fading(
    small: Recording, profile: str, delay_spread_ns: float | None, doppler_hz: float
) -> None:
    fs = small.waveform.sample_rate_hz
    faded = apply_tdl_fading(
        small.samples, fs, profile, delay_spread_ns=delay_spread_ns, max_doppler_hz=doppler_hz, seed=5
    )
    impaired = apply_impairments(faded, fs, snr_db=10.0, seed=9)

    result = acquire(impaired, *small.receiver_args())
    assert result.found, f"{profile}: {result.reason}"
    assert result.pci == small.pci
    cp_len = small.waveform.dft_size * 144 // 2048 // (2**small.waveform.mu)
    assert small.timing_error(result.sample_index) < cp_len, "timing slipped out of the cyclic prefix"


# ---- The ranked candidate list ----


def test_detect_pss_ranks_its_hypotheses(small: Recording) -> None:
    """A detector that only returned its winner could not be second-guessed."""
    candidates = detect_pss(small.samples, *small.receiver_args())
    assert len(candidates) > 1
    metrics = [c.metric for c in candidates]
    assert metrics == sorted(metrics, reverse=True)

    best = candidates[0]
    assert best.n_id_2 == small.pci % 3
    assert best.subcarrier_shift == 0
    assert small.timing_error(best.sample_index) <= 2
    # The runner-up is a wrong hypothesis and must be visibly worse, or the
    # threshold is separating nothing.
    assert best.metric > 3 * candidates[1].metric
