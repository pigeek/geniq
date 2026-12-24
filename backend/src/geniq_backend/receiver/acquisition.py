"""Blind cell acquisition: the front end of a UE-side receiver.

Given nothing but a stream of baseband samples, its sample rate, the carrier
bandwidth and the numerology, this finds the cell: where the SS/PBCH block sits
in time, how far the local oscillator is off, and which physical cell identity
is transmitting. It is never told the PCI, the SSB's position in the record, or
the timing offset — those are exactly what it has to work out.

The chain, in the order a real UE runs it
-----------------------------------------
1. **PSS correlation.** The primary synchronisation signal is one of three
   sequences selected by ``N_ID_2 = PCI mod 3`` (TS 38.211 §7.4.2.2), so
   correlating against all three at once yields both the symbol timing and the
   first third of the cell identity. The correlation is normalised by the
   received window's own energy, which makes the peak-to-average metric
   independent of the input gain.
2. **Fractional CFO from the cyclic prefix.** The CP is a copy of the symbol's
   tail, so the phase of the correlation between the two is ``-2*pi*f/SCS``.
   That resolves any offset inside +/-SCS/2 without knowing anything about the
   data.
3. **Integer CFO.** An offset beyond half a subcarrier aliases: after the
   fractional part is removed the residual is a whole number of subcarriers, and
   the PSS is searched again over integer shifts.
4. **SSS correlation.** With timing and frequency known, the SSB's third symbol
   is demodulated and matched against all 336 ``N_ID_1`` candidates, giving
   ``PCI = 3*N_ID_1 + N_ID_2`` (TS 38.211 §7.4.2.1).

Where the sequences come from
-----------------------------
Nowhere in this module is an m-sequence, a Gold sequence or a 3GPP table
written out. Every reference — the three PSS waveforms and the 3 x 336 SSS
sequences — is *rendered by ocudu's SSB processor* for a candidate PCI and read
back out of the resource grid. A receiver whose references were a second
implementation of TS 38.211 §7.4.2 would only prove that the two
implementations agree with each other.

Which FFT is used where
-----------------------
The OFDM demodulation of the PSS and SSS symbols goes through ocudu's
``OfdmDemodulator.demodulate_symbol`` — that is the receiver's real front end,
it knows the cyclic prefix and the subcarrier mapping, and it addresses a single
symbol at an arbitrary sample offset, which is what a receiver that has not yet
found the frame boundary needs. Plain ``numpy`` FFTs are used for the two
operations that are *not* OFDM demodulation and that ocudu's API cannot express:
the overlap-save cross-correlation against the PSS references, and the DFT of
``rx * conj(ref)`` that yields every integer-subcarrier hypothesis at once.

Frequency position of the SSB
-----------------------------
The receiver is told the carrier, not the synchronisation raster. Searching the
raster is a separate outer loop and is deliberately out of scope: ``acquire``
takes the SSB's resource-block offset as a parameter and defaults to the SSB
sitting at the centre of the carrier, which is where the editor puts it. Getting
this wrong is not silent — the SSB would fall outside the search band and
nothing would be detected.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any

import numpy as np

from ..generate.iq import demodulator_scale, modulator_scale

__all__ = [
    "AcquisitionError",
    "AcquisitionResult",
    "PssCandidate",
    "DETECTION_THRESHOLD",
    "SSB_NUM_RB",
    "acquire",
    "detect_pss",
    "detect_sss",
    "estimate_fractional_cfo",
    "pss_reference",
    "search_integer_cfo",
    "sss_references",
]

#: SS/PBCH occupies 20 resource blocks, TS 38.211 §7.4.3.1.
SSB_NUM_RB = 20

#: PSS and SSS are 127 subcarriers starting at subcarrier 56 of the block,
#: TS 38.211 Table 7.4.3.1-1.
SYNC_SEQUENCE_LENGTH = 127
SYNC_SUBCARRIER_OFFSET = 56

#: Symbol positions inside the SS/PBCH block, TS 38.211 Table 7.4.3.1-1:
#: PSS, PBCH, SSS+PBCH, PBCH.
PSS_SYMBOL = 0
SSS_SYMBOL = 2
SSB_NUM_SYMBOLS = 4

#: How far the integer-CFO search reaches, in whole subcarriers either way.
#: +/-10 is 150 kHz at 15 kHz SCS and 300 kHz at 30 kHz — far past the 0.1 ppm
#: a UE oscillator is allowed to be off by, so the limit here is the search cost,
#: not the physics.
DEFAULT_MAX_CFO_SUBCARRIERS = 10

#: Detection threshold on the *normalised* peak-to-average correlation metric.
#:
#: The metric is the largest normalised correlation power over the whole search
#: surface divided by its mean. On noise the normalised power is exponentially
#: distributed, so the ratio is about ``ln(M)`` for ``M`` effectively
#: independent cells; with a few hundred thousand samples times ~60 hypotheses
#: that is ``ln(1e7) ~ 16``, and measurement on noise-only records puts it at
#: 13-15. A real PSS still scores above 30 at -15 dB SNR in a 10 MHz carrier.
#: 25 therefore sits roughly a factor of two above the noise floor and a factor
#: of 1.3 below the weakest signal that is still decodable, and it moves only
#: logarithmically with record length.
DETECTION_THRESHOLD = 25.0

#: Guard, in subcarriers, kept either side of the synchronisation signal when
#: choosing the decimation factor for the coarse search.
_SEARCH_GUARD_SUBCARRIERS = 32

#: SSB pattern case by SSB subcarrier spacing, TS 38.213 §4.1. Only used to keep
#: ocudu's SSB processor happy while rendering references — the PSS and SSS
#: sequences themselves do not depend on the case.
_PATTERN_CASE_BY_MU = {0: "A", 1: "C", 3: "D", 4: "E"}


class AcquisitionError(RuntimeError):
    """A record that cannot be searched at all."""


@dataclass(frozen=True)
class PssCandidate:
    """One PSS hypothesis: which sequence, where, at what frequency shift."""

    n_id_2: int
    #: First sample of the PSS symbol, *including* its cyclic prefix.
    sample_index: int
    #: Integer frequency shift, in subcarriers, this hypothesis was found at.
    subcarrier_shift: int
    #: Normalised peak-to-average correlation power. Comparable across records
    #: and independent of the input gain.
    metric: float


@dataclass
class AcquisitionResult:
    """What the receiver worked out, and how confident it is."""

    found: bool
    #: ``3*n_id_1 + n_id_2`` (TS 38.211 §7.4.2.1), or ``None`` if not found.
    pci: int | None = None
    n_id_1: int | None = None
    n_id_2: int | None = None
    #: First sample of the SSB's first OFDM symbol, including its cyclic prefix.
    sample_index: int | None = None
    #: Total carrier frequency offset: fractional + integer + data-aided residual.
    cfo_hz: float = 0.0
    #: The normalised PSS peak-to-average metric of the winning hypothesis.
    correlation_metric: float = 0.0
    #: Peak-to-average of the 336-way SSS correlation. Low here with a healthy
    #: ``correlation_metric`` means the timing is right but the PCI is a guess.
    sss_metric: float = 0.0
    #: The cyclic-prefix estimate alone, before the integer search.
    fractional_cfo_hz: float = 0.0
    #: Whole subcarriers of offset found by the integer search.
    integer_cfo_subcarriers: int = 0
    #: Every PSS hypothesis, best first.
    candidates: list[PssCandidate] = field(default_factory=list)
    #: Why acquisition stopped, when it did not succeed.
    reason: str = ""


# ---------------------------------------------------------------- geometry ---


@dataclass(frozen=True)
class _Geometry:
    """Everything about the carrier the search needs, derived once.

    A receiver is handed the carrier bandwidth, the numerology and the sample
    rate; every other quantity below follows from those three plus the SSB's
    resource-block offset.
    """

    n_rb: int
    mu: int
    dft_size: int
    cyclic_prefix: str
    scs_hz: float
    sample_rate_hz: float
    cp_len: int
    ssb_start_rb: int
    k_ssb: int
    #: First subcarrier of the SS/PBCH block in the carrier's grid.
    ssb_subcarrier: int
    #: Decimation factor for the coarse search, and the DFT size at that rate.
    decimation: int
    decimated_dft: int

    @property
    def symbol_len(self) -> int:
        """Samples in one short-cyclic-prefix OFDM symbol, CP included.

        The SSB never crosses a slot boundary — every candidate first symbol in
        TS 38.213 §4.1 leaves all four symbols inside one slot and away from the
        one symbol per half-subframe that carries the longer CP — so all four
        SSB symbols have this length.
        """
        return self.dft_size + self.cp_len

    @property
    def sync_subcarrier(self) -> int:
        return self.ssb_subcarrier + SYNC_SUBCARRIER_OFFSET


@lru_cache(maxsize=32)
def _geometry(
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    ssb_start_rb: int | None = None,
    k_ssb: int = 0,
    max_cfo_subcarriers: int = DEFAULT_MAX_CFO_SUBCARRIERS,
) -> _Geometry:
    """Derive the search geometry. Memoised: every stage asks for it, and
    building ocudu's modulator just to read a cyclic prefix length is not free."""
    import ocudu_py

    scs_hz = 15e3 * (2**mu)
    n_dft = int(dft_size if dft_size is not None else round(sample_rate_hz / scs_hz))
    if n_dft <= 0 or abs(n_dft * scs_hz - sample_rate_hz) > 1.0:
        raise AcquisitionError(
            f"A sample rate of {sample_rate_hz} Hz is not a whole number of {scs_hz / 1e3:g} kHz "
            "subcarriers; the receiver cannot infer the DFT size. Pass dft_size explicitly."
        )
    if n_dft < n_rb * 12:
        raise AcquisitionError(f"DFT size {n_dft} cannot hold a {n_rb} RB carrier ({n_rb * 12} subcarriers).")

    modulator = ocudu_py.OfdmModulator(
        numerology=mu, bw_rb=n_rb, dft_size=n_dft, cyclic_prefix=cyclic_prefix, scale=1.0, centre_freq_hz=0.0
    )
    # Symbol 1 is never the one carrying the longer cyclic prefix (TS 38.211
    # §5.3.1 gives that to l=0 and l=7*2^mu of each subframe), so this is the CP
    # every SSB symbol has.
    cp_len = int(modulator.symbol_size(1)) - n_dft

    start_rb = ssb_start_rb if ssb_start_rb is not None else (n_rb - SSB_NUM_RB) // 2
    if not 0 <= start_rb <= n_rb - SSB_NUM_RB:
        raise AcquisitionError(
            f"An SSB at resource block {start_rb} does not fit in a {n_rb} RB carrier."
        )

    # The coarse search runs on a decimated copy: the synchronisation signal is
    # 127 subcarriers wide, so carrying the other 3000 through the correlator is
    # pure cost. Keep enough band for the sync signal wherever it sits relative
    # to DC, plus the integer-CFO search range, plus a guard.
    dc = n_rb * 12 // 2
    sync_lo = start_rb * 12 + SYNC_SUBCARRIER_OFFSET - dc
    sync_hi = sync_lo + SYNC_SEQUENCE_LENGTH - 1
    half_band = max(abs(sync_lo), abs(sync_hi)) + max_cfo_subcarriers + _SEARCH_GUARD_SUBCARRIERS
    decimated = 1 << max(8, int(np.ceil(np.log2(2 * half_band))))
    decimated = min(decimated, n_dft)
    decimation = n_dft // decimated

    return _Geometry(
        n_rb=n_rb,
        mu=mu,
        dft_size=n_dft,
        cyclic_prefix=cyclic_prefix,
        scs_hz=scs_hz,
        sample_rate_hz=float(sample_rate_hz),
        cp_len=cp_len,
        ssb_start_rb=start_rb,
        k_ssb=k_ssb,
        ssb_subcarrier=start_rb * 12,
        decimation=decimation,
        decimated_dft=decimated,
    )


