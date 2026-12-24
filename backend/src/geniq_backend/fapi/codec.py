"""The binary FAPI artifact: file framing, encode, decode, verify.

Layout — little-endian throughout:

===========  ======  ====================================================
Offset       Size    Field
===========  ======  ====================================================
0            8       magic ``GENQFAPI``
8            2       format version, major
10           2       format version, minor
12           4       schema digest (see :attr:`~...wire.WireType.signature`)
16           4       payload length in bytes
20           n       the projection, per :data:`...schema.PROJECTION`
===========  ======  ====================================================

The digest is what makes the artifact safe to hand around: a decoder built
against a different field table refuses the file outright instead of walking
off the end of a struct and reporting plausible nonsense.

What this is *not* is SCF 222.10 packed wire format — see
``docs/design/backend.md``. The SCF field tables were not available to this
project, and a codec that claimed to be SCF while guessing offsets would be
worse than one that is honest about its own framing.
"""

from __future__ import annotations

import hashlib
import struct as _struct
from pathlib import Path
from typing import Any, NamedTuple

from .schema import PROJECTION
from .wire import Reader, WireError, Writer

MAGIC = b"GENQFAPI"
VERSION_MAJOR = 1
VERSION_MINOR = 0
_HEADER_FMT = "<8sHHII"
HEADER_SIZE = _struct.calcsize(_HEADER_FMT)


def schema_digest() -> int:
    """Stable 32-bit digest of the projection's field layout."""
    return int.from_bytes(hashlib.sha256(PROJECTION.signature.encode("utf-8")).digest()[:4], "little")


# ---- Canonicalisation ----


def canonicalize(projection: dict[str, Any]) -> dict[str, Any]:
    """Return the projection in the exact form the codec round-trips.

    The codec applies one normalisation: hex payloads are stored as bytes and
    re-emitted lowercase, so a document carrying uppercase hex decodes to the
    lowercase spelling. That is the *only* difference between input and output,
    and naming it here keeps the round-trip claim precise — ``decode(encode(x))``
    equals ``canonicalize(x)`` exactly, for every ``x``, with no tolerances.

    Everything else is preserved bit for bit, including whether a number was
    written as ``20`` or ``20.0`` and the ordering of ``nrofCandidates``.
    """
    def walk(node: Any) -> Any:
        if isinstance(node, dict):
            return {k: (v.lower() if k == "payloadHex" and isinstance(v, str) else walk(v)) for k, v in node.items()}
        if isinstance(node, list):
            return [walk(v) for v in node]
        return node

    return walk(projection)


# ---- Encode / decode ----


def encode(projection: dict[str, Any]) -> bytes:
    """Encode a FAPI projection to the binary artifact."""
    body = Writer()
    PROJECTION.encode(body, projection)
    payload = body.getvalue()
    header = _struct.pack(_HEADER_FMT, MAGIC, VERSION_MAJOR, VERSION_MINOR, schema_digest(), len(payload))
    return header + payload


def decode(data: bytes) -> dict[str, Any]:
    """Decode a binary artifact back into a FAPI projection."""
    if len(data) < HEADER_SIZE:
        raise WireError(f"Artifact is {len(data)} bytes; the header alone is {HEADER_SIZE}.")
    magic, major, minor, digest, length = _struct.unpack(_HEADER_FMT, data[:HEADER_SIZE])
    if magic != MAGIC:
        raise WireError(f"Not a geniq FAPI artifact (magic {magic!r}).")
    if major != VERSION_MAJOR:
        raise WireError(f"Artifact format {major}.{minor} is not readable by this backend ({VERSION_MAJOR}.{VERSION_MINOR}).")
    expected = schema_digest()
    if digest != expected:
        raise WireError(
            f"Artifact was written against a different FAPI field table "
            f"(digest {digest:08x}, this backend {expected:08x}). Regenerate it."
        )
    body = data[HEADER_SIZE:]
    if len(body) != length:
        raise WireError(f"Artifact declares a {length}-byte payload but carries {len(body)}.")

    reader = Reader(body)
    projection = PROJECTION.decode(reader)
    if not reader.at_end():
        raise WireError(f"{reader.remaining} trailing bytes after the projection.")
    return projection


def write(path: str | Path, projection: dict[str, Any]) -> Path:
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(encode(projection))
    return out


def read(path: str | Path) -> dict[str, Any]:
    return decode(Path(path).read_bytes())


# ---- Verification ----


class Mismatch(NamedTuple):
    """One difference between the source projection and a decoded artifact."""

    path: str
    expected: Any
    actual: Any

    def __str__(self) -> str:
        return f"{self.path}: expected {self.expected!r}, got {self.actual!r}"


def diff(expected: Any, actual: Any, path: str = "fapi") -> list[Mismatch]:
    """Structural difference between two projections, deepest-first.

    Compares types as well as values, so ``20`` and ``20.0`` are reported rather
    than quietly considered equal — that distinction is exactly what the tagged
    number encoding exists to preserve.
    """
    out: list[Mismatch] = []
    if type(expected) is not type(actual) and not (isinstance(expected, dict) and isinstance(actual, dict)):
        return [Mismatch(path, expected, actual)]

    if isinstance(expected, dict):
        for key in expected.keys() | actual.keys():
            if key not in expected:
                out.append(Mismatch(f"{path}.{key}", "<absent>", actual[key]))
            elif key not in actual:
                out.append(Mismatch(f"{path}.{key}", expected[key], "<absent>"))
            else:
                out.extend(diff(expected[key], actual[key], f"{path}.{key}"))
    elif isinstance(expected, list):
        if len(expected) != len(actual):
            out.append(Mismatch(f"{path}[]", f"{len(expected)} items", f"{len(actual)} items"))
        for i, (e, a) in enumerate(zip(expected, actual)):
            out.extend(diff(e, a, f"{path}[{i}]"))
    elif expected != actual:
        out.append(Mismatch(path, expected, actual))
    return out


def verify(projection: dict[str, Any], data: bytes) -> list[Mismatch]:
    """Check that ``data`` decodes back to ``projection``.

    Returns the mismatches; an empty list means the artifact reproduces its
    source exactly. Compares against :func:`canonicalize` rather than the raw
    input, so the one normalisation the codec applies is stated up front instead
    of showing up as a spurious failure.
    """
    return diff(canonicalize(projection), decode(data))
