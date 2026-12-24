"""Tests for the channel impairment and fading model.

Most assertions here are exact to floating point. The ones that are statistical
are marked as such in their docstring, with the tolerance derived from the
sample count rather than tuned until green — a tolerance that was widened to
make a test pass would hide exactly the convention errors these tests exist to
catch.
"""

from __future__ import annotations

import numpy as np
import pytest

from geniq_backend.channel import fading, impairments
from geniq_backend.channel.fading import TDL_PROFILES, TdlChannel, get_profile
from geniq_backend.channel.impairments import (
    apply_awgn,
    apply_cfo,
    apply_gain,
    apply_impairments,
    apply_timing_offset,
    fractional_delay_taps,
    mean_power,
)

# 1024 samples at 1.024 MHz puts an FFT bin at exactly 1 kHz, so a tone and a CFO
# can both be placed on bin centres and the peak is unambiguous.
FS = 1_024_000.0
NFFT = 1024
BIN_HZ = FS / NFFT


def tone(freq_hz: float, num_samples: int = NFFT, fs: float = FS) -> np.ndarray:
    n = np.arange(num_samples, dtype=np.float64)
    return np.exp(2j * np.pi * freq_hz * n / fs).astype(np.complex64)


def peak_bin(x: np.ndarray) -> int:
    return int(np.argmax(np.abs(np.fft.fft(np.asarray(x, dtype=np.complex128)))))


def band_limited_pulse(num_samples: int = 4096, seed: int = 7, cutoff: float = 0.25) -> np.ndarray:
    """Noise band-limited to ``cutoff * fs`` and tapered to zero at both ends.

    The taper matters: the fractional-delay FIR sees genuine zeros outside the
    record, so linear convolution is exact there and the edges do not contaminate
    a spectrum or group-delay measurement.
    """
    rng = np.random.default_rng(seed)
    spec = np.fft.fft(rng.standard_normal(num_samples) + 1j * rng.standard_normal(num_samples))
    keep = int(num_samples * cutoff)
    spec[keep : num_samples - keep] = 0.0
    x = np.fft.ifft(spec) * np.hanning(num_samples)
    return (x / np.sqrt(np.mean(np.abs(x) ** 2))).astype(np.complex128)


# --------------------------------------------------------------------------- #
# Carrier frequency offset
# --------------------------------------------------------------------------- #


def test_cfo_shifts_tone_by_exactly_the_offset():
    """Exact: the tone lands on the bin the arithmetic predicts."""
    x = tone(50 * BIN_HZ)
    assert peak_bin(x) == 50
    y = apply_cfo(x, FS, 120 * BIN_HZ)
    assert peak_bin(y) == 170


def test_cfo_larger_than_one_subcarrier_spacing_is_not_wrapped():
    """A 100 kHz offset with 30 kHz SCS must move 100 kHz, not 100 mod 30."""
    scs_hz = 30_000.0
    cfo_hz = 100 * BIN_HZ  # 100 kHz, i.e. 3.33 subcarriers
    assert cfo_hz > scs_hz
    y = apply_cfo(tone(10 * BIN_HZ), FS, cfo_hz)
    assert peak_bin(y) == 110  # would be 10 + 10/3 -> bin 13 if reduced mod SCS


def test_cfo_negative_offset_shifts_down():
    y = apply_cfo(tone(200 * BIN_HZ), FS, -75 * BIN_HZ)
    assert peak_bin(y) == 125


def test_cfo_is_invertible():
    """Exact to double precision: +f then -f is the identity."""
    x = band_limited_pulse()
    back = apply_cfo(apply_cfo(x, FS, 12_345.678), FS, -12_345.678)
    assert np.allclose(back, x, rtol=0, atol=1e-12)


def test_cfo_invertible_over_a_long_record():
    """The phase ramp is reduced modulo one turn; a long record must not drift."""
    x = band_limited_pulse(num_samples=200_000, seed=3)
    back = apply_cfo(apply_cfo(x, 30.72e6, 5_000.0), 30.72e6, -5_000.0)
    assert np.allclose(back, x, rtol=0, atol=1e-11)


