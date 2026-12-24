// FAPI-shaped projection of a waveform.
//
// This is the handoff to the generator. It is *FAPI-shaped*, not FAPI wire
// format: field names and structure follow the SCF FAPI PDUs (CONFIG.request,
// DL_TTI.request, UL_TTI.request, TX_Data.request) so the mapping is 1:1, but
// values are readable strings and plain numbers rather than packed numeric
// enums. A backend can encode these to real FAPI mechanically; a human can read
// and diff them, which packed codes make impossible.
//
// The important work here is **expansion**. SSB, system information and PRACH
// are stored as waveform-level configuration and projected per slot at render
// time. Serializing that configuration alone would force the generator to
// reimplement TS 38.213 §4.1, §13 and TS 38.211 §6.3.3. Instead every occasion
// is expanded into a concrete PDU with an explicit SFN and slot number.

import { prefixExtension } from "./channelAccess";
import { slotsPerFrame, symbolsPerSlot, scsKhz, type Mu, type TddPattern } from "./nr";
import { allocationCarrierRb, bwpForAllocation, bwpLocationAndBandwidth, type Bwp } from "./carrier";
import { allocationEpreDbm } from "./power";
import {
  csiRsAvoidedBy,
  csiRsDensity,
  csiRsPattern,
  csiRsRow,
  csiRsRowNumber,
  csiRsSetBits,
  csiRsStarts,
} from "./csirs";
import { codewordsForLayers, layersPerCodeword, pdschDmrs, ptrsEpreRatioDb, ptrsPort, ptrsSent } from "./dmrs";
import { lteCrsAvoidedBy } from "./lteCrs";
import { withDmrsPlaced } from "./occupancy";
import { prsComb, prsSymbols } from "./prs";
import { pucchFormat, pucchHopping, pucchLowPaprDmrs, pucchSpreading, pucchUci } from "./pucch";
import { isInterlaced } from "./rbSets";
import {
  betaOffset,
  frequencyPieces,
  cgUciBits,
  otherHarqAckBits,
  PTRS_GROUPS,
  puschAntennaPorts,
  puschCarriesData,
  puschCoherence,
  puschDmrs,
  puschDmrsIsScrambled,
  puschLowPaprDmrs,
  puschPtrsPorts,
  puschPtrsRatioDb,
  splitUci,
} from "./pusch";
import { dciForGrant, dciFromBits, type Dci } from "./dci";
import { grantLinks, hasOwnBits, schedulerOf, sendsTestBits } from "./grants";
import { cfrOf, inCfr, knowsCsiRs, knowsReservedResources, mbsService } from "./mbs";
import { dmrsSubcarriers, dmrsSymbolsFor, ptrsRes, uciElements } from "./reMap";
import { isRepetitionB, nominalRepetition, occasion, slotsPerBlock, type Transmission, transmissionsOf } from "./repetition";
import {
  allocatedPrbs,
  codewordParams,
  computeTbs,
  coresetGroups,
  coresetRbs,
  isCoreset0,
  isType0,
  mcsInfo,
  mcsOptions,
  modulationName,
  pdschMapping,
  rbgBitmap,
  avoidsCoreset,
  formatOf,
  pdcchRbs,
  rbsLeftToPdcch,
  tbsLbrm,
  type GrantContext,
  type PdschTransType,
  shareWideDmrs,
} from "./scheduling";
import { configured, dciScrambling, pdcchDmrsId } from "./scrambling";
import { isPositioning, srsFrequencyShift, srsSettings, srsSlotNumber } from "./srs";
import { rbgSize, rbRuns } from "./vrb";
import { prachFirstRb, prachOccasionsForSlot, prachSetups, preambleOf, resolvePrach } from "./prach";
import { withBuiltSib1 } from "./sib1";
import { coreset0Bwp, grantContext, siDmrsTypeAPosition, siInstancesForSlot } from "./si";
import { cellSsbs, cellSsbSymbolsInSlot, noSib1KSsb, ssbBlockedRbs, ssbCaseMu, ssbLMax, ssbOccurrencesForSlot, ssbOffsetToPointA, ssbPositionQcl, sharedPlaces, ssbSpansForSlot, transmittedSsbs, type CellSsb } from "./ssb";
import { reservedBlocks } from "./rateMatch";
import { bwpsFor, ssbsKnownTo } from "./redcap";
import { channelDef, type ChannelAllocation, type Link, type Slot, type Waveform, type WaveformConfig } from "./types";

// ---- Cell / carrier configuration (CONFIG.request) ----

export interface FapiBwp {
  bwpId: string;
  label: string;
  link: "DL" | "UL";
  /** BWPStart / BWPSize, in common resource blocks relative to the carrier. */
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  /** TS 38.213 §12 RIV encoding of (start, size) over the 275-RB grid. */
  locationAndBandwidth: number;
  isInitialBwp: boolean;
}

export interface FapiCellConfig {
  physCellId: number;
  /** Duplex mode; the TDD pattern is only meaningful when this is TDD. */
  duplexMode: "TDD" | "FDD";
  /** Carrier numerology as an SCS in kHz, with µ alongside for convenience. */
  SubcarrierSpacing: number;
  mu: number;
  CyclicPrefix: "normal" | "extended";
  /** Carrier bandwidth in resource blocks and MHz. */
  carrierBandwidthRb: number;
  carrierBandwidthMHz: number;
  /** Common RB grid origin and the carrier's offset from it. */
  absoluteFrequencyPointAMHz: number;
  offsetToCarrier: number;
  carrierCentreFrequencyMHz: number;
  /** Where the uplink has a carrier of its own (FDD). Only the phase of TS 38.211 §5.4 depends on it. */
  uplinkCarrierCentreFrequencyMHz?: number;
  /** The one dmrs-TypeA-Position the MIB announces for the cell: 2 or 3. */
  dmrsTypeAPosition: number;
  /** ss-PBCH-BlockPower — the absolute EPRE every power ratio resolves against. */
  ssPbchBlockPowerDbm: number;
  tddPattern?: TddPattern;
  /** The pattern that takes turns with the first. */
  tddPattern2?: TddPattern;
  ssbConfig?: {
    enabled: boolean;
    ssbPeriodicityMs: number;
    ssbCase: string;
    /** Candidate blocks in a half-frame, which seeds the PBCH DMRS (TS 38.213 §4.1). */
    Lmax: number;
    /** N_SSB^QCL, in shared spectrum only. The MIB says it. */
    ssbPositionQcl?: number;
    ssbSubcarrierSpacing: number;
    /** ssb-SubcarrierOffset (k_SSB). */
    SsbSubcarrierOffset: number;
    /** First carrier RB of the SSB block. */
    ssbOffsetPointA: number;
    betaPssDb: number;
    ssbPositionsInBurst?: boolean[];
  };
  bwps: FapiBwp[];
}

// ---- PDU types ----

export interface FapiDciPdu {
  RNTI: number;
  ScramblingId: number;
  ScramblingRNTI: number;
  CceIndex: number;
  AggregationLevel: number;
  dciFormat: string;
  powerControlOffsetSSDb: number;
  PayloadSizeBits: number;
  /** DCI payload, MSB first. Excludes the 24-bit CRC. */
  Payload: string;
  /** Set where there is no payload and the coded bits are PN23 from this bit on. */
  pn23Start?: number;
  fields: { field: string; value: string; bits?: number }[];
}

export interface FapiPdcchPdu {
  pduType: "PDCCH";
  bwpId: string;
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  StartSymbolIndex: number;
  DurationSymbols: number;
  /** 45 bits, first = lowest group of six RBs from the first CRB multiple of 6 in the BWP (from its start for CORESET#0). */
  FreqDomainResource: string;
  CceRegMappingType: string;
  RegBundleSize: number;
  InterleaverSize: number;
  ShiftIndex: number;
  /** "coreset0" is configured by the MIB: L=6, R=2, and DMRS counted from its own first RB. */
  CoreSetType: "coreset0" | "other";
  precoderGranularity: string;
  dmrsScramblingId: number;
  searchSpace: {
    searchSpaceId: number;
    searchSpaceType: string;
    monitoringSlotPeriodicity: number;
    monitoringSlotOffset: number;
    monitoringSymbolsWithinSlot: string;
    duration: number;
    nrofCandidates: Record<string, number>;
  };
  dci: FapiDciPdu[];
}

/** REs a PDSCH must not use, rectangular in symbols and RBs, relative to the carrier. */
export interface FapiRateMatchPattern {
  rbStart: number;
  rbSize: number;
  /** 1 = every RB, 2 = every other one. */
  rbStep: number;
  /** 12 bits, first = subcarrier 0. */
  reMask: string;
  /** One bit per symbol, first = symbol 0. */
  symbPos: string;
}

export interface FapiCodeword {
  targetCodeRate: number;
  qamModOrder: number;
  modulation: string;
  mcsIndex: number;
  rvIndex: number;
  newDataIndicator: boolean;
  TBSize: number;
}

