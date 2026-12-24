"""The channel between the generated waveform and the receiver under test.

Two layers, deliberately separate. :mod:`~geniq_backend.channel.impairments`
holds the front-end errors a receiver must estimate and correct — frequency
offset, timing offset, gain, noise — and :mod:`~geniq_backend.channel.fading`
holds the 3GPP TDL multipath profiles that make the channel frequency selective.

Both are pure numpy and both are reproducible from a seed, because a receiver
failure is only worth reporting if it can be replayed.
"""

from __future__ import annotations

from .fading import TDL_PROFILES, TdlChannel, TdlProfile, apply_tdl_fading, get_profile
from .impairments import (
    apply_awgn,
    apply_cfo,
    apply_gain,
    apply_impairments,
    apply_timing_offset,
    fractional_delay_taps,
    mean_power,
)

__all__ = [
    "TDL_PROFILES",
    "TdlChannel",
    "TdlProfile",
    "apply_awgn",
    "apply_cfo",
    "apply_gain",
    "apply_impairments",
    "apply_tdl_fading",
    "apply_timing_offset",
    "fractional_delay_taps",
    "get_profile",
    "mean_power",
]