def test_cfo_preserves_power():
    x = band_limited_pulse()
    assert mean_power(apply_cfo(x, FS, 4_321.0)) == pytest.approx(mean_power(x), rel=1e-12)


def test_cfo_zero_is_identity():
    x = band_limited_pulse()
    assert np.array_equal(apply_cfo(x, FS, 0.0), x)


# --------------------------------------------------------------------------- #
# Timing offset
# --------------------------------------------------------------------------- #


def test_integer_offset_is_an_exact_shift():
    """Exact: an integer delay must not touch the interpolator at all."""
    x = band_limited_pulse(num_samples=512)
    y = apply_timing_offset(x, 7)
    assert np.array_equal(y[:7], np.zeros(7, dtype=np.complex128))
    assert np.array_equal(y[7:], x[:-7])


def test_negative_integer_offset_advances():
    x = band_limited_pulse(num_samples=512)
    y = apply_timing_offset(x, -5)
    assert np.array_equal(y[:-5], x[5:])
    assert np.array_equal(y[-5:], np.zeros(5, dtype=np.complex128))


def test_offset_beyond_the_record_empties_it():
    x = band_limited_pulse(num_samples=64)
    assert not np.any(apply_timing_offset(x, 200))
    assert not np.any(apply_timing_offset(x, -200))


def test_fractional_delay_taps_have_unit_dc_gain():
    for mu in (0.0, 0.25, 0.5, 0.9):
        assert fractional_delay_taps(mu).sum() == pytest.approx(1.0, abs=1e-15)


def test_fractional_delay_taps_reject_even_length():
    with pytest.raises(ValueError, match="odd"):
        fractional_delay_taps(0.5, num_taps=32)


def test_fractional_delay_preserves_spectrum_magnitude():
    """A pure delay is all-pass. Tolerance is the FIR's own passband ripple.

    Measured in band only: out of band both spectra are at the noise floor of the
    ifft and their ratio is meaningless.
    """
    x = band_limited_pulse(num_samples=4096, cutoff=0.25)
    y = apply_timing_offset(x, 3.5)
    xf, yf = np.abs(np.fft.fft(x)), np.abs(np.fft.fft(y))
    in_band = xf > 0.05 * xf.max()
    ratio = yf[in_band] / xf[in_band]
    assert np.allclose(ratio, 1.0, atol=2e-3)


def test_fractional_delay_has_the_expected_group_delay():
    """Phase slope across the band recovers the requested 3.5 samples."""
    n = 4096
    delay = 3.5
    x = band_limited_pulse(num_samples=n, cutoff=0.25)
    y = apply_timing_offset(x, delay)
    xf, yf = np.fft.fft(x), np.fft.fft(y)

    bins = np.arange(1, int(n * 0.2))  # contiguous and well inside the band, so unwrap is safe
    phase = np.unwrap(np.angle(yf[bins] / xf[bins]))
    slope = np.polyfit(2.0 * np.pi * bins / n, phase, 1)[0]
    assert -slope == pytest.approx(delay, abs=1e-3)


def test_fractional_delay_composes_to_the_integer_case():
    """Two halves of a sample equal one whole sample, to interpolator accuracy."""
    x = band_limited_pulse(num_samples=2048, cutoff=0.2)
    twice_half = apply_timing_offset(apply_timing_offset(x, 0.5), 0.5)
    interior = slice(64, -64)
    assert np.allclose(twice_half[interior], apply_timing_offset(x, 1.0)[interior], atol=2e-3)


def test_fractional_delay_roughly_preserves_power():
    x = band_limited_pulse(num_samples=4096, cutoff=0.25)
    assert mean_power(apply_timing_offset(x, 2.25)) == pytest.approx(mean_power(x), rel=5e-3)