export interface FapiPdschPdu {
  pduType: "PDSCH";
  pduIndex: number;
  bwpId: string;
  RNTI: number;
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  NrOfCodewords: number;
  targetCodeRate: number;
  qamModOrder: number;
  modulation: string;
  mcsIndex: number;
  mcsTable: string;
  rvIndex: number;
  newDataIndicator: boolean;
  TBSize: number;
  /** Codeword 1, present above four layers. The fields above are codeword 0. */
  secondCodeword?: FapiCodeword;
  /** Set where there is no transport block and the coded bits are PN23 from this bit on, codeword after codeword. */
  pn23Start?: number;
  /** TBS_LBRM in bits (TS 38.212 §5.4.2.1). */
  tbsLbrm: number;
  nIdPdsch: number;
  nrOfLayers: number;
  /** Transmit port of the first layer; the others follow. */
  firstTxPort: number;
  transmissionScheme: number;
  /** Where DMRS subcarrier 0 is: 0 = common RB 0, 1 = the lowest RB of CORESET#0. */
  refPoint: number;
  /** DMRS symbol positions as a 14-bit bitmap string, MSB = symbol 0. */
  dlDmrsSymbPos: string;
  dmrsConfigType: number;
  dlDmrsScramblingId: number;
  dlDmrsScramblingId1: number;
  SCID: number;
  /** Each CDM group has a DM-RS sequence of its own (dmrs-Downlink-r16). */
  lowPaprDmrs: boolean;
  numDmrsCdmGrpsNoData: number;
  /** Bit p = port 1000+p. Layers take the ports in ascending order. */
  dmrsPorts: number;
  numFrontLoadDmrsSymbols: number;
  mappingType: string;
  dmrsTypeAPosition: number;
  /** 0 = RBG bitmap, 1 = contiguous. */
  resourceAlloc: number;
  /** Type 0 only: first bit = RBG 0, with groups of rbgSize aligned to the common grid. */
  rbBitmap?: string;
  rbgSize?: number;
  /** First VRB and count. VRB 0 is the CORESET's first RB for the common transmission types, else the BWP's. */
  rbStart: number;
  rbSize: number;
  /** Which case of TS 38.211 §7.3.1.6 maps VRBs to PRBs. */
  pdschTransType: PdschTransType;
  /** N_start^CORESET relative to the BWP; 0 unless a common transmission type. */
  coresetStartPoint: number;
  /** N_BWP,init^size, which bounds the interleaver of the common types. */
  initialDlBwpSize: number;
  VRBtoPRBBundleSize: number;
  StartSymbolIndex: number;
  NrOfSymbols: number;
  ptrs?: {
    PTRSTimeDensity: number;
    PTRSFreqDensity: number;
    PTRSReOffset: number;
    PTRSPortIndex: number;
    /** PT-RS EPRE over PDSCH EPRE per layer. */
    PTRSEpreRatioDb: number;
  };
  rateMatchPatterns: FapiRateMatchPattern[];
  /** PDSCH data EPRE over SSS EPRE. DMRS adds the boost its CDM groups give it (TS 38.214 Table 4.1-1). */
  powerControlOffsetSSDb: number;
  epreDbm: number;
  harqProcessId: number;
  /** Set when this PDSCH is a derived system-information transmission. */
  derivedFrom?: string;
}

export interface FapiSsbPdu {
  pduType: "SSB";
  PhysCellId: number;
  BetaPssDb: number;
  SsbBlockIndex: number;
  SsbSubcarrierOffset: number;
  ssbOffsetPointA: number;
  /** First symbol in the slot, of 14 in the carrier's spacing. Fractional if the SSB starts within one. */
  StartSymbolIndex: number;
  NrOfSymbols: number;
  ssbSubcarrierSpacing: number;
  /** k_SSB as the MIB and PBCH say it, where they do not say the block's place: "there is no SIB1 from here". */
  MibSubcarrierOffset?: number;
  /** Carrier RB span the block occupies. */
  rbStart: number;
  rbSize: number;
}

/** One resource. A tracking CSI-RS is two of these. */
export interface FapiCsiRsPdu {
  pduType: "CSI-RS";
  bwpId: string;
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  /** Carrier resource block. */
  StartRB: number;
  NrOfRBs: number;
  CSIType: string;
  Row: number;
  /** b_0 first. */
  FreqDomain: string;
  SymbL0: number;
  /** 0 where the row has no second position. */
  SymbL1: number;
  CDMType: string;
  FreqDensity: "three" | "one" | "dot5-even" | "dot5-odd";
  ScrambId: number;
  powerControlOffsetDb: number;
  powerControlOffsetSSDb: number;
}

export interface FapiPrsPdu {
  pduType: "PRS";
  bwpId: string;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  /** Carrier resource block. */
  StartRB: number;
  NrOfRBs: number;
  StartSymbolIndex: number;
  NrOfSymbols: number;
  /** The symbols it is sent on: those of the resource that no SSB uses. */
  symbPos: string;
  CombSize: number;
  CombOffset: number;
  SequenceId: number;
  prsResourceId: number;
  prsResourceSetId: number;
  powerControlOffsetSSDb: number;
}

/** Uplink control information inside a PUSCH (TS 38.212 §6.3.2). */
export interface FapiPuschUci {
  harqAckBitLength: number;
  csiPart1BitLength: number;
  csiPart2BitLength: number;
  /** Bits, first first. Null where the part is absent or its content is left to the generator. */
  harqAckPayload: string | null;
  csiPart1Payload: string | null;
  csiPart2Payload: string | null;
  /** CG-UCI, which goes before HARQ-ACK (TS 38.212 §6.3.2.1.3). Only where there is some. */
  cgUciPayload?: string;
  betaOffsetCgUci?: number;
  /** HARQ-ACK of the priority that the PUSCH does not have (§6.3.2.7). Only where there is some. */
  priorityIndex?: 0 | 1;
  otherHarqAckBitLength?: number;
  otherHarqAckPayload?: string | null;
  betaOffsetOtherHarqAck?: number;
  /** β_offset itself, not the index the DCI signals. */
  betaOffsetHarqAck: number;
  betaOffsetCsi1: number;
  betaOffsetCsi2: number;
  alphaScaling: number;
  /**
   * With a transport block in a repetition of type B: the elements that UCI could
   * use before the repetition was cut, which its share is counted from. Else 0.
   */
  nominalElements: number;
}

export interface FapiPuschPdu {
  pduType: "PUSCH";
  pduIndex: number;
  bwpId: string;
  RNTI: number;
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  targetCodeRate: number;
  qamModOrder: number;
  modulation: string;
  mcsIndex: number;
  mcsTable: string;
  transformPrecoding: boolean;
  nIdPusch: number;
  nrOfLayers: number;
  /** Ports the UE sends on: the precoder's rows, or one per layer without a codebook. */
  nrOfAntennaPorts: number;
  /** Transmit port of the first antenna port; the others follow. */
  firstTxPort: number;
  /** Row of TS 38.211 Tables 6.3.1.5-1 to -7; null when each layer has a port of its own. */
  tpmi: number | null;
  ulDmrsSymbPos: string;
  dmrsConfigType: number;
  /** N_ID^0 and N_ID^1. With transform precoding they only count for low-PAPR DM-RS. */
  ulDmrsScramblingId: number;
  ulDmrsScramblingId1: number;
  SCID: number;
  /** As for a PDSCH (dmrs-Uplink-r16), or with transform precoding a sequence of type 2 (dmrs-UplinkTransformPrecoding-r16). */
  lowPaprDmrs: boolean;
  /** n_ID^RS, which transform precoding uses instead of the scrambling ID. */
  puschIdentity: number;
  groupOrSequenceHopping: string;
  numDmrsCdmGrpsNoData: number;
  /** Bit p = DMRS port p. */
  dmrsPorts: number;
  numFrontLoadDmrsSymbols: number;
  mappingType: string;
  resourceAlloc: number;
  rbBitmap?: string;
  rbgSize?: number;
  rbStart: number;
  rbSize: number;
  StartSymbolIndex: number;
  NrOfSymbols: number;
  /** Within the slot: the second half of the symbols starts at `secondHopPRB`. */
  frequencyHopping: boolean;
  secondHopPRB: number;
  rvIndex: number;
  newDataIndicator: boolean;
  harqProcessId: number;
  /** False when the PUSCH carries UCI alone; `TBSize` is then 0. */
  ulSchPresent: boolean;
  TBSize: number;
  /** Slots that share the transport block, and which of them this is, from 0. */
  numSlotsTBoMS: number;
  slotOfTBoMS: number;
  /** TBS_LBRM in bits; 0 when the buffer is not limited. */
  tbsLbrm: number;
  ptrs?: {
    PTRSTimeDensity: number;
    PTRSFreqDensity: number;
    PTRSReOffset: number;
    PTRSEpreRatioDb: number;
    ports: { PTRSPortIndex: number; PTRSDmrsPort: number }[];
  };
  /** PT-RS with transform precoding: samples among the data, before the DFT. */
  transformPtrs?: { PTRSTimeDensity: number; numPtrsGroups: number; numSamplesPerGroup: number };
  uci?: FapiPuschUci;
  powerControlOffsetSSDb: number;
  epreDbm: number;
}

