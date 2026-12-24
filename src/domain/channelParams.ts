import { BROADCAST_G_RNTI, FIXED_RNTIS, hasOwnCfr, mbsService, rntiType } from "./mbs";
import { accessMode, canExtendPrefix, DYNAMIC_ACCESS, EXTENSIONS, FALLBACK_ACCESS, MODE_2_ACCESS, SEMI_STATIC_ACCESS } from "./channelAccess";
import { CSI_RS_ROWS, csiRsDensity, csiRsRow, isTrs, isZeroPower } from "./csirs";
import { antennaPortRows, hasLateDmrsChoice } from "./dmrs";
import { grantLink, sendsTestBits, writtenOut } from "./grants";
import { MAX_PUCCH_BITS, PUCCH_CODE_RATES, pucchFormat, pucchIsInterlaced, pucchLowPaprDmrs, pucchSpreading } from "./pucch";
import { MAX_BETA_INDEX, PTRS_GROUPS, otherHarqAckBits, puschAntennaPorts, puschDmrsIsScrambled, puschIsPi2Bpsk, puschPortTable, tpmiCount } from "./pusch";
import { interlacesOf } from "./rbSets";
import { isRepetitionB, occasion } from "./repetition";
import { maxMcsIndex } from "./scheduling";
import {
  isPositioning,
  SRS_BANDWIDTHS,
  SRS_CYCLIC_SHIFTS,
  SRS_POSITIONING_OFFSETS,
  SRS_SYMBOLS,
  srsSequenceLength,
} from "./srs";
import { redCapMaxLayers } from "./redcap";
import type { ChannelType, WaveformConfig } from "./types";

export type ParamValue = number | string | boolean;

/** A parameter map as stored on an allocation. */
export type ParamMap = Record<string, ParamValue>;

/**
 * UI grouping for a parameter, mirroring how the field is organised in the FAPI
 * PDU it maps to. Channels now carry 20–35 parameters each, so a flat list is
 * unusable.
 */
export type ParamGroup =
  | "Transport"
  | "Repetition"
  | "Modulation"
  | "DMRS"
  | "PT-RS"
  | "CORESET"
  | "Search space"
  | "DCI"
  | "Mapping"
  | "Power"
  | "Sequence"
  | "Occasion"
  | "UCI"
  | "Channel access"
  | "Payload";

export interface ParamSpec {
  key: string;
  label: string;
  kind: "number" | "select" | "boolean" | "hex" | "bits";
  group?: ParamGroup;
  default: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  options?: { value: string | number; label: string }[];
  help?: string;
  /** Set on a number that may be left blank, and says what blank stands for. */
  blank?: string;
  /** A `hex` value that selects things rather than being payload bytes; `blank` says what empty means. */
  bitmap?: boolean;
  /** How many bits such a bitmap has, where that is fixed. */
  bitsFor?: (params: ParamMap) => number;
  /**
   * Dependent bounds/visibility, resolved against the allocation's *current*
   * params. 3GPP parameter ranges are frequently conditional (the valid MCS
   * range depends on the selected MCS table, DMRS CDM groups on the DMRS type,
   * and so on) — these hooks let the schema express that instead of encoding a
   * loose superset and hoping the user picks a legal value.
   */
  maxFor?: (params: ParamMap) => number;
  minFor?: (params: ParamMap) => number;
  optionsFor?: (params: ParamMap, cell?: AccessCell) => { value: string | number; label: string }[];
  visibleFor?: (params: ParamMap) => boolean;
  /** Set where only some cells know the parameter. */
  onlyIn?: (cell: AccessCell) => boolean;
  /** Left out of a new channel, because few have it. */
  optional?: true;
}

type AccessCell = Pick<WaveformConfig, "carrierFreqMHz" | "sharedSpectrum" | "redCap" | "rateMatchPatterns" | "mu">;

/** Numbers of layers or antenna ports of a device, of which a RedCap one has few. */
const upToItsLayers = (type: ChannelType, values: number[], params: ParamMap, cell: AccessCell | undefined, atLeast = 1) =>
  sel(values.filter((n) => n >= atLeast && n <= Math.max(atLeast, redCapMaxLayers(cell?.redCap, { type, params }) ?? Infinity)));

function sel(values: (string | number)[]) {
  return values.map((v) => ({ value: v, label: String(v) }));
}

/** dmrs-AdditionalPosition values the RRC may set (TS 38.214 §5.1.6.2 and §6.2.2). */
const additionalPositions = (p: ParamMap) => sel(Number(p.dmrsMaxLength ?? 1) === 2 ? [0, 1] : [0, 1, 2, 3]);

/** Antenna-port rows a PUSCH with these settings could be granted. */
const puschRows = (p: ParamMap) => puschPortTable(p).filter((r) => r.frontLoad === puschFrontLoad(p));
const puschFrontLoad = (p: ParamMap) => (Number(p.dmrsMaxLength ?? 1) === 2 ? Number(p.dmrsFrontLoad ?? 2) : 1);

const hasWrittenDci = (p: ParamMap) => writtenOut(p) && !sendsTestBits(p);
const usesCodebook = (p: ParamMap) => String(p.txScheme ?? "nonCodebook") === "codebook";
const hasUci = (p: ParamMap) => Boolean(p.uciOnPusch);
const hasCgUci = (p: ParamMap) => hasUci(p) && Boolean(p.cgUci);
/** PT-RS with its own resource elements, and the kind mixed into a transform-precoded PUSCH. */
const cpOfdmPtrs = (p: ParamMap) => Boolean(p.ptrsEnabled) && !p.transformPrecoding;
const transformPtrs = (p: ParamMap) => Boolean(p.ptrsEnabled) && Boolean(p.transformPrecoding);
const uplinkPower = (label: string): ParamSpec => ({
  key: "powerControlOffsetSsDb",
  label,
  kind: "number",
  group: "Power",
  default: 0,
  min: -60,
  max: 40,
  step: 1,
  help: "On the same scale as the downlink, so that both can go into one picture",
});

/** As many as a CSI-RS can have (TS 38.211 Table 7.4.1.5.3-1). */
const MAX_TX_PORTS = 32;
/** Where the channel's own ports begin: another device on the same blocks has others. */
const firstTxPort = (group: ParamGroup, ports: (p: ParamMap) => number): ParamSpec => ({
  key: "firstTxPort",
  label: "First transmit port",
  kind: "number",
  group,
  default: 0,
  min: 0,
  max: MAX_TX_PORTS - 1,
  maxFor: (p) => MAX_TX_PORTS - ports(p),
  help: "Give two devices on the same blocks (MU-MIMO) ports of their own. Each port is a signal, and a file, of its own",
});

/** interlace0 and interlace1 of a PUCCH, or what the DCI says of a PUSCH's. */
const interlaces = (group: ParamGroup, visibleFor: (p: ParamMap) => boolean, which: string): ParamSpec => ({
  key: "interlaces",
  label: "Interlaces",
  kind: "bits",
  group,
  default: "1",
  visibleFor,
  help: `One bit each, first bit = interlace 0, counted from common RB 0. There are 10 at 15 kHz and 5 at 30 kHz; ${which}`,
});

/** What the DCI of a grant says about the channel access of the uplink that it asks for: which table, and row, depends on the cell. */
const accessParams = (what: string, uplink: boolean): ParamSpec[] => {
  const common = { label: "Channel access", kind: "select", group: "Channel access" } as const;
  const help = `ChannelAccess-CPext${uplink ? "-CAPC" : ""}: what a DCI that schedules this ${what}`;
  return [
    { ...common, key: "channelAccess", default: "1/0", options: DYNAMIC_ACCESS, onlyIn: (cell) => accessMode(cell) === "dynamic", help: `${help}. Format ${uplink ? "0_0" : "1_0"} can only say ${FALLBACK_ACCESS.join(", ")}` },
    { ...common, key: "semiStaticAccess", default: "0", options: SEMI_STATIC_ACCESS, onlyIn: (cell) => accessMode(cell) === "semiStatic", help },
    { ...common, key: "channelAccess2", default: "1", options: MODE_2_ACCESS, onlyIn: (cell) => accessMode(cell) === "mode2", help },
  ];
};
/** TS 38.211 Table 5.3.1-2. The offsets count from 2^µ symbols before the PUSCH. */
const CG_OFFSETS = Array.from({ length: 7 }, (_, i) => ({ value: i, label: i < 6 ? `${i} · ${16 + 9 * i} µs` : "6 · no extension" }));
const cpExtension: ParamSpec = {
  key: "cpExtension",
  label: "Cyclic prefix extension",
  kind: "select",
  group: "Channel access",
  default: 0,
  options: EXTENSIONS.map((label, value) => ({ value, label: `${value} · ${label}` })),
  onlyIn: canExtendPrefix,
  help: "T_ext index of TS 38.211 Table 5.3.1-1: the first symbol begins early, so that only the named gap is left before it. In the samples only: the fronthaul has no place for it",
};

const forSounding = (p: ParamMap) => !isPositioning(p);
const partialSounding = (p: ParamMap) => forSounding(p) && Number(p.freqScalingFactor ?? 1) > 1;
/** Periods of an SRS-Resource, and the further ones of an SRS-PosResource (TS 38.331). */
const SRS_PERIODS = [1, 2, 4, 5, 8, 10, 16, 20, 32, 40, 64, 80, 160, 320, 640, 1280, 2560];
const SRS_POSITIONING_PERIODS = [128, 256, 512, 5120, 10240, 20480, 40960, 81920];

const isFixedRnti = (p: ParamMap) => FIXED_RNTIS[Number(p.rnti)] !== undefined;

const hasSecondCodeword = (p: ParamMap) => Number(p.numLayers ?? 1) > 4;