# --------------------------------------------------------------------------- #
# AWGN
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("snr_db", [-5.0, 0.0, 3.0, 10.0, 20.0, 30.0])
def test_awgn_delivers_the_requested_snr(snr_db):
    """Statistical. Measures the noise back out and compares with the request.

    The estimator is a chi-squared mean over ``2N`` real Gaussian components, so
    its relative standard deviation is ``1/sqrt(N)``. With N = 1e6 that is 0.1%,
    i.e. 0.004 dB; the 0.05 dB bound below is more than ten sigma and still an
    order of magnitude tighter than the 3.01 dB error a per-component variance
    of ``N`` instead of ``N/2`` would produce.
    """
    n = 1_000_000
    rng = np.random.default_rng(11)
    x = (rng.standard_normal(n) + 1j * rng.standard_normal(n)).astype(np.complex128) / np.sqrt(2.0)
    y = apply_awgn(x, snr_db, seed=99)
    measured = 10.0 * np.log10(mean_power(x) / mean_power(y - x))
    assert measured == pytest.approx(snr_db, abs=0.05)


def test_awgn_splits_power_evenly_between_i_and_q():
    """Statistical. Catches a noise that is real-only or unevenly split."""
    n = 500_000
    x = np.ones(n, dtype=np.complex128)
    noise = apply_awgn(x, 0.0, seed=5) - x
    i_power, q_power = float(np.mean(noise.real**2)), float(np.mean(noise.imag**2))
    # Each half is 0.5 of the total; 1/sqrt(n) relative error is 0.14%.
    assert i_power == pytest.approx(0.5, rel=0.01)
    assert q_power == pytest.approx(0.5, rel=0.01)
    assert float(np.mean(noise.real * noise.imag)) == pytest.approx(0.0, abs=0.01)


def test_awgn_snr_is_referred_to_the_signals_own_power():
    """Scaling the signal must not change the delivered SNR."""
    n = 200_000
    rng = np.random.default_rng(2)
    x = (rng.standard_normal(n) + 1j * rng.standard_normal(n)).astype(np.complex128)
    quiet = apply_awgn(x * 1e-3, 12.0, seed=4) - x * 1e-3
    loud = apply_awgn(x * 1e3, 12.0, seed=4) - x * 1e3
    assert mean_power(loud) / mean_power(quiet) == pytest.approx(1e12, rel=1e-9)


def test_awgn_rejects_a_silent_signal():
    with pytest.raises(ValueError, match="zero power"):
        apply_awgn(np.zeros(16, dtype=np.complex64), 10.0, seed=1)


# --------------------------------------------------------------------------- #
# Gain
# --------------------------------------------------------------------------- #


def test_gain_scales_power_by_the_requested_decibels():
    x = band_limited_pulse(num_samples=1024)
    assert mean_power(apply_gain(x, 6.0)) / mean_power(x) == pytest.approx(10 ** 0.6, rel=1e-12)


def test_gain_phase_rotates_without_changing_power():
    x = band_limited_pulse(num_samples=1024)
    y = apply_gain(x, 0.0, phase_deg=90.0)
    assert np.allclose(y, 1j * x, atol=1e-12)


# --------------------------------------------------------------------------- #
# Composition and determinism
# --------------------------------------------------------------------------- #


def test_apply_impairments_composes_all_stages():
    x = band_limited_pulse(num_samples=8192, cutoff=0.2).astype(np.complex64)
    y = apply_impairments(x, FS, cfo_hz=3_000.0, timing_offset_samples=2.5, snr_db=25.0, gain_db=3.0, seed=1)
    assert y.dtype == np.complex64
    assert y.shape == x.shape
    # Undoing gain, CFO and delay must recover the input to roughly the noise floor.
    undone = apply_timing_offset(apply_gain(apply_cfo(y, FS, -3_000.0), -3.0), -2.5)
    interior = slice(128, -128)
    residual = mean_power(undone[interior] - x[interior]) / mean_power(x[interior])
    assert 10.0 * np.log10(residual) < -20.0


def test_apply_impairments_without_snr_is_noiseless():
    x = band_limited_pulse(num_samples=1024)
    a = apply_impairments(x, FS, cfo_hz=1_000.0, snr_db=None)
    b = apply_impairments(x, FS, cfo_hz=1_000.0, snr_db=None, seed=12345)
    assert np.array_equal(a, b)