/** PUCCH formats 0 to 4. A field its format does not have is 0, false or null. */
export interface FapiPucchPdu {
  pduType: "PUCCH";
  pduIndex: number;
  bwpId: string;
  RNTI: number;
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  /** Transmit port of the first antenna port; the others follow. */
  firstTxPort: number;
  FormatType: number;
  prbStart: number;
  prbSize: number;
  /** Interlaced mapping: a bit per resource block of the bandwidth part. prbSize counts them. */
  rbBitmap?: string;
  StartSymbolIndex: number;
  NrOfSymbols: number;
  freqHopFlag: boolean;
  secondHopPRB: number;
  /** pucch-GroupHopping: "enable" sets the first of these, "disable" the second, "neither" none. */
  groupHopFlag: boolean;
  sequenceHopFlag: boolean;
  hoppingId: number;
  InitialCyclicShift: number;
  dataScramblingId: number;
  DmrsScramblingId: number;
  TimeDomainOccIdx: number;
  PreDftOccIdx: number;
  PreDftOccLen: number;
  AddDmrsFlag: boolean;
  pi2Bpsk: boolean;
  /** DM-RS sequences of type 2 (dmrs-UplinkTransformPrecodingPUCCH-r16). */
  lowPaprDmrs: boolean;
  maxCodeRate: number;
  /** Formats 0 and 1: 1 = a positive SR is sent. */
  SrBitLen: number;
  BitLenHarq: number;
  BitLenCsiPart1: number;
  BitLenCsiPart2: number;
  /** Formats 2 to 4: HARQ-ACK of priority 0 on a PUCCH of priority 1 (TS 38.212 §6.3.1.1.4). Only where there is some. */
  BitLenLowPriorityHarq?: number;
  lowPriorityHarqPayload?: string | null;
  /** Bits, first first. Null where there are none or their content is left to the generator. */
  srPayload: string | null;
  harqPayload: string | null;
  csiPart1Payload: string | null;
  csiPart2Payload: string | null;
  powerControlOffsetSSDb: number;
  epreDbm: number;
}

/** One preamble. `docs/design/fapi-projection.md` says what each field counts from. */
export interface FapiPrachPdu {
  pduType: "PRACH";
  physCellId: number;
  /** 1 for the settings that RedCap devices have of their own. Those of the cell are 0, which is not written. */
  prachResConfigIndex?: number;
  /** Of this occasion: "B1", never "A1/B1". */
  prachFormat: string;
  /** In kHz, so 1.25 or 5 for a long preamble. */
  prachSubcarrierSpacing: number;
  prachSequenceLength: number;
  /** From the start of the subframe, in symbols of the preamble's own numerology. */
  prachStartSymbol: number;
  /** n_t and n_RA of TS 38.211 §5.3.2. */
  timeOccasion: number;
  numRa: number;
  /** Blocks of the carrier. */
  rbStart: number;
  rbSize: number;
  rootSequenceIndex: number;
  /** zeroCorrelationZoneConfig, the index and not N_CS. */
  numCs: number;
  restrictedSetConfig: string;
  preambleIndex: number;
  powerControlOffsetSSDb: number;
  epreDbm: number;
}

/** SRS. `docs/design/fapi-projection.md` says what each field counts from. */
export interface FapiSrsPdu {
  pduType: "SRS";
  pduIndex: number;
  bwpId: string;
  RNTI: number;
  BWPStart: number;
  BWPSize: number;
  SubcarrierSpacing: number;
  CyclicPrefix: "normal" | "extended";
  /** Configured by SRS-PosResource and not by SRS-Resource. */
  forPositioning: boolean;
  numAntPorts: number;
  /** Transmit port of the first antenna port; the others follow. */
  firstTxPort: number;
  numSymbols: number;
  numRepetitions: number;
  timeStartPosition: number;
  configIndex: number;
  sequenceId: number;
  bandwidthIndex: number;
  combSize: number;
  combOffset: number;
  cyclicShift: number;
  frequencyPosition: number;
  frequencyShift: number;
  frequencyHopping: number;
  freqScalingFactor: number;
  startRBIndex: number;
  startRBHopping: boolean;
  groupOrSequenceHopping: string;
  resourceType: string;
  /** Both are 0 when aperiodic. */
  Tsrs: number;
  Toffset: number;
  powerControlOffsetSSDb: number;
  epreDbm: number;
}

/** Of an uplink channel in shared spectrum. */
interface PrefixExtension {
  /**
   * T_ext of TS 38.211 §5.3.1 in T_c, rounded down: for how long before its first symbol the channel already sends the
   * end of that symbol. Left out without an extension.
   */
  cpExtensionTc?: number;
}

export type FapiDlPdu = FapiPdcchPdu | FapiPdschPdu | FapiSsbPdu | FapiCsiRsPdu | FapiPrsPdu;
export type FapiUlPdu = FapiPrachPdu | ((FapiPuschPdu | FapiPucchPdu | FapiSrsPdu) & PrefixExtension);

/** One transport block handed to the generator (TX_Data.request). */
export interface FapiTxDataPdu {
  pduIndex: number;
  /** Which codeword of the PDU this transport block feeds. */
  CwIndex: number;
  RNTI: number;
  TBSize: number;
  /** Explicit payload as hex, or null when the generator should fill randomly. */
  payloadHex: string | null;
  /** The PUSCH that carried this transport block first: the filler, if it is one, is that one's. */
  repeats?: { SFN: number; Slot: number; pduIndex: number };
}

export interface FapiSlot {
  /** System frame number and slot within that frame. */
  SFN: number;
  Slot: number;
  /** Absolute slot index in the authored timeline. */
  absoluteSlot: number;
  direction: string;
  dlTti: { nPDUs: number; pdus: FapiDlPdu[] };
  ulTti: { nPDUs: number; pdus: FapiUlPdu[] };
  txData: { nPDUs: number; pdus: FapiTxDataPdu[] };
}

export interface FapiProjection {
  cellConfig: FapiCellConfig;
  slots: FapiSlot[];
}

// ---- Helpers ----

/** 14-bit symbol bitmap as a binary string, MSB = symbol 0. */
function symbolBitmap(symbols: number[], nSym: number): string {
  const bits = Array.from({ length: nSym }, (_, i) => (symbols.includes(i) ? "1" : "0"));
  return bits.join("");
}

function bwpFields(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation) {
  const bwp = bwpForAllocation(bwps, a.bwpId, channelDef(a.type).link);
  return {
    bwpId: bwp?.id ?? "",
    BWPStart: bwp?.startRb ?? 0,
    BWPSize: bwp?.numRb ?? config.nRB,
    SubcarrierSpacing: scsKhz((bwp?.mu ?? config.mu) as Mu),
    CyclicPrefix: bwp?.cyclicPrefix ?? config.cyclicPrefix,
  };
}

// ---- Per-channel PDU builders ----

/** A CORESET's 45-bit frequencyDomainResources. CORESET#0 is every group of its own BWP. */
function coresetBitmap(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation): string {
  const bits = isCoreset0(a)
    ? Array.from({ length: Math.floor(a.numRb / 6) }, () => 1)
    : coresetGroups(a, bwps, config.offsetToCarrier);
  return bits.join("").padEnd(45, "0");
}

function pdcchPdu(
  config: WaveformConfig,
  bwps: Bwp[],
  a: ChannelAllocation,
  dcis: FapiDciPdu[],
): FapiPdcchPdu {
  const p = a.params;
  return {
    pduType: "PDCCH",
    ...bwpFields(config, bwps, a),
    StartSymbolIndex: a.startSymbol,
    DurationSymbols: a.numSymbols,
    FreqDomainResource: coresetBitmap(config, bwps, a),
    CceRegMappingType: String(p.cceRegMappingType ?? "interleaved"),
    RegBundleSize: Number(p.regBundleSize ?? 6),
    InterleaverSize: Number(p.interleaverSize ?? 2),
    ShiftIndex: Number(p.shiftIndex ?? 0),
    CoreSetType: isCoreset0(a) ? "coreset0" : "other",
    precoderGranularity: String(p.precoderGranularity ?? "sameAsREG-bundle"),
    dmrsScramblingId: pdcchDmrsId(config.pci, a),
    searchSpace: {
      searchSpaceId: Number(p.searchSpaceId ?? 1),
      searchSpaceType: String(p.searchSpaceType ?? "ue-Specific"),
      monitoringSlotPeriodicity: Number(p.monitoringPeriodicitySlots ?? 1),
      monitoringSlotOffset: Number(p.monitoringOffsetSlots ?? 0),
      monitoringSymbolsWithinSlot: String(p.monitoringSymbolsInSlot ?? "8000"),
      duration: Number(p.searchSpaceDuration ?? 1),
      nrofCandidates: {
        aggregationLevel1: Number(p.nrofCandidatesAL1 ?? 0),
        aggregationLevel2: Number(p.nrofCandidatesAL2 ?? 0),
        aggregationLevel4: Number(p.nrofCandidatesAL4 ?? 0),
        aggregationLevel8: Number(p.nrofCandidatesAL8 ?? 0),
        aggregationLevel16: Number(p.nrofCandidatesAL16 ?? 0),
      },
    },
    dci: dcis,
  };
}