# -------------------------------------------------------------- references ---
#
# Rendering an SSB is cheap (about half a millisecond) but the SSS bank is 336 of
# them per N_ID_2, so both banks are memoised at module level and keyed by the
# geometry they were rendered for. Repeated calls on the same carrier are free.

_PSS_TIME_CACHE: dict[tuple, np.ndarray] = {}
_SYNC_FREQ_CACHE: dict[tuple, np.ndarray] = {}


def _render_ssb(pci: int, *, n_rb: int, mu: int, offset_to_point_a: int, k_ssb: int, nof_symbols: int) -> np.ndarray:
    """One SS/PBCH block written into an otherwise empty grid, by ocudu."""
    import ocudu_py

    case = _PATTERN_CASE_BY_MU.get(mu)
    if case is None:
        raise AcquisitionError(f"No SSB pattern case is defined for numerology mu={mu} (TS 38.213 §4.1).")

    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=nof_symbols, nof_subc=n_rb * 12)
    ocudu_py.DownlinkProcessor().ssb(
        grid=grid,
        sfn=0,
        slot_index=1,
        numerology=mu,
        pci=pci,
        beta_pss_db=0.0,
        # The block index, L_max and the MIB drive PBCH and its DMRS only; the
        # PSS and SSS sequences depend on the PCI alone (TS 38.211 §7.4.2), and
        # every symbol but the one wanted is discarded anyway.
        ssb_idx=0,
        l_max=8,
        common_scs_khz=int(15 * (2**mu)),
        subcarrier_offset=k_ssb,
        offset_to_point_a=offset_to_point_a,
        pattern_case=case,
        mib_payload=[0] * 24,
        ports=[0],
        cell_bandwidth_prb=n_rb,
    )
    return grid.to_numpy()[0]