def test_same_seed_is_bit_identical():
    """Exact: bitwise equality, not approximate."""
    x = band_limited_pulse(num_samples=4096)
    a = apply_impairments(x, FS, cfo_hz=900.0, timing_offset_samples=1.75, snr_db=10.0, seed=2024)
    b = apply_impairments(x, FS, cfo_hz=900.0, timing_offset_samples=1.75, snr_db=10.0, seed=2024)
    assert np.array_equal(a, b)


def test_different_seeds_differ():
    x = band_limited_pulse(num_samples=4096)
    a = apply_impairments(x, FS, snr_db=10.0, seed=1)
    b = apply_impairments(x, FS, snr_db=10.0, seed=2)
    assert not np.array_equal(a, b)


def test_output_dtype_follows_the_input():
    x = band_limited_pulse(num_samples=256)
    assert apply_impairments(x.astype(np.complex64), FS, snr_db=10.0, seed=1).dtype == np.complex64
    assert apply_impairments(x, FS, snr_db=10.0, seed=1).dtype == np.complex128


def test_rejects_real_and_multidimensional_input():
    with pytest.raises(ValueError, match="complex"):
        apply_cfo(np.zeros(8), FS, 1.0)
    with pytest.raises(ValueError, match="1-D"):
        apply_cfo(np.zeros((2, 8), dtype=np.complex64), FS, 1.0)


# --------------------------------------------------------------------------- #
# TDL profile tables
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("name", ["TDL-A", "TDL-B", "TDL-C"])
def test_normalised_profiles_have_unit_rms_delay_spread(name):
    """The transcription check for the TS 38.901 tables.

    A normalised profile is *defined* by having an RMS delay spread of 1, so this
    is the one property that catches a mistyped digit. The 1e-3 bound absorbs the
    tables' own quoting resolution (delays to 4 decimals, powers to 0.1 dB) and
    nothing more: the observed residuals are 6e-5, 1e-5 and 4e-6.
    """
    assert TDL_PROFILES[name].rms_delay_spread() == pytest.approx(1.0, abs=1e-3)


@pytest.mark.parametrize(("name", "expected_ns"), [("TDLA30", 30.0), ("TDLB100", 100.0), ("TDLC300", 300.0)])
def test_fixed_profiles_match_their_nominal_delay_spread(name, expected_ns):
    """The ported ocudu tables must reproduce the delay spread in their name.

    0.5% absorbs the 5 ns delay quantisation of the TS 38.101-4 tables; the
    observed values are 30.00, 100.37 and 300.30 ns.
    """
    assert TDL_PROFILES[name].rms_delay_spread() == pytest.approx(expected_ns, rel=0.005)


@pytest.mark.parametrize("name", sorted(TDL_PROFILES))
def test_tap_powers_sum_to_unity(name):
    """Exact: without this an snr_db applied after the channel is a lie."""
    assert TDL_PROFILES[name].linear_powers().sum() == pytest.approx(1.0, abs=1e-15)


@pytest.mark.parametrize("name", sorted(TDL_PROFILES))
def test_every_profile_records_its_source(name):
    assert TDL_PROFILES[name].source


def test_no_los_profiles_are_offered():
    """TDL-D and TDL-E are deliberately absent — see the module docstring."""
    assert not any(n.upper().endswith(("D", "E")) for n in TDL_PROFILES)


def test_delay_scaling_moves_taps_proportionally():
    base = TDL_PROFILES["TDL-A"]
    a, b = base.scaled(30.0), base.scaled(300.0)
    assert np.allclose(b.delays_ns(), 10.0 * a.delays_ns())
    assert a.powers_db == base.powers_db == b.powers_db
    assert a.rms_delay_spread() == pytest.approx(30.0, abs=0.05)
    assert b.rms_delay_spread() == pytest.approx(300.0, abs=0.5)


def test_scaling_a_fixed_profile_is_refused():
    with pytest.raises(ValueError, match="table in its own right"):
        TDL_PROFILES["TDLC300"].scaled(100.0)