/**
 * How far the test sequence is. It begins in the first slot of each frame that has any, and goes on from
 * slot to slot, for the PDCCHs and for each RNTI on its own (TS 38.141-1 §4.9.2.3).
 */
class TestBits {
  private frame = -1;
  private sent = new Map<string, number>();

  /** Where `count` bits start. Slots have to be asked for in order. */
  take(frame: number, user: string, count: number): number {
    if (frame !== this.frame) this.sent.clear();
    this.frame = frame;
    const start = this.sent.get(user) ?? 0;
    this.sent.set(user, start + count);
    return start;
  }
}

function dciPdu(pci: number, a: ChannelAllocation, dci: Dci, cceIndex: number): FapiDciPdu {
  const p = a.params;
  const scrambling = dciScrambling(pci, p, dci.rnti);
  return {
    RNTI: dci.rnti,
    ScramblingId: scrambling.id,
    ScramblingRNTI: scrambling.rnti,
    CceIndex: cceIndex,
    AggregationLevel: Number(p.aggregationLevel ?? 4),
    dciFormat: dci.format,
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
    PayloadSizeBits: dci.sizeBits,
    Payload: dci.bits,
    fields: dci.fields.map((f) => ({ field: f.field, value: f.value, bits: f.bits })),
  };
}

function codeword(a: ChannelAllocation, index: number, nPrb: number, nSym: number): FapiCodeword {
  const { mcs, rv, ndi } = codewordParams(a, index);
  const { qm, codeRate } = mcsInfo(mcs, String(a.params.mcsTable ?? "64QAM"), mcsOptions(a));
  return {
    targetCodeRate: codeRate,
    qamModOrder: qm,
    modulation: modulationName(qm),
    mcsIndex: mcs,
    rvIndex: rv,
    newDataIndicator: ndi,
    TBSize: computeTbs(a, index, nPrb, nSym).tbs,
  };
}

const widestBwp = (bwps: Bwp[], link: Link) => Math.max(...bwps.filter((b) => b.link === link).map((b) => b.numRb), 1);

/**
 * TBS_LBRM of a PDSCH (TS 38.212 §5.4.2.1). A device's own follow its bandwidth parts and at most
 * four layers. Those of MBS follow the CFRs and, for broadcast, a single layer.
 */
function pdschTbsLbrm(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation, grant: GrantContext): number {
  const layers = Number(a.params.maxMimoLayers ?? 4);
  const table = String(a.params.mcsTable ?? "64QAM");
  const service = mbsService(a.params);
  if (!service) return tbsLbrm(widestBwp(bwpsFor(config, bwps, a), "DL"), Math.min(4, layers), table);
  const own = [a, ...(grant.slots ?? []).flatMap((s) => s.allocations.filter((x) => x.type === "PDSCH" && mbsService(x.params) === service))];
  const widest = Math.max(...own.map((x) => cfrOf(bwps, x, grant)?.numRb ?? 1));
  if (service === "broadcast") return tbsLbrm(widest, 1, table);
  return tbsLbrm(widest, layers, own.some((x) => x.params.mcsTable === "256QAM") ? "256QAM" : table);
}

/** What a PDSCH is scheduled by and shares its slot with. */
interface PdschContext {
  pdcch?: ChannelAllocation;
  grant: GrantContext;
  reserved: FapiRateMatchPattern[];
  derivedFrom?: string;
  /** Says where this many test bits start, for a PDSCH that sends those. */
  testBits?: (count: number) => number;
}

function pdschPdu(
  config: WaveformConfig,
  bwps: Bwp[],
  authored: ChannelAllocation,
  pduIndex: number,
  nSym: number,
  { pdcch, grant, reserved, derivedFrom, testBits }: PdschContext,
): FapiPdschPdu {
  // A PDSCH of MBS counts from its CFR, so that is the bandwidth part of its PDU (TS 38.211 §4.4.6).
  const { bwp: part, pdsch: a } = inCfr(bwps, authored, grant);
  const p = a.params;
  const bwp = { ...bwpFields(config, bwps, a), ...(part ? { BWPStart: part.startRb, BWPSize: part.numRb } : {}) };
  const crb = config.offsetToCarrier + bwp.BWPStart;
  const prbs = allocatedPrbs(authored, pdcch, bwps, grant);
  const mapping = pdschMapping(authored, pdcch, bwps, grant);
  const layers = Number(p.numLayers ?? 1);
  const codewords = codewordsForLayers(layers);
  const dmrs = pdschDmrs(p);
  const cws = Array.from({ length: codewords }, (_, i) => {
    const cw = codeword(a, i, prbs.length, nSym);
    return testBits ? { ...cw, TBSize: 0 } : cw;
  });
  const [first, second] = cws;
  const rateMatchPatterns = reserved.filter((r) => overlapsPdsch(r, a, prbs));
  const bitsPerElement = cws.reduce((sum, cw, i) => sum + cw.qamModOrder * layersPerCodeword(layers)[i], 0);
  const fromCoreset0 = !!pdcch && isCoreset0(pdcch) && Number(p.rnti) === 0xffff;
  return {
    pduType: "PDSCH",
    pduIndex,
    ...bwp,
    RNTI: Number(p.rnti ?? 1),
    NrOfCodewords: codewords,
    targetCodeRate: first.targetCodeRate,
    qamModOrder: first.qamModOrder,
    modulation: first.modulation,
    mcsIndex: first.mcsIndex,
    mcsTable: String(p.mcsTable ?? "64QAM"),
    rvIndex: first.rvIndex,
    newDataIndicator: first.newDataIndicator,
    TBSize: first.TBSize,
    ...(second ? { secondCodeword: second } : {}),
    ...(testBits ? { pn23Start: testBits(bitsPerElement * dataElements(a, prbs, rateMatchPatterns, nSym)) } : {}),
    tbsLbrm: pdschTbsLbrm(config, bwps, authored, grant),
    nIdPdsch: configured(p.nIdPdsch, config.pci),
    nrOfLayers: layers,
    firstTxPort: Number(p.firstTxPort ?? 0),
    transmissionScheme: 0,
    // Only the Type0-PDCCH search space counts DMRS from CORESET#0 (TS 38.211
    // §7.4.1.1.2); SI messages come from it too but through another search space.
    refPoint: fromCoreset0 && String(pdcch.params.searchSpaceType) === "common-Type0" ? 1 : 0,
    dlDmrsSymbPos: symbolBitmap(dmrsSymbolsFor(a, nSym), nSym),
    dmrsConfigType: dmrs.type,
    dlDmrsScramblingId: configured(p.dmrsScramblingId0, config.pci),
    dlDmrsScramblingId1: configured(p.dmrsScramblingId1, config.pci),
    SCID: Number(p.nSCID ?? 0),
    lowPaprDmrs: Boolean(p.lowPaprDmrs),
    numDmrsCdmGrpsNoData: dmrs.cdmGroups,
    dmrsPorts: dmrs.ports.reduce((mask, port) => mask | (1 << port), 0),
    numFrontLoadDmrsSymbols: dmrs.frontLoad,
    mappingType: String(p.mappingType ?? "A"),
    dmrsTypeAPosition: Number(p.dmrsTypeAPosition ?? 2),
    resourceAlloc: isType0(a) ? 0 : 1,
    ...(isType0(a)
      ? {
          rbBitmap: rbgBitmap(a, crb, bwp.BWPSize).join(""),
          rbgSize: rbgSize(bwp.BWPSize, Number(p.rbgConfig ?? 1)),
        }
      : {}),
    rbStart: isType0(a) ? 0 : a.startRb - mapping.coresetStart,
    rbSize: prbs.length,
    pdschTransType: mapping.transType,
    coresetStartPoint: mapping.coresetStart,
    initialDlBwpSize: mapping.initialSize,
    VRBtoPRBBundleSize: mapping.bundleSize,
    StartSymbolIndex: a.startSymbol,
    NrOfSymbols: a.numSymbols,
    ...(ptrsSent(p, a.numSymbols)
      ? {
          ptrs: {
            PTRSTimeDensity: Number(p.ptrsTimeDensity ?? 1),
            PTRSFreqDensity: Number(p.ptrsFreqDensity ?? 2),
            PTRSReOffset: Number(p.ptrsReOffset ?? 0),
            PTRSPortIndex: ptrsPort(p),
            PTRSEpreRatioDb: ptrsEpreRatioDb(layers, Number(p.ptrsEpreRatio ?? 0)),
          },
        }
      : {}),
    rateMatchPatterns,
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
    epreDbm: allocationEpreDbm(config, a),
    harqProcessId: Number(p.harqProcess ?? 0),
    ...(derivedFrom ? { derivedFrom } : {}),
  };
}