/** Antenna-port rows a PDSCH with these layers and DMRS settings could be granted. */
function portRows(p: ParamMap) {
  return antennaPortRows({
    dmrsType: Number(p.dmrsType ?? 1),
    maxLength: Number(p.dmrsMaxLength ?? 1),
    layers: Number(p.numLayers ?? 1),
  });
}

/** resourceElementOffset, in the order of TS 38.211 Table 7.4.1.2.2-1's columns. */
const PTRS_RE_OFFSETS = ["offset00", "offset01", "offset10", "offset11"].map((label, value) => ({ value, label }));

/** Resolve a spec's effective bounds/options/visibility for a given param map. */
export function resolveSpec(spec: ParamSpec, params: ParamMap, cell?: AccessCell) {
  return {
    min: spec.minFor ? spec.minFor(params) : spec.min,
    max: spec.maxFor ? spec.maxFor(params) : spec.max,
    options: spec.optionsFor ? spec.optionsFor(params, cell) : spec.options,
    visible: (spec.visibleFor?.(params) ?? true) && (!spec.onlyIn || (cell !== undefined && spec.onlyIn(cell))),
  };
}

/**
 * Editable per-channel parameters. Intentionally a pragmatic subset of the
 * 3GPP configuration surface — enough to drive generation, extended as needed.
 */
/** monitoringSlotPeriodicityAndOffset. 480 and 960 kHz have more of them (TS 38.331, SearchSpaceExt-v1700). */
const MONITORING_PERIODS = [1, 2, 4, 5, 8, 10, 16, 20, 40, 80, 160, 320, 640, 1280, 2560];

