"""Field tables for the binary FAPI artifact.

One declarative description of the projection, used by both the encoder and the
decoder so the two cannot disagree. Field *names* are the projection's, which are
FAPI's; field *widths* follow the corresponding members of ocudu's ``fapi::``
message structs in ``third_party/ocudu/include/ocudu/fapi/`` where a counterpart
exists — for example ``dl_ssb_pdu::phys_cell_id`` is a ``pci_t`` (``uint16_t``),
so ``PhysCellId`` is :data:`~geniq_backend.fapi.wire.U16`.

This is **not** SCF 222.10 packed wire format. See ``docs/design/backend.md``:
the SCF field tables are not available to this project, and inventing offsets
would be worse than being explicit about what this is. The encoding is versioned
and self-describing enough to swap for true SCF packing behind the same
interface if the spec becomes available.

Strictness is deliberate. Encoding raises on a key the schema does not know,
so a field added to ``fapi.ts`` surfaces as a failing test here rather than
being silently dropped from the artifact.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .wire import BITS, BOOL, HEX, NUM, STR, U8, U16, U32, Reader, WireError, WireType, Writer

# ---- Composition ----


@dataclass(frozen=True)
class Field:
    """One entry in a struct.

    ``optional`` means the key may be absent from the JSON object entirely (the
    ``?`` fields in ``fapi.ts``). ``nullable`` means the key is present but may
    carry ``null`` — the projection uses that for ``payloadHex``, where absent
    and "fill randomly" are different statements.
    """

    name: str
    type: WireType
    optional: bool = False
    nullable: bool = False


def struct(name: str, fields: list[Field]) -> WireType:
    by_name = {f.name: f for f in fields}

    def enc(w: Writer, v: Any) -> None:
        if not isinstance(v, dict):
            raise WireError(f"{name} expects an object, got {type(v).__name__}.")
        unknown = set(v) - set(by_name)
        if unknown:
            raise WireError(
                f"{name} has field(s) the backend schema does not know: {sorted(unknown)}. "
                f"fapi.ts has probably grown a field; add it to schema.py."
            )
        for f in fields:
            present = f.name in v
            if f.optional:
                w.pack("B", 1 if present else 0)
                if not present:
                    continue
            elif not present:
                raise WireError(f"{name} is missing required field `{f.name}`.")
            value = v[f.name]
            if f.nullable:
                w.pack("B", 0 if value is None else 1)
                if value is None:
                    continue
            f.type.encode(w, value)

    def dec(r: Reader) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for f in fields:
            if f.optional and not r.unpack1("B"):
                continue
            if f.nullable and not r.unpack1("B"):
                out[f.name] = None
                continue
            out[f.name] = f.type.decode(r)
        return out

    members = ",".join(f"{f.name}{'?' if f.optional else ''}{'!' if f.nullable else ''}:{f.type.signature}" for f in fields)
    return WireType(name, enc, dec, signature=f"{name}{{{members}}}")


def vec(elem: WireType) -> WireType:
    def enc(w: Writer, v: Any) -> None:
        items = list(v)
        if len(items) >= 1 << 16:
            raise WireError(f"Array of {len(items)} exceeds 65535 elements.")
        w.pack("H", len(items))
        for item in items:
            elem.encode(w, item)

    def dec(r: Reader) -> list[Any]:
        return [elem.decode(r) for _ in range(r.unpack1("H"))]

    return WireType(f"vec<{elem.name}>", enc, dec, signature=f"vec<{elem.signature}>")


def str_map(value: WireType) -> WireType:
    """A ``Record<string, T>``, order-preserving.

    Used for the search space's ``nrofCandidates``. Python dicts and ``json``
    both preserve insertion order, so writing keys in encounter order and
    reading them back in the same order reproduces the source object exactly.
    """

    def enc(w: Writer, v: Any) -> None:
        items = list(dict(v).items())
        w.pack("H", len(items))
        for k, val in items:
            STR.encode(w, k)
            value.encode(w, val)

    def dec(r: Reader) -> dict[str, Any]:
        return {STR.decode(r): value.decode(r) for _ in range(r.unpack1("H"))}

    return WireType(f"map<str,{value.name}>", enc, dec, signature=f"map<str,{value.signature}>")


def tagged_union(name: str, tag_field: str, variants: dict[str, WireType]) -> WireType:
    """A PDU list element, discriminated by its ``pduType``.

    The tag is written as its own string rather than being folded into an
    integer enum: the artifact stays readable in a hex dump, and adding a PDU
    type upstream does not silently renumber the existing ones.
    """
    def enc(w: Writer, v: Any) -> None:
        tag = v.get(tag_field)
        if tag not in variants:
            raise WireError(f"{name}: unknown {tag_field} `{tag}`.")
        STR.encode(w, tag)
        variants[tag].encode(w, v)

    def dec(r: Reader) -> dict[str, Any]:
        tag = STR.decode(r)
        if tag not in variants:
            raise WireError(f"{name}: unknown {tag_field} `{tag}` in stream.")
        return variants[tag].decode(r)

    members = ",".join(f"{tag}:{v.signature}" for tag, v in variants.items())
    return WireType(name, enc, dec, signature=f"{name}<{members}>")


# ---- Cell configuration (CONFIG.request-shaped) ----

TDD_PATTERN = struct(
    "TddPattern",
    [
        Field("periodicityMs", NUM),
        Field("nrofDownlinkSlots", U16),
        Field("nrofDownlinkSymbols", U8),
        Field("nrofUplinkSlots", U16),
        Field("nrofUplinkSymbols", U8),
    ],
)

SSB_CONFIG = struct(
    "SsbConfig",
    [
        Field("enabled", BOOL),
        Field("ssbPeriodicityMs", U16),
        Field("ssbCase", STR),
        Field("Lmax", U8),
        Field("ssbPositionQcl", U8, optional=True),
        Field("ssbSubcarrierSpacing", U32),
        Field("SsbSubcarrierOffset", U8),
        Field("ssbOffsetPointA", U16),
        Field("betaPssDb", NUM),
        Field("ssbPositionsInBurst", vec(BOOL), optional=True),
    ],
)

BWP = struct(
    "Bwp",
    [
        Field("bwpId", STR),
        Field("label", STR),
        Field("link", STR),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("locationAndBandwidth", U32),
        Field("isInitialBwp", BOOL),
    ],
)

CELL_CONFIG = struct(
    "CellConfig",
    [
        Field("physCellId", U16),
        Field("duplexMode", STR),
        Field("SubcarrierSpacing", U32),
        Field("mu", U8),
        Field("CyclicPrefix", STR),
        Field("carrierBandwidthRb", U16),
        Field("carrierBandwidthMHz", NUM),
        Field("absoluteFrequencyPointAMHz", NUM),
        Field("offsetToCarrier", U16),
        Field("carrierCentreFrequencyMHz", NUM),
        Field("uplinkCarrierCentreFrequencyMHz", NUM, optional=True),
        Field("dmrsTypeAPosition", U8),
        Field("ssPbchBlockPowerDbm", NUM),
        Field("tddPattern", TDD_PATTERN, optional=True),
        Field("tddPattern2", TDD_PATTERN, optional=True),
        Field("ssbConfig", SSB_CONFIG, optional=True),
        Field("bwps", vec(BWP)),
    ],
)

# ---- Downlink PDUs ----

DCI_FIELD = struct(
    "DciField",
    [
        Field("field", STR),
        Field("value", STR),
        Field("bits", U16, optional=True),
    ],
)

DCI = struct(
    "Dci",
    [
        Field("RNTI", U32),
        Field("ScramblingId", U16),
        Field("ScramblingRNTI", U32),
        Field("CceIndex", U16),
        Field("AggregationLevel", U8),
        Field("dciFormat", STR),
        Field("powerControlOffsetSSDb", NUM),
        Field("PayloadSizeBits", U16),
        # Bit string, MSB first, excluding the 24-bit CRC.
        Field("Payload", BITS),
        # The coded bits are PN23 from this bit on, and there is no payload.
        Field("pn23Start", U32, optional=True),
        Field("fields", vec(DCI_FIELD)),
    ],
)

SEARCH_SPACE = struct(
    "SearchSpace",
    [
        Field("searchSpaceId", U8),
        Field("searchSpaceType", STR),
        Field("monitoringSlotPeriodicity", U16),
        Field("monitoringSlotOffset", U16),
        # Hex, not binary — kept textual so it reads the same as the JSON.
        Field("monitoringSymbolsWithinSlot", STR),
        Field("duration", U16),
        Field("nrofCandidates", str_map(U8)),
    ],
)

PDCCH_PDU = struct(
    "PdcchPdu",
    [
        Field("pduType", STR),
        Field("bwpId", STR),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("StartSymbolIndex", U8),
        Field("DurationSymbols", U8),
        # 45 bits, one per group of six resource blocks.
        Field("FreqDomainResource", BITS),
        Field("CceRegMappingType", STR),
        Field("RegBundleSize", U8),
        Field("InterleaverSize", U8),
        Field("ShiftIndex", U16),
        Field("CoreSetType", STR),
        Field("precoderGranularity", STR),
        Field("dmrsScramblingId", U16),
        Field("searchSpace", SEARCH_SPACE),
        Field("dci", vec(DCI)),
    ],
)

PTRS = struct(
    "Ptrs",
    [
        Field("PTRSTimeDensity", U8),
        Field("PTRSFreqDensity", U8),
        Field("PTRSReOffset", U8),
        Field("PTRSPortIndex", U8),
        Field("PTRSEpreRatioDb", NUM),
    ],
)

CODEWORD = struct(
    "Codeword",
    [
        Field("targetCodeRate", NUM),
        Field("qamModOrder", U8),
        Field("modulation", STR),
        Field("mcsIndex", U8),
        Field("rvIndex", U8),
        Field("newDataIndicator", BOOL),
        Field("TBSize", U32),
    ],
)

RATE_MATCH_PATTERN = struct(
    "RateMatchPattern",
    [
        Field("rbStart", U16),
        Field("rbSize", U16),
        Field("rbStep", U8),
        Field("reMask", BITS),
        Field("symbPos", BITS),
    ],
)

PDSCH_PDU = struct(
    "PdschPdu",
    [
        Field("pduType", STR),
        Field("pduIndex", U16),
        Field("bwpId", STR),
        Field("RNTI", U32),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("NrOfCodewords", U8),
        Field("targetCodeRate", NUM),
        Field("qamModOrder", U8),
        Field("modulation", STR),
        Field("mcsIndex", U8),
        Field("mcsTable", STR),
        Field("rvIndex", U8),
        Field("newDataIndicator", BOOL),
        Field("TBSize", U32),
        Field("secondCodeword", CODEWORD, optional=True),
        # The coded bits are PN23 from this bit on, codeword after codeword, and there is no transport block.
        Field("pn23Start", U32, optional=True),
        Field("tbsLbrm", U32),
        Field("nIdPdsch", U16),
        Field("nrOfLayers", U8),
        # The transmit port of the first layer or antenna port.
        Field("firstTxPort", U8),
        Field("transmissionScheme", U8),
        Field("refPoint", U8),
        Field("dlDmrsSymbPos", BITS),
        Field("dmrsConfigType", U8),
        Field("dlDmrsScramblingId", U16),
        Field("dlDmrsScramblingId1", U16),
        Field("SCID", U8),
        Field("lowPaprDmrs", BOOL),
        Field("numDmrsCdmGrpsNoData", U8),
        # Bit p = antenna port 1000 + p.
        Field("dmrsPorts", U16),
        Field("numFrontLoadDmrsSymbols", U8),
        Field("mappingType", STR),
        Field("dmrsTypeAPosition", U8),
        Field("resourceAlloc", U8),
        Field("rbBitmap", BITS, optional=True),
        Field("rbgSize", U8, optional=True),
        Field("rbStart", U16),
        Field("rbSize", U16),
        Field("pdschTransType", STR),
        Field("coresetStartPoint", U16),
        Field("initialDlBwpSize", U16),
        Field("VRBtoPRBBundleSize", U8),
        Field("StartSymbolIndex", U8),
        Field("NrOfSymbols", U8),
        Field("ptrs", PTRS, optional=True),
        Field("rateMatchPatterns", vec(RATE_MATCH_PATTERN)),
        Field("powerControlOffsetSSDb", NUM),
        Field("epreDbm", NUM),
        Field("harqProcessId", U8),
        Field("derivedFrom", STR, optional=True),
    ],
)

SSB_PDU = struct(
    "SsbPdu",
    [
        Field("pduType", STR),
        Field("PhysCellId", U16),
        Field("BetaPssDb", NUM),
        Field("SsbBlockIndex", U8),
        Field("SsbSubcarrierOffset", U8),
        Field("ssbOffsetPointA", U16),
        # Fractional when the SSB numerology differs from the carrier's, so NUM
        # rather than an integer symbol index.
        Field("StartSymbolIndex", NUM),
        Field("NrOfSymbols", U8),
        Field("ssbSubcarrierSpacing", U32),
        # k_SSB of the MIB and PBCH where that is not the block's place: an SSB of RedCap devices' own.
        Field("MibSubcarrierOffset", U8, optional=True),
        Field("rbStart", U16),
        Field("rbSize", U16),
    ],
)

CSI_RS_PDU = struct(
    "CsiRsPdu",
    [
        Field("pduType", STR),
        Field("bwpId", STR),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("StartRB", U16),
        Field("NrOfRBs", U16),
        Field("CSIType", STR),
        Field("Row", U8),
        Field("FreqDomain", BITS),
        Field("SymbL0", U8),
        Field("SymbL1", U8),
        Field("CDMType", STR),
        Field("FreqDensity", STR),
        Field("ScrambId", U16),
        Field("powerControlOffsetDb", NUM),
        Field("powerControlOffsetSSDb", NUM),
    ],
)

PRS_PDU = struct(
    "PrsPdu",
    [
        Field("pduType", STR),
        Field("bwpId", STR),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("StartRB", U16),
        Field("NrOfRBs", U16),
        Field("StartSymbolIndex", U8),
        Field("NrOfSymbols", U8),
        Field("symbPos", BITS),
        Field("CombSize", U8),
        Field("CombOffset", U8),
        Field("SequenceId", U16),
        Field("prsResourceId", U8),
        Field("prsResourceSetId", U8),
        Field("powerControlOffsetSSDb", NUM),
    ],
)

# ---- Uplink PDUs ----

UCI = struct(
    "PuschUci",
    [
        # Configured grants: goes before HARQ-ACK. Then HARQ-ACK of the priority that the PUSCH does not have.
        Field("cgUciPayload", BITS, optional=True),
        Field("betaOffsetCgUci", NUM, optional=True),
        Field("priorityIndex", U8, optional=True),
        Field("otherHarqAckBitLength", U16, optional=True),
        Field("otherHarqAckPayload", BITS, nullable=True, optional=True),
        Field("betaOffsetOtherHarqAck", NUM, optional=True),
        Field("harqAckBitLength", U16),
        Field("csiPart1BitLength", U16),
        Field("csiPart2BitLength", U16),
        # Bits, first first; null leaves the content to the generator.
        Field("harqAckPayload", BITS, nullable=True),
        Field("csiPart1Payload", BITS, nullable=True),
        Field("csiPart2Payload", BITS, nullable=True),
        Field("betaOffsetHarqAck", NUM),
        Field("betaOffsetCsi1", NUM),
        Field("betaOffsetCsi2", NUM),
        Field("alphaScaling", NUM),
        # Repetition type B: the elements UCI could use before the repetition was cut. Else 0.
        Field("nominalElements", U32),
    ],
)

PUSCH_PTRS_PORT = struct("PuschPtrsPort", [Field("PTRSPortIndex", U8), Field("PTRSDmrsPort", U8)])

PUSCH_PTRS = struct(
    "PuschPtrs",
    [
        Field("PTRSTimeDensity", U8),
        Field("PTRSFreqDensity", U8),
        Field("PTRSReOffset", U8),
        Field("PTRSEpreRatioDb", NUM),
        Field("ports", vec(PUSCH_PTRS_PORT)),
    ],
)

TRANSFORM_PTRS = struct(
    "TransformPtrs",
    [
        Field("PTRSTimeDensity", U8),
        Field("numPtrsGroups", U8),
        Field("numSamplesPerGroup", U8),
    ],
)

PUSCH_PDU = struct(
    "PuschPdu",
    [
        Field("pduType", STR),
        Field("pduIndex", U16),
        Field("bwpId", STR),
        Field("RNTI", U32),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("targetCodeRate", NUM),
        Field("qamModOrder", U8),
        Field("modulation", STR),
        Field("mcsIndex", U8),
        Field("mcsTable", STR),
        Field("transformPrecoding", BOOL),
        Field("nIdPusch", U16),
        Field("nrOfLayers", U8),
        Field("nrOfAntennaPorts", U8),
        Field("firstTxPort", U8),
        # null without a codebook: each layer then has a port of its own.
        Field("tpmi", U8, nullable=True),
        Field("ulDmrsSymbPos", BITS),
        Field("dmrsConfigType", U8),
        Field("ulDmrsScramblingId", U16),
        Field("ulDmrsScramblingId1", U16),
        Field("SCID", U8),
        Field("lowPaprDmrs", BOOL),
        Field("puschIdentity", U16),
        Field("groupOrSequenceHopping", STR),
        Field("numDmrsCdmGrpsNoData", U8),
        # Bit p = DMRS port p.
        Field("dmrsPorts", U16),
        Field("numFrontLoadDmrsSymbols", U8),
        Field("mappingType", STR),
        Field("resourceAlloc", U8),
        Field("rbBitmap", BITS, optional=True),
        Field("rbgSize", U8, optional=True),
        Field("rbStart", U16),
        Field("rbSize", U16),
        Field("StartSymbolIndex", U8),
        Field("NrOfSymbols", U8),
        Field("frequencyHopping", BOOL),
        Field("secondHopPRB", U16),
        Field("rvIndex", U8),
        Field("newDataIndicator", BOOL),
        Field("harqProcessId", U8),
        Field("ulSchPresent", BOOL),
        Field("TBSize", U32),
        # Slots that share the transport block, and which of them this is.
        Field("numSlotsTBoMS", U8),
        Field("slotOfTBoMS", U8),
        # 0 = the buffer is not limited.
        Field("tbsLbrm", U32),
        Field("ptrs", PUSCH_PTRS, optional=True),
        Field("transformPtrs", TRANSFORM_PTRS, optional=True),
        Field("uci", UCI, optional=True),
        Field("powerControlOffsetSSDb", NUM),
        Field("epreDbm", NUM),
        # In shared spectrum: how long before its first symbol the channel begins, in T_c (TS 38.211 §5.3.1).
        Field("cpExtensionTc", U32, optional=True),
    ],
)

PUCCH_PDU = struct(
    "PucchPdu",
    [
        Field("pduType", STR),
        Field("pduIndex", U16),
        Field("bwpId", STR),
        Field("RNTI", U32),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("firstTxPort", U8),
        Field("FormatType", U8),
        Field("prbStart", U16),
        Field("prbSize", U16),
        Field("rbBitmap", BITS, optional=True),
        Field("StartSymbolIndex", U8),
        Field("NrOfSymbols", U8),
        Field("freqHopFlag", BOOL),
        Field("secondHopPRB", U16),
        Field("groupHopFlag", BOOL),
        Field("sequenceHopFlag", BOOL),
        Field("hoppingId", U16),
        Field("InitialCyclicShift", U8),
        Field("dataScramblingId", U16),
        Field("DmrsScramblingId", U16),
        Field("TimeDomainOccIdx", U8),
        Field("PreDftOccIdx", U8),
        Field("PreDftOccLen", U8),
        Field("AddDmrsFlag", BOOL),
        Field("pi2Bpsk", BOOL),
        Field("lowPaprDmrs", BOOL),
        Field("maxCodeRate", NUM),
        Field("SrBitLen", U8),
        Field("BitLenHarq", U16),
        Field("BitLenCsiPart1", U16),
        Field("BitLenCsiPart2", U16),
        # Formats 2 to 4: HARQ-ACK of priority 0 on a PUCCH of priority 1.
        Field("BitLenLowPriorityHarq", U16, optional=True),
        Field("lowPriorityHarqPayload", BITS, nullable=True, optional=True),
        Field("srPayload", BITS, nullable=True),
        Field("harqPayload", BITS, nullable=True),
        Field("csiPart1Payload", BITS, nullable=True),
        Field("csiPart2Payload", BITS, nullable=True),
        Field("powerControlOffsetSSDb", NUM),
        Field("epreDbm", NUM),
        # In shared spectrum: how long before its first symbol the channel begins, in T_c (TS 38.211 §5.3.1).
        Field("cpExtensionTc", U32, optional=True),
    ],
)

PRACH_PDU = struct(
    "PrachPdu",
    [
        Field("pduType", STR),
        Field("physCellId", U16),
        # Which random access settings of the cell it is of. Those that RedCap devices have of their own are 1.
        Field("prachResConfigIndex", U8, optional=True),
        Field("prachFormat", STR),
        # In kHz: 1.25 and 5 for long preambles.
        Field("prachSubcarrierSpacing", NUM),
        Field("prachSequenceLength", U16),
        Field("prachStartSymbol", U16),
        Field("timeOccasion", U8),
        Field("numRa", U8),
        Field("rbStart", U16),
        Field("rbSize", U16),
        Field("rootSequenceIndex", U16),
        Field("numCs", U8),
        Field("restrictedSetConfig", STR),
        Field("preambleIndex", U8),
        Field("powerControlOffsetSSDb", NUM),
        Field("epreDbm", NUM),
    ],
)

SRS_PDU = struct(
    "SrsPdu",
    [
        Field("pduType", STR),
        Field("pduIndex", U16),
        Field("bwpId", STR),
        Field("RNTI", U32),
        Field("BWPStart", U16),
        Field("BWPSize", U16),
        Field("SubcarrierSpacing", U32),
        Field("CyclicPrefix", STR),
        Field("forPositioning", BOOL),
        Field("numAntPorts", U8),
        Field("firstTxPort", U8),
        Field("numSymbols", U8),
        Field("numRepetitions", U8),
        Field("timeStartPosition", U8),
        Field("configIndex", U8),
        Field("sequenceId", U16),
        Field("bandwidthIndex", U8),
        Field("combSize", U8),
        Field("combOffset", U8),
        Field("cyclicShift", U8),
        Field("frequencyPosition", U8),
        Field("frequencyShift", U16),
        Field("frequencyHopping", U8),
        Field("freqScalingFactor", U8),
        Field("startRBIndex", U8),
        Field("startRBHopping", BOOL),
        Field("groupOrSequenceHopping", STR),
        Field("resourceType", STR),
        Field("Tsrs", U32),
        Field("Toffset", U32),
        Field("powerControlOffsetSSDb", NUM),
        Field("epreDbm", NUM),
        # In shared spectrum: how long before its first symbol the channel begins, in T_c (TS 38.211 §5.3.1).
        Field("cpExtensionTc", U32, optional=True),
    ],
)

DL_PDU = tagged_union(
    "DlPdu",
    "pduType",
    {"PDCCH": PDCCH_PDU, "PDSCH": PDSCH_PDU, "SSB": SSB_PDU, "CSI-RS": CSI_RS_PDU, "PRS": PRS_PDU},
)

UL_PDU = tagged_union(
    "UlPdu",
    "pduType",
    {"PRACH": PRACH_PDU, "PUSCH": PUSCH_PDU, "PUCCH": PUCCH_PDU, "SRS": SRS_PDU},
)

TX_DATA_PDU = struct(
    "TxDataPdu",
    [
        Field("pduIndex", U16),
        Field("CwIndex", U8),
        Field("RNTI", U32),
        Field("TBSize", U32),
        # null means "generator fills randomly" — distinct from an empty payload.
        Field("payloadHex", HEX, nullable=True),
        # The PUSCH that carried this transport block first, for one that is repeated or spread over slots.
        Field("repeats", struct("Repeats", [Field("SFN", U16), Field("Slot", U16), Field("pduIndex", U16)]), optional=True),
    ],
)


def _request(name: str, pdu: WireType) -> WireType:
    return struct(name, [Field("nPDUs", U16), Field("pdus", vec(pdu))])


SLOT = struct(
    "Slot",
    [
        Field("SFN", U16),
        Field("Slot", U16),
        Field("absoluteSlot", U32),
        Field("direction", STR),
        Field("dlTti", _request("DlTtiRequest", DL_PDU)),
        Field("ulTti", _request("UlTtiRequest", UL_PDU)),
        Field("txData", _request("TxDataRequest", TX_DATA_PDU)),
    ],
)

PROJECTION = struct(
    "Projection",
    [
        Field("cellConfig", CELL_CONFIG),
        Field("slots", vec(SLOT)),
    ],
)

#: Fields whose textual value is hex and therefore case-normalised by the codec.
#: :func:`geniq_backend.fapi.codec.canonicalize` applies this so that the
#: round-trip assertion is exact rather than approximately exact.
HEX_FIELDS = ("payloadHex",)


if __name__ == "__main__":
    # The copy the Rust encoder reads.
    print(PROJECTION.signature, end="")
