"""Deterministic RF impairments applied to complex baseband IQ.

These are the front-end errors a blind receiver has to estimate and remove:
frequency offset, sample timing offset, and noise. Each one is a standalone
function so a unit test can drive it in isolation; :func:`apply_impairments`
composes them in the order the physical chain applies them.

**Everything is reproducible from a seed.** The only stochastic element is the
noise, and it comes from an explicitly seeded ``numpy`` generator rather than
the global one, so a receiver regression that only shows up at one noise
realisation can be replayed exactly.

**Precision.** Waveforms are carried as ``complex64``, but the intermediate
arithmetic is done in ``complex128`` and rounded once on the way out. A CFO
applied and then removed has to come back to the input, and accumulating a
phase ramp in single precision does not.
"""

from __future__ import annotations

import numpy as np

__all__ = [
    "apply_awgn",
    "apply_cfo",
    "apply_gain",
    "apply_impairments",
    "fractional_delay_taps",
    "apply_timing_offset",
    "mean_power",
]

# A 33-tap Kaiser-windowed sinc holds the passband flat to well under 0.01 dB out
# to 0.4 of the sample rate, which is past the widest NR occupied bandwidth for a
# given sample rate. Odd length so the integer part of the group delay is an
# exact sample count and can be folded into the integer shift.
DEFAULT_DELAY_TAPS = 33

# Kaiser beta. 8.6 is the classic "-90 dB stopband" value; the stopband is what
# sets how much energy the interpolator folds back in band.
DELAY_KAISER_BETA = 8.6


def _as_working(iq: np.ndarray) -> tuple[np.ndarray, np.dtype]:
    """Return the signal as contiguous ``complex128`` plus the dtype to return in."""
    a = np.asarray(iq)
    if a.ndim != 1:
        raise ValueError(f"Expected a 1-D signal, got shape {a.shape}.")
    if not np.iscomplexobj(a):
        raise ValueError(f"Expected complex IQ, got dtype {a.dtype}.")
    out_dtype = a.dtype if a.dtype == np.complex128 else np.dtype(np.complex64)
    return np.ascontiguousarray(a, dtype=np.complex128), out_dtype


def _as_generator(seed: int | np.random.Generator | None) -> np.random.Generator:
    """Accept a seed or a live generator, so stages can share one stream."""
    if isinstance(seed, np.random.Generator):
        return seed
    return np.random.default_rng(seed)


def mean_power(iq: np.ndarray) -> float:
    """Mean power of a complex signal, ``E[|x|^2]``."""
    a = np.asarray(iq)
    if a.size == 0:
        return 0.0
    return float(np.mean(np.abs(a.astype(np.complex128, copy=False)) ** 2))


def apply_cfo(iq: np.ndarray, sample_rate_hz: float, cfo_hz: float) -> np.ndarray:
    """Rotate the signal by a carrier frequency offset of ``cfo_hz``.

    ``y[n] = x[n] * exp(j2*pi*cfo_hz*n/fs)``.

    The offset is applied as given and is **not** reduced modulo the subcarrier
    spacing. That is the whole point of the impairment: an offset larger than one
    SCS aliases in the frequency domain onto a neighbouring subcarrier, so a
    receiver that only estimates the fractional part from the CP correlation
    lands on the wrong subcarrier and has to run an integer-CFO search to
    recover. Reducing the offset here would quietly delete that test.

    The phase ramp is reduced to the unit interval before being scaled by
    ``2*pi``. Over a 10 ms frame at 30.72 MHz that ramp reaches ~3e5 cycles for a
    kHz-scale offset, and forming ``2*pi*f*n/fs`` directly would spend most of the
    mantissa on the integer turn count.
    """
    x, out_dtype = _as_working(iq)
    if cfo_hz == 0.0:
        return x.astype(out_dtype, copy=True)
    if sample_rate_hz <= 0:
        raise ValueError(f"sample_rate_hz must be positive, got {sample_rate_hz}.")

    turns = np.mod(np.arange(x.size, dtype=np.float64) * (float(cfo_hz) / float(sample_rate_hz)), 1.0)
    return (x * np.exp(2j * np.pi * turns)).astype(out_dtype, copy=False)


def fractional_delay_taps(mu: float, num_taps: int = DEFAULT_DELAY_TAPS, beta: float = DELAY_KAISER_BETA) -> np.ndarray:
    """FIR approximating a delay of ``(num_taps - 1) / 2 + mu`` samples.

    A Kaiser-windowed sinc: the ideal fractional delay is a shifted sinc of
    infinite support, and the window trades stopband depth against the passband
    edge. Normalised to unit DC gain so the interpolator cannot change the
    signal's power, which keeps a following ``snr_db`` honest.
    """
    if num_taps < 1 or num_taps % 2 == 0:
        raise ValueError(f"num_taps must be a positive odd number, got {num_taps}.")
    centre = (num_taps - 1) / 2.0
    h = np.sinc(np.arange(num_taps, dtype=np.float64) - centre - float(mu)) * np.kaiser(num_taps, beta)
    return h / h.sum()


def _integer_shift(x: np.ndarray, k: int) -> np.ndarray:
    """Shift by whole samples, zero-filling. Output keeps the input length."""
    if k == 0:
        return x.copy()
    out = np.zeros_like(x)
    if abs(k) < x.size:
        if k > 0:
            out[k:] = x[:-k]
        else:
            out[:k] = x[-k:]
    return out