def test_normalised_profile_refuses_delays_in_ns():
    with pytest.raises(ValueError, match="normalised profile"):
        TDL_PROFILES["TDL-B"].delays_ns()


def test_profile_lookup_is_forgiving_about_separators():
    assert get_profile("tdla") is TDL_PROFILES["TDL-A"]
    assert get_profile("TDL_C") is TDL_PROFILES["TDL-C"]
    assert get_profile("tdlc300") is TDL_PROFILES["TDLC300"]
    with pytest.raises(KeyError):
        get_profile("TDL-Z")


def test_profile_rejects_mismatched_table_lengths():
    with pytest.raises(ValueError, match="delays but"):
        fading.TdlProfile("bad", (0.0, 1.0), (0.0,), None, "test")


# --------------------------------------------------------------------------- #
# TDL channel
# --------------------------------------------------------------------------- #

CHANNEL_FS = 30.72e6


def test_normalised_profile_requires_a_delay_spread():
    with pytest.raises(ValueError, match="delay_spread_ns is required"):
        TdlChannel("TDL-A", CHANNEL_FS)


def test_fixed_profile_rejects_a_conflicting_delay_spread():
    with pytest.raises(ValueError, match="cannot be re-scaled"):
        TdlChannel("TDLB100", CHANNEL_FS, delay_spread_ns=50.0)


def test_tap_delays_land_on_the_right_sample_positions():
    """TDLC300's 2595 ns tap is 79.7 samples at 30.72 MHz — deliberately not an integer."""
    channel = TdlChannel("TDLC300", CHANNEL_FS, seed=1)
    assert channel.tap_delays_samples[0] == pytest.approx(0.0)
    assert channel.tap_delays_samples[-1] == pytest.approx(2595e-9 * CHANNEL_FS)
    assert channel.tap_delays_samples[-1] % 1.0 != 0.0


def test_tap_gains_have_unit_average_power():
    """Statistical. Each tap is a unit-power fading process by construction.

    Averaged over 60 taps' worth of independent realisations of an exponentially
    distributed instantaneous power; the sinusoid sum also self-averages over
    time, so the residual spread is well under the 5% bound.
    """
    powers = []
    for seed in range(5):
        channel = TdlChannel("TDL-C", CHANNEL_FS, delay_spread_ns=300.0, max_doppler_hz=200.0, seed=seed)
        powers.append(np.mean(np.abs(channel.tap_gains(20_000)) ** 2, axis=1))
    assert np.mean(powers) == pytest.approx(1.0, rel=0.05)


def test_zero_doppler_channel_is_time_invariant():
    """Exact: with f_d = 0 every tap gain must be constant over the record."""
    channel = TdlChannel("TDLA30", CHANNEL_FS, max_doppler_hz=0.0, seed=42)
    gains = channel.tap_gains(4096)
    assert np.allclose(gains, gains[:, :1], atol=1e-15)


def test_nonzero_doppler_channel_varies_in_time():
    """A 500 Hz Doppler over 5 ms — two-and-a-half fade cycles — must move every tap."""
    n = int(0.005 * CHANNEL_FS)
    channel = TdlChannel("TDLA30", CHANNEL_FS, max_doppler_hz=500.0, seed=42)
    gains = channel.tap_gains(n)
    excursion = np.max(np.abs(gains - gains[:, :1]), axis=1)
    assert np.all(excursion > 0.1)


def _bessel_j0(z: np.ndarray) -> np.ndarray:
    """``J_0`` by its integral form, ``(1/pi) * int_0^pi cos(z sin t) dt``.

    numpy ships ``i0`` but not ``j0``, and the channel model is not worth a scipy
    dependency for one Bessel function. The midpoint rule is used rather than
    ``np.trapezoid`` — the integrand is smooth and periodic so the two agree to
    1e-16 here, and ``trapezoid`` only exists from numpy 2.0. It reproduces the
    first two zeros, 2.40483 and 5.52008, to within 1e-4.
    """
    t = (np.arange(4000) + 0.5) * np.pi / 4000
    return np.mean(np.cos(np.outer(np.asarray(z, dtype=np.float64), np.sin(t))), axis=-1)


