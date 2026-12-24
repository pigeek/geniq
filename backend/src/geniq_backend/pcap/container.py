"""Classic libpcap files: the global header, the per-packet records, and nothing else.

Layout — 24-byte global header, then a 16-byte record header before each frame:

===========  ======  ====================================================
Offset       Size    Field
===========  ======  ====================================================
0            4       magic (also declares byte order and timestamp units)
4            2       version major (2)
6            2       version minor (4)
8            4       thiszone — GMT offset, always 0
12           4       sigfigs — timestamp accuracy, always 0
16           4       snaplen
20           4       link type
===========  ======  ====================================================

===========  ======  ====================================================
0            4       ts_sec
4            4       ts_usec, or ts_nsec when the magic says so
8            4       caplen — bytes present in the file
12           4       origlen — bytes that were on the wire
16           n       the frame
===========  ======  ====================================================

This is the classic format, not pcapng. pcapng's blocks would buy interface
metadata and per-block options we have no use for, at the cost of being harder
to hand to the simplest replay tools; every one of those reads classic pcap.

The reader accepts either timestamp resolution and either byte order, because a
capture is something you receive as well as something you write. The writer only
emits native little-endian nanosecond, because there is no reason to author a
file in a shape our own tools would then have to special-case.
"""

from __future__ import annotations

import io
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Iterable, Iterator, NamedTuple

__all__ = [
    "PcapError",
    "MAGIC_USEC",
    "MAGIC_NSEC",
    "GLOBAL_HEADER_SIZE",
    "RECORD_HEADER_SIZE",
    "DEFAULT_SNAPLEN",
    "LINKTYPE_ETHERNET",
    "LINKTYPE_RAW",
    "LINKTYPE_LINUX_SLL",
    "VERSION_MAJOR",
    "VERSION_MINOR",
    "FileHeader",
    "Record",
    "PcapWriter",
    "PcapReader",
    "encode_pcap",
    "write_pcap",
    "iter_packets",
    "read_packets",
    "CaptureSummary",
    "summarize",
]


class PcapError(ValueError):
    """A file that cannot be parsed, or a packet that cannot be written."""


#: Microsecond timestamps, the original format.
MAGIC_USEC = 0xA1B2C3D4
#: Nanosecond timestamps. Same layout; only the second word's units change.
MAGIC_NSEC = 0xA1B23C4D

VERSION_MAJOR = 2
VERSION_MINOR = 4

GLOBAL_HEADER_SIZE = 24
RECORD_HEADER_SIZE = 16

#: tcpdump's default. Fronthaul frames are jumbo at worst, so this never bites;
#: it exists so that a caller who *does* want truncation has a knob to turn.
DEFAULT_SNAPLEN = 262144

# Link types. Only Ethernet is implemented — the others are here so that a file
# carrying one is named in the error rather than reported as an unknown number.
LINKTYPE_ETHERNET = 1
LINKTYPE_RAW = 101
LINKTYPE_LINUX_SLL = 113

_LINKTYPE_NAMES = {
    LINKTYPE_ETHERNET: "Ethernet",
    LINKTYPE_RAW: "raw IP",
    LINKTYPE_LINUX_SLL: "Linux cooked capture",
}

_NS_PER_S = 1_000_000_000
_NS_PER_US = 1_000

# Every magic in the four spellings it can appear in. A capture written on a
# big-endian host stores the same number, so its bytes come out reversed; the
# byte sequence is therefore what identifies both the format and the byte order.
_MAGICS: dict[bytes, tuple[str, bool]] = {
    struct.pack("<I", MAGIC_USEC): ("<", False),
    struct.pack(">I", MAGIC_USEC): (">", False),
    struct.pack("<I", MAGIC_NSEC): ("<", True),
    struct.pack(">I", MAGIC_NSEC): (">", True),
}


class FileHeader(NamedTuple):
    """A parsed global header, plus what its magic implied."""

    byte_order: str  #: ``"<"`` or ``">"``, as a struct prefix.
    nanosecond: bool
    version: tuple[int, int]
    snaplen: int
    linktype: int

    @property
    def linktype_name(self) -> str:
        return _LINKTYPE_NAMES.get(self.linktype, f"link type {self.linktype}")


class Record(NamedTuple):
    """One packet as the file stores it.

    ``original_length`` is kept apart from ``len(frame)`` rather than being
    assumed equal: a snapshot-limited capture records how long the frame really
    was, and losing that turns "we only saved the first 128 bytes" into "the
    radio sent 128 bytes".
    """

    timestamp_ns: int
    frame: bytes
    original_length: int

    @property
    def truncated(self) -> bool:
        return self.original_length > len(self.frame)