def _sync_frequency_references(n_id_2: int, mu: int) -> tuple[np.ndarray, np.ndarray]:
    """The PSS sequence and all 336 SSS sequences for one ``N_ID_2``.

    Rendered into a 24 RB grid rather than the real carrier: the sequences do
    not depend on the carrier bandwidth or on where the block sits in it, and a
    24 RB render is a fraction of the cost of a 273 RB one, which matters when
    336 of them are needed.
    """
    key = (n_id_2, mu)
    cached = _SYNC_FREQ_CACHE.get(key)
    if cached is None:
        lo = SYNC_SUBCARRIER_OFFSET
        hi = lo + SYNC_SEQUENCE_LENGTH
        pss = _render_ssb(n_id_2, n_rb=24, mu=mu, offset_to_point_a=0, k_ssb=0, nof_symbols=14)[
            2 + PSS_SYMBOL, lo:hi
        ]
        sss = np.empty((336, SYNC_SEQUENCE_LENGTH), dtype=np.complex64)
        for n_id_1 in range(336):
            sss[n_id_1] = _render_ssb(
                3 * n_id_1 + n_id_2, n_rb=24, mu=mu, offset_to_point_a=0, k_ssb=0, nof_symbols=14
            )[2 + SSS_SYMBOL, lo:hi]
        _SYNC_FREQ_CACHE[key] = np.vstack([pss[None, :], sss])
        cached = _SYNC_FREQ_CACHE[key]
    return cached[0], cached[1:]