def test_tap_autocorrelation_follows_the_clarke_spectrum():
    """Statistical. The substantive check on the Zheng & Xiao generator.

    Clarke's model puts the tap autocorrelation at ``J_0(2*pi*f_d*tau)``, and
    reproducing it is the entire reason the sinusoid angles are randomised the
    way :class:`TdlChannel` randomises them — a naive equal-angle Jakes sum gets
    the envelope distribution right and this wrong. The lags below are placed at
    ``z = 0, 1, 2.405, 3, 3.83, 5.52, 7``, which walks the main lobe, the first
    null, the **negative lobe** and the second null. The negative lobe is the
    part no accidentally-correct model produces.

    Ensemble-averaged over 100 independent tap processes, each spanning ~7.8
    Doppler cycles. The test is seeded, so the measurement is deterministic; its
    error is 0.012, and repeating with other seeds puts the worst case at 0.034.
    0.06 is therefore loose enough not to flake and still an order of magnitude
    below the ~0.4 excursion the negative lobe is being checked for.
    """
    doppler_hz, num_samples, num_processes = 6_000.0, 40_000, 100
    z = np.array([0.0, 1.0, 2.405, 3.0, 3.83, 5.52, 7.0])
    lags = (z * CHANNEL_FS / (2.0 * np.pi * doppler_hz)).astype(int)

    # One profile with many zero-delay taps is just a cheap way to draw many
    # independent fading processes in a single vectorised call.
    ensemble = fading.TdlProfile("acf-ensemble", (0.0,) * num_processes, (0.0,) * num_processes, 0.0, "test only")
    g = TdlChannel(ensemble, CHANNEL_FS, max_doppler_hz=doppler_hz, seed=0).tap_gains(num_samples)

    measured = np.array([np.mean((g[:, : num_samples - lag] * np.conj(g[:, lag:])).real) for lag in lags])
    measured /= np.mean(np.abs(g) ** 2)
    assert np.allclose(measured, _bessel_j0(2.0 * np.pi * doppler_hz * lags / CHANNEL_FS), atol=0.06)


def test_zero_doppler_channel_is_flat_in_time_but_selective_in_frequency():
    """A long-delay-spread profile must not have a flat transfer function."""
    freqs = np.linspace(-9e6, 9e6, 512)
    response = np.abs(TdlChannel("TDLC300", CHANNEL_FS, seed=3).frequency_response(freqs))
    assert response.max() / response.min() > 3.0


def test_single_tap_channel_is_frequency_flat():
    freqs = np.linspace(-9e6, 9e6, 512)
    response = np.abs(TdlChannel("single-tap", CHANNEL_FS, seed=3).frequency_response(freqs))
    assert response.max() / response.min() == pytest.approx(1.0, abs=1e-12)


def test_channel_realisation_is_stable_across_calls():
    """The same channel object applied twice gives bit-identical output."""
    x = band_limited_pulse(num_samples=4096, cutoff=0.2)
    channel = TdlChannel("TDLB100", CHANNEL_FS, max_doppler_hz=100.0, seed=77)
    assert np.array_equal(channel.apply(x), channel.apply(x))


def test_same_seed_gives_the_same_channel():
    x = band_limited_pulse(num_samples=2048, cutoff=0.2)
    kwargs = {"max_doppler_hz": 100.0}
    a = TdlChannel("TDLA30", CHANNEL_FS, seed=5, **kwargs).apply(x)
    b = TdlChannel("TDLA30", CHANNEL_FS, seed=5, **kwargs).apply(x)
    c = TdlChannel("TDLA30", CHANNEL_FS, seed=6, **kwargs).apply(x)
    assert np.array_equal(a, b)
    assert not np.array_equal(a, c)


def test_unseeded_channels_differ():
    x = band_limited_pulse(num_samples=1024, cutoff=0.2)
    a = TdlChannel("TDLA30", CHANNEL_FS).apply(x)
    b = TdlChannel("TDLA30", CHANNEL_FS).apply(x)
    assert not np.array_equal(a, b)