/** How many elements the data of a PDSCH has on each layer. */
function dataElements(a: ChannelAllocation, prbs: number[], patterns: FapiRateMatchPattern[], nSym: number): number {
  const maskOf = (subcarriers: number[]) => subcarriers.reduce((mask, k) => mask | (1 << k), 0);
  const { type, cdmGroups } = pdschDmrs(a.params);
  const dmrsSymbols = new Set(dmrsSymbolsFor(a, nSym));
  const dmrs = maskOf(Array.from({ length: cdmGroups }, (_, group) => dmrsSubcarriers(type, group)).flat());
  const ptrs = ptrsRes(a, frequencyPieces(a, prbs), dmrsSymbols);
  let count = 0;
  for (let l = a.startSymbol; l < a.startSymbol + a.numSymbols; l++) {
    const taken = new Map(prbs.map((rb) => [rb, dmrsSymbols.has(l) ? dmrs : 0]));
    const take = (rb: number, mask: number) => {
      const before = taken.get(rb);
      if (before !== undefined) taken.set(rb, before | mask);
    };
    for (const r of patterns.filter((r) => r.symbPos[l] === "1")) {
      const mask = maskOf([...r.reMask].flatMap((bit, k) => (bit === "1" ? k : [])));
      for (let rb = r.rbStart; rb < r.rbStart + r.rbSize; rb += r.rbStep) take(rb, mask);
    }
    for (const re of ptrs) if (re.symbol === l) take(Math.floor(re.subcarrier / 12), 1 << re.subcarrier % 12);
    for (const mask of taken.values()) for (let k = 0; k < 12; k++) count += ((mask >> k) & 1) ^ 1;
  }
  return count;
}

/** Whether a pattern touches any RE of this PDSCH; the rest would only be noise in the PDU. */
function overlapsPdsch(r: FapiRateMatchPattern, a: ChannelAllocation, prbs: number[]): boolean {
  const inTime = r.symbPos.slice(a.startSymbol, a.startSymbol + a.numSymbols).includes("1");
  return (
    inTime && prbs.some((rb) => rb >= r.rbStart && rb < r.rbStart + r.rbSize && (rb - r.rbStart) % r.rbStep === 0)
  );
}

/** Single elements this PDSCH is mapped around: the slot's CSI-RS, and the reference signals of LTE. */
function elementRegions(wf: Waveform, slot: Slot, pdsch: ChannelAllocation, nSym: number): FapiRateMatchPattern[] {
  const patterns = [
    ...slot.allocations.filter((a) => csiRsAvoidedBy(pdsch, knowsCsiRs(pdsch.params), a)).map((a) => csiRsPattern(wf.config, wf.bwps, a)),
    ...lteCrsAvoidedBy(wf.config, pdsch, knowsReservedResources(pdsch.params), slot.index),
  ];
  return patterns.map((r) => {
    const reMask = Array.from({ length: 12 }, (_, k) => (r.subcarriers.includes(k) ? "1" : "0")).join("");
    return { rbStart: r.startRb, rbSize: r.numRb, rbStep: r.rbStep, reMask, symbPos: symbolBitmap(r.symbols, nSym) };
  });
}

/**
 * What a dedicated PDSCH is mapped around (TS 38.214 §5.1.4): the resource blocks of the SSBs its devices know
 * and, of each CORESET, the blocks given here. Those are all of it where
 * the UE has a RateMatchPattern for it, which it is taken to have unless the
 * CORESET says otherwise. Then a PDSCH does not depend on which candidates
 * inside one happen to carry a DCI.
 */
function reservedRegions(wf: Waveform, slot: Slot, ssbs: CellSsb[], coresets: [ChannelAllocation, number[]][]): FapiRateMatchPattern[] {
  const { config } = wf;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const range = (from: number, to: number) =>
    symbolBitmap(Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i), nSym);
  const whole = { rbStep: 1, reMask: "1".repeat(12) };
  const out: FapiRateMatchPattern[] = [];
  for (const ssb of ssbs) {
    const { startRb, numRb } = ssbBlockedRbs(config, ssb);
    // A symbol the SSB only partly covers is still one the PDSCH cannot use.
    for (const { symbols } of ssbSpansForSlot(config, ssb, slot.index, "assumed")) {
      out.push({ rbStart: startRb, rbSize: numRb, ...whole, symbPos: symbolBitmap(symbols, nSym) });
    }
  }
  for (const [pdcch, rbs] of coresets) {
    for (const [rbStart, rbSize] of rbRuns(rbs)) {
      out.push({ rbStart, rbSize, ...whole, symbPos: range(pdcch.startSymbol, pdcch.startSymbol + pdcch.numSymbols) });
    }
  }
  return out;
}

function csiRsPdus(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation): FapiCsiRsPdu[] {
  const p = a.params;
  const row = csiRsRow(p);
  const set = csiRsSetBits(p);
  const density = csiRsDensity(p);
  return csiRsStarts(a).map((l0) => ({
    pduType: "CSI-RS",
    ...bwpFields(config, bwps, a),
    StartRB: allocationCarrierRb(bwps, a, "DL").startRb,
    NrOfRBs: a.numRb,
    CSIType: String(p.csiType ?? "NZP"),
    Row: csiRsRowNumber(p),
    FreqDomain: Array.from({ length: row.bits }, (_, i) => (set.includes(i) ? "1" : "0")).join(""),
    SymbL0: l0,
    SymbL1: row.usesL1 ? Number(p.firstOfdmSymbol2 ?? 0) : 0,
    CDMType: row.cdm,
    FreqDensity: density === 3 ? "three" : density === 1 ? "one" : p.densityPrbs === "odd" ? "dot5-odd" : "dot5-even",
    ScrambId: Number(p.scramblingId ?? 0),
    powerControlOffsetDb: Number(p.powerControlOffsetDb ?? 0),
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
  }));
}

function prsPdu(wf: Waveform, slot: Slot, a: ChannelAllocation, nSym: number): FapiPrsPdu {
  const p = a.params;
  const { bwpId, SubcarrierSpacing, CyclicPrefix } = bwpFields(wf.config, wf.bwps, a);
  return {
    pduType: "PRS",
    bwpId,
    SubcarrierSpacing,
    CyclicPrefix,
    StartRB: allocationCarrierRb(wf.bwps, a, "DL").startRb,
    NrOfRBs: a.numRb,
    StartSymbolIndex: a.startSymbol,
    NrOfSymbols: a.numSymbols,
    symbPos: symbolBitmap(prsSymbols(a, cellSsbSymbolsInSlot(wf.config, wf.ssb, slot.index)), nSym),
    CombSize: prsComb(p),
    CombOffset: Number(p.combOffset ?? 0),
    SequenceId: Number(p.sequenceId ?? 0),
    prsResourceId: Number(p.prsResourceId ?? 0),
    prsResourceSetId: Number(p.prsResourceSetId ?? 0),
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
  };
}

function puschUci(a: ChannelAllocation, numRb: number, nSym: number): FapiPuschUci {
  const p = a.params;
  const lengths = [p.harqAckBitLen, p.csiPart1BitLen, p.csiPart2BitLen].map((n) => Number(n ?? 0));
  const other = otherHarqAckBits(p);
  const [ack, otherAck, csi1, csi2] = splitUci(String(p.uciPayload ?? ""), [lengths[0], other, lengths[1], lengths[2]]);
  const cg = cgUciBits(p);
  return {
    ...(cg ? { cgUciPayload: cg, betaOffsetCgUci: betaOffset("harqAck", Number(p.betaOffsetCgUci ?? 11)) } : {}),
    ...(other
      ? {
          priorityIndex: Number(p.priorityIndex ?? 0) === 1 ? 1 : 0,
          otherHarqAckBitLength: other,
          otherHarqAckPayload: otherAck,
          betaOffsetOtherHarqAck: betaOffset("harqAck", Number(p.betaOffsetHarqAckOther ?? 11)),
        }
      : {}),
    harqAckBitLength: lengths[0],
    csiPart1BitLength: lengths[1],
    csiPart2BitLength: lengths[2],
    harqAckPayload: ack,
    csiPart1Payload: csi1,
    csiPart2Payload: csi2,
    betaOffsetHarqAck: betaOffset("harqAck", Number(p.betaOffsetHarqAck ?? 11)),
    betaOffsetCsi1: betaOffset("csi", Number(p.betaOffsetCsi1 ?? 13)),
    betaOffsetCsi2: betaOffset("csi", Number(p.betaOffsetCsi2 ?? 13)),
    alphaScaling: Number(p.alphaScaling ?? 1),
    nominalElements:
      isRepetitionB(p) && puschCarriesData(p)
        ? uciElements(nominalRepetition(a), numRb, nSym).reduce((sum, n) => sum + n, 0)
        : 0,
  };
}