def sss_references(n_id_2: int, mu: int = 1) -> np.ndarray:
    """All 336 SSS sequences for one ``N_ID_2``, as a ``(336, 127)`` array.

    Row ``n`` is the sequence for ``PCI = 3*n + n_id_2``. Cached; the first call
    for a given ``N_ID_2`` renders 336 SS/PBCH blocks and later ones are free.
    """
    return _sync_frequency_references(int(n_id_2), int(mu))[1]


def pss_reference(
    n_id_2: int,
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    ssb_start_rb: int | None = None,
    k_ssb: int = 0,
) -> np.ndarray:
    """The time-domain PSS waveform for one ``N_ID_2``, cyclic prefix included.

    Produced the way the transmitter produces it: ocudu writes an SS/PBCH block
    for a PCI with the wanted ``PCI mod 3``, every symbol but the PSS is zeroed,
    and ocudu's OFDM modulator turns the result into samples. It therefore
    carries the carrier's real subcarrier mapping — including the frequency
    offset of the block from DC — which is what makes a plain time-domain
    correlation against it valid.
    """
    import ocudu_py

    geom = _geometry(
        sample_rate_hz,
        n_rb,
        mu,
        cyclic_prefix=cyclic_prefix,
        dft_size=dft_size,
        ssb_start_rb=ssb_start_rb,
        k_ssb=k_ssb,
    )
    key = (int(n_id_2), geom.n_rb, geom.mu, geom.dft_size, geom.cyclic_prefix, geom.ssb_start_rb, geom.k_ssb)
    cached = _PSS_TIME_CACHE.get(key)
    if cached is not None:
        return cached

    nof_symbols = 12 if geom.cyclic_prefix == "extended" else 14
    # Place the block at symbol 2, the first candidate position of every SSB
    # pattern case, so its four symbols all sit inside the slot.
    arr = _render_ssb(
        int(n_id_2),
        n_rb=geom.n_rb,
        mu=geom.mu,
        offset_to_point_a=geom.ssb_start_rb * (2**geom.mu),
        k_ssb=geom.k_ssb,
        nof_symbols=nof_symbols,
    )
    arr[: 2 + PSS_SYMBOL] = 0
    arr[2 + PSS_SYMBOL + 1 :] = 0

    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=nof_symbols, nof_subc=geom.n_rb * 12)
    grid.from_numpy(arr[None, :, :])
    modulator = ocudu_py.OfdmModulator(
        numerology=geom.mu,
        bw_rb=geom.n_rb,
        dft_size=geom.dft_size,
        cyclic_prefix=geom.cyclic_prefix,
        # The transmitter's scale: ocudu's modulator saturates to int16, and at
        # 1.0 even this 127-subcarrier symbol would clip.
        scale=modulator_scale(geom.dft_size),
        centre_freq_hz=0.0,
    )
    # Slot 1 of the subframe: at every numerology its symbol 2 has the short
    # cyclic prefix, which is the one an SSB symbol always has.
    slot_in_subframe = 1 if 2**geom.mu > 1 else 0
    samples = np.asarray(modulator.modulate(grid, 0, slot_in_subframe), dtype=np.complex64)
    base = slot_in_subframe * nof_symbols
    start = sum(int(modulator.symbol_size(base + i)) for i in range(2 + PSS_SYMBOL))
    length = int(modulator.symbol_size(base + 2 + PSS_SYMBOL))

    reference = np.array(samples[start : start + length], dtype=np.complex64)
    _PSS_TIME_CACHE[key] = reference
    return reference


# ------------------------------------------------------------- signal maths ---