def _check_timestamp(timestamp_ns: int) -> None:
    if timestamp_ns < 0:
        raise PcapError(f"Timestamp {timestamp_ns} ns is negative; pcap seconds are unsigned.")
    # ts_sec is a 32-bit field, so the format itself ends in 2106.
    if timestamp_ns // _NS_PER_S >= 1 << 32:
        raise PcapError(f"Timestamp {timestamp_ns} ns does not fit in a 32-bit seconds field.")


class PcapWriter:
    """Writes records to an already-open binary stream.

    Timestamps are supplied per packet and never read from the clock. A
    fronthaul capture is a deterministic function of the waveform document:
    regenerate it and the bytes must match, or every regeneration looks like a
    change and the diff stops being useful. A wall-clock stamp would break that
    for no benefit, since the timing that matters is the transmission window the
    generator computed, not when the file happened to be produced.
    """

    def __init__(
        self,
        stream: BinaryIO,
        *,
        linktype: int = LINKTYPE_ETHERNET,
        snaplen: int = DEFAULT_SNAPLEN,
        nanosecond: bool = True,
        truncate: bool = False,
    ) -> None:
        """
        ``nanosecond`` defaults on. O-RAN 7.2x places a U-plane message inside a
        transmission window specified in sub-microsecond terms, so microsecond
        stamps would round away exactly the quantity a replay is meant to
        preserve. The microsecond variant is still writable for tools that
        cannot read the other magic.

        ``truncate`` opts in to honouring ``snaplen``. Off, a frame larger than
        the snapshot length is an error: silently storing a prefix would produce
        a file that replays as a malformed frame, and the caller is better
        placed to decide whether that is acceptable.
        """
        if snaplen <= 0 or snaplen >= 1 << 32:
            raise PcapError(f"snaplen {snaplen} is out of range.")
        self._stream = stream
        self._order = "<"
        self.linktype = linktype
        self.snaplen = snaplen
        self.nanosecond = nanosecond
        self.truncate = truncate
        self._record_fmt = self._order + "IIII"
        magic = MAGIC_NSEC if nanosecond else MAGIC_USEC
        stream.write(
            struct.pack(self._order + "IHHiIII", magic, VERSION_MAJOR, VERSION_MINOR, 0, 0, snaplen, linktype)
        )

    def write(self, timestamp_ns: int, frame: bytes, *, original_length: int | None = None) -> None:
        """Append one frame.

        ``original_length`` is for frames already truncated by whoever produced
        them; it must be at least what is being written.
        """
        _check_timestamp(timestamp_ns)
        origlen = len(frame) if original_length is None else original_length
        if origlen < len(frame):
            raise PcapError(f"original_length {origlen} is below the {len(frame)} bytes being written.")
        if len(frame) > self.snaplen:
            if not self.truncate:
                raise PcapError(
                    f"Frame of {len(frame)} bytes exceeds snaplen {self.snaplen}. "
                    f"Raise snaplen, or pass truncate=True to store a prefix."
                )
            origlen = max(origlen, len(frame))
            frame = frame[: self.snaplen]

        seconds, sub = divmod(timestamp_ns, _NS_PER_S)
        if not self.nanosecond:
            if sub % _NS_PER_US:
                # Flooring here would be a silent precision loss that only shows
                # up as a replay that misses its window.
                raise PcapError(
                    f"Timestamp {timestamp_ns} ns has sub-microsecond precision that a "
                    f"microsecond-resolution file cannot hold. Use nanosecond=True."
                )
            sub //= _NS_PER_US
        self._stream.write(struct.pack(self._record_fmt, seconds, sub, len(frame), origlen))
        self._stream.write(frame)

    def write_all(self, packets: Iterable[tuple[int, bytes]]) -> int:
        """Append ``(timestamp_ns, frame)`` pairs; returns how many were written."""
        count = 0
        for timestamp_ns, frame in packets:
            self.write(timestamp_ns, frame)
            count += 1
        return count

    def __enter__(self) -> "PcapWriter":
        return self

    def __exit__(self, *exc: object) -> None:
        self._stream.flush()


