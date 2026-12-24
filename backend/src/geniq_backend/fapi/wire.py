"""Primitive readers and writers for the binary FAPI artifact.

Everything is little-endian. The types here are deliberately few — the schema in
:mod:`geniq_backend.fapi.schema` composes them rather than adding new ones, so
there is one place where a byte hits the stream.

**Numbers.** JSON does not distinguish 0 from 0.0, and the projection genuinely
emits both: ``epreDbm`` comes out as ``20`` while ``targetCodeRate`` comes out as
``0.75390625``. Encoding a field like that as a fixed-width float would decode
back to ``20.0`` and break the byte-for-byte round-trip the artifact is supposed
to guarantee. So :data:`NUM` is tagged — one discriminator byte, then either an
int64 or a float64 — and structurally-integral fields (indices, counts, sizes)
use the fixed-width integer types where no ambiguity exists.
"""

from __future__ import annotations

import struct
from typing import Any, Callable

__all__ = [
    "Writer",
    "Reader",
    "WireType",
    "U8",
    "U16",
    "U32",
    "I16",
    "I32",
    "NUM",
    "BOOL",
    "STR",
    "BITS",
    "HEX",
]


class WireError(ValueError):
    """A value that cannot be encoded, or a stream that cannot be decoded."""


class Writer:
    """Append-only byte sink."""

    def __init__(self) -> None:
        self._parts: list[bytes] = []

    def raw(self, data: bytes) -> None:
        self._parts.append(data)

    def pack(self, fmt: str, *values: Any) -> None:
        self._parts.append(struct.pack("<" + fmt, *values))

    def getvalue(self) -> bytes:
        # Collapse lazily: callers append far more often than they read.
        if len(self._parts) > 1:
            self._parts = [b"".join(self._parts)]
        return self._parts[0] if self._parts else b""

    def __len__(self) -> int:
        return sum(len(p) for p in self._parts)


class Reader:
    """Sequential byte source with bounds checking.

    Every read is bounds-checked rather than relying on ``struct.unpack_from``'s
    own error, so a truncated artifact reports where it ran out instead of
    surfacing an opaque struct error.
    """

    def __init__(self, data: bytes | memoryview, offset: int = 0) -> None:
        self._data = memoryview(data)
        self.offset = offset

    def raw(self, count: int) -> bytes:
        end = self.offset + count
        if count < 0 or end > len(self._data):
            raise WireError(
                f"Truncated stream: wanted {count} bytes at offset {self.offset}, "
                f"only {len(self._data) - self.offset} remain."
            )
        out = bytes(self._data[self.offset : end])
        self.offset = end
        return out

    def unpack(self, fmt: str) -> tuple[Any, ...]:
        full = "<" + fmt
        return struct.unpack(full, self.raw(struct.calcsize(full)))

    def unpack1(self, fmt: str) -> Any:
        return self.unpack(fmt)[0]

    @property
    def remaining(self) -> int:
        return len(self._data) - self.offset

    def at_end(self) -> bool:
        return self.remaining == 0


class WireType:
    """A named encode/decode pair.

    ``signature`` is a structural description of the type — ``"u16"``,
    ``"vec<Bwp{...}>"`` and so on. Composites build theirs from their members,
    so the projection's whole layout reduces to one string. The codec hashes it
    into the file header, which turns "this artifact was written by a different
    schema" from a silent misparse into an explicit refusal.
    """

    __slots__ = ("name", "encode", "decode", "signature")

    def __init__(
        self,
        name: str,
        encode: Callable[[Writer, Any], None],
        decode: Callable[[Reader], Any],
        signature: str | None = None,
    ) -> None:
        self.name = name
        self.encode = encode
        self.decode = decode
        self.signature = signature if signature is not None else name

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"<WireType {self.name}>"


def _uint(name: str, fmt: str, bits: int) -> WireType:
    limit = 1 << bits

    def enc(w: Writer, v: Any) -> None:
        i = int(v)
        if not 0 <= i < limit:
            raise WireError(f"{i} does not fit in {name}.")
        w.pack(fmt, i)

    return WireType(name, enc, lambda r: r.unpack1(fmt))