function puschPdu(
  config: WaveformConfig,
  bwps: Bwp[],
  a: ChannelAllocation,
  pduIndex: number,
  nSym: number,
): FapiPuschPdu {
  const p = a.params;
  const bwp = bwpFields(config, bwps, a);
  const crb = config.offsetToCarrier + bwp.BWPStart;
  const prbs = allocatedPrbs(a, undefined, bwps, { offsetToCarrier: config.offsetToCarrier });
  const dmrs = puschDmrs(p);
  const layers = Number(p.numLayers ?? 1);
  const transform = Boolean(p.transformPrecoding);
  const { TBSize, ...coding } = codeword(a, 0, prbs.length, nSym);
  const ulSch = puschCarriesData(p);
  const limited = String(p.rateMatching ?? "full") === "limited";
  const [groups, samples] = PTRS_GROUPS[String(p.ptrsGroups ?? "2x2")] ?? PTRS_GROUPS["2x2"];
  const ports = puschPtrsPorts(p, dmrs.ports);
  return {
    pduType: "PUSCH",
    pduIndex,
    ...bwp,
    RNTI: Number(p.rnti ?? 1),
    ...coding,
    mcsTable: String(p.mcsTable ?? "64QAM"),
    transformPrecoding: transform,
    nIdPusch: configured(p.nIdPusch, config.pci),
    nrOfLayers: layers,
    nrOfAntennaPorts: puschAntennaPorts(p),
    firstTxPort: Number(p.firstTxPort ?? 0),
    tpmi: String(p.txScheme ?? "nonCodebook") === "codebook" ? Number(p.tpmi ?? 0) : null,
    ulDmrsSymbPos: symbolBitmap(dmrsSymbolsFor(a, nSym), nSym),
    dmrsConfigType: dmrs.type,
    ulDmrsScramblingId: configured(p.dmrsScramblingId0, config.pci),
    ulDmrsScramblingId1: configured(p.dmrsScramblingId1, config.pci),
    SCID: puschDmrsIsScrambled(p) ? Number(p.nSCID ?? 0) : 0,
    lowPaprDmrs: puschLowPaprDmrs(p),
    puschIdentity: configured(p.nPuschIdentity, config.pci),
    groupOrSequenceHopping: transform ? String(p.dmrsSequenceHopping ?? "neither") : "neither",
    numDmrsCdmGrpsNoData: dmrs.cdmGroups,
    dmrsPorts: dmrs.ports.reduce((mask, port) => mask | (1 << port), 0),
    numFrontLoadDmrsSymbols: dmrs.frontLoad,
    mappingType: String(p.mappingType ?? "A"),
    resourceAlloc: isInterlaced(a) ? 2 : isType0(a) ? 0 : 1,
    ...(isInterlaced(a) ? { rbBitmap: blockBitmap(prbs, bwp), rbgSize: 1 } : {}),
    ...(isType0(a)
      ? {
          rbBitmap: rbgBitmap(a, crb, bwp.BWPSize).join(""),
          rbgSize: rbgSize(bwp.BWPSize, Number(p.rbgConfig ?? 1)),
        }
      : {}),
    rbStart: isType0(a) || isInterlaced(a) ? 0 : a.startRb,
    rbSize: prbs.length,
    StartSymbolIndex: a.startSymbol,
    NrOfSymbols: a.numSymbols,
    frequencyHopping: Boolean(p.freqHopping),
    secondHopPRB: p.freqHopping ? Number(p.secondHopPrb ?? 0) : 0,
    harqProcessId: Number(p.harqProcess ?? 0),
    ulSchPresent: ulSch,
    TBSize: ulSch ? TBSize : 0,
    numSlotsTBoMS: slotsPerBlock(p),
    slotOfTBoMS: occasion(p) % slotsPerBlock(p),
    tbsLbrm: limited ? tbsLbrm(Math.max(bwp.BWPSize, widestBwp(bwpsFor(config, bwps, a), "UL")), Math.min(4, Number(p.maxMimoLayers ?? 4)), String(p.mcsTable ?? "64QAM")) : 0,
    ...(!transform && ptrsSent(p, a.numSymbols)
      ? {
          ptrs: {
            PTRSTimeDensity: Number(p.ptrsTimeDensity ?? 1),
            PTRSFreqDensity: Number(p.ptrsFreqDensity ?? 2),
            PTRSReOffset: Number(p.ptrsReOffset ?? 0),
            PTRSEpreRatioDb: puschPtrsRatioDb(layers, puschCoherence(p), ports.length, Number(p.ptrsPower ?? 0)),
            ports: ports.map(({ port, dmrsPort }) => ({ PTRSPortIndex: port, PTRSDmrsPort: dmrsPort })),
          },
        }
      : {}),
    ...(transform && p.ptrsEnabled
      ? {
          transformPtrs: {
            PTRSTimeDensity: Number(p.ptrsTimeDensity ?? 1),
            numPtrsGroups: groups,
            numSamplesPerGroup: samples,
          },
        }
      : {}),
    ...(p.uciOnPusch ? { uci: puschUci(a, prbs.length, nSym) } : {}),
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
    epreDbm: allocationEpreDbm(config, a),
  };
}

/** Resource blocks of the carrier as a bitmap over a bandwidth part, its first block first. */
function blockBitmap(prbs: number[], { BWPStart, BWPSize }: { BWPStart: number; BWPSize: number }): string {
  const taken = new Set(prbs);
  return Array.from({ length: BWPSize }, (_, i) => (taken.has(BWPStart + i) ? "1" : "0")).join("");
}

function pucchPdu(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation, pduIndex: number): FapiPucchPdu {
  const p = a.params;
  const format = pucchFormat(p);
  const hopping = pucchHopping(p, a.numSymbols);
  const { harqAck, harqAckLow, sr, csiPart1, csiPart2 } = pucchUci(p);
  // The two bits of formats 0 and 1 are the one of priority 1 and then that of priority 0 (TS 38.213 §9.2.5.3).
  const [acks, lowAcks] = format <= 1 ? [harqAck + harqAckLow, 0] : [harqAck, harqAckLow];
  const only = <T,>(formats: number[], value: T, otherwise: T) => (formats.includes(format) ? value : otherwise);
  const lowPapr = pucchLowPaprDmrs(p);
  const bwp = bwpFields(config, bwps, a);
  const interlaced = isInterlaced(a) ? allocatedPrbs(a, undefined, bwps, { offsetToCarrier: config.offsetToCarrier }) : null;
  const spreading = pucchSpreading(p);
  const srBits = only([2, 3, 4], sr, 0);
  const [ackPayload, srPayload, lowPayload, csi1Payload, csi2Payload] = splitUci(String(p.uciPayload ?? ""), [acks, srBits, lowAcks, csiPart1, csiPart2]);
  return {
    pduType: "PUCCH",
    pduIndex,
    ...bwp,
    RNTI: Number(p.rnti ?? 1),
    firstTxPort: Number(p.firstTxPort ?? 0),
    FormatType: format,
    prbStart: interlaced ? 0 : a.startRb,
    prbSize: interlaced ? interlaced.length : a.numRb,
    ...(interlaced ? { rbBitmap: blockBitmap(interlaced, bwp) } : {}),
    StartSymbolIndex: a.startSymbol,
    NrOfSymbols: a.numSymbols,
    freqHopFlag: hopping,
    secondHopPRB: hopping ? Number(p.secondHopPrb ?? 0) : 0,
    groupHopFlag: only([0, 1, 3, 4], p.groupHopping === "enable", false),
    sequenceHopFlag: only([0, 1, 3, 4], p.groupHopping === "disable", false),
    hoppingId: only([0, 1, 3, 4], configured(p.hoppingId, config.pci), 0),
    InitialCyclicShift: only([0, 1], Number(p.initialCyclicShift ?? 0), 0),
    dataScramblingId: only([2, 3, 4], configured(p.nIdPucchScrambling, config.pci), 0),
    DmrsScramblingId: format === 2 || lowPapr ? configured(p.nIdPucchDmrs, config.pci) : 0,
    TimeDomainOccIdx: only([1], Number(p.timeDomainOCC ?? 0), 0),
    PreDftOccIdx: spreading > 1 ? Number(p.occIndex ?? 0) : 0,
    PreDftOccLen: spreading > 1 ? spreading : 0,
    AddDmrsFlag: only([3, 4], Boolean(p.addDmrs), false),
    pi2Bpsk: only([3, 4], Boolean(p.pi2Bpsk), false),
    lowPaprDmrs: lowPapr,
    maxCodeRate: only([2, 3, 4], Number(p.maxCodeRate ?? 0.25), 0),
    SrBitLen: sr,
    BitLenHarq: acks,
    BitLenCsiPart1: csiPart1,
    BitLenCsiPart2: csiPart2,
    ...(lowAcks ? { BitLenLowPriorityHarq: lowAcks, lowPriorityHarqPayload: lowPayload } : {}),
    srPayload,
    harqPayload: ackPayload,
    csiPart1Payload: csi1Payload,
    csiPart2Payload: csi2Payload,
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
    epreDbm: allocationEpreDbm(config, a),
  };
}