export const CHANNEL_PARAMS: Record<ChannelType, ParamSpec[]> = {
  // SSB is a waveform-level overlay, not a placeable allocation: its
  // configuration lives in SsbConfig (domain/ssb.ts) and is edited via SsbDialog.
  // Kept as an empty entry so the catalog stays total over ChannelType.
  SSB: [],
  // ---- PDCCH: ControlResourceSet + SearchSpace + the DCI itself ----
  // TS 38.211 §7.3.2, TS 38.213 §10, TS 38.331 ControlResourceSet/SearchSpace.
  PDCCH: [
    // CORESET
    { key: "coresetId", label: "Number", kind: "number", group: "CORESET", default: 1, minFor: (p) => (p.coreset0 ? 0 : 1), maxFor: (p) => (p.coreset0 ? 0 : 15), help: "controlResourceSetId. 0 is the CORESET of the MIB, and 12 to 15 need two values of coresetPoolIndex (TS 38.213 §10.1)" },
    { key: "coresetDuration", label: "Duration (symbols)", kind: "select", group: "CORESET", default: 2, options: sel([1, 2, 3]) },
    {
      key: "freqDomainResources",
      label: "frequencyDomainResources",
      kind: "hex",
      bitmap: true,
      group: "CORESET",
      default: "",
      blank: "the placed rectangle",
      help: "45-bit bitmap of 6-RB groups, first bit lowest (TS 38.331). Empty = the placed rectangle.",
    },
    {
      key: "coresetRb",
      label: "Width (RB)",
      kind: "number",
      group: "CORESET",
      default: 0,
      min: 0,
      max: 270,
      step: 6,
      visibleFor: (p) => !/[1-9a-fA-F]/.test(String(p.freqDomainResources ?? "")),
      help: "0 = just wide enough for the DCIs it carries",
    },
    {
      key: "cceRegMappingType",
      label: "CCE-REG mapping",
      kind: "select",
      group: "CORESET",
      default: "interleaved",
      options: [
        { value: "interleaved", label: "interleaved" },
        { value: "nonInterleaved", label: "nonInterleaved" },
      ],
    },
    {
      key: "regBundleSize",
      label: "REG bundle size (L)",
      kind: "select",
      group: "CORESET",
      default: 6,
      options: sel([2, 3, 6]),
      // Duration 1 allows L ∈ {2,6}; duration 2/3 allow {duration, 6}.
      optionsFor: (p) => {
        const d = Number(p.coresetDuration ?? 2);
        return sel(d === 1 ? [2, 6] : [d, 6]);
      },
      visibleFor: (p) => String(p.cceRegMappingType ?? "interleaved") === "interleaved",
    },
    {
      key: "interleaverSize",
      label: "Interleaver size (R)",
      kind: "select",
      group: "CORESET",
      default: 2,
      options: sel([2, 3, 6]),
      visibleFor: (p) => String(p.cceRegMappingType ?? "interleaved") === "interleaved",
    },
    {
      key: "shiftIndex",
      label: "Shift index",
      kind: "number",
      group: "CORESET",
      default: 0,
      min: 0,
      max: 274,
      visibleFor: (p) => String(p.cceRegMappingType ?? "interleaved") === "interleaved",
    },
    {
      key: "precoderGranularity",
      label: "Precoder granularity",
      kind: "select",
      group: "CORESET",
      default: "sameAsREG-bundle",
      options: [
        { value: "sameAsREG-bundle", label: "sameAsREG-bundle" },
        { value: "allContiguousRBs", label: "allContiguousRBs" },
      ],
    },
    {
      key: "rateMatchCoreset",
      optional: true,
      label: "PDSCH avoids all of it",
      kind: "boolean",
      group: "CORESET",
      default: true,
      visibleFor: (p) => !p.coreset0,
      help: "Every device has a RateMatchPattern for this CORESET. Without one, a PDSCH is only mapped around the PDCCH that schedules it (TS 38.214 §5.1.4.1), and can use the rest",
    },
    { key: "pdcchDmrsScramblingId", label: "DMRS scrambling ID", kind: "number", group: "CORESET", default: "", blank: "cell ID", min: 0, max: 65535, help: "pdcch-DMRS-ScramblingID. In a UE-specific search space it also scrambles the DCI, together with the C-RNTI, and in a common one those of formats 4_0 to 4_2 (TS 38.211 §7.3.2.3)" },

    // Search space
    { key: "searchSpaceId", label: "Search space ID", kind: "number", group: "Search space", default: 1, min: 0, max: 39 },
    {
      key: "searchSpaceType",
      label: "Type",
      kind: "select",
      group: "Search space",
      default: "ue-Specific",
      options: [
        { value: "common-Type0", label: "common Type0 (SIB1)" },
        { value: "common-Type0A", label: "common Type0A (OSI)" },
        { value: "common-Type0B", label: "common Type0B (broadcast services)" },
        { value: "common-Type1", label: "common Type1 (RAR)" },
        { value: "common-Type2", label: "common Type2 (paging)" },
        { value: "common-Type2A", label: "common Type2A (paging early indication)" },
        { value: "common-Type3", label: "common Type3" },
        { value: "ue-Specific", label: "UE-specific" },
      ],
    },
    { key: "monitoringPeriodicitySlots", label: "Monitoring period", kind: "select", group: "Search space", default: 1, options: sel(MONITORING_PERIODS), optionsFor: (_, cell) => sel((cell?.mu ?? 0) < 5 ? MONITORING_PERIODS : [...MONITORING_PERIODS, 32, 64, 128, 5120, 10240, 20480].sort((a, b) => a - b)) },
    { key: "monitoringOffsetSlots", label: "Monitoring offset", kind: "number", group: "Search space", default: 0, min: 0, max: 2559, maxFor: (p) => Number(p.monitoringPeriodicitySlots ?? 1) - 1 },
    { key: "monitoringSymbolsInSlot", label: "Symbols in slot", kind: "hex", bitmap: true, group: "Search space", default: "8000", help: "14-bit bitmap, MSB = symbol 0. 8000 = symbol 0 only. Above 15 kHz a device also needs a search space in the first three symbols, which can be another one (TS 38.213 §10.1)" },
    { key: "searchSpaceDuration", label: "Duration (slots)", kind: "number", group: "Search space", default: 1, min: 1, max: 2559, maxFor: (p) => Math.max(1, Number(p.monitoringPeriodicitySlots ?? 1) - 1) },
    { key: "nrofCandidatesAL1", label: "Candidates AL1", kind: "select", group: "Search space", default: 0, options: sel([0, 1, 2, 3, 4, 5, 6, 8]) },
    { key: "nrofCandidatesAL2", label: "Candidates AL2", kind: "select", group: "Search space", default: 0, options: sel([0, 1, 2, 3, 4, 5, 6, 8]) },
    { key: "nrofCandidatesAL4", label: "Candidates AL4", kind: "select", group: "Search space", default: 1, options: sel([0, 1, 2, 3, 4, 5, 6, 8]) },
    { key: "nrofCandidatesAL8", label: "Candidates AL8", kind: "select", group: "Search space", default: 0, options: sel([0, 1, 2, 3, 4, 5, 6, 8]) },
    { key: "nrofCandidatesAL16", label: "Candidates AL16", kind: "select", group: "Search space", default: 0, options: sel([0, 1, 2, 3, 4, 5, 6, 8]) },

    // DCI
    { key: "aggregationLevel", label: "Aggregation level", kind: "select", group: "DCI", default: 4, options: sel([1, 2, 4, 8, 16]) },
    { key: "cceStart", label: "CCE index", kind: "number", group: "DCI", default: 0, min: 0, max: 135 },
    {
      key: "dciFormat",
      label: "DCI format",
      kind: "select",
      group: "DCI",
      default: "1_1",
      visibleFor: (p) => !sendsTestBits(p),
      options: [
        { value: "0_0", label: "0_0 (UL fallback)" },
        { value: "0_1", label: "0_1 (UL)" },
        { value: "0_2", label: "0_2 (UL, compact)" },
        { value: "1_0", label: "1_0 (DL fallback)" },
        { value: "1_1", label: "1_1 (DL)" },
        { value: "1_2", label: "1_2 (DL, compact)" },
        { value: "2_0", label: "2_0 (slot format)" },
        { value: "2_1", label: "2_1 (pre-emption)" },
        { value: "2_2", label: "2_2 (TPC PUSCH/PUCCH)" },
        { value: "2_3", label: "2_3 (TPC SRS)" },
        { value: "2_4", label: "2_4 (uplink cancellation)" },
        { value: "2_5", label: "2_5 (IAB availability)" },
        { value: "2_6", label: "2_6 (power saving)" },
        { value: "2_7", label: "2_7 (paging early indication)" },
        { value: "3_0", label: "3_0 (NR sidelink)" },
        { value: "3_1", label: "3_1 (LTE sidelink)" },
        { value: "4_0", label: "4_0 (broadcast services)" },
        { value: "4_1", label: "4_1 (multicast, fallback)" },
        { value: "4_2", label: "4_2 (multicast)" },
      ],
    },
    {
      key: "dciContent",
      label: "Content",
      kind: "select",
      group: "DCI",
      default: "grant",
      options: [
        { value: "grant", label: "what it schedules" },
        { value: "bits", label: "bits written out" },
        { value: "PN23", label: "test bits (PN23), no DCI" },
      ],
      visibleFor: (p) => grantLink(String(p.dciFormat ?? "1_1")) !== null,
      help: "Bits written out are for what schedules nothing here: a PDCCH order, a short message, the activation of semi-persistent scheduling. Test bits are those of the test models of TS 38.141-1: a pseudo-random sequence in place of the coded bits, which no device can decode",
    },
    {
      key: "dciGranularity",
      label: "RBs per group",
      kind: "select",
      group: "DCI",
      default: 1,
      options: sel([1, 2, 4, 8, 16]),
      visibleFor: (p) => ["0_2", "1_2"].includes(String(p.dciFormat)) && p.dciContent !== "bits" && !sendsTestBits(p),
      help: "resourceAllocationType1GranularityDCI-0-2 or -1-2: a type 1 assignment counts groups of this many resource blocks",
    },
    { key: "dciRnti", label: "RNTI", kind: "number", group: "DCI", default: 1, min: 0, max: 65535, visibleFor: hasWrittenDci, help: "Scrambles the CRC. It is what tells most group formats apart" },
    { key: "dciBits", label: "Bits", kind: "bits", group: "DCI", default: "", visibleFor: hasWrittenDci, help: "The blocks or fields in order, first bit first, with spaces between them" },
    {
      key: "dciSize",
      label: "Payload size",
      kind: "number",
      group: "DCI",
      default: 0,
      min: 0,
      max: 140,
      visibleFor: (p) => (hasWrittenDci(p) ? !["2_2", "2_3"].includes(String(p.dciFormat)) : p.dciFormat === "4_2" && !sendsTestBits(p)),
      help: "Zeros fill the DCI up to this many bits, of format 4_2 sizeDCI-4-2. 0: as long as its blocks or fields, and 12 bits at least",
    },
    { key: "powerControlOffsetSsDb", label: "PDCCH-to-SSB EPRE (dB)", kind: "number", group: "Power", default: 0, min: -8, max: 8, step: 1 },
  ],
  // ---- PDSCH: TS 38.211 §7.3.1, TS 38.214 §5.1 ----
  PDSCH: [
    // Transport
    { key: "rnti", label: "RNTI", kind: "number", group: "Transport", default: 1, min: 0, max: 65535, help: "0xFFFF is always SI-RNTI, 0xFFFE P-RNTI and 0xFFFD MCCH-RNTI, the control channel of broadcast services" },
    {
      key: "rntiType",
      label: "RNTI type",
      kind: "select",
      group: "Transport",
      default: "C-RNTI",
      options: sel(["C-RNTI", "TC-RNTI", "RA-RNTI", "MsgB-RNTI", "G-RNTI", "G-CS-RNTI", BROADCAST_G_RNTI]),
      visibleFor: (p) => !isFixedRnti(p),
      help: "Selects the DCI format 1_0 layout (TS 38.212 §7.3.1.2.1). With a G-RNTI the PDSCH is for a group of devices: multicast by DCI format 4_1 or 4_2, broadcast by 4_0",
    },
    { key: "cfrStartRb", optional: true, label: "CFR start RB", kind: "number", group: "Mapping", default: "", blank: "0", min: 0, max: 274, visibleFor: (p) => mbsService(p) !== null && hasOwnCfr(p), help: "First RB of the common frequency resource, counted in the bandwidth part" },
    { key: "cfrNumRb", optional: true, label: "CFR size (RB)", kind: "number", group: "Mapping", default: "", blank: "not configured", min: 1, max: 275, visibleFor: (p) => mbsService(p) !== null, help: "The common frequency resource that this service stays in (TS 38.211 §4.4.6). Not configured, it is CORESET#0 for broadcast, if the cell has one, and the bandwidth part for multicast" },
    {
      key: "mcchChange",
      optional: true,
      label: "MCCH change notification",
      kind: "select",
      group: "Transport",
      default: 0,
      options: ["00 · none", "01 · other changes", "10 · new services", "11 · both"].map((label, value) => ({ value, label })),
      visibleFor: (p) => rntiType(p) === "MCCH-RNTI",
      help: "The two bits of DCI format 4_0 that say what changes in the MCCH (TS 38.331 §5.9.1.3)",
    },
    {
      key: "systemInformationIndicator",
      label: "System information",
      kind: "select",
      group: "Transport",
      default: 0,
      options: [
        { value: 0, label: "0 (SIB1)" },
        { value: 1, label: "1 (SI message)" },
      ],
      visibleFor: (p) => Number(p.rnti) === 0xffff,
    },
    { key: "nIdPdsch", label: "Scrambling ID (n_ID)", kind: "number", group: "Transport", default: "", blank: "cell ID", min: 0, max: 1023, help: "dataScramblingIdentityPDSCH" },
    { key: "harqProcess", label: "HARQ process", kind: "number", group: "Transport", default: 0, min: 0, max: 31, help: "Above 15 for a device with 32 HARQ processes" },
    { key: "rv", label: "Redundancy version", kind: "select", group: "Transport", default: 0, options: sel([0, 1, 2, 3]) },
    { key: "ndi", label: "New data indicator", kind: "boolean", group: "Transport", default: true },
    {
      key: "tbsScaling",
      label: "TBS scaling",
      kind: "select",
      group: "Transport",
      default: 1,
      options: [
        { value: 1, label: "1 (normal)" },
        { value: 0.5, label: "0.5" },
        { value: 0.25, label: "0.25" },
      ],
      visibleFor: (p) => Number(p.rnti) === 0xfffe || ["RA-RNTI", "MsgB-RNTI"].includes(String(p.rntiType)),
      help: "Scaling factor S for P-, RA- and MsgB-RNTI (TS 38.214 Table 5.1.3.2-2)",
    },

    // Modulation
    {
      key: "mcs",
      label: "MCS",
      kind: "number",
      group: "Modulation",
      default: 16,
      min: 0,
      max: 28,
      // Each table reserves its last few indices, and they differ in how many.
      maxFor: (p) => maxMcsIndex(String(p.mcsTable ?? "64QAM")),
    },
    { key: "mcsTable", label: "MCS table", kind: "select", group: "Modulation", default: "64QAM", options: sel(["64QAM", "256QAM", "low-SE", "1024QAM"]) },
    { key: "numLayers", label: "Layers", kind: "select", group: "Modulation", default: 1, options: sel([1, 2, 3, 4, 5, 6, 7, 8]), optionsFor: (p, cell) => upToItsLayers("PDSCH", [1, 2, 3, 4, 5, 6, 7, 8], p, cell) },
    {
      key: "mcsCw1",
      label: "MCS (codeword 1)",
      kind: "number",
      group: "Modulation",
      default: 16,
      min: 0,
      max: 28,
      maxFor: (p) => maxMcsIndex(String(p.mcsTable ?? "64QAM")),
      visibleFor: hasSecondCodeword,
      help: "Five or more layers always use two codewords (TS 38.211 Table 7.3.1.3-1)",
    },
    { key: "rvCw1", label: "Redundancy version (codeword 1)", kind: "select", group: "Transport", default: 0, options: sel([0, 1, 2, 3]), visibleFor: hasSecondCodeword },
    { key: "ndiCw1", label: "New data indicator (codeword 1)", kind: "boolean", group: "Transport", default: true, visibleFor: hasSecondCodeword },
    {
      key: "maxMimoLayers",
      label: "maxMIMO-Layers",
      kind: "select",
      group: "Transport",
      default: 4,
      options: sel([1, 2, 3, 4, 5, 6, 7, 8]),
      optionsFor: (p, cell) => upToItsLayers("PDSCH", [1, 2, 3, 4, 5, 6, 7, 8], p, cell, Number(p.numLayers ?? 1)),
      visibleFor: (p) => mbsService(p) !== "broadcast",
      help: "Layers this UE is configured for, of a multicast PDSCH in pdsch-ConfigMulticast. Sizes the soft buffer rate matching assumes (TS 38.212 §5.4.2.1)",
    },
    { key: "xOverhead", label: "xOverhead (N_oh)", kind: "select", group: "Modulation", default: 0, options: sel([0, 6, 12, 18]), visibleFor: (p) => !["SI-RNTI", "P-RNTI", "RA-RNTI", "MsgB-RNTI"].includes(rntiType(p)), help: "TS 38.214 §5.1.3.2" },

    // DMRS
    {
      key: "mappingType",
      label: "Mapping type",
      kind: "select",
      group: "DMRS",
      default: "A",
      options: [
        { value: "A", label: "A (slot-based)" },
        { value: "B", label: "B (non-slot / mini-slot)" },
      ],
      help: "Type A DMRS is referenced to the slot start, type B to the allocation start",
    },
    {
      key: "dmrsTypeAPosition",
      label: "dmrs-TypeA-Position",
      kind: "select",
      group: "DMRS",
      default: 2,
      options: [
        { value: 2, label: "pos2" },
        { value: 3, label: "pos3" },
      ],
      visibleFor: (p) => String(p.mappingType ?? "A") === "A",
    },
    { key: "dmrsType", label: "DMRS config type", kind: "select", group: "DMRS", default: 1, options: sel([1, 2]) },
    {
      key: "dmrsAddPos",
      label: "Additional positions",
      kind: "select",
      group: "DMRS",
      default: 1,
      options: sel([0, 1, 2, 3]),
      optionsFor: additionalPositions,
      help: "At most one with maxLength len2 (TS 38.214 §5.1.6.2)",
    },
    {
      key: "additionalDmrsDlAlt",
      label: "additionalDMRS-DL-Alt",
      kind: "boolean",
      group: "DMRS",
      default: false,
      visibleFor: (p) => p.avoidLteCrs !== false && hasLateDmrsChoice(p),
      help: "UE capability: next to an LTE carrier the additional DMRS moves from symbol 11, which has LTE's reference signals, to 12",
    },
    {
      key: "dmrsMaxLength",
      label: "maxLength",
      kind: "select",
      group: "DMRS",
      default: 1,
      options: [
        { value: 1, label: "len1 (single-symbol)" },
        { value: 2, label: "len2 (up to double-symbol)" },
      ],
    },
    {
      key: "dmrsFrontLoad",
      label: "Front-load symbols",
      kind: "select",
      group: "DMRS",
      default: 2,
      options: sel([1, 2]),
      optionsFor: (p) => sel([...new Set(portRows(p).map((r) => r.frontLoad))].sort()),
      visibleFor: (p) => Number(p.dmrsMaxLength ?? 1) === 2,
      help: "Carried by the DCI's antenna-port row when maxLength is len2",
    },
    {
      key: "dmrsCdmGroups",
      label: "CDM groups w/o data",
      kind: "select",
      group: "DMRS",
      default: 2,
      options: sel([1, 2, 3]),
      optionsFor: (p) => {
        const frontLoad = Number(p.dmrsMaxLength ?? 1) === 2 ? Number(p.dmrsFrontLoad ?? 2) : 1;
        const rows = portRows(p).filter((r) => r.frontLoad === frontLoad);
        return sel([...new Set(rows.map((r) => r.cdmGroups))].sort());
      },
      help: "Allowed values depend on the layers, DMRS type and max length (TS 38.212 antenna-port tables)",
    },
    { key: "dmrsPorts", label: "Antenna ports", kind: "hex", bitmap: true, group: "DMRS", default: "", blank: "first row that fits the layers", help: "Bitmap of DMRS ports, LSB = port 1000. Empty = the first row of the antenna-port table that fits the layers" },
    { key: "nSCID", label: "n_SCID", kind: "select", group: "DMRS", default: 0, options: sel([0, 1]) },
    { key: "lowPaprDmrs", label: "Low-PAPR sequences", kind: "boolean", group: "DMRS", default: false, help: "dmrs-Downlink-r16: each CDM group has a sequence of its own, so ports of several groups do not add up to peaks. Group 1 then uses the other n_SCID and its ID" },
    { key: "dmrsScramblingId0", label: "scramblingID0", kind: "number", group: "DMRS", default: "", blank: "cell ID", min: 0, max: 65535, help: "DMRS n_ID for n_SCID = 0" },
    { key: "dmrsScramblingId1", label: "scramblingID1", kind: "number", group: "DMRS", default: "", blank: "cell ID", min: 0, max: 65535, help: "DMRS n_ID for n_SCID = 1" },

    // PT-RS (TS 38.211 §7.4.1.2)
    { key: "ptrsEnabled", label: "PT-RS", kind: "boolean", group: "PT-RS", default: false, help: "Phase-tracking RS; mandatory in practice for FR2 / high MCS" },
    { key: "ptrsTimeDensity", label: "Time density (L)", kind: "select", group: "PT-RS", default: 1, options: sel([1, 2, 4]), visibleFor: (p) => Boolean(p.ptrsEnabled) },
    { key: "ptrsFreqDensity", label: "Freq density (K)", kind: "select", group: "PT-RS", default: 2, options: sel([2, 4]), visibleFor: (p) => Boolean(p.ptrsEnabled) },
    { key: "ptrsReOffset", label: "RE offset", kind: "select", group: "PT-RS", default: 0, options: PTRS_RE_OFFSETS, visibleFor: (p) => Boolean(p.ptrsEnabled) },
    { key: "ptrsEpreRatio", label: "epre-Ratio", kind: "select", group: "PT-RS", default: 0, options: sel([0, 1]), visibleFor: (p) => Boolean(p.ptrsEnabled), help: "0 raises PT-RS with the layer count; 1 keeps it at the PDSCH level per layer (TS 38.214 Table 4.1-2)" },

    // Mapping / rate matching
    {
      key: "resourceAllocation",
      label: "Resource allocation",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: [
        { value: 0, label: "type 0 (RBG bitmap)" },
        { value: 1, label: "type 1 (contiguous)" },
      ],
      help: "TS 38.214 §5.1.2.2",
    },
    {
      key: "rbgConfig",
      label: "RBG size configuration",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: sel([1, 2]),
      visibleFor: (p) => Number(p.resourceAllocation ?? 1) === 0,
      help: "Column of TS 38.214 Table 5.1.2.2.1-1",
    },
    {
      key: "rbgBitmap",
      label: "RBG bitmap",
      kind: "hex",
      bitmap: true,
      group: "Mapping",
      default: "",
      blank: "groups the rectangle covers",
      visibleFor: (p) => Number(p.resourceAllocation ?? 1) === 0,
      help: "First bit = RBG 0. Empty = the groups the drawn rectangle covers",
    },
    {
      key: "vrbToPrbMapping",
      label: "VRB-to-PRB",
      kind: "select",
      group: "Mapping",
      default: "nonInterleaved",
      options: [
        { value: "nonInterleaved", label: "nonInterleaved" },
        { value: "interleaved", label: "interleaved" },
      ],
      visibleFor: (p) => Number(p.resourceAllocation ?? 1) === 1,
    },
    {
      key: "vrbToPrbInterleaverSize",
      label: "Interleaver bundle",
      kind: "select",
      group: "Mapping",
      default: 2,
      options: sel([2, 4]),
      visibleFor: (p) =>
        Number(p.resourceAllocation ?? 1) === 1 && String(p.vrbToPrbMapping ?? "nonInterleaved") === "interleaved" && mbsService(p) !== "broadcast",
      help: "L, for a grant from a UE-specific search space or DCI 1_1. Common grants always use 2 (TS 38.211 §7.3.1.6)",
    },
    {
      key: "prbBundlingSize",
      label: "PRB bundling",
      kind: "select",
      group: "Mapping",
      default: 2,
      options: [
        { value: 2, label: "n2" },
        { value: 4, label: "n4" },
        { value: 0, label: "wideband" },
      ],
    },
    { key: "avoidLteCrs", label: "Rate-match around LTE CRS", kind: "boolean", group: "Mapping", default: true, help: "Whether this UE has been told of the LTE carriers set up under “LTE CRS”" },
    {
      key: "rateMatchGroups",
      label: "Reserved blocks it avoids",
      kind: "select",
      group: "Mapping",
      default: "1 2",
      options: [
        { value: "1 2", label: "groups 1 and 2" },
        { value: "1", label: "group 1" },
        { value: "2", label: "group 2" },
        { value: "none", label: "neither group" },
      ],
      onlyIn: (cell) => Boolean(cell.rateMatchPatterns?.some((p) => p.groups?.length)),
      help: "The DCI’s rate matching indicator: which groups of “Reserved blocks” count for this PDSCH. Those in no group always do, and with DCI format 1_0 all do (TS 38.214 §5.1.4.1)",
    },
    { key: "rateMatchAroundZpCsiRs", label: "Rate-match around ZP-CSI-RS", kind: "boolean", group: "Mapping", default: true, help: "Whether this UE has the slot's zero-power CSI-RS in its PDSCH-Config" },
    { key: "zpCsiRsSets", label: "Aperiodic ZP-CSI-RS sets", kind: "number", group: "Mapping", default: 0, min: 0, max: 3, visibleFor: (p) => p.rateMatchAroundZpCsiRs !== false, help: "How many RRC configures. Sets the width of the DCI's ZP CSI-RS trigger." },
    { key: "zpCsiRsTrigger", label: "ZP CSI-RS trigger", kind: "number", group: "Mapping", default: 0, min: 0, max: 3, maxFor: (p) => Number(p.zpCsiRsSets ?? 0), visibleFor: (p) => p.rateMatchAroundZpCsiRs !== false && Number(p.zpCsiRsSets ?? 0) > 0, help: "Set the DCI triggers: the slot's aperiodic zero-power CSI-RS. 0 = none." },
    firstTxPort("Mapping", (p) => Number(p.numLayers ?? 1)),
    { key: "tciState", label: "TCI state", kind: "number", group: "Mapping", default: 0, min: 0, max: 7, help: "Code point of the DCI's transmission configuration indication" },

    // Power
    { key: "powerControlOffsetSsDb", label: "PDSCH-to-SSB EPRE (dB)", kind: "number", group: "Power", default: 0, min: -60, max: 40, step: 0.1 },

    // Payload
    // Channel access
    ...accessParams("PDSCH says about its PUCCH", false),

    {
      key: "dataContent",
      optional: true,
      label: "Content",
      kind: "select",
      group: "Payload",
      default: "block",
      options: [
        { value: "block", label: "a transport block" },
        { value: "PN23", label: "test bits (PN23)" },
      ],
      help: "Test bits are those of the test models of TS 38.141-1: a pseudo-random sequence in place of the coded bits. It starts anew in each frame and goes on from slot to slot, for each RNTI on its own. No device can decode it",
    },
    { key: "data", label: "Data (hex)", kind: "hex", group: "Payload", default: "", visibleFor: (p) => !sendsTestBits(p), help: "Transport block payload as a hex string, padded with zeros. Empty = random/filler." },
    { key: "dataCw1", label: "Data, codeword 1 (hex)", kind: "hex", group: "Payload", default: "", visibleFor: (p) => hasSecondCodeword(p) && !sendsTestBits(p), help: "Payload of the second transport block. Empty = random/filler." },
  ],
  "PDCCH-DMRS": [
    { key: "dmrsScramblingId", label: "Scrambling ID", kind: "number", group: "CORESET", default: 0, min: 0, max: 65535 },
  ],
  // ---- CSI-RS: TS 38.211 §7.4.1.5, Table 7.4.1.5.3-1 ----
  "CSI-RS": [
    {
      key: "csiType",
      label: "Type",
      kind: "select",
      group: "Mapping",
      default: "NZP",
      options: [
        { value: "NZP", label: "NZP-CSI-RS" },
        { value: "ZP", label: "ZP-CSI-RS (rate-match only)" },
        { value: "TRS", label: "TRS (tracking)" },
      ],
    },
    {
      key: "rowNumber",
      label: "Row (Table 7.4.1.5.3-1)",
      kind: "select",
      group: "Mapping",
      default: 2,
      options: Object.entries(CSI_RS_ROWS).map(([n, r]) => ({
        value: Number(n),
        label: `${n}: ${r.ports} port${r.ports > 1 ? "s" : ""}, ${r.cdm}, ${r.symbols * (r.usesL1 ? 2 : 1)} sym`,
      })),
      visibleFor: (p) => !isTrs(p),
      help: "Sets the ports, how they share resource elements, and the symbols",
    },
    {
      key: "density",
      label: "Density (ρ)",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: sel([0.5, 1, 3]),
      optionsFor: (p) => sel(csiRsRow(p).densities),
      visibleFor: (p) => !isTrs(p),
    },
    {
      key: "densityPrbs",
      label: "Resource blocks",
      kind: "select",
      group: "Mapping",
      default: "even",
      options: [
        { value: "even", label: "even" },
        { value: "odd", label: "odd" },
      ],
      visibleFor: (p) => csiRsDensity(p) === 0.5,
      help: "Counted from common RB 0",
    },
    { key: "freqDomainAllocation", label: "frequencyDomainAllocation", kind: "hex", bitmap: true, group: "Mapping", default: "1", bitsFor: (p) => csiRsRow(p).bits, help: "One bit per CDM group in frequency. The last bit is the lowest subcarrier." },
    { key: "firstOfdmSymbol2", label: "Second position (l1)", kind: "number", group: "Mapping", default: 10, min: 2, max: 12, visibleFor: (p) => csiRsRow(p).usesL1, help: "firstOFDMSymbolInTimeDomain2. l0 is the start symbol." },
    { key: "scramblingId", label: "Scrambling ID", kind: "number", group: "Sequence", default: 0, min: 0, max: 1023, visibleFor: (p) => !isZeroPower(p) },
    {
      key: "resourceType",
      label: "Resource type",
      kind: "select",
      group: "Occasion",
      default: "periodic",
      options: [
        { value: "periodic", label: "periodic" },
        { value: "semiPersistent", label: "semi-persistent" },
        { value: "aperiodic", label: "aperiodic" },
      ],
      help: "PDSCH is mapped around the first two. Around an aperiodic one only if it is zero-power and the DCI triggers it.",
    },
    { key: "mobility", label: "For mobility", kind: "boolean", group: "Occasion", default: false, visibleFor: (p) => !isTrs(p) && !isZeroPower(p), help: "CSI-RS-ResourceConfigMobility. PDSCH is not mapped around it." },

    // Power
    { key: "powerControlOffsetSsDb", label: "CSI-RS-to-SSB EPRE (dB)", kind: "select", group: "Power", default: 0, options: sel([-3, 0, 3, 6]), visibleFor: (p) => !isZeroPower(p), help: "All ports that share a resource element together" },
    { key: "powerControlOffsetDb", label: "PDSCH-to-CSI-RS EPRE (dB)", kind: "number", group: "Power", default: 0, min: -8, max: 15, step: 1, visibleFor: (p) => !isZeroPower(p), help: "What the UE assumes when it derives CSI. The signal does not depend on it." },
  ],

  // ---- PRS: TS 38.211 §7.4.1.7 (DL positioning reference signal) ----
  PRS: [
    { key: "prsResourceId", label: "Resource ID", kind: "number", group: "Mapping", default: 0, min: 0, max: 63 },
    { key: "prsResourceSetId", label: "Resource set ID", kind: "number", group: "Mapping", default: 0, min: 0, max: 7 },
    { key: "combSize", label: "Comb size (K_comb)", kind: "select", group: "Mapping", default: 4, options: sel([2, 4, 6, 12]) },
    {
      key: "combOffset",
      label: "Comb offset",
      kind: "number",
      group: "Mapping",
      default: 0,
      min: 0,
      max: 11,
      maxFor: (p) => Number(p.combSize ?? 4) - 1,
    },
    { key: "sequenceId", label: "Sequence ID (n_ID)", kind: "number", group: "Sequence", default: 0, min: 0, max: 4095 },
    { key: "powerControlOffsetSsDb", label: "PRS-to-SSB EPRE (dB)", kind: "number", group: "Power", default: 0, min: -16, max: 15, step: 1 },
  ],

  // PRACH is a waveform-level overlay: its occasions are derived from the
  // resolved prach-ConfigurationIndex columns (domain/prach.ts) and edited via
  // PrachDialog, not by placing a rectangle. Long formats 0-3 use 1.25/5 kHz and
  // cannot be expressed as carrier-numerology symbol indices at all.
  PRACH: [],

  // ---- PUSCH: TS 38.211 §6.3.1, TS 38.214 §6.1 ----
  PUSCH: [
    // Transport
    { key: "rnti", label: "RNTI", kind: "number", group: "Transport", default: 1, min: 0, max: 65535 },
    { key: "nIdPusch", label: "Scrambling ID (n_ID)", kind: "number", group: "Transport", default: "", blank: "cell ID", min: 0, max: 1023, help: "dataScramblingIdentityPUSCH" },
    { key: "harqProcess", label: "HARQ process", kind: "number", group: "Transport", default: 0, min: 0, max: 31, help: "Above 15 for a device with 32 HARQ processes" },
    { key: "rv", label: "Redundancy version", kind: "select", group: "Transport", default: 0, options: sel([0, 1, 2, 3]) },
    { key: "ndi", label: "New data indicator", kind: "boolean", group: "Transport", default: true },
    { key: "priorityIndex", label: "Priority", kind: "select", group: "Transport", default: 0, options: [{ value: 0, label: "0 (low)" }, { value: 1, label: "1 (high)" }], help: "Of a PUSCH and of its HARQ-ACK (TS 38.213 §9)" },
    {
      key: "rateMatching",
      label: "Rate matching",
      kind: "select",
      group: "Transport",
      default: "full",
      options: [
        { value: "full", label: "full buffer" },
        { value: "limited", label: "limited buffer (LBRM)" },
      ],
      help: "rateMatching in PUSCH-ServingCellConfig (TS 38.212 §5.4.2.1)",
    },
    { key: "maxMimoLayers", label: "maxMIMO-Layers", kind: "select", group: "Transport", default: 4, options: sel([1, 2, 4]), optionsFor: (p, cell) => upToItsLayers("PUSCH", [1, 2, 4], p, cell), visibleFor: (p) => String(p.rateMatching ?? "full") === "limited", help: "Sizes the limited buffer" },

    // Repetition: TS 38.214 §6.1.2.1
    {
      key: "repetitionType",
      label: "Repetition type",
      kind: "select",
      group: "Repetition",
      default: "A",
      options: [
        { value: "A", label: "A (one per slot)" },
        { value: "B", label: "B (back to back)" },
      ],
      help: "pusch-RepTypeIndicator. Type B is cut at slot borders and downlink symbols: place each piece as a PUSCH of its own",
    },
    { key: "nominalSymbols", label: "Nominal length (L)", kind: "number", group: "Repetition", default: "", blank: "not cut", min: 1, max: 14, visibleFor: isRepetitionB, help: "Symbols of a repetition before it is cut. They size the transport block" },
    { key: "slotsPerBlock", label: "Slots per transport block", kind: "select", group: "Repetition", default: 1, options: sel([1, 2, 4, 8]), visibleFor: (p) => !isRepetitionB(p), help: "numberOfSlotsTBoMS: one transport block, sized for this many slots and spread over them" },
    { key: "occasion", label: "Transmission (n)", kind: "number", group: "Repetition", default: 0, min: 0, max: 31, maxFor: (p) => (isRepetitionB(p) ? 63 : 31), help: "0 = the first one. Later ones carry the transport block of the PUSCH before them with the same RNTI and HARQ process" },

    // Modulation
    {
      key: "mcs",
      label: "MCS",
      kind: "number",
      group: "Modulation",
      default: 16,
      min: 0,
      max: 28,
      maxFor: (p) =>
        maxMcsIndex(String(p.mcsTable ?? "64QAM"), {
          transformPrecoding: Boolean(p.transformPrecoding),
          pi2Bpsk: Boolean(p.pi2Bpsk),
        }),
    },
    {
      key: "mcsTable",
      label: "MCS table",
      kind: "select",
      group: "Modulation",
      default: "64QAM",
      options: sel(["64QAM", "256QAM", "low-SE"]),
    },
    { key: "transformPrecoding", label: "Transform precoding", kind: "boolean", group: "Modulation", default: false, help: "DFT-s-OFDM (single-carrier)" },
    { key: "pi2Bpsk", label: "π/2-BPSK", kind: "boolean", group: "Modulation", default: false, visibleFor: (p) => Boolean(p.transformPrecoding) && String(p.mcsTable ?? "64QAM") !== "256QAM", help: "tp-pi2BPSK: the lowest MCS rows use π/2-BPSK instead of QPSK" },
    {
      key: "numLayers",
      label: "Layers",
      kind: "select",
      group: "Modulation",
      default: 1,
      options: sel([1, 2, 3, 4]),
      // DFT-s-OFDM is single-layer only (TS 38.214 §6.1.1).
      optionsFor: (p, cell) => upToItsLayers("PUSCH", p.transformPrecoding ? [1] : [1, 2, 3, 4], p, cell),
    },
    { key: "xOverhead", label: "xOverhead (N_oh)", kind: "select", group: "Modulation", default: 0, options: sel([0, 6, 12, 18]) },

    // DMRS
    {
      key: "mappingType",
      label: "Mapping type",
      kind: "select",
      group: "DMRS",
      default: "A",
      options: [
        { value: "A", label: "A (slot-based)" },
        { value: "B", label: "B (non-slot)" },
      ],
    },
    {
      key: "dmrsTypeAPosition",
      label: "dmrs-TypeA-Position",
      kind: "select",
      group: "DMRS",
      default: 2,
      options: [
        { value: 2, label: "pos2" },
        { value: 3, label: "pos3" },
      ],
      visibleFor: (p) => String(p.mappingType ?? "A") === "A",
    },
    { key: "dmrsType", label: "DMRS config type", kind: "select", group: "DMRS", default: 1, options: sel([1, 2]), visibleFor: (p) => !p.transformPrecoding, help: "Transform precoding always uses type 1" },
    { key: "dmrsAddPos", label: "Additional positions", kind: "select", group: "DMRS", default: 1, options: sel([0, 1, 2, 3]), optionsFor: additionalPositions },
    {
      key: "dmrsMaxLength",
      label: "maxLength",
      kind: "select",
      group: "DMRS",
      default: 1,
      options: [
        { value: 1, label: "len1" },
        { value: 2, label: "len2" },
      ],
    },
    {
      key: "dmrsFrontLoad",
      label: "Front-load symbols",
      kind: "select",
      group: "DMRS",
      default: 2,
      options: sel([1, 2]),
      visibleFor: (p) => Number(p.dmrsMaxLength ?? 1) === 2,
      help: "Carried by the DCI's antenna-port row when maxLength is len2",
    },
    {
      key: "dmrsCdmGroups",
      label: "CDM groups w/o data",
      kind: "select",
      group: "DMRS",
      default: 2,
      options: sel([1, 2, 3]),
      optionsFor: (p) => sel([...new Set(puschRows(p).map((r) => r.cdmGroups))].sort()),
      visibleFor: (p) => !p.transformPrecoding,
      help: "Allowed values depend on the layers, DMRS type and max length (TS 38.212 antenna-port tables)",
    },
    { key: "dmrsPorts", label: "Antenna ports", kind: "hex", bitmap: true, group: "DMRS", default: "", blank: "first row that fits the layers", help: "Bitmap of DMRS ports, LSB = port 0. Empty = the first row of the antenna-port table that fits the layers" },
    { key: "nSCID", label: "n_SCID", kind: "select", group: "DMRS", default: 0, options: sel([0, 1]), visibleFor: puschDmrsIsScrambled },
    { key: "lowPaprDmrs", label: "Low-PAPR sequences", kind: "boolean", group: "DMRS", default: false, visibleFor: (p) => !p.transformPrecoding || puschIsPi2Bpsk(p), help: "dmrs-Uplink-r16: each CDM group has a sequence of its own, and group 1 uses the other n_SCID and its ID. With transform precoding dmrs-UplinkTransformPrecoding-r16: DMRS as smooth as the π/2-BPSK data" },
    { key: "dmrsScramblingId0", label: "scramblingID0", kind: "number", group: "DMRS", default: "", blank: "cell ID", min: 0, max: 65535, visibleFor: puschDmrsIsScrambled, help: "DMRS n_ID for n_SCID = 0; pi2BPSK-ScramblingID0 with transform precoding" },
    { key: "dmrsScramblingId1", label: "scramblingID1", kind: "number", group: "DMRS", default: "", blank: "cell ID", min: 0, max: 65535, visibleFor: puschDmrsIsScrambled, help: "DMRS n_ID for n_SCID = 1; pi2BPSK-ScramblingID1 with transform precoding" },
    { key: "nPuschIdentity", label: "nPUSCH-Identity", kind: "number", group: "DMRS", default: "", blank: "cell ID", min: 0, max: 1007, visibleFor: (p) => Boolean(p.transformPrecoding), help: "n_ID^RS of the DMRS (unless its sequences are the low-PAPR ones), and N_ID of PT-RS, with transform precoding" },
    {
      key: "dmrsSequenceHopping",
      label: "Sequence hopping",
      kind: "select",
      group: "DMRS",
      default: "neither",
      options: [
        { value: "neither", label: "neither" },
        { value: "groupHopping", label: "group hopping" },
        { value: "sequenceHopping", label: "sequence hopping" },
      ],
      // Only defined for DFT-s-OFDM DMRS (TS 38.211 §6.4.1.1.1.2).
      visibleFor: (p) => Boolean(p.transformPrecoding),
    },

    // PT-RS
    { key: "ptrsEnabled", label: "PT-RS", kind: "boolean", group: "PT-RS", default: false },
    { key: "ptrsTimeDensity", label: "Time density (L)", kind: "select", group: "PT-RS", default: 1, options: sel([1, 2, 4]), optionsFor: (p) => sel(p.transformPrecoding ? [1, 2] : [1, 2, 4]), visibleFor: (p) => Boolean(p.ptrsEnabled) },
    { key: "ptrsFreqDensity", label: "Freq density (K)", kind: "select", group: "PT-RS", default: 2, options: sel([2, 4]), visibleFor: cpOfdmPtrs },
    { key: "ptrsReOffset", label: "RE offset", kind: "select", group: "PT-RS", default: 0, options: PTRS_RE_OFFSETS, visibleFor: cpOfdmPtrs },
    { key: "ptrsPorts", label: "PT-RS ports", kind: "select", group: "PT-RS", default: 1, options: sel([1, 2]), optionsFor: (p) => sel(Number(p.numLayers ?? 1) > 1 || puschAntennaPorts(p) > 1 ? [1, 2] : [1]), visibleFor: cpOfdmPtrs, help: "maxNrofPorts. Two only go with layers the UE cannot send coherently" },
    { key: "ptrsAssociation", label: "PTRS-DMRS association", kind: "number", group: "PT-RS", default: 0, min: 0, max: 3, maxFor: (p) => (Number(p.ptrsPorts ?? 1) === 2 ? 3 : Number(p.numLayers ?? 1) - 1), visibleFor: cpOfdmPtrs, help: "The DCI field: which scheduled DMRS port PT-RS goes with (TS 38.212 Tables 7.3.1.1.2-25 and -26)" },
    { key: "ptrsPower", label: "ptrs-Power", kind: "select", group: "PT-RS", default: 0, options: [{ value: 0, label: "p00" }, { value: 1, label: "p01" }], visibleFor: cpOfdmPtrs, help: "Column of TS 38.214 Table 6.2.3.1-3" },
    { key: "ptrsGroups", label: "Groups × samples", kind: "select", group: "PT-RS", default: "2x2", options: Object.entries(PTRS_GROUPS).map(([value, [g, n]]) => ({ value, label: `${g} × ${n}` })), visibleFor: transformPtrs, help: "The network picks a row of TS 38.214 Table 6.2.3.2-1 by bandwidth" },

    // Mapping
    {
      key: "resourceAllocation",
      label: "Resource allocation",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: [
        { value: 0, label: "type 0 (RBG bitmap)" },
        { value: 1, label: "type 1 (contiguous)" },
        { value: 2, label: "type 2 (interlaces)" },
      ],
      optionsFor: (p) => [
        ...(p.transformPrecoding ? [] : [{ value: 0, label: "type 0 (RBG bitmap)" }]),
        { value: 1, label: "type 1 (contiguous)" },
        { value: 2, label: "type 2 (interlaces)" },
      ],
      visibleFor: (p) => !p.freqHopping,
      help: "TS 38.214 §6.1.2.2. Transform precoding rules out type 0, and hopping needs type 1. Type 2 is for shared spectrum and takes whole RB sets",
    },
    interlaces("Mapping", (p) => Number(p.resourceAllocation ?? 1) === 2 && !p.freqHopping, "a PUSCH can have any set of them that DCI has a value for"),
    {
      key: "rbgConfig",
      label: "RBG size configuration",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: sel([1, 2]),
      visibleFor: (p) => Number(p.resourceAllocation ?? 1) === 0 && !p.transformPrecoding && !p.freqHopping,
      help: "Column of TS 38.214 Table 6.1.2.2.1-1",
    },
    {
      key: "rbgBitmap",
      label: "RBG bitmap",
      kind: "hex",
      bitmap: true,
      group: "Mapping",
      default: "",
      blank: "groups the rectangle covers",
      visibleFor: (p) => Number(p.resourceAllocation ?? 1) === 0,
      help: "First bit = RBG 0. Empty = the groups the drawn rectangle covers",
    },
    { key: "freqHopping", label: "Intra-slot frequency hopping", kind: "boolean", group: "Mapping", default: false, help: "Hopping between slots is placed slot by slot" },
    { key: "secondHopPrb", label: "Second hop start RB", kind: "number", group: "Mapping", default: 0, min: 0, max: 274, visibleFor: (p) => Boolean(p.freqHopping) },
    {
      key: "txScheme",
      label: "Transmission scheme",
      kind: "select",
      group: "Mapping",
      default: "nonCodebook",
      options: [
        { value: "codebook", label: "codebook" },
        { value: "nonCodebook", label: "non-codebook" },
      ],
    },
    firstTxPort("Mapping", (p) => puschAntennaPorts(p)),
    { key: "numAntennaPorts", label: "Antenna ports", kind: "select", group: "Mapping", default: 1, options: sel([1, 2, 4]), optionsFor: (p, cell) => upToItsLayers("PUSCH", [1, 2, 4], p, cell, Number(p.numLayers ?? 1)), visibleFor: usesCodebook },
    { key: "tpmi", label: "TPMI", kind: "number", group: "Mapping", default: 0, min: 0, max: 27, maxFor: (p) => Math.max(0, tpmiCount(puschAntennaPorts(p), Number(p.numLayers ?? 1)) - 1), visibleFor: usesCodebook, help: "Row of TS 38.211 Tables 6.3.1.5-1 to -7" },

    // UCI on PUSCH (TS 38.213 §9.3)
    { key: "uciOnPusch", label: "UCI on PUSCH", kind: "boolean", group: "UCI", default: false },
    { key: "ulSch", label: "Transport block sent", kind: "boolean", group: "UCI", default: true, visibleFor: hasUci, help: "The DCI's UL-SCH indicator. Off = the PUSCH carries only UCI" },
    { key: "harqAckBitLen", label: "HARQ-ACK bits", kind: "number", group: "UCI", default: 0, min: 0, max: 1706, visibleFor: hasUci },
    { key: "harqAckOtherBitLen", label: "HARQ-ACK bits, other priority", kind: "number", group: "UCI", default: 0, min: 0, max: 1706, visibleFor: hasUci, help: "Of the priority this PUSCH does not have (uci-MuxWithDiffPrio)" },
    { key: "csiPart1BitLen", label: "CSI part 1 bits", kind: "number", group: "UCI", default: 0, min: 0, max: 1706, visibleFor: hasUci },
    { key: "csiPart2BitLen", label: "CSI part 2 bits", kind: "number", group: "UCI", default: 0, min: 0, max: 1706, visibleFor: hasUci },
    { key: "uciPayload", label: "UCI bits (hex)", kind: "hex", group: "UCI", default: "", visibleFor: hasUci, help: "HARQ-ACK, HARQ-ACK of the other priority, CSI part 1, then CSI part 2, first bit first. Empty = filler" },
    { key: "betaOffsetHarqAck", label: "I_offset HARQ-ACK", kind: "number", group: "UCI", default: 11, min: 0, max: MAX_BETA_INDEX.harqAck, visibleFor: hasUci, help: "Row of TS 38.213 Table 9.3-1" },
    { key: "betaOffsetHarqAckOther", label: "I_offset HARQ-ACK, other priority", kind: "number", group: "UCI", default: 11, min: 0, max: MAX_BETA_INDEX.harqAck, visibleFor: (p) => otherHarqAckBits(p) > 0, help: "betaOffsetsCrossPri0 or -1: row of TS 38.213 Table 9.3-1" },
    { key: "betaOffsetCsi1", label: "I_offset CSI part 1", kind: "number", group: "UCI", default: 13, min: 0, max: MAX_BETA_INDEX.csi, visibleFor: hasUci, help: "Row of TS 38.213 Table 9.3-2" },
    { key: "betaOffsetCsi2", label: "I_offset CSI part 2", kind: "number", group: "UCI", default: 13, min: 0, max: MAX_BETA_INDEX.csi, visibleFor: hasUci, help: "Row of TS 38.213 Table 9.3-2" },
    { key: "alphaScaling", label: "Alpha scaling", kind: "select", group: "UCI", default: 1, options: sel([0.5, 0.65, 0.8, 1]), visibleFor: hasUci, help: "The share of the PUSCH that UCI may take" },
    // Configured-grant UCI (TS 38.212 §6.3.2.1.3)
    { key: "cgUci", label: "CG-UCI", kind: "boolean", group: "UCI", default: false, visibleFor: hasUci, help: "For a configured grant in shared spectrum: HARQ process, redundancy version and new data indicator of this PUSCH, as no DCI tells them" },
    { key: "cgHarqProcesses", label: "Configured-grant processes", kind: "select", group: "UCI", default: 16, options: [{ value: 16, label: "up to 16" }, { value: 32, label: "17 to 32" }], visibleFor: hasCgUci, help: "nrofHARQ-Processes: 4 or 5 bits for the HARQ process" },
    { key: "cotSharingBits", label: "COT sharing bits", kind: "number", group: "UCI", default: 0, min: 0, max: 16, visibleFor: hasCgUci, help: "⌈log2⌉ of the rows of cg-COT-SharingList, 1 with cg-COT-SharingOffset, otherwise 0" },
    { key: "cotSharing", label: "COT sharing", kind: "number", group: "UCI", default: 0, min: 0, max: 65535, maxFor: (p) => 2 ** Number(p.cotSharingBits ?? 0) - 1, visibleFor: (p) => hasCgUci(p) && Number(p.cotSharingBits ?? 0) > 0 },
    { key: "betaOffsetCgUci", label: "I_offset CG-UCI", kind: "number", group: "UCI", default: 11, min: 0, max: MAX_BETA_INDEX.harqAck, visibleFor: hasCgUci, help: "Row of TS 38.213 Table 9.3-1. With HARQ-ACK, the offset of HARQ-ACK counts instead" },

    // Power
    uplinkPower("PUSCH-to-SSB EPRE (dB)"),

    // Payload
    // Channel access
    ...accessParams("PUSCH says", true),
    { key: "accessPriority", label: "Priority class (CAPC)", kind: "select", group: "Channel access", default: 1, options: sel([1, 2, 3, 4]), onlyIn: (cell) => accessMode(cell) === "dynamic", help: "Channel access priority class, which formats 0_1 and 0_2 name" },
    { key: "cgStartingOffset", label: "Starting offset", kind: "select", group: "Channel access", default: 6, options: CG_OFFSETS, onlyIn: canExtendPrefix, help: "cg-StartingOffsets, for a PUSCH that no DCI schedules: the first symbol begins early, this long into the one before it, or into the two or four before it at 30 and 60 kHz (TS 38.211 Table 5.3.1-2). In the samples only" },
    { key: "data", label: "Data (hex)", kind: "hex", group: "Payload", default: "", visibleFor: (p) => occasion(p) === 0, help: "Transport block payload as a hex string, padded with zeros. Empty = random/filler." },
  ],

  // ---- PUCCH: TS 38.211 §6.3.2, TS 38.213 §9.2 ----
  PUCCH: [
    {
      key: "format",
      label: "Format",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: [
        { value: 0, label: "0 · short, 1–2 bits" },
        { value: 1, label: "1 · long, 1–2 bits" },
        { value: 2, label: "2 · short, more bits" },
        { value: 3, label: "3 · long, more bits" },
        { value: 4, label: "4 · long, shared RB" },
      ],
    },
    { key: "rnti", label: "RNTI", kind: "number", group: "Mapping", default: 1, min: 0, max: 65535 },
    firstTxPort("Mapping", () => 1),
    { key: "freqHopping", label: "Intra-slot frequency hopping", kind: "boolean", group: "Mapping", default: false },
    { key: "secondHopPrb", label: "Second hop start RB", kind: "number", group: "Mapping", default: 0, min: 0, max: 274, visibleFor: (p) => Boolean(p.freqHopping) },
    { key: "interlaced", label: "Interlaced", kind: "boolean", group: "Mapping", default: false, visibleFor: (p) => !p.freqHopping && pucchFormat(p) <= 3, help: "useInterlacePUCCH-PUSCH, for shared spectrum: every 10th RB of an RB set at 15 kHz, every 5th at 30 kHz" },
    interlaces("Mapping", pucchIsInterlaced, "one, or two with formats 2 and 3"),

    // Sequence. Format 2 is the one without low-PAPR sequences.
    {
      key: "groupHopping",
      label: "Group hopping",
      kind: "select",
      group: "Sequence",
      default: "neither",
      options: [
        { value: "neither", label: "neither" },
        { value: "enable", label: "enable (group hopping)" },
        { value: "disable", label: "disable (sequence hopping)" },
      ],
      visibleFor: (p) => pucchFormat(p) !== 2,
      help: "pucch-GroupHopping (TS 38.211 §6.3.2.2.1)",
    },
    { key: "hoppingId", label: "Hopping ID (n_ID)", kind: "number", group: "Sequence", default: "", blank: "cell ID", min: 0, max: 1023, visibleFor: (p) => pucchFormat(p) !== 2, help: "hoppingId" },
    { key: "initialCyclicShift", label: "Initial cyclic shift", kind: "number", group: "Sequence", default: 0, min: 0, max: 11, visibleFor: (p) => pucchFormat(p) <= 1 },
    { key: "timeDomainOCC", label: "Time-domain OCC", kind: "number", group: "Sequence", default: 0, min: 0, max: 6, visibleFor: (p) => pucchFormat(p) === 1 },
    { key: "occLength", label: "OCC length", kind: "select", group: "Sequence", default: 2, options: sel([2, 4]), visibleFor: (p) => pucchFormat(p) === 4 },
    {
      key: "interlaceOcc", label: "OCC length", kind: "select", group: "Sequence", default: 1,
      options: [{ value: 1, label: "off" }, { value: 2, label: "2" }, { value: 4, label: "4" }],
      visibleFor: (p) => (pucchFormat(p) === 2 || pucchFormat(p) === 3) && pucchIsInterlaced(p) && interlacesOf(p).length === 1,
      help: "occ-Length: how many devices can share the interlace",
    },
    { key: "occIndex", label: "OCC index", kind: "number", group: "Sequence", default: 0, min: 0, max: 3, maxFor: (p) => pucchSpreading(p) - 1, visibleFor: (p) => pucchSpreading(p) > 1 },
    { key: "addDmrs", label: "Additional DMRS", kind: "boolean", group: "Sequence", default: false, visibleFor: (p) => pucchFormat(p) >= 3, help: "additionalDMRS; makes a difference from 10 symbols on" },
    { key: "pi2Bpsk", label: "π/2-BPSK", kind: "boolean", group: "Sequence", default: false, visibleFor: (p) => pucchFormat(p) >= 3 },
    { key: "lowPaprDmrs", label: "Low-PAPR DMRS", kind: "boolean", group: "Sequence", default: false, visibleFor: (p) => pucchFormat(p) >= 3 && Boolean(p.pi2Bpsk), help: "dmrs-UplinkTransformPrecodingPUCCH-r16: DMRS as smooth as the π/2-BPSK data" },
    { key: "nIdPucchScrambling", label: "Scrambling ID", kind: "number", group: "Sequence", default: "", blank: "cell ID", min: 0, max: 1023, help: "dataScramblingIdentityPUSCH", visibleFor: (p) => pucchFormat(p) >= 2 },
    { key: "nIdPucchDmrs", label: "DMRS scrambling ID", kind: "number", group: "Sequence", default: "", blank: "cell ID", min: 0, max: 65535, help: "scramblingID0 of the PUSCH's DMRS-UplinkConfig", visibleFor: (p) => pucchFormat(p) === 2 || pucchLowPaprDmrs(p) },

    // UCI
    { key: "harqAckBitLen", label: "HARQ-ACK bits", kind: "number", group: "UCI", default: 1, min: 0, max: MAX_PUCCH_BITS, maxFor: (p) => (pucchFormat(p) <= 1 ? 2 : MAX_PUCCH_BITS) },
    {
      key: "srBitLen",
      label: "Scheduling request",
      kind: "select",
      group: "UCI",
      default: 0,
      options: sel([0, 1, 2, 3, 4]),
      optionsFor: (p) => (pucchFormat(p) <= 1 ? [{ value: 0, label: "none" }, { value: 1, label: "positive" }] : [0, 1, 2, 3, 4].map((n) => ({ value: n, label: `${n} bits` }))),
      help: "Formats 0 and 1 send an SR only when it is positive; the others have bits for it (TS 38.213 §9.2.5.1)",
    },
    { key: "csiPart1BitLen", label: "CSI part 1 bits", kind: "number", group: "UCI", default: 0, min: 0, max: MAX_PUCCH_BITS, visibleFor: (p) => pucchFormat(p) >= 2 },
    { key: "csiPart2BitLen", label: "CSI part 2 bits", kind: "number", group: "UCI", default: 0, min: 0, max: MAX_PUCCH_BITS, visibleFor: (p) => pucchFormat(p) >= 3 },
    { key: "harqAckLowBitLen", label: "HARQ-ACK bits of priority 0", kind: "number", group: "UCI", default: 0, min: 0, max: MAX_PUCCH_BITS, maxFor: (p) => (pucchFormat(p) <= 1 ? 1 : MAX_PUCCH_BITS), help: "On a PUCCH of priority 1, coded apart from the rest (uci-MuxWithDiffPrio)" },
    { key: "maxCodeRate", label: "Max code rate", kind: "select", group: "UCI", default: 0.25, options: sel(PUCCH_CODE_RATES), visibleFor: (p) => pucchFormat(p) >= 2, help: "Decides how many RBs a device needs, and how two parts of UCI share them" },
    { key: "maxCodeRateLow", label: "Max code rate, priority 0", kind: "select", group: "UCI", default: 0.25, options: sel(PUCCH_CODE_RATES), visibleFor: (p) => pucchFormat(p) >= 2 && Number(p.harqAckLowBitLen ?? 0) > 0, help: "Only decides how many RBs a device needs (TS 38.213 §9.2.5.3)" },
    { key: "uciPayload", label: "UCI bits (hex)", kind: "hex", group: "UCI", default: "", help: "HARQ-ACK, SR (formats 2 to 4), HARQ-ACK of priority 0, CSI part 1, then CSI part 2, first bit first. Empty = filler" },

    // Power
    uplinkPower("PUCCH-to-SSB EPRE (dB)"),
    cpExtension,
  ],

  // ---- SRS: TS 38.211 §6.4.1.4 ----
  SRS: [
    {
      key: "resource",
      label: "Configured by",
      kind: "select",
      group: "Mapping",
      default: "SRS-Resource",
      options: [
        { value: "SRS-Resource", label: "SRS-Resource" },
        { value: "SRS-PosResource", label: "SRS-PosResource (positioning)" },
      ],
    },
    { key: "rnti", label: "RNTI", kind: "number", group: "Mapping", default: 1, min: 0, max: 65535, help: "Which device this is. The signal does not depend on it" },
    { key: "numPorts", label: "Ports", kind: "select", group: "Mapping", default: 1, options: sel([1, 2, 4]), optionsFor: (p, cell) => upToItsLayers("SRS", [1, 2, 4], p, cell), visibleFor: forSounding },
    firstTxPort("Mapping", (p) => (isPositioning(p) ? 1 : Number(p.numPorts ?? 1))),
    {
      key: "numSymbols",
      label: "Symbols",
      kind: "select",
      group: "Mapping",
      default: 1,
      options: sel(SRS_SYMBOLS),
      optionsFor: (p) => sel(isPositioning(p) ? Object.keys(SRS_POSITIONING_OFFSETS[Number(p.combSize ?? 2)] ?? {}).map(Number) : SRS_SYMBOLS),
    },
    {
      key: "repetitionFactor",
      label: "Repetition factor",
      kind: "select",
      group: "Mapping",
      default: 0,
      // It divides the number of symbols (TS 38.214 §6.2.1.1).
      optionsFor: (p) => [
        { value: 0, label: "all symbols" },
        ...sel([1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14].filter((r) => Number(p.numSymbols ?? 1) % r === 0)),
      ],
      visibleFor: forSounding,
      help: "Symbols in a row on the same subcarriers before the next hop",
    },
    { key: "combSize", label: "Comb size (K_TC)", kind: "select", group: "Mapping", default: 2, options: sel([2, 4, 8]) },
    { key: "combOffset", label: "Comb offset", kind: "number", group: "Mapping", default: 0, min: 0, max: 7, maxFor: (p) => Number(p.combSize ?? 2) - 1 },
    {
      key: "cyclicShift",
      label: "Cyclic shift",
      kind: "number",
      group: "Sequence",
      default: 0,
      min: 0,
      max: 11,
      maxFor: (p) => (SRS_CYCLIC_SHIFTS[Number(p.combSize ?? 2)] ?? 8) - 1,
    },

    // Bandwidth configuration (TS 38.211 Table 6.4.1.4.3-1)
    {
      key: "cSrs",
      label: "Bandwidth (C-SRS)",
      kind: "select",
      group: "Mapping",
      default: 0,
      options: SRS_BANDWIDTHS.map((m, c) => ({ value: c, label: `${c}: ${m.join(" / ")} RB` })),
      help: "The block's height is the first number. B-SRS picks one of the four",
    },
    { key: "bSrs", label: "B-SRS", kind: "select", group: "Mapping", default: 0, options: sel([0, 1, 2, 3]), visibleFor: forSounding },
    { key: "bHop", label: "b-hop", kind: "select", group: "Mapping", default: 0, options: sel([0, 1, 2, 3]), visibleFor: forSounding, help: "Hops over the bandwidth of this index. From B-SRS up there is no hopping" },
    { key: "freqDomainPosition", label: "Freq domain position (n_RRC)", kind: "number", group: "Mapping", default: 0, min: 0, max: 67, visibleFor: forSounding },
    {
      key: "freqScalingFactor",
      label: "Partial sounding (P_F)",
      kind: "select",
      group: "Mapping",
      default: 1,
      // The sequence stays a multiple of 6 long (§6.4.1.4.3).
      optionsFor: (p) => [1, 2, 4].filter((f) => srsSequenceLength(p, f) % 6 === 0).map((f) => ({ value: f, label: f === 1 ? "off" : `1/${f} of the RBs` })),
      visibleFor: forSounding,
    },
    { key: "startRbIndex", label: "Start RB index (k_F)", kind: "number", group: "Mapping", default: 0, min: 0, max: 3, maxFor: (p) => Number(p.freqScalingFactor ?? 1) - 1, visibleFor: partialSounding },
    { key: "startRbHopping", label: "Start RB hopping", kind: "boolean", group: "Mapping", default: false, visibleFor: partialSounding },

    // Sequence
    {
      key: "groupOrSequenceHopping",
      label: "Group/sequence hopping",
      kind: "select",
      group: "Sequence",
      default: "neither",
      options: [
        { value: "neither", label: "neither" },
        { value: "groupHopping", label: "group hopping" },
        { value: "sequenceHopping", label: "sequence hopping" },
      ],
    },
    { key: "sequenceId", label: "Sequence ID", kind: "number", group: "Sequence", default: 0, min: 0, max: 65535, maxFor: (p) => (isPositioning(p) ? 65535 : 1023) },

    // Occasion
    {
      key: "resourceType",
      label: "Resource type",
      kind: "select",
      group: "Occasion",
      default: "periodic",
      options: [
        { value: "periodic", label: "periodic" },
        { value: "semiPersistent", label: "semi-persistent" },
        { value: "aperiodic", label: "aperiodic" },
      ],
    },
    {
      key: "periodSlots",
      label: "Period (slots)",
      kind: "select",
      group: "Occasion",
      default: 20,
      optionsFor: (p) => sel([...SRS_PERIODS, ...(isPositioning(p) ? SRS_POSITIONING_PERIODS : [])].sort((a, b) => a - b)),
      visibleFor: (p) => String(p.resourceType ?? "periodic") !== "aperiodic",
      help: "Hopping goes on from one occasion to the next. The slot offset follows from the slot this SRS is in",
    },
    uplinkPower("SRS-to-SSB EPRE (dB)"),
    cpExtension,
  ],
};

/** Default parameter map for a channel type, from its specs. What only some cells or channels have is left out until it is set. */
export function defaultParams(type: ChannelType): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  for (const spec of CHANNEL_PARAMS[type] ?? []) if (!spec.onlyIn && !spec.optional) out[spec.key] = spec.default;
  return out;
}
