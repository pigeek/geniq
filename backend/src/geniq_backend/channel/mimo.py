"""Spatial MIMO channel: an N_rx × N_tx matrix applied to the antenna ports.

See ``docs/design/mimo-4t4r.md``. The transmit
grid has one port per spatial layer (identity precoding, see the ``pdsch``
binding); this mixes those N_tx ports into N_rx receive antennas.

Applied in the **frequency domain**, per resource element: for a
frequency-flat channel a single matrix multiplies every RE; for a
frequency-selective (TDL) channel the matrix is ``H(f)`` per subcarrier. Both
are exact for a channel whose delay spread fits inside the cyclic prefix, and
neither needs a time-domain convolution. Spatial correlation (TS 38.901 §7.3) is
not modelled — the taps are i.i.d., which is the worst case for layer
separation and the right place to start.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from geniq_backend.channel.fading import get_profile


@dataclass
class MimoChannel:
    """A MIMO channel: either a frequency-flat ``nof_rx × nof_tx`` matrix or a
    frequency-selective ``nof_rx × nof_tx × nof_subc`` response ``H(f)``."""

    matrix: np.ndarray  # (nof_rx, nof_tx) flat, or (nof_rx, nof_tx, nof_subc)

    @property
    def nof_rx(self) -> int:
        return int(self.matrix.shape[0])

    @property
    def nof_tx(self) -> int:
        return int(self.matrix.shape[1])

    @property
    def selective(self) -> bool:
        """True if the channel varies across frequency (a 3-D ``H(f)``)."""
        return self.matrix.ndim == 3

    @classmethod
    def rayleigh(cls, nof_tx: int, nof_rx: int, *, seed: int = 0) -> "MimoChannel":
        """An i.i.d. complex-Gaussian (Rayleigh) flat channel, unit variance per
        entry — invertible with probability one, so zero-forcing separates the
        layers exactly in the noiseless case."""
        rng = np.random.default_rng(seed)
        h = (rng.standard_normal((nof_rx, nof_tx)) + 1j * rng.standard_normal((nof_rx, nof_tx)))
        return cls((h / np.sqrt(2.0)).astype(np.complex64))

    @classmethod
    def tdl(
        cls,
        nof_tx: int,
        nof_rx: int,
        nof_subc: int,
        scs_hz: float,
        *,
        profile: str = "TDL-C",
        delay_spread_ns: float = 100.0,
        seed: int = 0,
    ) -> "MimoChannel":
        """A frequency-selective TS 38.901 TDL channel, ``H(f)`` per subcarrier.

        Each tap gets an i.i.d. complex-Gaussian gain per (rx, tx) pair scaled by
        its power; the frequency response at subcarrier ``k`` is
        ``H[r,t,k] = Σ_l a[r,t,l]·exp(-j2π k·Δf·τ_l)``. Per-tap power sums to one
        so the wideband channel is unit-average-power. The RMS delay spread is
        held well inside the cyclic prefix, so the response is smooth over an RB
        and the RB-wise receiver channel estimate tracks it."""
        # Reuse the verified TS 38.901 tap tables (fading.py); scale a normalised
        # profile to the requested RMS delay spread.
        prof = get_profile(profile)
        if prof.is_normalised:
            prof = prof.scaled(delay_spread_ns)
        rng = np.random.default_rng(seed)
        delays = prof.delays_ns() * 1e-9  # seconds
        lin = prof.linear_powers()  # sums to 1
        n_tap = prof.num_taps
        # Per-tap complex gain a[r,t,l] ~ CN(0, power_l).
        a = (rng.standard_normal((nof_rx, nof_tx, n_tap))
             + 1j * rng.standard_normal((nof_rx, nof_tx, n_tap))) / np.sqrt(2.0)
        a = a * np.sqrt(lin)[None, None, :]
        # H(f): subcarrier k at frequency k·Δf (baseband bins 0..nof_subc-1).
        k = np.arange(nof_subc)
        phase = np.exp(-2j * np.pi * np.outer(k, delays) * scs_hz)  # (subc, tap)
        h = np.einsum("rtl,kl->rtk", a, phase).astype(np.complex64)  # (rx, tx, subc)
        return cls(h)

    def apply(self, tx_grid: np.ndarray) -> np.ndarray:
        """Mix a ``(nof_tx, symbols, subc)`` transmit grid into a
        ``(nof_rx, symbols, subc)`` receive grid. Flat: ``rx[r] = Σ_p H[r,p]·tx[p]``;
        selective: the mixing matrix is per subcarrier, ``H[r,p,c]``."""
        if tx_grid.shape[0] != self.nof_tx:
            raise ValueError(f"channel is {self.nof_tx}-port but grid has {tx_grid.shape[0]}")
        if self.selective:
            if self.matrix.shape[2] != tx_grid.shape[2]:
                raise ValueError(
                    f"channel has {self.matrix.shape[2]} subcarriers, grid has {tx_grid.shape[2]}"
                )
            return np.einsum("rpc,psc->rsc", self.matrix, tx_grid).astype(np.complex64)
        return np.einsum("rp,psc->rsc", self.matrix, tx_grid).astype(np.complex64)