function srsPdu(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation, slotIndex: number, pduIndex: number): FapiSrsPdu {
  const p = a.params;
  const s = srsSettings(p);
  const bwp = bwpFields(config, bwps, a);
  const bwpStart = config.offsetToCarrier + bwp.BWPStart;
  return {
    pduType: "SRS",
    pduIndex,
    ...bwp,
    RNTI: Number(p.rnti ?? 1),
    forPositioning: isPositioning(p),
    numAntPorts: s.ports,
    firstTxPort: Number(p.firstTxPort ?? 0),
    numSymbols: s.symbols,
    numRepetitions: s.repetition,
    timeStartPosition: a.startSymbol,
    configIndex: Number(p.cSrs ?? 0),
    sequenceId: Number(p.sequenceId ?? 0),
    bandwidthIndex: s.bSrs,
    combSize: s.comb,
    combOffset: Number(p.combOffset ?? 0),
    cyclicShift: Number(p.cyclicShift ?? 0),
    frequencyPosition: s.position,
    // The validator reports a place that no shift describes.
    frequencyShift: srsFrequencyShift(bwpStart + a.startRb, bwpStart) ?? bwpStart + a.startRb,
    frequencyHopping: s.bHop,
    freqScalingFactor: s.scaling,
    startRBIndex: s.startRbIndex,
    startRBHopping: s.startRbHopping,
    groupOrSequenceHopping: String(p.groupOrSequenceHopping ?? "neither"),
    resourceType: String(p.resourceType ?? "periodic"),
    Tsrs: s.period,
    Toffset: s.period ? srsSlotNumber(config, slotIndex) % s.period : 0,
    powerControlOffsetSSDb: Number(p.powerControlOffsetSsDb ?? 0),
    epreDbm: allocationEpreDbm(config, a),
  };
}

/** The transport block that a payload fills, with zeros after it; null where it is left to the generator. */
function wholePayload(data: string, tbs: number): string | null {
  const hex = data.replace(/\s+/g, "");
  return hex.length > 0 ? hex.padEnd(tbs / 4, "0") : null;
}

/** Names a PDU of another slot. Each of these channels takes a number, in the order of the slot. */
function whereOf({ slot, data }: Transmission, perFrame: number) {
  const numbered = slot.allocations.filter((a) => ["PDSCH", "PUSCH", "PUCCH", "SRS"].includes(a.type));
  return {
    SFN: Math.floor(slot.index / perFrame),
    Slot: slot.index % perFrame,
    pduIndex: numbered.findIndex((a) => a.id === data.id),
  };
}

// ---- Slot projection ----

function projectSlot(wf: Waveform, authored: Slot, testBits: TestBits): FapiSlot {
  const { config, bwps } = wf;
  const slot = withDmrsPlaced(config, bwps, authored, wf.si, wf.ssb, wf.slots);
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const perFrame = slotsPerFrame(config.mu as Mu);

  // The derived SI allocations reference the synthetic CORESET#0 initial DL BWP.
  // It is scoped to the SI builders only (below): adding it to the shared BWP
  // set would make it count as a second configured DL BWP and widen every UE's
  // DCI 1_1 bandwidth-part-indicator field.
  const si0 = coreset0Bwp(config, wf.si.sib1, wf.ssb);
  const siBwps = si0 ? [...wf.bwps, si0] : wf.bwps;

  const extension = (a: ChannelAllocation) => {
    const { length } = prefixExtension(config, wf.slots, slot, a);
    return length > 0 ? { cpExtensionTc: length } : {};
  };

  const dl: FapiDlPdu[] = [];
  const pdcchs: [ChannelAllocation, FapiPdcchPdu][] = [];
  const ul: FapiUlPdu[] = [];
  const tx: FapiTxDataPdu[] = [];
  let pduIndex = 0;

  const grant = grantContext(config, wf.si, wf.ssb, wf.slots);
  const si = siInstancesForSlot(config, wf.si, wf.ssb, slot.index);
  const siCoresets = si.filter((inst) => inst.inSlot.pdcch).map((inst): [ChannelAllocation, number[]] => [inst.pdcch, coresetRbs(inst.pdcch, siBwps, config.offsetToCarrier)]);
  const patternsOf = (pdsch: ChannelAllocation): FapiRateMatchPattern[] =>
    reservedBlocks(config, bwps, slot.index, pdsch, formatOf(wf.slots, slot, pdsch)).flatMap(({ runs, symbols }) =>
      runs.map(([rbStart, rbSize]) => ({ rbStart, rbSize, rbStep: 1, reMask: "1".repeat(12), symbPos: symbolBitmap(symbols, nSym) })),
    );
  const reservedFrom = (pdsch: ChannelAllocation) => [
    ...reservedRegions(wf, slot, ssbsKnownTo(config, bwps, wf.ssb, pdsch), [
      ...slot.allocations.filter((a) => a.type === "PDCCH").map((a): [ChannelAllocation, number[]] => [a, rbsLeftToPdcch(config, wf.slots, slot, a, pdsch, bwps)]),
      ...siCoresets.filter(([pdcch]) => avoidsCoreset(config, bwps, pdcch, pdsch, formatOf(wf.slots, slot, pdsch))),
    ]),
    ...patternsOf(pdsch),
  ];
  const frame = Math.floor(slot.index / perFrame);

  /** Emit a PDSCH plus one transport block per codeword. `lookup` overrides the
   *  BWP set (SI uses the CORESET#0-augmented one). */
  const emitPdsch = (a: ChannelAllocation, context: PdschContext, lookup: Bwp[] = bwps) => {
    const pdu = pdschPdu(config, lookup, a, pduIndex, nSym, context);
    dl.push(pdu);
    if (context.testBits) {
      pduIndex++;
      return;
    }
    for (const [CwIndex, cw] of [pdu, ...(pdu.secondCodeword ? [pdu.secondCodeword] : [])].entries()) {
      tx.push({ pduIndex, CwIndex, RNTI: pdu.RNTI, TBSize: cw.TBSize, payloadHex: wholePayload(codewordParams(a, CwIndex).data, cw.TBSize) });
    }
    pduIndex++;
  };

  // --- Authored allocations ---
  for (const a of slot.allocations) {
    switch (a.type) {
      case "PDCCH":
      case "PDCCH-DMRS": {
        // A CORESET carries one DCI per channel it schedules, and each occupies
        // its *own* CCEs: candidates start on an aggregation-level boundary
        // (TS 38.213 §10.1), so successive DCIs step by the aggregation level.
        // Emitting them all at cceStart would stack them on the same control
        // resources, and only the last one written would survive on air.
        const own = hasOwnBits(a)
          ? [dciFromBits(config, a, bwps, grant)]
          : grantLinks(wf.slots).by(slot, a).map(({ data, k }) => dciForGrant(config, a, data, bwps, grant, k));
        const al = Number(a.params.aggregationLevel ?? 4);
        const cceStart = Number(a.params.cceStart ?? 0);
        const dcis = own.map((dci, i) => {
          const pdu = dciPdu(config.pci, a, dci, cceStart + i * al);
          return sendsTestBits(a.params) ? { ...pdu, pn23Start: testBits.take(frame, "PDCCH", 108 * al) } : pdu;
        });
        // One PDU writes the DMRS that PDCCHs of a CORESET share. It has the search space of the first.
        const shared = pdcchs.find(([other]) => shareWideDmrs(a, other))?.[1];
        if (shared) {
          shared.dci.push(...dcis);
          break;
        }
        // CORESET#0 is a bandwidth part of its own there, whichever the device is in.
        const inCoreset0 = isCoreset0(a) && si0;
        const pdu = pdcchPdu(config, siBwps, inCoreset0 ? { ...a, bwpId: si0.id, startRb: 0 } : a, dcis);
        pdcchs.push([a, pdu]);
        dl.push(pdu);
        break;
      }
      case "PDSCH":
        emitPdsch(a, {
          pdcch: schedulerOf(wf.slots, slot, a),
          grant,
          reserved: [...reservedFrom(a), ...elementRegions(wf, slot, a, nSym)],
          ...(sendsTestBits(a.params) ? { testBits: (count) => testBits.take(frame, `RNTI ${a.params.rnti ?? 1}`, count) } : {}),
        });
        break;
      case "CSI-RS":
        dl.push(...csiRsPdus(config, bwps, a));
        break;
      case "PRS":
        dl.push(prsPdu(wf, slot, a, nSym));
        break;
      case "PUSCH": {
        const pdu = { ...puschPdu(config, bwps, a, pduIndex, nSym), ...extension(a) };
        ul.push(pdu);
        if (pdu.ulSchPresent) {
          const [first] = transmissionsOf(wf.slots, a, slot);
          const repeated = first && (first.slot.index !== slot.index || first.data.id !== a.id) ? first : null;
          tx.push({
            pduIndex, CwIndex: 0, RNTI: pdu.RNTI, TBSize: pdu.TBSize,
            payloadHex: wholePayload(codewordParams(repeated?.data ?? a, 0).data, pdu.TBSize),
            ...(repeated ? { repeats: whereOf(repeated, perFrame) } : {}),
          });
        }
        pduIndex++;
        break;
      }
      case "PUCCH":
        ul.push({ ...pucchPdu(config, bwps, a, pduIndex++), ...extension(a) });
        break;
      case "SRS":
        ul.push({ ...srsPdu(config, bwps, a, slot.index, pduIndex++), ...extension(a) });
        break;
      default:
        break;
    }
  }

  // --- Derived: system information (PDCCH + PDSCH pairs) ---
  // These resolve against `siBwps` (the CORESET#0-augmented set) so their
  // BWPStart/BWPSize and DCI FD-RA reflect the 24-RB initial BWP.
  for (const inst of si) {
    if (inst.inSlot.pdcch) {
      const dci = dciForGrant(config, inst.pdcch, inst.pdsch, siBwps, grant, inst.k0);
      dl.push(
        pdcchPdu(config, siBwps, inst.pdcch, [
          dciPdu(config.pci, inst.pdcch, dci, Number(inst.pdcch.params.cceStart ?? 0)),
        ]),
      );
    }
    if (!inst.inSlot.pdsch) continue;
    // A UE reads SIB1 before it knows of anything to rate match around but the PDCCH
    // it has just received, and may assume no SSB shares its REs; other SI steers clear
    // of the SSB too (TS 38.214 §5.1.4).
    const meets = inst.inSlot.pdcch && inst.pdsch.startSymbol < inst.pdcch.startSymbol + inst.pdcch.numSymbols;
    const around = reservedRegions(
      wf, slot, inst.kind === "sib1" ? [] : ssbsKnownTo(config, siBwps, wf.ssb, inst.pdsch),
      meets ? [[inst.pdcch, pdcchRbs(inst.pdcch, siBwps, config.offsetToCarrier, 1)]] : [],
    );
    emitPdsch(inst.pdsch, { pdcch: inst.pdcch, grant, reserved: around, derivedFrom: inst.label }, siBwps);
  }

  // --- Derived: SSB ---
  for (const ssb of cellSsbs(config, wf.ssb)) {
    const touched = ssbBlockedRbs(config, ssb);
    for (const occ of ssbOccurrencesForSlot(config, ssb, slot.index)) {
      dl.push({
        pduType: "SSB",
        PhysCellId: config.pci,
        BetaPssDb: ssb.betaPssDb,
        SsbBlockIndex: occ.ssbIndex,
        SsbSubcarrierOffset: ssb.kSsb,
        ssbOffsetPointA: ssbOffsetToPointA(config, ssb, config.offsetToCarrier),
        StartSymbolIndex: occ.startSymbol,
        NrOfSymbols: occ.numSymbols,
        ssbSubcarrierSpacing: scsKhz(ssbCaseMu(ssb.ssbCase)),
        ...(ssb.bwpId === undefined ? {} : { MibSubcarrierOffset: noSib1KSsb(config) }),
        rbStart: touched.startRb,
        rbSize: touched.numRb,
      });
    }
  }

  // --- Derived: PRACH ---
  for (const setup of prachSetups(wf)) {
    const { prach: settings, isRedCap } = setup;
    const prach = resolvePrach(config, settings);
    if (!prach?.blocks) continue;
    for (const occ of prachOccasionsForSlot({ ...wf, prach: settings }, slot.index)) {
      const rbStart = prachFirstRb(config, setup, occ.fdmIndex);
      if (rbStart === undefined) continue; // the validator says that there is no room for it
      ul.push({
        pduType: "PRACH",
        physCellId: config.pci,
        ...(isRedCap ? { prachResConfigIndex: 1 } : {}),
        prachFormat: occ.format,
        prachSubcarrierSpacing: prach.spacing,
        prachSequenceLength: prach.sequenceLength,
        prachStartSymbol: occ.symbol,
        timeOccasion: occ.timeIndex,
        numRa: occ.fdmIndex,
        rbStart,
        rbSize: prach.blocks,
        rootSequenceIndex: settings.rootSequenceIndex,
        numCs: settings.zeroCorrelationZoneConfig,
        restrictedSetConfig: settings.restrictedSetConfig,
        preambleIndex: preambleOf(settings, slot.index, occ),
        powerControlOffsetSSDb: settings.powerControlOffsetSsDb,
        epreDbm: config.ssbPowerDbm + settings.powerControlOffsetSsDb,
      });
    }
  }

  return {
    SFN: Math.floor(slot.index / perFrame),
    Slot: slot.index % perFrame,
    absoluteSlot: slot.index,
    direction: slot.direction,
    dlTti: { nPDUs: dl.length, pdus: dl },
    ulTti: { nPDUs: ul.length, pdus: ul },
    txData: { nPDUs: tx.length, pdus: tx },
  };
}

