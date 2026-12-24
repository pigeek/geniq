"""TDL multipath fading channels.

A tapped delay line: the signal is summed over a handful of delayed copies, each
scaled by an independently fading complex gain. That is enough to make the
channel frequency selective, which is what forces a receiver to actually
estimate a channel response from DMRS rather than assuming a flat one.

Provenance of the tables
------------------------
Every number below is copied from a source, not derived or approximated. Two
families are carried, because they answer different questions:

**Normalised profiles — TS 38.901 §7.7.2, Tables 7.7.2-1 (TDL-A), 7.7.2-2
(TDL-B) and 7.7.2-3 (TDL-C).** Delays are dimensionless and are scaled to a
desired RMS delay spread per §7.7.3, ``tau_scaled = tau_normalised * DS``. These
were reproduced from the published tables and then checked against the property
that defines the normalisation: the RMS delay spread of each normalised profile
must be exactly 1. It comes out at 1.00006, 0.99999 and 1.00000 respectively —
the residual is the tables' own rounding (delays to 4 decimals, powers to
0.1 dB). :func:`TdlProfile.rms_delay_spread` exposes the check and
``test_channel.py`` asserts it, so a mistyped digit cannot sit here unnoticed.

**Fixed-delay-spread profiles — TDLA30, TDLB100 and TDLC300.** Ported verbatim
from ocudu, ``tests/integrationtests/phy/upper/channel_processors/
pxsch_bler_test_channel_emulator.cpp`` (``taps_tdla`` / ``taps_tdlb`` /
``taps_tdlc``), which carries them in absolute nanoseconds. These are the
12-tap simplified profiles of TS 38.101-4 Annex B.2 / TS 38.104 Annex G, not a
delay-scaled TDL-A/B/C: they are separate tables with their own quantised
delays. Their RMS delay spreads compute to 30.0, 100.4 and 300.3 ns, confirming
the identification. Note that ocudu's own emulator documents itself as only
"inspired by" the TDL profiles — the *tap tables* are what is being reused here,
not its channel model.

Deliberate omissions
--------------------
**TDL-D and TDL-E are not implemented.** They differ from A/B/C in having a LOS
specular component on the first tap with a specified Rician K-factor, and
getting that wrong is worse than not offering it. The RMS-delay-spread check
that validates A/B/C cannot adjudicate them: their delay spread is dominated by
a few taps 20-30 dB down, so the 0.1 dB quoting resolution alone moves the
computed value by about +/-1% and any recalled table lands inside that band
whether it is right or wrong. With no in-tree source to port from and no
independent check available, they are left out rather than guessed at.

Also not modelled: spatial correlation and the antenna/polarisation modelling of
TS 38.901 §7.7.5, and Doppler *spectrum* shaping other than the classical
Clarke/Jakes case. This is a SISO channel.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .impairments import DEFAULT_DELAY_TAPS, apply_timing_offset

__all__ = [
    "TdlProfile",
    "TdlChannel",
    "TDL_PROFILES",
    "get_profile",
    "apply_tdl_fading",
]

# Zheng & Xiao recommend M >= 8; 20 is the customary operating point and puts the
# envelope's second-order statistics within a percent of Clarke's model.
DEFAULT_NUM_SINUSOIDS = 20


@dataclass(frozen=True)
class TdlProfile:
    """A power delay profile: one delay and one average power per tap.

    ``delays`` is dimensionless when ``delay_spread_ns`` is ``None`` (a TS 38.901
    normalised profile awaiting a delay spread) and in nanoseconds otherwise.
    """

    name: str
    delays: tuple[float, ...]
    powers_db: tuple[float, ...]
    delay_spread_ns: float | None
    source: str

    def __post_init__(self) -> None:
        if len(self.delays) != len(self.powers_db):
            raise ValueError(f"{self.name}: {len(self.delays)} delays but {len(self.powers_db)} powers.")

    @property
    def num_taps(self) -> int:
        return len(self.delays)

    @property
    def is_normalised(self) -> bool:
        """True while the delays are still dimensionless and need scaling."""
        return self.delay_spread_ns is None

    def linear_powers(self) -> np.ndarray:
        """Tap powers as linear ratios summing to exactly 1.

        Unity total power is what lets an ``snr_db`` applied after the channel
        mean what it says: the fading redistributes power across taps and across
        time but does not, in expectation, add or remove any.
        """
        p = 10.0 ** (np.asarray(self.powers_db, dtype=np.float64) / 10.0)
        return p / p.sum()

    def delays_ns(self) -> np.ndarray:
        if self.is_normalised:
            raise ValueError(
                f"{self.name} is a normalised profile; call scaled(delay_spread_ns) before asking for delays in ns."
            )
        return np.asarray(self.delays, dtype=np.float64)

    def rms_delay_spread(self) -> float:
        """Power-weighted RMS delay spread, in whatever unit ``delays`` carries.

        For a normalised TS 38.901 profile this must come out at 1 — that is the
        definition of the normalisation, and it is the only self-check available
        on a transcribed table.
        """
        tau = np.asarray(self.delays, dtype=np.float64)
        p = self.linear_powers()
        mean = float(p @ tau)
        return float(np.sqrt(p @ (tau**2) - mean**2))

    def scaled(self, delay_spread_ns: float) -> TdlProfile:
        """Scale a normalised profile to a desired RMS delay spread, TS 38.901 §7.7.3.

        Only defined for normalised profiles. The fixed profiles are separately
        specified tables quantised at their own nominal delay spread, so
        stretching one would produce a profile that appears in no specification.
        """
        if not self.is_normalised:
            raise ValueError(
                f"{self.name} already has a delay spread of {self.delay_spread_ns} ns and is a table in its own "
                "right, not a scalable normalised profile."
            )
        if delay_spread_ns <= 0:
            raise ValueError(f"delay_spread_ns must be positive, got {delay_spread_ns}.")
        ds = float(delay_spread_ns)
        return TdlProfile(
            name=f"{self.name}@{ds:g}ns",
            delays=tuple(d * ds for d in self.delays),
            powers_db=self.powers_db,
            delay_spread_ns=ds,
            source=self.source,
        )


_TS_38901 = "TS 38.901 §7.7.2"
_OCUDU_BLER = (
    "ocudu tests/integrationtests/phy/upper/channel_processors/pxsch_bler_test_channel_emulator.cpp "
    "(TS 38.101-4 Annex B.2)"
)

# TS 38.901 Table 7.7.2-1: TDL-A. Normalised delay, power in dB. NLOS throughout.
TDL_A = TdlProfile(
    name="TDL-A",
    delays=(
        0.0000, 0.3819, 0.4025, 0.5868, 0.4610, 0.5375, 0.6708, 0.5750,
        0.7618, 1.5375, 1.8978, 2.2242, 2.1718, 2.4942, 2.5119, 3.0582,
        4.0810, 4.4579, 4.5695, 4.7966, 5.0066, 5.3043, 9.6586,
    ),
    powers_db=(
        -13.4, 0.0, -2.2, -4.0, -6.0, -8.2, -9.9, -10.5,
        -7.5, -15.9, -6.6, -16.7, -12.4, -15.2, -10.8, -11.3,
        -12.7, -16.2, -18.3, -18.9, -16.6, -19.9, -29.7,
    ),
    delay_spread_ns=None,
    source=f"{_TS_38901} Table 7.7.2-1",
)

# TS 38.901 Table 7.7.2-2: TDL-B.
TDL_B = TdlProfile(
    name="TDL-B",
    delays=(
        0.0000, 0.1072, 0.2155, 0.2095, 0.2870, 0.2986, 0.3752, 0.5055,
        0.3681, 0.3697, 0.5700, 0.5283, 1.1021, 1.2756, 1.5474, 1.7842,
        2.0169, 2.8294, 3.0219, 3.6187, 4.1067, 4.2790, 4.7834,
    ),
    powers_db=(
        0.0, -2.2, -4.0, -3.2, -9.8, -1.2, -3.4, -5.2,
        -7.6, -3.0, -8.9, -9.0, -4.8, -5.7, -7.5, -1.9,
        -7.6, -12.2, -9.8, -11.4, -14.9, -9.2, -11.3,
    ),
    delay_spread_ns=None,
    source=f"{_TS_38901} Table 7.7.2-2",
)

# TS 38.901 Table 7.7.2-3: TDL-C.
TDL_C = TdlProfile(
    name="TDL-C",
    delays=(
        0.0000, 0.2099, 0.2219, 0.2329, 0.2176, 0.6366, 0.6448, 0.6560,
        0.6584, 0.7935, 0.8213, 0.9336, 1.2285, 1.3083, 2.1704, 2.7105,
        4.2589, 4.6003, 5.4902, 5.6077, 6.3065, 6.6374, 7.0427, 8.6523,
    ),
    powers_db=(
        -4.4, -1.2, -3.5, -5.2, -2.5, 0.0, -2.2, -3.9,
        -7.4, -7.1, -10.7, -11.1, -5.1, -6.8, -8.7, -13.2,
        -13.9, -13.9, -15.8, -17.1, -16.0, -15.7, -21.6, -22.8,
    ),
    delay_spread_ns=None,
    source=f"{_TS_38901} Table 7.7.2-3",
)

# Fixed-delay-spread profiles, delays already in nanoseconds. Ported from ocudu —
# see the module docstring for the exact file and lines.
TDLA30 = TdlProfile(
    name="TDLA30",
    delays=(0, 10, 15, 20, 25, 50, 65, 75, 105, 135, 150, 290),
    powers_db=(-15.5, 0.0, -5.1, -5.1, -9.6, -8.2, -13.1, -11.5, -11.0, -16.2, -16.6, -26.2),
    delay_spread_ns=30.0,
    source=_OCUDU_BLER,
)

TDLB100 = TdlProfile(
    name="TDLB100",
    delays=(0, 10, 20, 30, 35, 45, 55, 120, 170, 245, 330, 480),
    powers_db=(0.0, -2.2, -0.6, -0.6, -0.3, -1.2, -5.9, -2.2, -0.8, -6.3, -7.5, -7.1),
    delay_spread_ns=100.0,
    source=_OCUDU_BLER,
)

TDLC300 = TdlProfile(
    name="TDLC300",
    delays=(0, 65, 70, 190, 195, 200, 240, 325, 520, 1045, 1510, 2595),
    powers_db=(-6.9, 0.0, -7.7, -2.5, -2.4, -9.9, -8.0, -6.6, -7.1, -13.0, -14.2, -16.0),
    delay_spread_ns=300.0,
    source=_OCUDU_BLER,
)

# A degenerate profile: flat fading, one tap. Not a 3GPP table — it is the
# control case that isolates "did fading break this" from "did selectivity".
SINGLE_TAP = TdlProfile(
    name="single-tap",
    delays=(0.0,),
    powers_db=(0.0,),
    delay_spread_ns=0.0,
    source="not a 3GPP profile; flat-fading control case",
)

TDL_PROFILES: dict[str, TdlProfile] = {
    p.name: p for p in (TDL_A, TDL_B, TDL_C, TDLA30, TDLB100, TDLC300, SINGLE_TAP)
}


def get_profile(name: str) -> TdlProfile:
    """Look a profile up by name, case- and separator-insensitively."""
    key = name.strip().upper().replace("-", "").replace("_", "")
    for candidate in TDL_PROFILES.values():
        if candidate.name.upper().replace("-", "") == key:
            return candidate
    raise KeyError(f"Unknown TDL profile {name!r}. Known: {', '.join(sorted(TDL_PROFILES))}.")


class TdlChannel:
    """A time-varying SISO tapped-delay-line channel.

    Construct once, then :meth:`apply` to a signal. The channel realisation is
    fixed at construction: applying the same channel object to two signals uses
    the same fading, and two objects built with the same ``seed`` are identical.

    Doppler
    -------
    Each tap's Rayleigh gain is generated by the **Zheng & Xiao sum-of-sinusoids
    model** (*Simulation models with correct statistical properties for Rayleigh
    fading channels*, IEEE Trans. Commun. 51(6), 2003), which superposes
    ``num_sinusoids`` arrivals with randomised angles and phases:

        alpha_n = (2*pi*n - pi + theta_n) / (4*M)
        g(t) = sqrt(2/M) * sum_n [cos(psi_n) + j*sin(psi_n)]
                            * cos(2*pi*f_d*t*cos(alpha_n) + phi_n)

    with ``theta_n``, ``psi_n``, ``phi_n`` drawn i.i.d. uniform on ``[-pi, pi)``.
    It is chosen over a filtered-Gaussian generator for two reasons that matter
    here. It is closed-form in ``t``, so a tap can be evaluated over any sample
    range without a filter warm-up transient contaminating the start of the
    record — a shaping filter's settling time at NR sample rates runs to
    thousands of samples for a realistic Doppler. And its whole random state is
    ``3*M`` phases drawn once, so a realisation is exactly reproducible from a
    seed and costs nothing to store.

    ``max_doppler_hz=0`` collapses every cosine to its constant phase term, which
    gives a genuinely time-invariant channel rather than a slowly varying one.
    """

    def __init__(
        self,
        profile: TdlProfile | str,
        sample_rate_hz: float,
        *,
        delay_spread_ns: float | None = None,
        max_doppler_hz: float = 0.0,
        seed: int | None = None,
        num_sinusoids: int = DEFAULT_NUM_SINUSOIDS,
        num_delay_taps: int = DEFAULT_DELAY_TAPS,
    ) -> None:
        if isinstance(profile, str):
            profile = get_profile(profile)
        if profile.is_normalised:
            if delay_spread_ns is None:
                raise ValueError(f"{profile.name} is a normalised profile; delay_spread_ns is required.")
            profile = profile.scaled(delay_spread_ns)
        elif delay_spread_ns is not None and delay_spread_ns != profile.delay_spread_ns:
            raise ValueError(
                f"{profile.name} is specified at {profile.delay_spread_ns} ns; "
                f"it cannot be re-scaled to {delay_spread_ns} ns."
            )
        if sample_rate_hz <= 0:
            raise ValueError(f"sample_rate_hz must be positive, got {sample_rate_hz}.")
        if max_doppler_hz < 0:
            raise ValueError(f"max_doppler_hz must be non-negative, got {max_doppler_hz}.")
        if num_sinusoids < 1:
            raise ValueError(f"num_sinusoids must be positive, got {num_sinusoids}.")

        self.profile = profile
        self.sample_rate_hz = float(sample_rate_hz)
        self.max_doppler_hz = float(max_doppler_hz)
        self.num_sinusoids = int(num_sinusoids)
        self.num_delay_taps = int(num_delay_taps)

        # Delays land wherever they land on the sample grid; they are kept
        # fractional and realised by the interpolator, because snapping a 65 ns
        # tap to the nearest sample at 30.72 MHz would move it by up to 16 ns and
        # change the frequency selectivity the receiver has to track.
        self.tap_delays_samples = profile.delays_ns() * 1e-9 * self.sample_rate_hz
        self.tap_amplitudes = np.sqrt(profile.linear_powers())

        # Fixing the seed sequence at construction — rather than the generator —
        # means the realisation is stable across repeated apply() calls while
        # seed=None still gives a fresh channel per object.
        self._seed_seq = np.random.SeedSequence(seed)

    @property
    def num_taps(self) -> int:
        return self.profile.num_taps

    def tap_gains(self, num_samples: int) -> np.ndarray:
        """Complex gains for every tap, shape ``(num_taps, num_samples)``.

        Unit average power per tap: ``E[|g_i(t)|^2] = 1``. The profile's own tap
        powers are applied separately in :meth:`apply`, so this is purely the
        fading process.
        """
        if num_samples < 0:
            raise ValueError(f"num_samples must be non-negative, got {num_samples}.")
        rng = np.random.default_rng(self._seed_seq)
        m = self.num_sinusoids
        n = np.arange(1, m + 1, dtype=np.float64)
        t = np.arange(num_samples, dtype=np.float64) / self.sample_rate_hz

        gains = np.empty((self.num_taps, num_samples), dtype=np.complex128)
        for i in range(self.num_taps):
            # Taps fade independently: a fresh phase set per tap is what makes the
            # channel frequency selective rather than a delayed flat fade.
            theta, phi, psi = rng.uniform(-np.pi, np.pi, size=(3, m))
            alpha = (2.0 * np.pi * n - np.pi + theta) / (4.0 * m)
            arg = 2.0 * np.pi * self.max_doppler_hz * np.outer(np.cos(alpha), t) + phi[:, None]
            cosines = np.cos(arg)
            scale = np.sqrt(2.0 / m)
            gains[i] = scale * (np.cos(psi) @ cosines + 1j * (np.sin(psi) @ cosines))
        return gains

    def frequency_response(self, freqs_hz: np.ndarray, sample_index: int = 0) -> np.ndarray:
        """Channel transfer function at ``freqs_hz``, for one instant.

        Useful for checking selectivity directly rather than inferring it from a
        filtered signal.
        """
        gains = self.tap_gains(sample_index + 1)[:, sample_index]
        delays_s = self.profile.delays_ns() * 1e-9
        f = np.asarray(freqs_hz, dtype=np.float64)
        return (self.tap_amplitudes * gains) @ np.exp(-2j * np.pi * np.outer(delays_s, f))

    def apply(self, iq: np.ndarray) -> np.ndarray:
        """Filter a signal through the channel.

        ``y[n] = sum_i a_i * g_i[n] * x[n - d_i]``, with ``d_i`` fractional. Taps
        that fall on the same sample after interpolation simply add, which is the
        physically right answer — paths closer together than the sample period
        are unresolvable and do combine.
        """
        x = np.asarray(iq)
        if x.ndim != 1:
            raise ValueError(f"Expected a 1-D signal, got shape {x.shape}.")
        if not np.iscomplexobj(x):
            raise ValueError(f"Expected complex IQ, got dtype {x.dtype}.")
        out_dtype = x.dtype if x.dtype == np.complex128 else np.dtype(np.complex64)

        work = np.ascontiguousarray(x, dtype=np.complex128)
        gains = self.tap_gains(work.size)
        y = np.zeros(work.size, dtype=np.complex128)
        for i in range(self.num_taps):
            delayed = apply_timing_offset(work, float(self.tap_delays_samples[i]), self.num_delay_taps)
            y += self.tap_amplitudes[i] * gains[i] * delayed
        return y.astype(out_dtype, copy=False)


def apply_tdl_fading(
    iq: np.ndarray,
    sample_rate_hz: float,
    profile: TdlProfile | str,
    *,
    delay_spread_ns: float | None = None,
    max_doppler_hz: float = 0.0,
    seed: int | None = None,
) -> np.ndarray:
    """One-shot convenience wrapper around :class:`TdlChannel`."""
    channel = TdlChannel(
        profile,
        sample_rate_hz,
        delay_spread_ns=delay_spread_ns,
        max_doppler_hz=max_doppler_hz,
        seed=seed,
    )
    return channel.apply(iq)
