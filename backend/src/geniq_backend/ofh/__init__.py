"""The Open Fronthaul artifact: O-RAN 7.2x C-plane and U-plane in a pcap.

A capture that can be replayed to a radio, and read back to prove it carries the
resource grid it was generated from.

The message bytes are ocudu's — its C-plane and U-plane builders, its eCPRI
packet builder, its block floating point compressor — and so is the parse on the
way back. What lives here is the part ocudu has no opinion about: which messages
a slot needs, what order they go in, when each one would have been transmitted,
and how they are framed into Ethernet.
"""

from .capture import (
    OfhConfig,
    configured_gain,
    OfhVerificationResult,
    SlotCapture,
    generate_ofh_capture,
    read_ofh_capture,
    verify_ofh_capture,
    write_ofh_capture,
)

__all__ = [
    "OfhConfig",
    "configured_gain",
    "OfhVerificationResult",
    "SlotCapture",
    "generate_ofh_capture",
    "read_ofh_capture",
    "verify_ofh_capture",
    "write_ofh_capture",
]
