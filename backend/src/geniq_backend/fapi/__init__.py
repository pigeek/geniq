"""The FAPI artifact: a binary encoding of the waveform document's projection.

``codec`` is the entry point — :func:`~geniq_backend.fapi.codec.encode`,
:func:`~geniq_backend.fapi.codec.decode` and
:func:`~geniq_backend.fapi.codec.verify`. ``schema`` holds the field tables and
``wire`` the primitives they compose.
"""

from .codec import (
    HEADER_SIZE,
    MAGIC,
    VERSION_MAJOR,
    VERSION_MINOR,
    Mismatch,
    canonicalize,
    decode,
    diff,
    encode,
    read,
    schema_digest,
    verify,
    write,
)
from .wire import WireError

__all__ = [
    "HEADER_SIZE",
    "MAGIC",
    "VERSION_MAJOR",
    "VERSION_MINOR",
    "Mismatch",
    "WireError",
    "canonicalize",
    "decode",
    "diff",
    "encode",
    "read",
    "schema_digest",
    "verify",
    "write",
]
