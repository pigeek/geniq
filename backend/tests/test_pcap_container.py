"""The pcap container and its Ethernet framing.

The load-bearing properties are that a capture reads back byte-identical to what
was written, that nanosecond timestamps survive, and that a damaged file is an
error rather than a plausible-looking packet. Everything else here defends one
of those three against a specific way it could quietly stop being true.
"""

from __future__ import annotations

import io
import shutil
import struct
import subprocess
from pathlib import Path

import pytest

from geniq_backend.pcap import container
from geniq_backend.pcap.container import (
    GLOBAL_HEADER_SIZE,
    LINKTYPE_ETHERNET,
    MAGIC_NSEC,
    MAGIC_USEC,
    PcapError,
    PcapReader,
    PcapWriter,
    encode_pcap,
    iter_packets,
    read_packets,
    write_pcap,
)
from geniq_backend.pcap.ethernet import (
    ETHERTYPE_ECPRI,
    MIN_FRAME_LENGTH,
    TPID_8021AD,
    EthernetError,
    VlanTag,
    build_frame,
    format_mac,
    pad_frame,
    parse_frame,
    parse_mac,
)

DST = "00:11:22:33:44:55"
SRC = "aa:bb:cc:dd:ee:ff"

# A slot boundary at 30 kHz numerology: 500 us, which is not a whole number of
# anything convenient — exactly the sort of instant a fronthaul stamp carries.
BASE_NS = 1_700_000_000_000_000_000


def sample_packets(count: int = 5) -> list[tuple[int, bytes]]:
    return [(BASE_NS + i * 500_000 + i, bytes([i]) * (64 + i)) for i in range(count)]


# ---- The round trip ----


def test_round_trips_frames_and_timestamps() -> None:
    packets = sample_packets(8)
    assert list(iter_packets(encode_pcap(packets))) == packets


def test_round_trips_through_a_file(tmp_path: Path) -> None:
    packets = sample_packets(3)
    path = write_pcap(tmp_path / "nested" / "fronthaul.pcap", packets)
    assert list(read_packets(path)) == packets


def test_an_empty_capture_is_a_bare_header() -> None:
    data = encode_pcap([])
    assert len(data) == GLOBAL_HEADER_SIZE
    assert list(iter_packets(data)) == []


def test_a_zero_length_frame_round_trips() -> None:
    # Not useful fronthaul, but a caplen of 0 must not read as end-of-file.
    assert list(iter_packets(encode_pcap([(BASE_NS, b"")]))) == [(BASE_NS, b"")]


def test_header_describes_the_file() -> None:
    reader = PcapReader(io.BytesIO(encode_pcap(sample_packets(1), snaplen=9000)))
    assert reader.header.linktype == LINKTYPE_ETHERNET
    assert reader.header.linktype_name == "Ethernet"
    assert (reader.header.snaplen, reader.header.version, reader.header.nanosecond) == (9000, (2, 4), True)


# ---- Timestamp resolution ----


def test_nanosecond_precision_survives() -> None:
    """The test that catches a writer quietly falling back to microseconds.

    Fronthaul transmission windows are specified in sub-microsecond terms, so a
    stamp rounded to the nearest microsecond is a capture that replays outside
    its window. 1 ns off a second boundary is unrepresentable in the older
    format and therefore cannot survive by accident.
    """
    odd = BASE_NS + 123_456_789
    [(out, _)] = iter_packets(encode_pcap([(odd, b"\x00" * 64)]))
    assert out == odd


def test_the_default_magic_is_nanosecond() -> None:
    assert struct.unpack("<I", encode_pcap([])[:4])[0] == MAGIC_NSEC


def test_microsecond_files_are_readable() -> None:
    whole = BASE_NS + 4_000
    data = encode_pcap([(whole, b"\xab" * 64)], nanosecond=False)
    assert struct.unpack("<I", data[:4])[0] == MAGIC_USEC
    assert list(iter_packets(data)) == [(whole, b"\xab" * 64)]


def test_a_microsecond_file_refuses_sub_microsecond_precision() -> None:
    # Flooring would be a silent loss that only shows up as a missed window.
    with pytest.raises(PcapError, match="sub-microsecond"):
        encode_pcap([(BASE_NS + 1, b"\x00" * 64)], nanosecond=False)


@pytest.mark.parametrize("timestamp", [-1, 1 << 32 << 30])
def test_an_unrepresentable_timestamp_is_refused(timestamp: int) -> None:
    with pytest.raises(PcapError):
        encode_pcap([(timestamp, b"\x00" * 64)])