/**
 * dmrs-TypeA-Position as the MIB announces it. CORESET#0 settles it when there is
 * a SIB1, since three symbols of CORESET leave no other choice; otherwise the
 * authored channels do. The validator rejects any that disagree.
 */
export function cellDmrsTypeAPosition(wf: Waveform): number {
  if (wf.ssb.enabled && wf.si.sib1.enabled) return siDmrsTypeAPosition(wf.si.sib1.coreset0.nSymb);
  for (const slot of wf.slots) {
    const typeA = slot.allocations.find(
      (a) => (a.type === "PDSCH" || a.type === "PUSCH") && String(a.params.mappingType ?? "A") === "A",
    );
    if (typeA) return Number(typeA.params.dmrsTypeAPosition ?? 2);
  }
  return 2;
}

/** Cell configuration, equivalent to what CONFIG.request carries. */
export function fapiCellConfig(wf: Waveform): FapiCellConfig {
  const { config } = wf;
  const halfSpanMHz = (config.nRB * 12 * scsKhz(config.mu as Mu)) / 2000;
  const lowMHz = config.pointAMHz + (config.offsetToCarrier * 12 * scsKhz(config.mu as Mu)) / 1000;
  return {
    physCellId: config.pci,
    duplexMode: config.duplexMode,
    SubcarrierSpacing: scsKhz(config.mu as Mu),
    mu: config.mu,
    CyclicPrefix: config.cyclicPrefix,
    carrierBandwidthRb: config.nRB,
    carrierBandwidthMHz: config.bandwidthMHz,
    absoluteFrequencyPointAMHz: config.pointAMHz,
    offsetToCarrier: config.offsetToCarrier,
    carrierCentreFrequencyMHz: lowMHz + halfSpanMHz,
    ...(config.duplexMode === "FDD" && config.uplinkFreqMHz ? { uplinkCarrierCentreFrequencyMHz: config.uplinkFreqMHz } : {}),
    dmrsTypeAPosition: cellDmrsTypeAPosition(wf),
    ssPbchBlockPowerDbm: config.ssbPowerDbm,
    ...(config.duplexMode === "TDD" ? { tddPattern: { ...config.tddPattern } } : {}),
    ...(config.duplexMode === "TDD" && config.tddPattern2 ? { tddPattern2: { ...config.tddPattern2 } } : {}),
    ssbConfig: {
      enabled: wf.ssb.enabled,
      ssbPeriodicityMs: wf.ssb.periodicityMs,
      ssbCase: wf.ssb.ssbCase,
      Lmax: ssbLMax(config, wf.ssb.ssbCase),
      ...(sharedPlaces(config) ? { ssbPositionQcl: ssbPositionQcl(config, wf.ssb) } : {}),
      ssbSubcarrierSpacing: scsKhz(ssbCaseMu(wf.ssb.ssbCase)),
      SsbSubcarrierOffset: wf.ssb.kSsb,
      ssbOffsetPointA: ssbOffsetToPointA(config, wf.ssb, config.offsetToCarrier),
      betaPssDb: wf.ssb.betaPssDb,
      ...(sharedPlaces(config) || wf.ssb.positionsInBurst ? { ssbPositionsInBurst: transmittedSsbs(config, wf.ssb) } : {}),
    },
    bwps: wf.bwps.map((b) => ({
      bwpId: b.id,
      label: b.label,
      link: b.link,
      BWPStart: b.startRb,
      BWPSize: b.numRb,
      SubcarrierSpacing: scsKhz(b.mu),
      CyclicPrefix: b.cyclicPrefix,
      locationAndBandwidth: bwpLocationAndBandwidth(b),
      isInitialBwp: b.isInitial || b.isRedCapInitial === true,
    })),
  };
}

/**
 * Full FAPI projection of a waveform: cell configuration plus one entry per
 * authored slot with its DL/UL PDUs and transport blocks.
 */
export function fapiProjection(authored: Waveform): FapiProjection {
  const wf = withBuiltSib1(authored);
  const testBits = new TestBits();
  return {
    cellConfig: fapiCellConfig(wf),
    slots: wf.slots.map((s) => projectSlot(wf, s, testBits)),
  };
}

/** Total PDU count, useful as a cheap sanity readout in the UI. */
export function countPdus(p: FapiProjection): { dl: number; ul: number; txData: number } {
  return p.slots.reduce(
    (acc, s) => ({
      dl: acc.dl + s.dlTti.nPDUs,
      ul: acc.ul + s.ulTti.nPDUs,
      txData: acc.txData + s.txData.nPDUs,
    }),
    { dl: 0, ul: 0, txData: 0 },
  );
}

export { allocationCarrierRb };