def test_channel_output_dtype_follows_the_input():
    x = band_limited_pulse(num_samples=512, cutoff=0.2)
    channel = TdlChannel("TDLA30", CHANNEL_FS, seed=1)
    assert channel.apply(x.astype(np.complex64)).dtype == np.complex64
    assert channel.apply(x).dtype == np.complex128


@pytest.mark.parametrize("name", ["TDLA30", "TDLB100", "TDLC300"])
def test_fading_preserves_average_signal_power(name):
    """Statistical, ensemble-averaged over independent channel realisations.

    Only the *ensemble* mean is 1. One realisation is a fade: with zero Doppler
    the received power is ``|sum_i a_i g_i exp(-j2*pi*f*d_i)|^2`` averaged over
    the signal band, and at 30.72 MHz these profiles are barely resolvable —
    TDLA30's taps all fall inside 9 samples — so the whole channel behaves close
    to a single flat Rayleigh fade whose power has unit variance. Predicting the
    estimator's spread from ``sum_i p_i^2`` (which assumes orthogonal taps) would
    understate it by a factor of three.

    So the error bar is measured from the sample itself: four standard errors of
    the mean over ``trials`` draws. The spread is asserted to be bounded too, so
    a channel that had merely become noisy could not pass by widening its own
    tolerance. Observed deviations are 1.4, 1.6 and 0.4 standard errors.
    """
    trials = 400
    x = band_limited_pulse(num_samples=4096, cutoff=0.2)
    reference = mean_power(x)

    gains = np.array([mean_power(TdlChannel(name, CHANNEL_FS, seed=s).apply(x)) / reference for s in range(trials)])
    standard_error = float(np.std(gains, ddof=1)) / np.sqrt(trials)
    assert standard_error < 0.05, "estimator too noisy for this bound to mean anything"
    assert float(np.mean(gains)) == pytest.approx(1.0, abs=4.0 * standard_error)


def test_fading_with_doppler_preserves_power_over_a_long_record():
    """Statistical: with Doppler, one realisation self-averages over time.

    30 ms at 500 Hz is ~15 fade cycles, enough to bring the time average close to
    the ensemble average. The 12% bound reflects that this is still a modest
    number of independent fades, not a converged estimate.
    """
    n = int(0.03 * CHANNEL_FS)
    rng = np.random.default_rng(19)
    x = (rng.standard_normal(n) + 1j * rng.standard_normal(n)).astype(np.complex128) / np.sqrt(2.0)
    y = TdlChannel("TDLA30", CHANNEL_FS, max_doppler_hz=500.0, seed=6).apply(x)
    assert mean_power(y) / mean_power(x) == pytest.approx(1.0, rel=0.12)


def test_fading_delays_the_signal_by_the_first_tap():
    """A single-tap channel at a fixed delay is a pure delay times a constant."""
    x = band_limited_pulse(num_samples=2048, cutoff=0.2)
    profile = fading.TdlProfile("one-late-tap", (100.0,), (0.0,), 100.0, "test")
    channel = TdlChannel(profile, CHANNEL_FS, seed=4)
    y = channel.apply(x)
    gain = channel.tap_gains(1)[0, 0]
    expected = gain * apply_timing_offset(x, 100e-9 * CHANNEL_FS)
    assert np.allclose(y, expected, atol=1e-12)


def test_apply_tdl_fading_wrapper_matches_the_class():
    x = band_limited_pulse(num_samples=1024, cutoff=0.2)
    direct = TdlChannel("TDL-B", CHANNEL_FS, delay_spread_ns=100.0, max_doppler_hz=50.0, seed=31).apply(x)
    wrapped = fading.apply_tdl_fading(
        x, CHANNEL_FS, "TDL-B", delay_spread_ns=100.0, max_doppler_hz=50.0, seed=31
    )
    assert np.array_equal(direct, wrapped)