# ---- Byte order ----


def _foreign_capture(magic: int, order: str, packets: list[tuple[int, bytes]], nanosecond: bool) -> bytes:
    """A capture as some other host would have written it."""
    out = struct.pack(order + "IHHiIII", magic, 2, 4, 0, 0, 65535, LINKTYPE_ETHERNET)
    for timestamp_ns, frame in packets:
        seconds, sub = divmod(timestamp_ns, 1_000_000_000)
        out += struct.pack(order + "IIII", seconds, sub if nanosecond else sub // 1000, len(frame), len(frame))
        out += frame
    return out


@pytest.mark.parametrize("order", ["<", ">"])
@pytest.mark.parametrize("magic,nanosecond", [(MAGIC_USEC, False), (MAGIC_NSEC, True)])
def test_reads_both_magics_in_both_byte_orders(order: str, magic: int, nanosecond: bool) -> None:
    packets = [(BASE_NS + 2_000, b"\x01\x02\x03\x04")]
    assert list(iter_packets(_foreign_capture(magic, order, packets, nanosecond))) == packets


def test_writes_little_endian_natively() -> None:
    data = encode_pcap([(BASE_NS, b"\x00" * 64)])
    assert data[:4] == struct.pack("<I", MAGIC_NSEC)
    assert struct.unpack_from("<I", data, GLOBAL_HEADER_SIZE + 8)[0] == 64  # caplen


# ---- Determinism ----


def test_encoding_is_deterministic() -> None:
    # A capture is a function of the waveform document. If a regeneration
    # differed byte-wise, every regeneration would look like a change.
    packets = sample_packets(6)
    assert encode_pcap(packets) == encode_pcap(packets)


def test_the_writer_never_reads_the_clock(tmp_path: Path) -> None:
    packets = sample_packets(4)
    first = write_pcap(tmp_path / "a.pcap", packets).read_bytes()
    second = write_pcap(tmp_path / "b.pcap", packets).read_bytes()
    assert first == second
    # And the stamps in the file are the ones handed in, not "now".
    assert [ts for ts, _ in iter_packets(first)] == [ts for ts, _ in packets]


# ---- Damaged files ----


def test_rejects_a_foreign_file() -> None:
    with pytest.raises(PcapError, match="Not a libpcap file"):
        list(iter_packets(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64))


def test_rejects_a_pcapng_file() -> None:
    # pcapng starts with a Section Header Block, not a pcap magic. Naming it as
    # an unrecognised magic beats parsing its block length as a packet.
    with pytest.raises(PcapError, match="Not a libpcap file"):
        list(iter_packets(b"\x0a\x0d\x0d\x0a" + b"\x00" * 64))


def test_rejects_a_short_global_header() -> None:
    with pytest.raises(PcapError, match="global header"):
        list(iter_packets(encode_pcap([])[:16]))


def test_rejects_an_unknown_major_version() -> None:
    data = bytearray(encode_pcap(sample_packets(1)))
    data[4] = 3
    with pytest.raises(PcapError, match="classic 2.4"):
        list(iter_packets(bytes(data)))


def test_rejects_a_truncated_record_header() -> None:
    data = encode_pcap(sample_packets(2))
    with pytest.raises(PcapError, match="Truncated record header"):
        list(iter_packets(data[: GLOBAL_HEADER_SIZE + 4]))


def test_rejects_a_truncated_frame() -> None:
    data = encode_pcap(sample_packets(2))
    with pytest.raises(PcapError, match="only .* remain"):
        list(iter_packets(data[:-8]))


def test_rejects_a_caplen_past_the_end_of_the_file() -> None:
    """The corruption that would otherwise return a short frame as if it were whole."""
    data = bytearray(encode_pcap(sample_packets(1)))
    struct.pack_into("<I", data, GLOBAL_HEADER_SIZE + 8, 1 << 20)
    struct.pack_into("<I", data, GLOBAL_HEADER_SIZE + 12, 1 << 20)
    with pytest.raises(PcapError, match="declares 1048576 bytes"):
        list(iter_packets(bytes(data)))


def test_rejects_a_caplen_above_its_own_origlen() -> None:
    data = bytearray(encode_pcap([(BASE_NS, b"\x00" * 64)]))
    struct.pack_into("<I", data, GLOBAL_HEADER_SIZE + 12, 16)  # origlen < caplen
    with pytest.raises(PcapError, match="cannot exceed the original"):
        list(iter_packets(bytes(data)))


def test_the_error_says_where_it_ran_out() -> None:
    packets = sample_packets(3)
    data = encode_pcap(packets)
    with pytest.raises(PcapError) as excinfo:
        list(iter_packets(data[:-4]))
    # The offset must point at the frame that failed, not at the file start —
    # "this capture is broken" is not actionable, "byte 201 is" is.
    where = GLOBAL_HEADER_SIZE + sum(16 + len(f) for _, f in packets[:2]) + 16
    assert f"offset {where}" in str(excinfo.value)


# ---- Snapshot length ----


def test_an_oversized_frame_is_refused_not_silently_clipped() -> None:
    with pytest.raises(PcapError, match="exceeds snaplen"):
        encode_pcap([(BASE_NS, b"\x00" * 200)], snaplen=128)


def test_opting_in_to_truncation_keeps_the_original_length() -> None:
    data = encode_pcap([(BASE_NS, b"\xcd" * 200)], snaplen=128, truncate=True)
    [record] = list(PcapReader(io.BytesIO(data)))
    assert len(record.frame) == 128
    assert record.original_length == 200
    assert record.truncated


def test_an_untruncated_record_does_not_claim_to_be() -> None:
    [record] = list(PcapReader(io.BytesIO(encode_pcap([(BASE_NS, b"\x00" * 64)]))))
    assert not record.truncated and record.original_length == 64


def test_original_length_below_the_captured_length_is_refused() -> None:
    writer = PcapWriter(io.BytesIO())
    with pytest.raises(PcapError, match="below the"):
        writer.write(BASE_NS, b"\x00" * 64, original_length=32)


def test_a_pre_truncated_frame_can_declare_its_real_length() -> None:
    buffer = io.BytesIO()
    PcapWriter(buffer).write(BASE_NS, b"\x00" * 64, original_length=9000)
    [record] = list(PcapReader(io.BytesIO(buffer.getvalue())))
    assert (len(record.frame), record.original_length) == (64, 9000)


# ---- Summary ----


def test_summarize_reports_the_shape_of_a_capture(tmp_path: Path) -> None:
    packets = sample_packets(4)
    path = write_pcap(tmp_path / "s.pcap", packets)
    summary = container.summarize(path)
    assert summary.packets == 4
    assert summary.bytes_captured == sum(len(f) for _, f in packets)
    assert (summary.first_timestamp_ns, summary.last_timestamp_ns) == (packets[0][0], packets[-1][0])
    assert summary.truncated == 0


# ---- MAC addresses ----


@pytest.mark.parametrize("text", ["00:11:22:33:44:55", "aa:bb:cc:dd:ee:ff", "ff:ff:ff:ff:ff:ff", "00:00:00:00:00:00"])
def test_mac_round_trips(text: str) -> None:
    assert format_mac(parse_mac(text)) == text


def test_mac_formats_lowercase() -> None:
    assert format_mac(parse_mac("AA:BB:CC:DD:EE:FF")) == "aa:bb:cc:dd:ee:ff"


def test_mac_accepts_dash_separators() -> None:
    assert parse_mac("aa-bb-cc-dd-ee-ff") == parse_mac("aa:bb:cc:dd:ee:ff")


@pytest.mark.parametrize(
    "text",
    [
        "",
        "aa:bb:cc:dd:ee",  # too few
        "aa:bb:cc:dd:ee:ff:00",  # too many
        "aa:bb:cc:dd:ee:gg",  # not hex
        "aa:bb:cc:dd:ee:f",  # ragged octet
        "aabbccddeeff",  # bare hex is not accepted on purpose
        "1.2.3.4",
    ],
)
def test_a_malformed_mac_is_rejected(text: str) -> None:
    with pytest.raises(EthernetError):
        parse_mac(text)


def test_a_wrong_length_mac_in_bytes_is_rejected() -> None:
    with pytest.raises(EthernetError, match="expected 6"):
        format_mac(b"\x00\x11\x22")


# ---- Ethernet framing ----


def test_untagged_frame_round_trips() -> None:
    payload = bytes(range(64))
    frame = build_frame(DST, SRC, ETHERTYPE_ECPRI, payload)
    parsed = parse_frame(frame)
    assert parsed.vlan is None
    assert parsed.destination == parse_mac(DST) and parsed.source == parse_mac(SRC)
    assert parsed.ethertype == ETHERTYPE_ECPRI
    assert parsed.payload == payload
    assert len(frame) == 14 + len(payload)


def test_tagged_frame_round_trips() -> None:
    payload = bytes(range(64))
    tag = VlanTag(vid=2, pcp=7, dei=False)
    frame = build_frame(DST, SRC, ETHERTYPE_ECPRI, payload, vlan=tag)
    parsed = parse_frame(frame)
    assert parsed.vlan == tag
    assert parsed.ethertype == ETHERTYPE_ECPRI
    assert parsed.payload == payload
    assert len(frame) == 18 + len(payload)
    assert parsed.header_length == 18


@pytest.mark.parametrize("vid", [0, 1, 100, 4094, 4095])
@pytest.mark.parametrize("pcp", [0, 1, 7])
@pytest.mark.parametrize("dei", [False, True])
def test_vlan_fields_survive(vid: int, pcp: int, dei: bool) -> None:
    """PCP is what separates C-plane from U-plane; losing it re-prioritises the capture."""
    frame = build_frame(DST, SRC, ETHERTYPE_ECPRI, b"\x00" * 32, vlan=VlanTag(vid, pcp, dei))
    tag = parse_frame(frame).vlan
    assert tag is not None
    assert (tag.vid, tag.pcp, tag.dei) == (vid, pcp, dei)


def test_the_tag_sits_where_the_ethertype_would_be() -> None:
    # The wire order is what a switch reads; assert on the bytes, not the parser.
    frame = build_frame(DST, SRC, ETHERTYPE_ECPRI, b"\x00" * 32, vlan=VlanTag(vid=0x123, pcp=5, dei=True))
    assert frame[12:16] == bytes.fromhex("8100b123")
    assert frame[16:18] == struct.pack("!H", ETHERTYPE_ECPRI)


@pytest.mark.parametrize("vid,pcp", [(4096, 0), (-1, 0), (1, 8), (1, -1)])
def test_an_out_of_range_vlan_field_is_refused(vid: int, pcp: int) -> None:
    with pytest.raises(EthernetError):
        VlanTag(vid, pcp).encode()


def test_stacked_tags_are_refused_by_name() -> None:
    frame = parse_mac(DST) + parse_mac(SRC) + struct.pack("!HH", TPID_8021AD, 0) + b"\x00" * 32
    with pytest.raises(EthernetError, match="802.1ad"):
        parse_frame(frame)


def test_a_runt_frame_is_refused() -> None:
    with pytest.raises(EthernetError, match="Ethernet header alone"):
        parse_frame(b"\x00" * 13)


def test_a_tag_without_a_type_after_it_is_refused() -> None:
    with pytest.raises(EthernetError, match="802.1Q tag"):
        parse_frame(parse_mac(DST) + parse_mac(SRC) + struct.pack("!HH", 0x8100, 0))


def test_an_802_3_length_is_not_accepted_as_an_ethertype() -> None:
    with pytest.raises(EthernetError, match="802.3 length"):
        build_frame(DST, SRC, 46, b"\x00" * 32)


def test_macs_may_be_given_as_bytes() -> None:
    frame = build_frame(parse_mac(DST), parse_mac(SRC), ETHERTYPE_ECPRI, b"\x00" * 32)
    assert format_mac(parse_frame(frame).destination) == DST


# ---- Padding ----


def test_padding_reaches_the_minimum_frame_without_touching_the_payload() -> None:
    payload = b"\xde\xad\xbe\xef"
    short = build_frame(DST, SRC, ETHERTYPE_ECPRI, payload)
    padded = build_frame(DST, SRC, ETHERTYPE_ECPRI, payload, pad=True)
    assert len(short) == 18 and len(padded) == MIN_FRAME_LENGTH
    assert padded.startswith(short)
    assert set(padded[len(short) :]) == {0}
    # The parser cannot un-pad — Ethernet II has no length field — so what comes
    # back is the payload plus the padding, and the payload is intact at its head.
    assert parse_frame(padded).payload[: len(payload)] == payload


def test_padding_leaves_a_long_enough_frame_alone() -> None:
    frame = build_frame(DST, SRC, ETHERTYPE_ECPRI, b"\x00" * 64)
    assert build_frame(DST, SRC, ETHERTYPE_ECPRI, b"\x00" * 64, pad=True) == frame
    assert pad_frame(frame) == frame


def test_padding_is_off_by_default() -> None:
    # A capture that will be replayed should contain what is meant to go on the
    # wire, so padding is a decision the caller makes, not one made for them.
    assert len(build_frame(DST, SRC, ETHERTYPE_ECPRI, b"\x00" * 4)) == 18


def test_no_fcs_is_appended() -> None:
    # Capture files exclude the FCS by convention; the NIC recomputes it. A
    # frame carrying one would replay with four bytes of junk in the payload.
    payload = b"\x11" * 46
    assert len(build_frame(DST, SRC, ETHERTYPE_ECPRI, payload)) == 14 + len(payload)


# ---- The two layers together ----


def test_a_capture_of_tagged_frames_survives_the_whole_stack(tmp_path: Path) -> None:
    """What the pcap artifact actually is: opaque eCPRI bytes, tagged and stamped."""
    payloads = [bytes([i]) * (48 + i) for i in range(4)]
    tag = VlanTag(vid=2, pcp=7)
    packets = [
        (BASE_NS + i * 62_500, build_frame(DST, SRC, ETHERTYPE_ECPRI, p, vlan=tag, pad=True))
        for i, p in enumerate(payloads)
    ]
    path = write_pcap(tmp_path / "u-plane.pcap", packets)

    out = list(read_packets(path))
    assert [ts for ts, _ in out] == [ts for ts, _ in packets]
    for (_, frame), payload in zip(out, payloads):
        parsed = parse_frame(frame)
        assert parsed.vlan == tag
        assert parsed.ethertype == ETHERTYPE_ECPRI
        assert parsed.payload[: len(payload)] == payload


# ---- Independent readers ----


def test_scapy_agrees_with_us(tmp_path: Path) -> None:
    """Cross-check against a reader that shares none of our code.

    A round-trip test only proves the writer and reader agree with each other;
    they could agree on a wrong layout. scapy is a pinned test dependency (see
    pyproject.toml), so this always runs — a reader built by someone else has to
    make sense of every file we write.
    """
    from scapy import utils as scapy_utils

    packets = [
        (BASE_NS + i * 500_000, build_frame(DST, SRC, ETHERTYPE_ECPRI, bytes([i]) * 64, vlan=VlanTag(2, 7)))
        for i in range(3)
    ]
    path = write_pcap(tmp_path / "scapy.pcap", packets)

    with scapy_utils.PcapReader(str(path)) as reader:
        read = [(int(round(float(p.time) * 1e9)), bytes(p)) for p in reader]
    assert [frame for _, frame in read] == [frame for _, frame in packets]
    # scapy carries the timestamp as a float, so compare within its resolution.
    for (theirs, _), (ours, _) in zip(read, packets):
        assert abs(theirs - ours) < 1_000


def test_tcpdump_parses_the_file(tmp_path: Path) -> None:
    """A second independent reader, and the one that ships with the replay tools.

    tcpdump is a required system dependency (see pyproject.toml). This asserts
    its presence rather than skipping without it: a missing packet analyser on a
    machine that generates fronthaul captures is a setup error to fix, not a gap
    to wave through.
    """
    tcpdump = shutil.which("tcpdump")
    assert tcpdump is not None, "tcpdump is required for the pcap tests; install it (apt-get install tcpdump)."

    packets = [
        (BASE_NS + i * 500_000, build_frame(DST, SRC, ETHERTYPE_ECPRI, bytes([i]) * 64, vlan=VlanTag(2, 7), pad=True))
        for i in range(3)
    ]
    path = write_pcap(tmp_path / "tcpdump.pcap", packets)

    result = subprocess.run(
        # -q keeps it to one line per packet; without it an unknown EtherType
        # (eCPRI is unknown to older tcpdumps) brings a hex dump with it.
        [tcpdump, "-r", str(path), "-n", "-e", "-tt", "-q"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, f"tcpdump could not read the capture: {result.stderr.strip()}"
    lines = [line for line in result.stdout.splitlines() if line[:1].isdigit()]
    assert len(lines) == len(packets)
    assert SRC in lines[0] and DST in lines[0]
    assert "vlan 2, p 7" in lines[0]
    assert lines[0].startswith(f"{BASE_NS // 1_000_000_000}.")
    assert f"length {len(packets[0][1])}" in lines[0]
    # tcpdump prints six fractional digits whatever the file's resolution, so it
    # confirms the framing but cannot confirm the nanoseconds — that is
    # test_nanosecond_precision_survives' job.