class PcapReader:
    """Parses the global header up front, then yields records.

    Reads are bounds-checked against what the stream actually returns rather
    than trusting the record header, so a file cut short reports where it ran
    out instead of yielding a frame padded with whatever came next.
    """

    def __init__(self, stream: BinaryIO) -> None:
        self._stream = stream
        self._offset = 0
        raw = self._read(GLOBAL_HEADER_SIZE, "global header")
        found = _MAGICS.get(raw[:4])
        if found is None:
            raise PcapError(
                f"Not a libpcap file: magic {raw[:4].hex()} is none of "
                f"{MAGIC_USEC:08x}/{MAGIC_NSEC:08x} in either byte order."
            )
        order, nanosecond = found
        _, major, minor, _zone, _sig, snaplen, linktype = struct.unpack(order + "IHHiIII", raw)
        if major != VERSION_MAJOR:
            raise PcapError(f"pcap format {major}.{minor} is not the classic 2.4 layout.")
        self.header = FileHeader(order, nanosecond, (major, minor), snaplen, linktype)
        self._record_fmt = order + "IIII"
        self._scale = 1 if nanosecond else _NS_PER_US

    def _read(self, count: int, what: str) -> bytes:
        data = self._stream.read(count)
        if len(data) != count:
            raise PcapError(f"Truncated {what}: wanted {count} bytes at offset {self._offset}, got {len(data)}.")
        self._offset += count
        return data

    def __iter__(self) -> Iterator[Record]:
        while True:
            head = self._stream.read(RECORD_HEADER_SIZE)
            if not head:
                return
            if len(head) != RECORD_HEADER_SIZE:
                raise PcapError(
                    f"Truncated record header at offset {self._offset}: "
                    f"wanted {RECORD_HEADER_SIZE} bytes, got {len(head)}."
                )
            self._offset += RECORD_HEADER_SIZE
            seconds, sub, caplen, origlen = struct.unpack(self._record_fmt, head)
            if caplen > origlen:
                raise PcapError(
                    f"Record at offset {self._offset - RECORD_HEADER_SIZE} captures {caplen} bytes "
                    f"of a {origlen}-byte frame; captured length cannot exceed the original."
                )
            start = self._offset
            frame = self._stream.read(caplen)
            if len(frame) != caplen:
                # The usual cause is a caplen field that outruns the file — a
                # corrupt or wrongly byte-ordered capture — so name both.
                raise PcapError(
                    f"Record at offset {start} declares {caplen} bytes but only {len(frame)} remain in the file."
                )
            self._offset += caplen
            yield Record(seconds * _NS_PER_S + sub * self._scale, frame, origlen)

    def packets(self) -> Iterator[tuple[int, bytes]]:
        for record in self:
            yield record.timestamp_ns, record.frame


# ---- Convenience over the two classes ----


def encode_pcap(packets: Iterable[tuple[int, bytes]], **kwargs: object) -> bytes:
    """Build a whole capture in memory. Keyword arguments go to :class:`PcapWriter`."""
    buffer = io.BytesIO()
    writer = PcapWriter(buffer, **kwargs)  # type: ignore[arg-type]
    writer.write_all(packets)
    return buffer.getvalue()


def write_pcap(path: str | Path, packets: Iterable[tuple[int, bytes]], **kwargs: object) -> Path:
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("wb") as handle:
        writer = PcapWriter(handle, **kwargs)  # type: ignore[arg-type]
        writer.write_all(packets)
    return out


def iter_packets(data: bytes) -> Iterator[tuple[int, bytes]]:
    """``(timestamp_ns, frame)`` for each record in an in-memory capture."""
    yield from PcapReader(io.BytesIO(data)).packets()


def read_packets(path: str | Path) -> Iterator[tuple[int, bytes]]:
    """``(timestamp_ns, frame)`` for each record in a capture file.

    Streamed rather than slurped: a few seconds of fronthaul is gigabytes.
    """
    with Path(path).open("rb") as handle:
        yield from PcapReader(handle).packets()


@dataclass(frozen=True)
class CaptureSummary:
    """What a file says about itself, without decoding its frames."""

    header: FileHeader
    packets: int
    bytes_captured: int
    truncated: int
    first_timestamp_ns: int | None
    last_timestamp_ns: int | None


def summarize(path: str | Path) -> CaptureSummary:
    """Walk a capture and report its shape — a cheap "did that write work"."""
    with Path(path).open("rb") as handle:
        reader = PcapReader(handle)
        count = captured = truncated = 0
        first = last = None
        for record in reader:
            count += 1
            captured += len(record.frame)
            truncated += record.truncated
            first = record.timestamp_ns if first is None else first
            last = record.timestamp_ns
        return CaptureSummary(reader.header, count, captured, truncated, first, last)
