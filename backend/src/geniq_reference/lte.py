"""Where an LTE carrier has its cell-specific reference signals (TS 36.211 §6.10.1).

A PDSCH is mapped around them (TS 38.214 §5.1.4.2). The descriptions are the
RateMatchPatternLTE-CRS and EUTRA-MBSFN-SubframeConfig of TS 38.331.
"""

from __future__ import annotations

from typing import Any

#: Subframes the bits of subframeAllocation1 and subframeAllocation2 are for (TS 36.331, MBSFN-SubframeConfig).
MBSFN_SUBFRAMES = {"FDD": ((1, 2, 3, 6, 7, 8), (4, 9)), "TDD": ((3, 4, 7, 8, 9), ())}


def mbsfn_subframes(pattern: dict[str, Any], duplex_mode: str, frame: int) -> set[int]:
    """The MBSFN subframes of one radio frame."""
    out: set[int] = set()
    for entry in pattern.get("mbsfn", []):
        for bits, subframes in zip(
            (entry["allocation1"], entry.get("allocation2") or ""), MBSFN_SUBFRAMES[duplex_mode], strict=True
        ):
            nof_frames = 4 if len(bits) in (8, 24) else 1
            for i in range(nof_frames):
                if (frame - i) % entry["period"] == entry["offset"] % entry["period"]:
                    out |= {n for j, n in enumerate(subframes) if bits[i * len(subframes) + j : i * len(subframes) + j + 1] == "1"}
    return out


def crs_elements(
    pattern: dict[str, Any], duplex_mode: str, frame: int, subframe: int, nof_symbols: int = 14
) -> set[tuple[int, int]]:
    """(symbol of the subframe, 15 kHz subcarrier from Point A) of every CRS element, on all its ports."""
    n_rb, v_shift = int(pattern["carrierBandwidthDL"]), int(pattern["vShift"])
    per_slot = nof_symbols // 2
    mbsfn = subframe in mbsfn_subframes(pattern, duplex_mode, frame)
    # Only the non-MBSFN region has CRS: the first symbols, two of them where there are four ports (Table 6.7-1).
    region = (2 if pattern["nrofCrsPorts"] == 4 else 1) if mbsfn else nof_symbols

    out = set()
    for n_s in (0, 1):
        for port in range(int(pattern["nrofCrsPorts"])):
            for symbol in (0, per_slot - 3) if port in (0, 1) else (1,):
                v = {0: 0 if symbol == 0 else 3, 1: 3 if symbol == 0 else 0, 2: 3 * n_s, 3: 3 + 3 * n_s}[port]
                if n_s * per_slot + symbol >= region:
                    continue
                for m in range(2 * n_rb):
                    k = 6 * m + (v + v_shift) % 6
                    # §6.12: the lower half ends just below the centre, the upper starts just above it.
                    offset = k - 6 * n_rb if k < 6 * n_rb else k - 6 * n_rb + 1
                    out.add((n_s * per_slot + symbol, int(pattern["carrierFreqDL"]) + offset))
    return out
