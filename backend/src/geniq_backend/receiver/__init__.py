"""The UE-side receiver: reading a generated waveform back without being told what it is.

``acquisition`` finds the cell — PSS timing, carrier frequency offset, SSS and
so the physical cell identity — from samples alone. ``pbch`` turns the block it
found into a MIB. ``dlsch`` decodes a shared-channel transport block.
"""

from __future__ import annotations

from .pbch import PbchResult, decode_pbch, decode_pbch_blind
from .acquisition import (
    DETECTION_THRESHOLD,
    SSB_NUM_RB,
    AcquisitionError,
    AcquisitionResult,
    PssCandidate,
    acquire,
    detect_pss,
    detect_sss,
    estimate_fractional_cfo,
    pss_reference,
    search_integer_cfo,
    sss_references,
)

__all__ = [
    "DETECTION_THRESHOLD",
    "PbchResult",
    "decode_pbch",
    "decode_pbch_blind",
    "SSB_NUM_RB",
    "AcquisitionError",
    "AcquisitionResult",
    "PssCandidate",
    "acquire",
    "detect_pss",
    "detect_sss",
    "estimate_fractional_cfo",
    "pss_reference",
    "search_integer_cfo",
    "sss_references",
]