def _sint(name: str, fmt: str, bits: int) -> WireType:
    lo, hi = -(1 << (bits - 1)), 1 << (bits - 1)

    def enc(w: Writer, v: Any) -> None:
        i = int(v)
        if not lo <= i < hi:
            raise WireError(f"{i} does not fit in {name}.")
        w.pack(fmt, i)

    return WireType(name, enc, lambda r: r.unpack1(fmt))


U8 = _uint("u8", "B", 8)
U16 = _uint("u16", "H", 16)
U32 = _uint("u32", "I", 32)
I16 = _sint("i16", "h", 16)
I32 = _sint("i32", "i", 32)

# Tagged number discriminators.
_NUM_INT = 0
_NUM_FLOAT = 1


def _num_encode(w: Writer, v: Any) -> None:
    # bool is a subclass of int in Python; the projection never uses it here, but
    # letting one through would silently decode as 0/1 rather than true/false.
    if isinstance(v, bool):
        raise WireError("NUM received a bool; use BOOL.")
    if isinstance(v, int):
        w.pack("Bq", _NUM_INT, v)
    elif isinstance(v, float):
        w.pack("Bd", _NUM_FLOAT, v)
    else:
        raise WireError(f"NUM cannot encode {type(v).__name__}.")


def _num_decode(r: Reader) -> int | float:
    tag = r.unpack1("B")
    if tag == _NUM_INT:
        return int(r.unpack1("q"))
    if tag == _NUM_FLOAT:
        return float(r.unpack1("d"))
    raise WireError(f"Unknown NUM tag {tag}.")


NUM = WireType("num", _num_encode, _num_decode)

BOOL = WireType(
    "bool",
    lambda w, v: w.pack("B", 1 if v else 0),
    lambda r: bool(r.unpack1("B")),
)


def _str_encode(w: Writer, v: Any) -> None:
    data = str(v).encode("utf-8")
    if len(data) >= 1 << 16:
        raise WireError("String exceeds 65535 bytes.")
    w.pack("H", len(data))
    w.raw(data)


def _str_decode(r: Reader) -> str:
    return r.raw(r.unpack1("H")).decode("utf-8")


STR = WireType("str", _str_encode, _str_decode)


def _bits_encode(w: Writer, v: Any) -> None:
    """Pack a ``"0101"`` string MSB-first.

    Used for the fields the projection documents as bitmaps — DCI payloads and
    DMRS symbol positions. Packing is exact: the bit count is carried, so decode
    reproduces the source string including any leading zeros.
    """
    s = str(v)
    if any(c not in "01" for c in s):
        raise WireError(f'BITS expects a binary string, got "{s[:32]}".')
    if len(s) >= 1 << 16:
        raise WireError("Bit string exceeds 65535 bits.")
    w.pack("H", len(s))
    if s:
        padded = s.ljust((len(s) + 7) // 8 * 8, "0")
        w.raw(int(padded, 2).to_bytes(len(padded) // 8, "big"))


def _bits_decode(r: Reader) -> str:
    nbits = r.unpack1("H")
    if nbits == 0:
        return ""
    data = r.raw((nbits + 7) // 8)
    return bin(int.from_bytes(data, "big"))[2:].zfill(len(data) * 8)[:nbits]


BITS = WireType("bits", _bits_encode, _bits_decode)


def _hex_encode(w: Writer, v: Any) -> None:
    s = str(v)
    if len(s) % 2:
        raise WireError(f"HEX expects an even number of digits, got {len(s)}.")
    try:
        data = bytes.fromhex(s)
    except ValueError as exc:
        raise WireError(f'HEX expects hex digits, got "{s[:32]}".') from exc
    if len(data) >= 1 << 32:
        raise WireError("Hex payload exceeds 4 GiB.")
    w.pack("I", len(data))
    w.raw(data)


def _hex_decode(r: Reader) -> str:
    # Emitted lowercase — see `canonicalize` in codec.py, which normalises the
    # document so that this is a faithful round-trip rather than a rewrite.
    return r.raw(r.unpack1("I")).hex()


HEX = WireType("hex", _hex_encode, _hex_decode)
