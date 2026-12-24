"""The pcap artifact: a replayable capture of the fronthaul the waveform implies.

Two layers, both deliberately ignorant of what they carry:

``container``
    classic libpcap files — global header, per-packet records, nanosecond
    timestamps.
``ethernet``
    Ethernet II framing and the 802.1Q tag O-RAN fronthaul is carried in.

The eCPRI and O-RAN message bytes are built elsewhere, by bindings onto ocudu's
own OFH encoders, and arrive here as an opaque payload. That split is the point:
ocudu already implements the section headers and PRB packing correctly, and this
module's job is only to put those bytes on a wire and get them back off it.
"""

from .container import (
    DEFAULT_SNAPLEN,
    GLOBAL_HEADER_SIZE,
    LINKTYPE_ETHERNET,
    MAGIC_NSEC,
    MAGIC_USEC,
    RECORD_HEADER_SIZE,
    CaptureSummary,
    FileHeader,
    PcapError,
    PcapReader,
    PcapWriter,
    Record,
    encode_pcap,
    iter_packets,
    read_packets,
    summarize,
    write_pcap,
)
from .ethernet import (
    ETHERTYPE_ECPRI,
    MIN_FRAME_LENGTH,
    TPID_8021Q,
    EthernetError,
    EthernetFrame,
    VlanTag,
    build_frame,
    format_mac,
    pad_frame,
    parse_frame,
    parse_mac,
)

__all__ = [
    "DEFAULT_SNAPLEN",
    "ETHERTYPE_ECPRI",
    "GLOBAL_HEADER_SIZE",
    "LINKTYPE_ETHERNET",
    "MAGIC_NSEC",
    "MAGIC_USEC",
    "MIN_FRAME_LENGTH",
    "RECORD_HEADER_SIZE",
    "TPID_8021Q",
    "CaptureSummary",
    "EthernetError",
    "EthernetFrame",
    "FileHeader",
    "PcapError",
    "PcapReader",
    "PcapWriter",
    "Record",
    "VlanTag",
    "build_frame",
    "encode_pcap",
    "format_mac",
    "iter_packets",
    "pad_frame",
    "parse_frame",
    "parse_mac",
    "read_packets",
    "summarize",
    "write_pcap",
]