def apply_timing_offset(
    iq: np.ndarray,
    offset_samples: float,
    num_taps: int = DEFAULT_DELAY_TAPS,
) -> np.ndarray:
    """Delay the signal by ``offset_samples``, which need not be an integer.

    Positive delays, negative advances. The output keeps the input length:
    samples pushed past either end are dropped and the vacated end is zero-filled.

    The offset is split into a whole-sample shift and a fractional remainder in
    ``[0, 1)``. The remainder goes through :func:`fractional_delay_taps` rather
    than being rounded away, because rounding would snap the impairment onto the
    sample grid — a receiver whose job is to estimate sub-sample timing would
    then be handed an offset it cannot get wrong, and the test would pass without
    exercising the interpolator at all. At NR rates one sample is also a
    meaningful fraction of the cyclic prefix, so the rounding error is not small.
    """
    x, out_dtype = _as_working(iq)
    offset = float(offset_samples)
    if offset == 0.0:
        return x.astype(out_dtype, copy=True)

    whole = int(np.floor(offset))
    mu = offset - whole
    if mu != 0.0:
        h = fractional_delay_taps(mu, num_taps)
        # np.convolve delays by the filter's own centre tap; slice that back off so
        # only `mu` remains and `whole` stays the exact integer part.
        centre = (num_taps - 1) // 2
        x = np.convolve(x, h)[centre : centre + x.size]
    return _integer_shift(x, whole).astype(out_dtype, copy=False)


def apply_awgn(
    iq: np.ndarray,
    snr_db: float,
    *,
    seed: int | np.random.Generator | None = None,
) -> np.ndarray:
    """Add complex additive white Gaussian noise at ``snr_db``.

    **SNR convention**, stated because an ambiguous one makes every BLER figure
    that follows it meaningless:

    * The signal power is the *measured* mean power of ``iq`` itself,
      ``S = E[|x|^2]``, taken over every sample handed in. It is not a nominal
      or peak power, and it is not restricted to the occupied subcarriers — if
      the array contains guard periods or an unoccupied portion of the slot,
      they drag ``S`` down and the delivered in-band SNR is correspondingly
      higher.
    * The noise power is ``N = S * 10**(-snr_db/10)`` measured the same way, per
      complex sample, over the full sample rate — so it is the SNR in the
      digitised bandwidth, not an ``Es/N0`` or an ``Eb/N0``.
    * The complex noise is split evenly between I and Q: each is
      ``Normal(0, N/2)``, giving a circularly symmetric complex Gaussian with
      ``E[|n|^2] = N``. Drawing each component with variance ``N`` instead — the
      usual off-by-3-dB — would deliver twice the requested noise power.
    """
    x, out_dtype = _as_working(iq)
    signal_power = mean_power(x)
    if signal_power <= 0.0:
        raise ValueError("Cannot set an SNR against a signal with zero power.")

    rng = _as_generator(seed)
    # Per-component sigma: variance N/2 in each of I and Q sums to N.
    sigma = np.sqrt(signal_power * 10.0 ** (-float(snr_db) / 10.0) / 2.0)
    noise = rng.standard_normal(x.size) + 1j * rng.standard_normal(x.size)
    return (x + sigma * noise).astype(out_dtype, copy=False)


def apply_gain(iq: np.ndarray, gain_db: float = 0.0, phase_deg: float = 0.0) -> np.ndarray:
    """Scale by a frequency-independent complex gain.

    Flat across the band, so it models a receiver AGC setting or a fixed cable
    loss plus phase — not a channel response. Frequency selectivity belongs to
    :mod:`geniq_backend.channel.fading`.
    """
    x, out_dtype = _as_working(iq)
    if gain_db == 0.0 and phase_deg == 0.0:
        return x.astype(out_dtype, copy=True)
    scale = 10.0 ** (float(gain_db) / 20.0) * np.exp(1j * np.deg2rad(float(phase_deg)))
    return (x * scale).astype(out_dtype, copy=False)


def apply_impairments(
    iq: np.ndarray,
    sample_rate_hz: float,
    *,
    cfo_hz: float = 0.0,
    timing_offset_samples: float = 0.0,
    snr_db: float | None = None,
    gain_db: float = 0.0,
    phase_deg: float = 0.0,
    seed: int | np.random.Generator | None = None,
) -> np.ndarray:
    """Apply the impairment chain to a 1-D complex baseband signal.

    The order follows the physical path, and it matters:

    1. **timing offset** — propagation delay, before anything at the receiver;
    2. **gain / phase** — flat path loss and the receiver's own scaling;
    3. **CFO** — the local-oscillator mismatch, which rotates whatever arrived;
    4. **AWGN** — thermal noise at the receiver front end, added last so
       ``snr_db`` describes the ratio the receiver actually sees.

    Because the noise is last and its level is referred to the signal's measured
    power at that point, ``gain_db`` does not change the delivered SNR. A
    ``timing_offset_samples`` large enough to zero-fill part of the record does:
    the zeros are averaged into the signal power, so the surviving samples end up
    above ``snr_db``.

    ``snr_db=None`` skips the noise entirely, which is how you get a clean
    reference to difference against.
    """
    y = apply_timing_offset(iq, timing_offset_samples)
    y = apply_gain(y, gain_db, phase_deg)
    y = apply_cfo(y, sample_rate_hz, cfo_hz)
    if snr_db is not None:
        y = apply_awgn(y, snr_db, seed=seed)
    return y
