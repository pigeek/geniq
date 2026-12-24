"""The cyclic prefix that an uplink channel of shared spectrum extends into the gap before it (TS 38.211 §5.3.1).

It is on no resource element: it is what the channel's first symbol would have been, had it begun earlier. So this gives
the signal at any point in time. Times are in units of κ·T_c = 1/30.72 MHz and count from the start of the slot's
subframe.
"""

from __future__ import annotations

from math import ceil, pi
from typing import Any

import numpy as np

from .slot import generate_uplink_slot

#: κ (§4.1).
KAPPA = 64


def symbol_times(mu: int, symbol: int, extended: bool) -> tuple[float, float]:
    """When a symbol of a subframe starts, and when its useful part does. Negative symbols are in the subframe before."""
    if extended:
        return symbol * (2048 + 512) / 2**mu, (symbol * (2048 + 512) + 512) / 2**mu
    half = 7 * 2**mu
    start = symbol * (2048 + 144) / 2**mu + 16 * ceil(symbol / half)
    return start, start + 144 / 2**mu + (16 if symbol % half == 0 else 0)


def signal(document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any], times: np.ndarray, *, seed: int = 0) -> np.ndarray:
    """[antenna port][time] of the extension alone, where an element of amplitude 1 adds e^(j2πft)."""
    cell = document["fapi"]["cellConfig"]
    mu, extended = int(cell["mu"]), cell["CyclicPrefix"] == "extended"
    grid = generate_uplink_slot(document, {**slot, "ulTti": {"nPDUs": 1, "pdus": [pdu]}}, seed=seed)
    first = int(pdu["timeStartPosition" if pdu["pduType"] == "SRS" else "StartSymbolIndex"])
    in_subframe = int(slot["Slot"]) % 2**mu * grid.shape[1] + first
    start, useful = symbol_times(mu, in_subframe, extended)
    # Subcarrier 0 is half a carrier below its centre.
    frequencies = (np.arange(grid.shape[2]) - grid.shape[2] // 2) * 15 * 2**mu

    out = np.zeros((len(grid), len(times)), dtype=complex)
    sent = np.flatnonzero((times >= start - int(pdu.get("cpExtensionTc", 0)) / KAPPA) & (times < start))
    # One unit of time is 1/30720 ms, so kHz times it is 1/30720 of a cycle.
    waves = np.exp(2j * pi * np.outer(times[sent] - useful, frequencies) / 30720)
    out[:, sent] = (waves @ grid[:, first, :].T).T
    return out