def test_channel_then_awgn_delivers_the_requested_snr():
    """The reason tap powers are normalised: the two stages must not interact.

    Statistical, same chi-squared estimator as the AWGN test; 0.1 dB over 200k
    samples is far outside its 0.01 dB standard deviation.
    """
    n = 200_000
    rng = np.random.default_rng(23)
    x = (rng.standard_normal(n) + 1j * rng.standard_normal(n)).astype(np.complex128) / np.sqrt(2.0)
    faded = TdlChannel("TDLC300", CHANNEL_FS, max_doppler_hz=100.0, seed=13).apply(x)
    noisy = apply_awgn(faded, 15.0, seed=2)
    measured = 10.0 * np.log10(mean_power(faded) / mean_power(noisy - faded))
    assert measured == pytest.approx(15.0, abs=0.1)


def test_module_docstring_records_the_table_provenance():
    """The provenance note is load-bearing; a refactor must not drop it."""
    doc = fading.__doc__ or ""
    assert "TS 38.901" in doc
    assert "pxsch_bler_test_channel_emulator.cpp" in doc
    assert "TDL-D and TDL-E are not implemented" in doc


def test_impairments_snr_convention_is_documented():
    doc = impairments.apply_awgn.__doc__ or ""
    assert "SNR convention" in doc


# --- MIMO spatial channel (MimoChannel) --------------------------------------

def test_mimo_flat_channel_mixes_ports_by_the_matrix():
    """A flat channel's RX grid is exactly the matrix times the TX ports."""
    from geniq_backend.channel.mimo import MimoChannel

    ch = MimoChannel.rayleigh(nof_tx=3, nof_rx=4, seed=1)
    rng = np.random.default_rng(7)
    tx = (rng.standard_normal((3, 14, 24)) + 1j * rng.standard_normal((3, 14, 24))).astype(np.complex64)
    rx = ch.apply(tx)
    assert rx.shape == (4, 14, 24)
    # One RE checked against the plain matrix product.
    expected = ch.matrix @ tx[:, 5, 11]
    assert np.allclose(rx[:, 5, 11], expected, atol=1e-5)


def test_mimo_flat_channel_is_frequency_flat():
    """Every subcarrier of a flat channel sees the identical mixing matrix."""
    from geniq_backend.channel.mimo import MimoChannel

    ch = MimoChannel.rayleigh(nof_tx=2, nof_rx=2, seed=2)
    assert not ch.selective
    tx = np.ones((2, 1, 16), dtype=np.complex64)
    rx = ch.apply(tx)
    # Constant input → constant output across frequency.
    assert np.allclose(rx[:, 0, :], rx[:, 0, :1], atol=1e-6)


def test_mimo_tdl_channel_is_frequency_selective():
    """A TDL channel varies across frequency (that is the whole point)."""
    from geniq_backend.channel.mimo import MimoChannel

    nof_subc = 600
    ch = MimoChannel.tdl(4, 4, nof_subc, scs_hz=30e3, profile="TDL-C", delay_spread_ns=300.0, seed=3)
    assert ch.selective
    assert ch.matrix.shape == (4, 4, nof_subc)
    h00 = ch.matrix[0, 0, :]
    # The response is not constant across subcarriers.
    assert np.std(np.abs(h00)) > 1e-3


def test_mimo_tdl_channel_is_unit_average_power():
    """Per (rx,tx) link, the wideband average |H(f)|² is ~1 (taps sum to 1)."""
    from geniq_backend.channel.mimo import MimoChannel

    ch = MimoChannel.tdl(4, 4, 1200, scs_hz=30e3, profile="TDL-A", delay_spread_ns=100.0, seed=5)
    power = np.mean(np.abs(ch.matrix) ** 2, axis=2)  # (rx, tx)
    # Averaged over 16 links the estimate is tight; each link near 1.
    assert np.mean(power) == pytest.approx(1.0, abs=0.15)


def test_mimo_tdl_rejects_a_subcarrier_count_mismatch():
    from geniq_backend.channel.mimo import MimoChannel

    ch = MimoChannel.tdl(2, 2, 100, scs_hz=30e3, seed=1)
    tx = np.ones((2, 1, 64), dtype=np.complex64)  # wrong subcarrier count
    with pytest.raises(ValueError, match="subcarrier"):
        ch.apply(tx)