def _decimate(x: np.ndarray, factor: int) -> np.ndarray:
    """Band-limit to the central 1/factor of the spectrum and downsample.

    Done in the frequency domain rather than with an FIR because it is an exact
    brick wall for the cost of two transforms, and because a decimator that
    aliased the rest of the carrier onto the synchronisation band would raise
    the correlator's noise floor by the decimation factor.
    """
    if factor <= 1:
        return np.ascontiguousarray(x, dtype=np.complex64)
    n = len(x) - len(x) % factor
    if n == 0:
        return np.zeros(0, dtype=np.complex64)
    spectrum = np.fft.fft(x[:n])
    m = n // factor
    kept = np.concatenate([spectrum[: m // 2], spectrum[-(m - m // 2) :]])
    return (np.fft.ifft(kept) / factor).astype(np.complex64)


def _correlate_bank(y: np.ndarray, kernels: np.ndarray) -> np.ndarray:
    """Cross-correlate ``y`` against every row of ``kernels``.

    Overlap-save: the received blocks are transformed once and reused by every
    kernel, which is what makes searching three sequences times twenty-one
    frequency shifts affordable.
    """
    length = kernels.shape[1]
    block = 1 << (2 * length - 1).bit_length()
    hop = block - length + 1
    nblocks = int(np.ceil(len(y) / hop))
    padded = np.zeros(nblocks * hop + length - 1, dtype=np.complex64)
    padded[: len(y)] = y
    windows = padded[np.arange(nblocks)[:, None] * hop + np.arange(block)[None, :]]

    spectra = np.fft.fft(windows, axis=1)
    kernel_spectra = np.fft.fft(np.conj(kernels[:, ::-1]), block, axis=1)
    out = np.empty((kernels.shape[0], nblocks * hop), dtype=np.complex64)
    for i in range(kernels.shape[0]):
        product = np.fft.ifft(spectra * kernel_spectra[i][None, :], axis=1)
        out[i] = product[:, length - 1 : length - 1 + hop].reshape(-1)
    return out[:, : len(y)]


def _running_energy(y: np.ndarray, length: int) -> np.ndarray:
    """``sum |y[m..m+length)|^2`` for every ``m``, by prefix sum."""
    power = np.abs(y) ** 2
    cumulative = np.concatenate([[0.0], np.cumsum(power.astype(np.float64))])
    energy = cumulative[length:] - cumulative[:-length]
    if len(energy) == 0:
        return np.zeros(len(y))
    return np.concatenate([energy, np.full(length - 1, energy[-1])])


def _peak_correlation(y: np.ndarray, reference: np.ndarray, centre: int, span: int) -> tuple[int, float]:
    """Exact, full-rate correlation over a small window; returns (index, metric)."""
    length = len(reference)
    lo = max(0, centre - span)
    hi = min(len(y) - length, centre + span)
    if hi < lo:
        return centre, 0.0
    window = y[lo : hi + length]
    segments = np.lib.stride_tricks.sliding_window_view(window, length)
    corr = segments @ np.conj(reference)
    energy = np.maximum(_running_energy(window, length)[: hi - lo + 1], 1e-30)
    metric = (np.abs(corr) ** 2) / energy
    best = int(np.argmax(metric))
    return lo + best, float(metric[best])


def _shifted(reference: np.ndarray, shift: int, dft_size: int) -> np.ndarray:
    """The reference as it would look under a ``shift``-subcarrier frequency error."""
    if shift == 0:
        return reference
    n = np.arange(len(reference))
    return (reference * np.exp(2j * np.pi * shift * n / dft_size)).astype(np.complex64)


def _derotate(y: np.ndarray, cfo_hz: float, sample_rate_hz: float) -> np.ndarray:
    """Remove a carrier frequency offset.

    The phase ramp is reduced to the unit interval before being scaled by 2*pi:
    over a long record the raw product spends most of its mantissa on the
    integer turn count.
    """
    if cfo_hz == 0.0:
        return np.ascontiguousarray(y, dtype=np.complex64)
    n = np.arange(len(y), dtype=np.float64)
    turns = np.mod(n * (float(cfo_hz) / float(sample_rate_hz)), 1.0)
    return (y * np.exp(-2j * np.pi * turns)).astype(np.complex64)


# ----------------------------------------------------------------- stage 1 ---


def detect_pss(
    samples: np.ndarray,
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    ssb_start_rb: int | None = None,
    k_ssb: int = 0,
    max_cfo_subcarriers: int = DEFAULT_MAX_CFO_SUBCARRIERS,
    max_candidates: int = 8,
) -> list[PssCandidate]:
    """Find the PSS: which of the three sequences, where, at what frequency shift.

    Every ``(N_ID_2, integer frequency shift)`` pair is correlated against the
    whole record. The correlation power is divided by the received window's own
    running energy, so the reported metric is a peak-to-average ratio rather than
    an absolute that scales with the input gain — two records at different levels
    give the same number, and the detection threshold means the same thing on
    both.

    The search runs on a decimated copy of the record and the winner is then
    re-correlated at full rate around its coarse position, which recovers
    sample-accurate timing without paying for a full-rate search over every
    frequency hypothesis. Candidates come back best first.
    """
    geom = _geometry(
        sample_rate_hz,
        n_rb,
        mu,
        cyclic_prefix=cyclic_prefix,
        dft_size=dft_size,
        ssb_start_rb=ssb_start_rb,
        k_ssb=k_ssb,
        max_cfo_subcarriers=max_cfo_subcarriers,
    )
    y = np.ascontiguousarray(samples, dtype=np.complex64)
    references = [
        pss_reference(
            i,
            sample_rate_hz,
            n_rb,
            mu,
            cyclic_prefix=cyclic_prefix,
            dft_size=dft_size,
            ssb_start_rb=ssb_start_rb,
            k_ssb=k_ssb,
        )
        for i in range(3)
    ]
    if len(y) < len(references[0]):
        return []

    factor = geom.decimation
    decimated = _decimate(y, factor)
    short_refs = [_decimate(r, factor) for r in references]
    short_len = len(short_refs[0])
    if len(decimated) < short_len:
        return []

    shifts = np.arange(-max_cfo_subcarriers, max_cfo_subcarriers + 1)
    n = np.arange(short_len)
    kernels = np.empty((3 * len(shifts), short_len), dtype=np.complex64)
    hypotheses: list[tuple[int, int]] = []
    for i in range(3):
        for shift in shifts:
            kernels[len(hypotheses)] = short_refs[i] * np.exp(2j * np.pi * shift * n / geom.decimated_dft)
            hypotheses.append((i, int(shift)))

    corr = _correlate_bank(decimated, kernels)
    energy = _running_energy(decimated, short_len)
    # Floor the window energy: a record that starts with the zero-fill of a
    # timing offset would otherwise divide a zero numerator by a zero energy.
    energy = np.maximum(energy, 0.01 * float(energy.mean()) + 1e-30)
    reference_energy = float(np.sum(np.abs(short_refs[0]) ** 2)) or 1.0
    surface = (np.abs(corr) ** 2) / (energy[None, :] * reference_energy)
    average = float(surface.mean()) or 1e-30

    peaks = surface.max(axis=1)
    order = np.argsort(peaks)[::-1][:max_candidates]
    candidates: list[PssCandidate] = []
    for row in order:
        i, shift = hypotheses[int(row)]
        coarse = int(np.argmax(surface[int(row)])) * factor
        # Refine at full rate: the decimated grid only locates the peak to
        # within one decimated sample, and PSS timing is worth more than that.
        exact, _ = _peak_correlation(y, _shifted(references[i], shift, geom.dft_size), coarse, 2 * factor)
        candidates.append(
            PssCandidate(
                n_id_2=i,
                sample_index=exact,
                subcarrier_shift=shift,
                metric=float(peaks[int(row)] / average),
            )
        )
    return candidates


# ----------------------------------------------------------------- stage 2 ---


def estimate_fractional_cfo(
    samples: np.ndarray,
    sample_index: int,
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    nof_symbols: int = SSB_NUM_SYMBOLS,
) -> float:
    """Fractional carrier frequency offset from the cyclic prefix, in Hz.

    The cyclic prefix is a copy of the symbol's own tail one DFT period earlier,
    so with ``y[n] = x[n]exp(j2*pi*f*n/fs)`` the product ``y[n]conj(y[n+N])``
    has phase ``-2*pi*f*N/fs = -2*pi*f/SCS`` whatever the data was. Summing the
    product over several symbols before taking the angle averages the noise in
    the complex plane rather than in the (wrapping) phase.

    Only the four symbols of the SS/PBCH block are used. Walking further would
    eventually cross the one symbol per half-subframe that carries a longer
    cyclic prefix (TS 38.211 §5.3.1) and start correlating the wrong samples.

    The estimate is unambiguous only within +/-SCS/2 — a full turn of phase is a
    whole subcarrier. Resolving the rest is :func:`search_integer_cfo`'s job.
    """
    geom = _geometry(sample_rate_hz, n_rb, mu, cyclic_prefix=cyclic_prefix, dft_size=dft_size)
    y = np.ascontiguousarray(samples, dtype=np.complex64)
    accumulator = 0j
    for i in range(nof_symbols):
        start = sample_index + i * geom.symbol_len
        if start < 0 or start + geom.symbol_len > len(y):
            break
        cp = y[start : start + geom.cp_len]
        tail = y[start + geom.dft_size : start + geom.dft_size + geom.cp_len]
        accumulator += complex(np.vdot(tail, cp))
    if accumulator == 0:
        return 0.0
    return float(-np.angle(accumulator) * geom.scs_hz / (2 * np.pi))


def search_integer_cfo(
    samples: np.ndarray,
    sample_index: int,
    n_id_2: int,
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    ssb_start_rb: int | None = None,
    k_ssb: int = 0,
    max_cfo_subcarriers: int = DEFAULT_MAX_CFO_SUBCARRIERS,
) -> tuple[int, float]:
    """Whole subcarriers of residual offset at a located PSS. Returns (shift, metric).

    Assumes the fractional part has already been removed, so what is left is an
    integer number of subcarriers. Re-running the PSS correlation once per
    hypothesis would work; instead note that

        ``C(k) = sum_n y[n] conj(r[n]) exp(-j2*pi*k*n/N)``

    is exactly the DFT of ``y * conj(r)``, so one transform of the PSS symbol's
    useful part yields *every* integer shift at once — including ones far outside
    the requested range, which is why the returned metric is a peak-to-average
    over the whole transform.
    """
    geom = _geometry(
        sample_rate_hz, n_rb, mu, cyclic_prefix=cyclic_prefix, dft_size=dft_size, ssb_start_rb=ssb_start_rb, k_ssb=k_ssb
    )
    reference = pss_reference(
        n_id_2,
        sample_rate_hz,
        n_rb,
        mu,
        cyclic_prefix=cyclic_prefix,
        dft_size=dft_size,
        ssb_start_rb=ssb_start_rb,
        k_ssb=k_ssb,
    )
    body_start = sample_index + geom.cp_len
    if body_start < 0 or body_start + geom.dft_size > len(samples):
        return 0, 0.0
    body = np.asarray(samples[body_start : body_start + geom.dft_size], dtype=np.complex64)
    spectrum = np.abs(np.fft.fft(body * np.conj(reference[geom.cp_len : geom.cp_len + geom.dft_size])))

    bins = np.concatenate(
        [np.arange(0, max_cfo_subcarriers + 1), np.arange(geom.dft_size - max_cfo_subcarriers, geom.dft_size)]
    )
    best = int(bins[int(np.argmax(spectrum[bins]))])
    shift = best if best <= max_cfo_subcarriers else best - geom.dft_size
    average = float(spectrum.mean()) or 1e-30
    return shift, float(spectrum[best] / average)


def _residual_cfo(
    samples: np.ndarray, sample_index: int, reference: np.ndarray, geom: _Geometry
) -> float:
    """Data-aided residual offset from the two halves of the PSS symbol.

    The cyclic-prefix estimate only sees ``cp_len`` samples per symbol; this one
    sees the whole PSS. Correlating each half of the symbol against the matching
    half of the reference and differencing the two phases gives
    ``angle = pi*df/SCS``, unambiguous within +/-SCS — enough to absorb an
    integer search that landed one bin out.
    """
    start = sample_index + geom.cp_len
    if start < 0 or start + geom.dft_size > len(samples):
        return 0.0
    body = np.asarray(samples[start : start + geom.dft_size], dtype=np.complex64)
    ref = reference[geom.cp_len : geom.cp_len + geom.dft_size]
    half = geom.dft_size // 2
    first = complex(np.vdot(ref[:half], body[:half]))
    second = complex(np.vdot(ref[half:], body[half:]))
    if first == 0 or second == 0:
        return 0.0
    return float(np.angle(second * np.conj(first)) * geom.scs_hz / np.pi)


# ----------------------------------------------------------------- stage 3 ---


@lru_cache(maxsize=8)
def _demodulator(geom: _Geometry):
    import ocudu_py

    return ocudu_py.OfdmDemodulator(
        numerology=geom.mu,
        bw_rb=geom.n_rb,
        dft_size=geom.dft_size,
        cyclic_prefix=geom.cyclic_prefix,
        nof_samples_window_offset=0,
        # Inverts the transmitter's modulator scale and ocudu's unnormalised DFT
        # pair, returning the grid at the amplitude it was transmitted with. See
        # generate/iq.py.
        scale=demodulator_scale(geom.dft_size),
        centre_freq_hz=0.0,
    )


def _demodulate_symbol(y: np.ndarray, start: int, geom: _Geometry) -> np.ndarray:
    """One OFDM symbol at an arbitrary sample offset, through ocudu's demodulator.

    ``demodulate_symbol`` exists for exactly this: before the frame boundary is
    known a receiver cannot address whole slots, but it can hand over one
    symbol's worth of samples. Symbol index 1 is used because it has the short
    cyclic prefix that every SSB symbol has; the index selects the CP length and
    the row written, nothing else.
    """
    import ocudu_py

    demodulator = _demodulator(geom)
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=2, nof_subc=geom.n_rb * 12)
    grid.set_all_zero()
    demodulator.demodulate_symbol(grid, np.ascontiguousarray(y[start : start + geom.symbol_len]), 0, 1)
    return grid.to_numpy()[0, 1, :]


def detect_sss(
    samples: np.ndarray,
    sample_index: int,
    n_id_2: int,
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    ssb_start_rb: int | None = None,
    k_ssb: int = 0,
    smoothing: int = 5,
) -> tuple[int, float]:
    """Resolve ``N_ID_1`` from the SSS. Returns ``(n_id_1, metric)``.

    The SSS is the block's third symbol (TS 38.211 Table 7.4.3.1-1), on the same
    127 subcarriers as the PSS. Both symbols are demodulated; the PSS gives a
    per-subcarrier channel estimate, which is smoothed and used to equalise the
    SSS. That matters for two reasons that have nothing to do with fading: any
    residual timing error appears as a phase ramp across the 127 subcarriers,
    and the channel carries an arbitrary phase — either would wreck a coherent
    correlation, and both are common to the two symbols.

    The equalised symbol is then matched against all 336 candidate sequences and
    ``PCI = 3*N_ID_1 + N_ID_2`` follows (TS 38.211 §7.4.2.1). The metric is the
    winner's correlation power over the mean across all 336, so it says how
    decisive the choice was rather than how strong the signal was.
    """
    geom = _geometry(
        sample_rate_hz, n_rb, mu, cyclic_prefix=cyclic_prefix, dft_size=dft_size, ssb_start_rb=ssb_start_rb, k_ssb=k_ssb
    )
    y = np.ascontiguousarray(samples, dtype=np.complex64)
    sss_start = sample_index + SSS_SYMBOL * geom.symbol_len
    if sample_index < 0 or sss_start + geom.symbol_len > len(y):
        return 0, 0.0

    lo = geom.sync_subcarrier
    hi = lo + SYNC_SEQUENCE_LENGTH
    received_pss = _demodulate_symbol(y, sample_index, geom)[lo:hi]
    received_sss = _demodulate_symbol(y, sss_start, geom)[lo:hi]

    pss_ref, sss_bank = _sync_frequency_references(int(n_id_2), geom.mu)
    channel = received_pss * np.conj(pss_ref) / (np.abs(pss_ref) ** 2 + 1e-12)
    if smoothing > 1:
        channel = np.convolve(channel, np.ones(smoothing) / smoothing, mode="same")

    # Matched-filter equalisation rather than zero-forcing: dividing by a deep
    # fade would amplify that subcarrier's noise into the correlation.
    equalised = received_sss * np.conj(channel)
    scores = np.abs(np.conj(sss_bank) @ equalised) ** 2
    n_id_1 = int(np.argmax(scores))
    average = float(scores.mean()) or 1e-30
    return n_id_1, float(scores[n_id_1] / average)


# --------------------------------------------------------------- the whole ---


def acquire(
    samples: np.ndarray,
    sample_rate_hz: float,
    n_rb: int,
    mu: int,
    *,
    cyclic_prefix: str = "normal",
    dft_size: int | None = None,
    ssb_start_rb: int | None = None,
    k_ssb: int = 0,
    max_cfo_subcarriers: int = DEFAULT_MAX_CFO_SUBCARRIERS,
    threshold: float = DETECTION_THRESHOLD,
) -> AcquisitionResult:
    """Find the cell in a record of baseband samples.

    PSS -> timing -> CFO -> SSS -> PCI, in that order, with nothing supplied but
    the carrier's geometry. Returns ``found=False`` rather than a plausible
    fiction when the correlation peak does not clear ``threshold``.
    """
    y = np.ascontiguousarray(samples, dtype=np.complex64)
    geom = _geometry(
        sample_rate_hz,
        n_rb,
        mu,
        cyclic_prefix=cyclic_prefix,
        dft_size=dft_size,
        ssb_start_rb=ssb_start_rb,
        k_ssb=k_ssb,
        max_cfo_subcarriers=max_cfo_subcarriers,
    )
    common: dict[str, Any] = dict(
        cyclic_prefix=cyclic_prefix, dft_size=dft_size, ssb_start_rb=ssb_start_rb, k_ssb=k_ssb
    )

    candidates = detect_pss(
        y, sample_rate_hz, n_rb, mu, max_cfo_subcarriers=max_cfo_subcarriers, **common
    )
    if not candidates:
        return AcquisitionResult(found=False, reason="The record is shorter than one OFDM symbol.")
    if candidates[0].metric < threshold:
        return AcquisitionResult(
            found=False,
            correlation_metric=candidates[0].metric,
            candidates=candidates,
            reason=(
                f"Best PSS correlation {candidates[0].metric:.1f} is below the detection threshold "
                f"{threshold:.1f}; this record does not contain a cell the receiver can lock to."
            ),
        )

    # Take the best candidate whose whole SS/PBCH block is inside the record —
    # a peak in the last few symbols has a PSS but no SSS to read.
    span = SSB_NUM_SYMBOLS * geom.symbol_len
    best = next((c for c in candidates if 0 <= c.sample_index and c.sample_index + span <= len(y)), None)
    if best is None or best.metric < threshold:
        return AcquisitionResult(
            found=False,
            correlation_metric=candidates[0].metric,
            candidates=candidates,
            reason="A PSS was found too close to the end of the record for the rest of the block to be read.",
        )

    # Everything from here is local to the block, so work on a slice rather than
    # rotating a million samples three times over.
    margin = 4 * geom.symbol_len
    lo = max(0, best.sample_index - margin)
    hi = min(len(y), best.sample_index + span + margin)
    window = y[lo:hi].copy()
    index = best.sample_index - lo

    fractional = estimate_fractional_cfo(window, index, sample_rate_hz, n_rb, mu, cyclic_prefix=cyclic_prefix, dft_size=dft_size)
    window = _derotate(window, fractional, geom.sample_rate_hz)

    reference = pss_reference(best.n_id_2, sample_rate_hz, n_rb, mu, **common)
    index, _ = _peak_correlation(
        window, _shifted(reference, best.subcarrier_shift, geom.dft_size), index, geom.cp_len // 2
    )
    integer, _ = search_integer_cfo(
        window, index, best.n_id_2, sample_rate_hz, n_rb, mu, max_cfo_subcarriers=max_cfo_subcarriers, **common
    )
    window = _derotate(window, integer * geom.scs_hz, geom.sample_rate_hz)

    index, _ = _peak_correlation(window, reference, index, geom.cp_len // 2)
    residual = _residual_cfo(window, index, reference, geom)
    window = _derotate(window, residual, geom.sample_rate_hz)

    n_id_1, sss_metric = detect_sss(window, index, best.n_id_2, sample_rate_hz, n_rb, mu, **common)

    return AcquisitionResult(
        found=True,
        pci=3 * n_id_1 + best.n_id_2,
        n_id_1=n_id_1,
        n_id_2=best.n_id_2,
        sample_index=lo + index,
        cfo_hz=fractional + integer * geom.scs_hz + residual,
        correlation_metric=best.metric,
        sss_metric=sss_metric,
        fractional_cfo_hz=fractional,
        integer_cfo_subcarriers=integer,
        candidates=candidates,
    )
