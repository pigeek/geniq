// PDCCH ⇆ PDSCH scheduling: CORESET/PDCCH sizing (TS 38.211 §7.3.2), and the
// DCI carried by the PDCCH that schedules a PDSCH (DCI format 1_1,
// TS 38.212 §7.3.1.2.2), including RIV/SLIV/MCS resolution (TS 38.214).

import { symbolsPerSlot } from "./nr";
import { allocationCarrierRb, bwpForAllocation, type Bwp } from "./carrier";
import { layersPerCodeword, pdschDmrs } from "./dmrs";
import { sharedChannelDmrs } from "./pusch";
import { csiRsAvoidedBy, csiRsPattern, patternElements } from "./csirs";
import { lteCrsAvoidedBy } from "./lteCrs";
import { inCfr, knowsCsiRs, knowsReservedResources, mbsService, rntiType } from "./mbs";
import { isInForce, patternsKnownTo, reservedBlocks } from "./rateMatch";
import { initialBwp, isForRedCap, ssbsKnownTo, type RedCapConfig } from "./redcap";
import { dmrsSubcarriers, dmrsSymbolsFor } from "./reMap";
import { nominalRepetition, slotsPerBlock } from "./repetition";
import { isCommonSearchSpace } from "./searchSpace";
import { dciFormat, grantLinks, hasOwnBits, schedulerOf } from "./grants";
import { interlacedRbs, isInterlaced } from "./rbSets";
import { rbgs, rbRuns, vrbToPrb } from "./vrb";
import { channelDef, channelZ, type ChannelAllocation, type Slot, type WaveformConfig } from "./types";
import { ssbBlockedRbs, ssbSymbolsInSlot, type SsbConfig } from "./ssb";

// ---- PDCCH / CORESET sizing ----

/** 1 CCE = 6 REG; 1 REG = 1 RB × 1 symbol. Size derives from AL and duration. */
export function pdcchSize(aggregationLevel: number, coresetDuration: number): { numSymbols: number; numRb: number } {
  const regs = aggregationLevel * 6;
  const duration = Math.min(3, Math.max(1, coresetDuration));
  return { numSymbols: duration, numRb: Math.ceil(regs / duration) };
}

// ---- MCS tables (TS 38.214 Tables 5.1.3.1-1 / -2): [Qm, R×1024] ----

const MCS_64QAM: [number, number][] = [
  [2, 120], [2, 157], [2, 193], [2, 251], [2, 308], [2, 379], [2, 449], [2, 526],
  [2, 602], [2, 679], [4, 340], [4, 378], [4, 434], [4, 490], [4, 553], [4, 616],
  [4, 658], [6, 438], [6, 466], [6, 517], [6, 567], [6, 616], [6, 666], [6, 719],
  [6, 772], [6, 822], [6, 873], [6, 910], [6, 948],
];

const MCS_256QAM: [number, number][] = [
  [2, 120], [2, 193], [2, 308], [2, 449], [2, 602], [4, 378], [4, 434], [4, 490],
  [4, 553], [4, 616], [4, 658], [6, 466], [6, 517], [6, 567], [6, 616], [6, 666],
  [6, 719], [6, 772], [6, 822], [6, 873], [8, 682.5], [8, 711], [8, 754], [8, 797],
  [8, 841], [8, 885], [8, 916.5], [8, 948],
];

/** Table 5.1.3.1-3 — qam64LowSE, for low spectral-efficiency / coverage-limited use. */
const MCS_64QAM_LOW_SE: [number, number][] = [
  [2, 30], [2, 40], [2, 50], [2, 64], [2, 78], [2, 99], [2, 120], [2, 157],
  [2, 193], [2, 251], [2, 308], [2, 379], [2, 449], [2, 526], [2, 602], [4, 340],
  [4, 378], [4, 434], [4, 490], [4, 553], [4, 616], [4, 658], [6, 466], [6, 517],
  [6, 567], [6, 616], [6, 666], [6, 719], [6, 772],
];

/** Table 5.1.3.1-4 — qam1024 (PDSCH only, Release 17). */
const MCS_1024QAM: [number, number][] = [
  [2, 120], [2, 193], [2, 449], [4, 378], [4, 490], [4, 616], [6, 466], [6, 517],
  [6, 567], [6, 616], [6, 666], [6, 719], [6, 772], [6, 822], [6, 873], [8, 682.5],
  [8, 711], [8, 754], [8, 797], [8, 841], [8, 885], [8, 916.5], [8, 948],
  [10, 805.5], [10, 853], [10, 900.5], [10, 948],
];

/** Table 6.1.4.1-1 — PUSCH with transform precoding. Entries with Qm 0 depend on tp-pi2BPSK. */
const MCS_TP_64QAM: [number, number][] = [
  [0, 240], [0, 314], [2, 193], [2, 251], [2, 308], [2, 379], [2, 449], [2, 526],
  [2, 602], [2, 679], [4, 340], [4, 378], [4, 434], [4, 490], [4, 553], [4, 616],
  [4, 658], [6, 466], [6, 517], [6, 567], [6, 616], [6, 666], [6, 719], [6, 772],
  [6, 822], [6, 873], [6, 910], [6, 948],
];

/** Table 6.1.4.1-2 — PUSCH with transform precoding and qam64LowSE. */
const MCS_TP_LOW_SE: [number, number][] = [
  [0, 60], [0, 80], [0, 100], [0, 128], [0, 156], [0, 198], [2, 120], [2, 157],
  [2, 193], [2, 251], [2, 308], [2, 379], [2, 449], [2, 526], [2, 602], [2, 679],
  [4, 378], [4, 434], [4, 490], [4, 553], [4, 616], [4, 658], [4, 699], [4, 772],
  [6, 567], [6, 616], [6, 666], [6, 772],
];

/** MCS table identifiers as stored in allocation params. */
export const MCS_TABLES = ["64QAM", "256QAM", "low-SE", "1024QAM"] as const;
export type McsTable = (typeof MCS_TABLES)[number];

/** How a table is read for PUSCH with transform precoding. */
export interface McsOptions {
  transformPrecoding?: boolean;
  /** tp-pi2BPSK: the lowest rows are pi/2-BPSK at twice the rate rather than QPSK. */
  pi2Bpsk?: boolean;
}

/** The transform-precoding options of an allocation; empty for anything but PUSCH. */
export function mcsOptions(alloc: ChannelAllocation): McsOptions {
  if (alloc.type !== "PUSCH") return {};
  return { transformPrecoding: Boolean(alloc.params.transformPrecoding), pi2Bpsk: Boolean(alloc.params.pi2Bpsk) };
}

function mcsTableRows(table: string, options: McsOptions = {}): [number, number][] {
  if (options.transformPrecoding && table !== "256QAM") {
    const q = options.pi2Bpsk ? 1 : 2;
    const rows = table === "low-SE" ? MCS_TP_LOW_SE : MCS_TP_64QAM;
    return rows.map(([qm, r]) => (qm === 0 ? [q, r / q] : [qm, r]));
  }
  switch (table) {
    case "256QAM":
      return MCS_256QAM;
    case "low-SE":
      return MCS_64QAM_LOW_SE;
    case "1024QAM":
      return MCS_1024QAM;
    default:
      return MCS_64QAM;
  }
}

/** Highest valid MCS index for a table (indices above this are reserved). */
export function maxMcsIndex(table: string, options: McsOptions = {}): number {
  return mcsTableRows(table, options).length - 1;
}

export function modulationName(qm: number): string {
  return { 1: "pi/2-BPSK", 2: "QPSK", 4: "16QAM", 6: "64QAM", 8: "256QAM", 10: "1024QAM" }[qm] ?? `Qm=${qm}`;
}

export function mcsInfo(mcs: number, table: string, options: McsOptions = {}): { qm: number; codeRate: number } {
  const t = mcsTableRows(table, options);
  const row = t[Math.min(Math.max(0, mcs), t.length - 1)];
  return { qm: row[0], codeRate: row[1] / 1024 };
}

// ---- Resource indicator values ----

/** Frequency-domain RIV for a type-1 allocation (TS 38.214 §5.1.2.2.2). */
export function computeRIV(nRB: number, startRb: number, numRb: number): number {
  const L = Math.max(1, numRb);
  if (L - 1 <= Math.floor(nRB / 2)) return nRB * (L - 1) + startRb;
  return nRB * (nRB - L + 1) + (nRB - 1 - startRb);
}

/** Time-domain SLIV (start & length indicator, TS 38.214 §5.1.2.1). */
export function computeSLIV(startSymbol: number, numSymbols: number): number {
  const S = startSymbol;
  const L = Math.max(1, numSymbols);
  if (L - 1 <= 7) return 14 * (L - 1) + S;
  return 14 * (14 - L + 1) + (14 - 1 - S);
}

/** Mapping type, S, L and K0, by dmrs-TypeA-Position. */
type TdraRow = Record<number, [string, number, number, number?]>;
const both = (mapping: string, S: number, L: number, K0 = 0): TdraRow => ({ 2: [mapping, S, L, K0], 3: [mapping, S, L, K0] });

/**
 * Default PDSCH time-domain allocations, TS 38.214 Tables 5.1.2.1.1-2 to -5.
 * Each row is [mapping type, S, L] keyed by dmrs-TypeA-Position. These are what
 * a UE indexes with the DCI's 4-bit field when no pdsch-TimeDomainAllocationList
 * is configured. Rows with K0 = 1 put the PDSCH in the following slot.
 *
 * "A" is the normal case. System information and paging use "B" or "C" instead when
 * CORESET#0 is multiplexed with the SSB by pattern 2 or 3 (Table 5.1.2.1.1-1).
 */
const DEFAULT_TDRA: Record<string, (TdraRow | null)[]> = {
  A: [
    { 2: ["A", 2, 12], 3: ["A", 3, 11] },
    { 2: ["A", 2, 10], 3: ["A", 3, 9] },
    { 2: ["A", 2, 9], 3: ["A", 3, 8] },
    { 2: ["A", 2, 7], 3: ["A", 3, 6] },
    { 2: ["A", 2, 5], 3: ["A", 3, 4] },
    { 2: ["B", 9, 4], 3: ["B", 10, 4] },
    { 2: ["B", 4, 4], 3: ["B", 6, 4] },
    both("B", 5, 7),
    both("B", 5, 2),
    both("B", 9, 2),
    both("B", 12, 2),
    both("A", 1, 13),
    both("A", 1, 6),
    both("A", 2, 4),
    both("B", 4, 7),
    both("B", 8, 4),
  ],
  "A-extended": [
    { 2: ["A", 2, 6], 3: ["A", 3, 5] },
    { 2: ["A", 2, 10], 3: ["A", 3, 9] },
    { 2: ["A", 2, 9], 3: ["A", 3, 8] },
    { 2: ["A", 2, 7], 3: ["A", 3, 6] },
    { 2: ["A", 2, 5], 3: ["A", 3, 4] },
    { 2: ["B", 6, 4], 3: ["B", 8, 2] },
    { 2: ["B", 4, 4], 3: ["B", 6, 4] },
    both("B", 5, 6),
    both("B", 5, 2),
    both("B", 9, 2),
    both("B", 10, 2),
    both("A", 1, 11),
    both("A", 1, 6),
    both("A", 2, 4),
    both("B", 4, 6),
    both("B", 8, 4),
  ],
  B: [
    both("B", 2, 2),
    both("B", 4, 2),
    both("B", 6, 2),
    both("B", 8, 2),
    both("B", 10, 2),
    both("B", 2, 2, 1),
    both("B", 4, 2, 1),
    both("B", 2, 4),
    both("B", 4, 4),
    both("B", 6, 4),
    both("B", 8, 4),
    both("B", 10, 4),
    both("B", 2, 7),
    { 2: ["A", 2, 12], 3: ["A", 3, 11] },
    both("B", 2, 4, 1),
    null,
  ],
  C: [
    both("B", 2, 2),
    both("B", 4, 2),
    both("B", 6, 2),
    both("B", 8, 2),
    both("B", 10, 2),
    both("B", 11, 2),
    null,
    both("B", 2, 4),
    both("B", 4, 4),
    both("B", 6, 4),
    both("B", 8, 4),
    both("B", 10, 4),
    both("B", 2, 7),
    { 2: ["A", 2, 12], 3: ["A", 3, 11] },
    both("A", 0, 6),
    both("A", 2, 6),
  ],
};

/** Rows, from 1, that a UE does not expect for SIB1: the notes under Tables 5.1.2.1.1-4 and -5. */
const NOT_FOR_SIB1: Record<string, number[]> = { B: [12, 13, 14], C: [1, 13, 14, 15, 16] };

/** The table for SI-RNTI and P-RNTI, by the multiplexing pattern of the SSB and CORESET#0 (TS 38.214 Table 5.1.2.1.1-1). */
export function siTimeDomainTable(config: Pick<WaveformConfig, "cyclicPrefix">, muxPattern = 1): string {
  if (muxPattern !== 1) return muxPattern === 2 ? "B" : "C";
  return config.cyclicPrefix === "extended" ? "A-extended" : "A";
}

/** Every [mapping type, S, L] a default table offers for a dmrs-TypeA-Position, in the slot `k0` after the PDCCH's. */
export function defaultTimeDomainRows(
  table: string,
  typeAPosition: 2 | 3,
  { k0 = 0, sib1 = false }: { k0?: number; sib1?: boolean } = {},
): [string, number, number][] {
  return DEFAULT_TDRA[table].flatMap((row, i): [string, number, number][] => {
    if (!row || (sib1 && NOT_FOR_SIB1[table]?.includes(i + 1))) return [];
    const [mapping, S, L, K0 = 0] = row[typeAPosition];
    return K0 === k0 ? [[mapping, S, L]] : [];
  });
}

/**
 * The default-table row whose (mapping type, S, L, K0) matches this PDSCH placement,
 * or -1 if none does. The DCI's time-domain field carries this row index (TS
 * 38.214 §5.1.2.1), so a placement absent from the table cannot be signalled to
 * a UE through the fallback allocation and the DCI cannot faithfully describe it.
 */
export function defaultTimeDomainRow(
  mappingType: string,
  startSymbol: number,
  numSymbols: number,
  typeAPosition: number,
  table = "A",
  k0 = 0,
): number {
  const pos = typeAPosition === 3 ? 3 : 2;
  return DEFAULT_TDRA[table].findIndex((row) => {
    const entry = row?.[pos];
    return entry && entry[0] === mappingType && entry[1] === startSymbol && entry[2] === numSymbols && (entry[3] ?? 0) === k0;
  });
}

/** Default PUSCH time allocation A, TS 38.214 Tables 6.1.2.1.1-2 and -3: [mapping type, K2 − j, S, L]. */
const DEFAULT_PUSCH_TDRA: Record<string, [string, number, number, number][]> = {
  normal: [
    ["A", 0, 0, 14], ["A", 0, 0, 12], ["A", 0, 0, 10], ["B", 0, 2, 10], ["B", 0, 4, 10], ["B", 0, 4, 8], ["B", 0, 4, 6],
    ["A", 1, 0, 14], ["A", 1, 0, 12], ["A", 1, 0, 10], ["A", 2, 0, 14], ["A", 2, 0, 12], ["A", 2, 0, 10], ["B", 0, 8, 6],
    ["A", 3, 0, 14], ["A", 3, 0, 10],
  ],
  extended: [
    ["A", 0, 0, 8], ["A", 0, 0, 12], ["A", 0, 0, 10], ["B", 0, 2, 10], ["B", 0, 4, 4], ["B", 0, 4, 8], ["B", 0, 4, 6],
    ["A", 1, 0, 8], ["A", 1, 0, 12], ["A", 1, 0, 10], ["A", 2, 0, 6], ["A", 2, 0, 12], ["A", 2, 0, 10], ["B", 0, 8, 4],
    ["A", 3, 0, 8], ["A", 3, 0, 10],
  ],
};

/** j of TS 38.214 Table 6.1.2.1.1-4: the fewest slots from a PDCCH to its PUSCH in the default table. */
export const defaultK2 = (mu: number): number => ({ 2: 2, 3: 3, 5: 11, 6: 21 })[mu] ?? 1;

/** The row of default table A, from 0, for a PUSCH `k2` slots after its PDCCH; -1 if there is none. */
export function defaultPuschRow(config: Pick<WaveformConfig, "cyclicPrefix" | "mu">, pusch: ChannelAllocation, k2: number): number {
  const wanted = [String(pusch.params.mappingType ?? "A"), k2 - defaultK2(config.mu), pusch.startSymbol, pusch.numSymbols].join();
  return DEFAULT_PUSCH_TDRA[config.cyclicPrefix].findIndex((row) => row.join() === wanted);
}

// ---- Transport block size (TS 38.214 §5.1.3.2) ----

/** Table 5.1.3.2-1 — valid TBS values for N_info ≤ 3824. */
const TBS_TABLE = [
  24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112, 120, 128, 136, 144, 152, 160, 168, 176, 184, 192,
  208, 224, 240, 256, 272, 288, 304, 320, 336, 352, 368, 384, 408, 432, 456, 480, 504, 528, 552, 576,
  608, 640, 672, 704, 736, 768, 808, 848, 888, 928, 984, 1032, 1064, 1128, 1160, 1192, 1224, 1256,
  1288, 1320, 1352, 1416, 1480, 1544, 1608, 1672, 1736, 1800, 1864, 1928, 2024, 2088, 2152, 2216,
  2280, 2408, 2472, 2536, 2600, 2664, 2728, 2792, 2856, 2976, 3104, 3240, 3368, 3496, 3624, 3752, 3824,
];

/** Quantize an information-bit count to a valid TBS (TS 38.214 §5.1.3.2). */
export function tbsFromNInfo(nInfo: number, codeRate: number): number {
  if (nInfo < 1) return 0;
  if (nInfo <= 3824) {
    const n = Math.max(3, Math.floor(Math.log2(nInfo)) - 6);
    const nq = Math.max(24, 2 ** n * Math.floor(nInfo / 2 ** n));
    return TBS_TABLE.find((v) => v >= nq) ?? TBS_TABLE[TBS_TABLE.length - 1];
  }
  const n = Math.floor(Math.log2(nInfo - 24)) - 5;
  const nq = Math.max(3840, 2 ** n * Math.round((nInfo - 24) / 2 ** n));
  if (codeRate <= 0.25) {
    const C = Math.ceil((nq + 24) / 3816);
    return 8 * C * Math.ceil((nq + 24) / (8 * C)) - 24;
  }
  if (nq > 8424) {
    const C = Math.ceil((nq + 24) / 8424);
    return 8 * C * Math.ceil((nq + 24) / (8 * C)) - 24;
  }
  return 8 * Math.ceil((nq + 24) / 8) - 24;
}

/**
 * REs one DMRS symbol gives up in a PRB (the CDM-group occupancy).
 *
 * 6 RE per CDM group for config type 1 and 4 RE for type 2 (TS 38.211 §7.4.1.1),
 * the CDM-group count capped at the type maximum and the result at the 12 RE in a
 * PRB.
 */
export function dmrsRePerSymbol(params: Record<string, number | string | boolean>): number {
  const type = Number(params.dmrsType ?? 1);
  const maxCdm = type === 2 ? 3 : 2;
  const cdm = Math.min(maxCdm, Number(params.dmrsCdmGroups ?? 2));
  return Math.min(12, (type === 2 ? 4 : 6) * cdm);
}

/**
 * DMRS REs per PRB across the scheduled duration (TS 38.214 §5.1.3.2, N_DMRS).
 *
 * The number of DMRS symbols is the count the mapping tables actually place for
 * this allocation (via `dmrsSymbolsFor`) — not a nominal
 * `(1 + dmrsAddPos) * length`. A short allocation cannot carry every additional
 * position, and counting positions it does not hold would over-count the DMRS
 * overhead and undersize the transport block.
 */
export function dmrsRePerPrb(alloc: ChannelAllocation, nSym = 14): number {
  const { type, cdmGroups } = sharedChannelDmrs(alloc);
  return dmrsRePerSymbol({ dmrsType: type, dmrsCdmGroups: cdmGroups }) * dmrsSymbolsFor(alloc, nSym).length;
}

// ---- Which resource blocks ----

/** Bits of a hex bitmap, most significant first. */
function hexToBits(hex: string): number[] {
  const clean = hex.replace(/\s+/g, "");
  if (!/^[0-9a-fA-F]*$/.test(clean)) return [];
  return [...clean].flatMap((c) => [3, 2, 1, 0].map((i) => (parseInt(c, 16) >> i) & 1));
}

/** The other way round, filled up with zeros to whole digits. */
export function bitsToHex(bits: number[]): string {
  const digits = Array.from({ length: Math.ceil(bits.length / 4) }, (_, i) => [0, 1, 2, 3].reduce((n, k) => 2 * n + (bits[4 * i + k] ?? 0), 0));
  return digits.map((digit) => digit.toString(16)).join("");
}

/**
 * The RBG bitmap of a type 0 allocation, MSB = RBG 0 (TS 38.214 §5.1.2.2.1).
 *
 * An explicit bitmap wins. Otherwise it is read off the drawn rectangle: every
 * group lying wholly inside it. Only whole groups can be allocated, so the
 * validator reports a rectangle that cuts one.
 */
export function rbgBitmap(alloc: ChannelAllocation, bwpStartCrb: number, bwpSize: number): number[] {
  const groups = rbgs(bwpStartCrb, bwpSize, Number(alloc.params.rbgConfig ?? 1));
  const bits = hexToBits(String(alloc.params.rbgBitmap ?? ""));
  if (bits.some(Boolean)) return groups.map((_, i) => bits[i] ?? 0);
  return groups.map(([start, len]) => (start >= alloc.startRb && start + len <= alloc.startRb + alloc.numRb ? 1 : 0));
}

/**
 * The bitmap of a type 0 allocation after its outline was dragged to `to`. A move takes all its groups along. A pulled edge drops
 * the groups it has passed or adds those up to it, and what is left out in between stays so: that can be the place of an SSB.
 */
export function draggedRbgs(alloc: ChannelAllocation, to: { startRb: number; numRb: number }, bwpStartCrb: number, bwpSize: number): number[] {
  const groups = rbgs(bwpStartCrb, bwpSize, Number(alloc.params.rbgConfig ?? 1));
  const bits = rbgBitmap(alloc, bwpStartCrb, bwpSize);
  const [first, last] = [bits.indexOf(1), bits.lastIndexOf(1)];
  if (first < 0) return bits;
  if (to.numRb === alloc.numRb) {
    const off = ([start]: [number, number]) => Math.abs(start - to.startRb);
    const nearest = groups.reduce((best, group, i) => (off(group) < off(groups[best]) ? i : best), 0);
    const by = Math.min(nearest, groups.length - 1 - (last - first)) - first;
    return bits.map((_, i) => bits[i - by] ?? 0);
  }
  return groups.map(([start, len], i) => {
    const within = start < to.startRb + to.numRb && start + len > to.startRb;
    return within ? (i < first || i > last ? 1 : bits[i]) : 0;
  });
}

/**
 * True for resource allocation type 0, where the DCI carries an RBG bitmap. A
 * PUSCH that hops or has transform precoding is always type 1 (TS 38.214 §6.1.2.2, §6.3.1).
 */
export function isType0(alloc: ChannelAllocation): boolean {
  if (alloc.type === "PUSCH" && (alloc.params.transformPrecoding || alloc.params.freqHopping)) return false;
  return Number(alloc.params.resourceAllocation ?? 1) === 0;
}

/** Resource blocks allocated, relative to the BWP, before any VRB-to-PRB interleaving. */
export function allocatedVrbs(alloc: ChannelAllocation, bwpStartCrb: number, bwpSize: number): number[] {
  if (!isType0(alloc)) return Array.from({ length: alloc.numRb }, (_, i) => alloc.startRb + i);
  const bits = rbgBitmap(alloc, bwpStartCrb, bwpSize);
  return rbgs(bwpStartCrb, bwpSize, Number(alloc.params.rbgConfig ?? 1)).flatMap(([start, len], i) =>
    bits[i] ? Array.from({ length: len }, (_, k) => start + k) : [],
  );
}

/** Which of TS 38.211 §7.3.1.6's five cases maps a PDSCH's VRBs to PRBs. */
export type PdschTransType =
  | "nonInterleavedOther"
  | "nonInterleavedCommon"
  | "interleavedCoreset0"
  | "interleavedCommon"
  | "interleavedOther";

export interface PdschMapping {
  transType: PdschTransType;
  bundleSize: number;
  /** N_start^CORESET: first RB of the scheduling CORESET, relative to the BWP. Zero unless common. */
  coresetStart: number;
  /** N_BWP,init^size: CORESET#0's size if the cell has one, else the initial DL BWP's. */
  initialSize: number;
}

/** What the scheduling context contributes to a PDSCH's frequency mapping. */
export interface GrantContext {
  /** RBs of CORESET#0, when the cell has one, and the carrier's RB it starts at. */
  coreset0Size?: number;
  coreset0Start?: number;
  /** offsetToCarrier: turns carrier RBs into common RBs, which the bundle grid is anchored to. */
  offsetToCarrier?: number;
  /** How CORESET#0 is multiplexed with the SSB, which decides the time allocation table of SI and paging. */
  muxPattern?: number;
  /** Which devices are RedCap ones: those can have an initial bandwidth part of their own. */
  redCap?: RedCapConfig;
  /** The waveform's slots: a PDCCH can be in an earlier one, and a device has one configuration for all its grants. */
  slots?: Slot[];
}

/** True when a DCI format 1_0 in a common search space makes the grant. */
export function isCommonGrant(pdcch: ChannelAllocation | undefined): boolean {
  return (
    !!pdcch &&
    String(pdcch.params.dciFormat ?? "1_1") === "1_0" &&
    isCommonSearchSpace(String(pdcch.params.searchSpaceType ?? "ue-Specific"))
  );
}

/** Resolve the VRB-to-PRB mapping of a PDSCH from the PDCCH that schedules it. Of MBS, it is within the CFR. */
export function pdschMapping(
  pdsch: ChannelAllocation,
  pdcch: ChannelAllocation | undefined,
  bwps: Bwp[],
  context: GrantContext = {},
): PdschMapping {
  const interleaved = String(pdsch.params.vrbToPrbMapping ?? "nonInterleaved") === "interleaved" && !isType0(pdsch);
  const { bwp } = inCfr(bwps, pdsch, context);
  if (!isCommonGrant(pdcch)) {
    const four = Number(pdsch.params.vrbToPrbInterleaverSize ?? 2) === 4 && mbsService(pdsch.params) !== "broadcast";
    return {
      transType: interleaved ? "interleavedOther" : "nonInterleavedOther",
      bundleSize: four ? 4 : 2,
      coresetStart: 0,
      initialSize: bwp?.numRb ?? 0,
    };
  }
  const initial = initialBwp(bwps, "DL", isForRedCap(context.redCap, bwps, pdsch));
  const coreset = coresetRbs(pdcch!, bwps, context.offsetToCarrier ?? 0);
  const type0 = isCoreset0(pdcch!) && String(pdcch!.params.searchSpaceType) === "common-Type0" && Number(pdsch.params.rnti) === 0xffff;
  return {
    transType: !interleaved ? "nonInterleavedCommon" : type0 ? "interleavedCoreset0" : "interleavedCommon",
    bundleSize: 2,
    coresetStart: (coreset[0] ?? 0) - (bwp?.startRb ?? 0),
    initialSize: context.coreset0Size ?? initial?.numRb ?? bwp?.numRb ?? 0,
  };
}

/** Physical RBs of a PDSCH, PUSCH or PUCCH relative to the carrier, after interleaving. */
export function allocatedPrbs(
  authored: ChannelAllocation,
  pdcch: ChannelAllocation | undefined,
  bwps: Bwp[],
  context: GrantContext = {},
): number[] {
  const { bwp, pdsch: alloc } =
    authored.type === "PDSCH"
      ? inCfr(bwps, authored, context)
      : { bwp: bwpForAllocation(bwps, authored.bwpId, channelDef(authored.type).link), pdsch: authored };
  const base = bwp?.startRb ?? 0;
  const crb = (context.offsetToCarrier ?? 0) + base;
  if (isInterlaced(alloc)) return interlacedRbs(alloc, crb, bwp?.mu ?? 1).map((rb) => base + rb);
  const vrbs = allocatedVrbs(alloc, crb, bwp?.numRb ?? alloc.startRb + alloc.numRb);
  if (alloc.type !== "PDSCH") return vrbs.map((v) => base + v);
  const m = pdschMapping(alloc, pdcch, bwps, context);
  if (!m.transType.startsWith("interleaved")) return vrbs.map((v) => base + v);
  const other = m.transType === "interleavedOther";
  const start = other ? 0 : m.coresetStart;
  const map = vrbToPrb({
    startRb: base + start,
    size: other ? (bwp?.numRb ?? 0) : m.initialSize,
    bundleSize: m.bundleSize,
    bundleOffset: m.transType === "interleavedCoreset0" ? 0 : (crb + start) % m.bundleSize,
    interleaved: true,
  });
  return vrbs.map((v) => base + start + (map[v - start] ?? v - start)).sort((a, b) => a - b);
}

// ---- CORESET ----

/** RBs the BWP starts short of the CORESET's 6-RB grid (TS 38.213 §10.1). */
export function coresetGridOffset(bwpStartCrb: number): number {
  return (6 - (bwpStartCrb % 6)) % 6;
}

/**
 * frequencyDomainResources as bits, MSB = the lowest group of 6 RBs. An explicit
 * bitmap wins; without one the CORESET is the rectangle drawn on the grid.
 */
export function coresetGroups(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier = 0): number[] {
  const bwp = bwpForAllocation(bwps, pdcch.bwpId, "DL");
  const size = bwp?.numRb ?? pdcch.startRb + pdcch.numRb;
  const first = coresetGridOffset(offsetToCarrier + (bwp?.startRb ?? 0));
  const n = Math.min(45, Math.max(0, Math.floor((size - first) / 6)));
  const bits = hexToBits(String(pdcch.params.freqDomainResources ?? ""));
  if (bits.some(Boolean)) return Array.from({ length: n }, (_, i) => bits[i] ?? 0);
  return Array.from({ length: n }, (_, i) => {
    const rb = first + 6 * i;
    return rb >= pdcch.startRb && rb + 6 <= pdcch.startRb + pdcch.numRb ? 1 : 0;
  });
}

/** Is this CORESET#0, configured by the MIB rather than by a ControlResourceSet? */
export function isCoreset0(pdcch: ChannelAllocation): boolean {
  return Boolean(pdcch.params.coreset0);
}

/** Resource blocks of a CORESET, relative to the carrier. */
export function coresetRbs(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier = 0): number[] {
  const bwp = bwpForAllocation(bwps, pdcch.bwpId, "DL");
  const base = bwp?.startRb ?? 0;
  if (isCoreset0(pdcch)) return Array.from({ length: pdcch.numRb }, (_, i) => base + pdcch.startRb + i);
  const first = coresetGridOffset(offsetToCarrier + base);
  return coresetGroups(pdcch, bwps, offsetToCarrier).flatMap((bit, i) =>
    bit ? Array.from({ length: 6 }, (_, k) => base + first + 6 * i + k) : [],
  );
}

/** A resource element group: one resource block, relative to the carrier, in one symbol. */
export interface Reg {
  symbol: number;
  rb: number;
}

/**
 * The REGs a CORESET puts CCEs `first` … `first + count − 1` on (TS 38.211
 * §7.3.2.2), numbered by symbol within a block and then by block.
 */
export function cceRegs(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number, first: number, count: number): Reg[] {
  const p = pdcch.params;
  const rbs = coresetRbs(pdcch, bwps, offsetToCarrier);
  const interleaved = String(p.cceRegMappingType ?? "interleaved") === "interleaved";
  const L = interleaved ? Number(p.regBundleSize ?? 6) : 6;
  const R = Number(p.interleaverSize ?? 2);
  const shift = Number(p.shiftIndex ?? 0);
  const nBundles = Math.floor((rbs.length * pdcch.numSymbols) / L);
  const C = Math.floor(nBundles / R);
  const f = (x: number) => (interleaved ? ((x % R) * C + Math.floor(x / R) + shift) % nBundles : x);
  const out: Reg[] = [];
  for (let x = (first * 6) / L; x < ((first + count) * 6) / L; x++) {
    for (let reg = f(x) * L; reg < (f(x) + 1) * L; reg++) {
      const rb = rbs[Math.floor(reg / pdcch.numSymbols)];
      if (rb !== undefined) out.push({ symbol: pdcch.startSymbol + (reg % pdcch.numSymbols), rb });
    }
  }
  return out;
}

/** Consecutive runs of a CORESET's resource blocks. */
export function coresetRuns(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number): number[][] {
  const runs: number[][] = [];
  for (const rb of coresetRbs(pdcch, bwps, offsetToCarrier)) {
    const last = runs.at(-1);
    if (last && last[last.length - 1] === rb - 1) last.push(rb);
    else runs.push([rb]);
  }
  return runs;
}

/** Whether PDCCH DMRS fills every REG around the PDCCH and not only its own (TS 38.211 §7.4.1.3.2). */
export function hasWideDmrs(pdcch: ChannelAllocation): boolean {
  return pdcch.params.precoderGranularity === "allContiguousRBs";
}

/**
 * Whether two PDCCHs of a slot send the same DMRS where both have it: that of all contiguous blocks of the
 * CORESET they are both in. A device takes it to be precoded alike there (TS 38.211 §7.3.2.2), so it needs one power.
 */
export function shareWideDmrs(a: ChannelAllocation, b: ChannelAllocation): boolean {
  const power = (pdcch: ChannelAllocation) => Number(pdcch.params.powerControlOffsetSsDb ?? 0);
  return hasWideDmrs(a) && a.coresetId !== undefined && a.coresetId === b.coresetId && a.startSymbol === b.startSymbol && power(a) === power(b);
}

/** The REGs of the CCEs that `dcis` DCIs are on, one after the other. `from` skips some. */
export function dciRegs(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number, dcis: number, from = 0): Reg[] {
  const level = Number(pdcch.params.aggregationLevel ?? 4);
  return cceRegs(pdcch, bwps, offsetToCarrier, Number(pdcch.params.cceStart ?? 0) + level * from, level * dcis);
}

/** Every REG on which these DCIs put anything, DMRS included. */
export function pdcchRegs(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number, dcis: number, from = 0): Reg[] {
  const own = dciRegs(pdcch, bwps, offsetToCarrier, dcis, from);
  if (!hasWideDmrs(pdcch)) return own;
  const used = new Set(own.map((r) => r.rb));
  const wide = coresetRuns(pdcch, bwps, offsetToCarrier).filter((run) => run.some((rb) => used.has(rb))).flat();
  return wide.flatMap((rb) => Array.from({ length: pdcch.numSymbols }, (_, l) => ({ symbol: pdcch.startSymbol + l, rb })));
}

/** A PDCCH with the REGs it puts anything on, and those of its DCIs alone. Each is `symbol · 1000 + rb`. */
export interface PdcchPlace {
  a: ChannelAllocation;
  regs: Set<number>;
  own: Set<number>;
}

export function pdcchPlaceOf(a: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number, dcis: number): PdcchPlace {
  const keys = (regs: Reg[]) => new Set(regs.map((r) => r.symbol * 1000 + r.rb));
  return { a, regs: keys(pdcchRegs(a, bwps, offsetToCarrier, dcis)), own: keys(dciRegs(a, bwps, offsetToCarrier, dcis)) };
}

/** Whether two PDCCHs, or their DMRS, are on the same REGs. CORESETs may overlap, these may not. */
export function pdcchsCollide(x: PdcchPlace, y: PdcchPlace): boolean {
  const [one, other] = shareWideDmrs(x.a, y.a) ? [x.own, y.own] : [x.regs, y.regs];
  return [...one].some((reg) => other.has(reg));
}

/** The RBs, relative to the carrier, where the DCIs of a PDCCH are. A REG bundle fills all symbols of its RBs. */
export function pdcchRbs(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number, dcis: number, from = 0): number[] {
  return [...new Set(pdcchRegs(pdcch, bwps, offsetToCarrier, dcis, from).map((reg) => reg.rb))].sort((a, b) => a - b);
}

/** Whether the devices have a RateMatchPattern for this CORESET, so that every PDSCH is mapped around all of it. */
export const reservesCoreset = (pdcch: ChannelAllocation): boolean => isCoreset0(pdcch) || pdcch.params.rateMatchCoreset !== false;

/**
 * Whether one PDSCH is. What “Reserved blocks” says about the CORESET goes before what the CORESET says itself, and can
 * leave it to the DCI.
 */
export function avoidsCoreset(config: WaveformConfig, bwps: Bwp[], pdcch: ChannelAllocation, pdsch: ChannelAllocation, format: string | undefined): boolean {
  const own = pdcch.coresetId === undefined ? [] : patternsKnownTo(config, bwps, pdsch).filter((p) => p.coresetId === pdcch.coresetId);
  return own.length ? own.some((p) => isInForce(p, pdsch, format)) : reservesCoreset(pdcch);
}

/** The format of the DCI that schedules a PDSCH, if there is one. */
export function formatOf(slots: Slot[] | undefined, slot: Slot, pdsch: ChannelAllocation): string | undefined {
  const pdcch = schedulerOf(slots, slot, pdsch);
  return pdcch && dciFormat(pdcch);
}

/**
 * The RBs that a PDSCH leaves to a PDCCH of its slot, relative to the carrier. Without a pattern for the
 * CORESET those are only the ones of the PDCCH that schedules it, with its DM-RS (TS 38.214 §5.1.4.1).
 */
export function rbsLeftToPdcch(config: WaveformConfig, slots: Slot[] | undefined, slot: Slot, pdcch: ChannelAllocation, pdsch: ChannelAllocation, bwps: Bwp[]): number[] {
  const { offsetToCarrier } = config;
  if (avoidsCoreset(config, bwps, pdcch, pdsch, formatOf(slots, slot, pdsch))) return coresetRbs(pdcch, bwps, offsetToCarrier);
  const granted = slots ? grantLinks(slots).by(slot, pdcch).map((g) => g.data) : slot.allocations.filter((a) => a.scheduledBy === pdcch.id);
  const index = hasOwnBits(pdcch) ? -1 : granted.findIndex((data) => data.id === pdsch.id);
  return index < 0 ? [] : pdcchRbs(pdcch, bwps, offsetToCarrier, 1, index);
}

// ---- Transport block size of an allocation ----

export interface TbsResult {
  tbs: number;
  qm: number;
  codeRate: number;
  dmrsPerPrb: number;
  nreNominal: number;
  nInfo: number;
}

export { rntiType };

/** MCS index, RV, NDI and payload of one codeword. */
export function codewordParams(alloc: ChannelAllocation, codeword: number) {
  const p = alloc.params;
  if (codeword === 0) {
    return { mcs: Number(p.mcs ?? 0), rv: Number(p.rv ?? 0), ndi: p.ndi !== false, data: String(p.data ?? "") };
  }
  return {
    mcs: Number(p.mcsCw1 ?? p.mcs ?? 0),
    rv: Number(p.rvCw1 ?? 0),
    ndi: p.ndiCw1 !== false,
    data: String(p.dataCw1 ?? ""),
  };
}

/**
 * Full nominal TBS for one codeword of an allocation (does NOT subtract CORESET
 * REs — per spec). `nPrb` is the number of allocated PRBs, which for a type 0
 * allocation is not the width of its rectangle.
 */
export function computeTbs(alloc: ChannelAllocation, codeword = 0, nPrb = alloc.numRb, nSym = 14): TbsResult {
  const p = alloc.params;
  const { qm, codeRate } = mcsInfo(
    codewordParams(alloc, codeword).mcs,
    String(p.mcsTable ?? "64QAM"),
    mcsOptions(alloc),
  );
  const layers = layersPerCodeword(Number(p.numLayers ?? 1))[codeword] ?? 0;
  const nOh = alloc.type === "PDSCH" && ["SI-RNTI", "P-RNTI", "RA-RNTI", "MsgB-RNTI"].includes(rntiType(p)) ? 0 : Number(p.xOverhead ?? 0);
  // A PUSCH can be cut short or be one of several slots (§6.1.4.2).
  const uplink = alloc.type === "PUSCH";
  const whole = uplink ? nominalRepetition(alloc) : alloc;
  const dmrsPerPrb = dmrsRePerPrb(whole, nSym);
  const nrePrime = 12 * whole.numSymbols - dmrsPerPrb - nOh;
  const nreNominal = (uplink ? slotsPerBlock(p) : 1) * Math.min(156, Math.max(0, nrePrime)) * nPrb;
  // TB scaling exists only for paging and random access (Table 5.1.3.2-2).
  const scaled = alloc.type === "PDSCH" && ["P-RNTI", "RA-RNTI", "MsgB-RNTI"].includes(rntiType(p));
  const nInfo = nreNominal * codeRate * qm * layers * (scaled ? Number(p.tbsScaling ?? 1) : 1);
  const tbs = tbsFromNInfo(nInfo, codeRate);
  return { tbs, qm, codeRate, dmrsPerPrb, nreNominal, nInfo };
}

/** n_PRB,LBRM (TS 38.212 Table 5.4.2.1-1). */
export function lbrmPrbs(maxBwpSize: number): number {
  return [32, 66, 107, 135, 162, 217].find((n) => maxBwpSize <= n) ?? 273;
}

/**
 * TBS_LBRM (TS 38.212 §5.4.2.1): the largest transport block the serving cell's
 * configuration allows, which sizes the soft buffer rate matching assumes. The
 * transmitter and the UE must agree on it or every bit past the buffer moves.
 */
export function tbsLbrm(maxBwpSize: number, maxLayers: number, mcsTable: string): number {
  const qm = mcsTable === "1024QAM" ? 10 : mcsTable === "256QAM" ? 8 : 6;
  const nInfo = 156 * lbrmPrbs(maxBwpSize) * (948 / 1024) * qm * maxLayers;
  return tbsFromNInfo(nInfo, 948 / 1024);
}

// ---- Rate-matched physical capacity ----

interface RectLike { startSymbol: number; numSymbols: number; startRb: number; numRb: number }

/** Resource-element overlap between two grid rectangles (12 RE per RB per symbol). */
function reOverlap(a: RectLike, b: RectLike): number {
  const sym = Math.max(0, Math.min(a.startSymbol + a.numSymbols, b.startSymbol + b.numSymbols) - Math.max(a.startSymbol, b.startSymbol));
  const rb = Math.max(0, Math.min(a.startRb + a.numRb, b.startRb + b.numRb) - Math.max(a.startRb, b.startRb));
  return sym * rb * 12;
}

export interface PdschCapacity {
  tbs: number;
  totalRe: number;
  dmrsRe: number;
  pdcchRe: number;
  ssbRe: number;
  otherRe: number;
  availableRe: number;
  codedBits: number;
  effectiveCodeRate: number;
}

/**
 * Physically available REs for a PDSCH after rate-matching around its DMRS,
 * the CORESET/PDCCH, SSB and other higher-priority resources — and the
 * resulting effective code rate. This is where PDCCH REs are subtracted.
 */
export function pdschCapacity(
  config: WaveformConfig,
  slot: Slot,
  ssb: SsbConfig | undefined,
  pdsch: ChannelAllocation,
  bwps: Bwp[] = [],
  grant: GrantContext = {},
): PdschCapacity {
  const context = { offsetToCarrier: config.offsetToCarrier, ...grant };
  const pdcch = schedulerOf(context.slots, slot, pdsch);
  const prbs = allocatedPrbs(pdsch, pdcch, bwps, context);
  const { tbs, qm } = computeTbs(pdsch, 0, prbs.length);
  const layers = layersPerCodeword(Number(pdsch.params.numLayers ?? 1))[0];
  const totalRe = 12 * pdsch.numSymbols * prbs.length;
  const dmrsRe = dmrsRePerPrb(pdsch) * prbs.length;

  // Everything is intersected on the carrier grid, over the blocks the PDSCH is
  // really sent on: an interleaved or type 0 allocation is not one rectangle.
  const rects = rbRuns(prbs).map(([startRb, numRb]) => ({
    startSymbol: pdsch.startSymbol,
    numSymbols: pdsch.numSymbols,
    startRb,
    numRb,
  }));
  const overlap = (r: RectLike) => rects.reduce((n, mine) => n + reOverlap(mine, r), 0);

  let pdcchRe = 0;
  let otherRe = 0;
  for (const a of slot.allocations) {
    if (a.id === pdsch.id) continue;
    if (channelDef(a.type).link !== "DL" || channelZ(a.type) <= channelZ("PDSCH")) continue; // only what is drawn on top
    const symbols = { startSymbol: a.startSymbol, numSymbols: a.numSymbols };
    if (a.type === "PDCCH" || a.type === "PDCCH-DMRS") {
      for (const [startRb, numRb] of rbRuns(rbsLeftToPdcch(config, context.slots, slot, a, pdsch, bwps))) {
        pdcchRe += overlap({ ...symbols, startRb, numRb });
      }
    } else if (a.type !== "CSI-RS" && a.type !== "PRS") {
      otherRe += overlap({ ...symbols, ...allocationCarrierRb(bwps, a, channelDef(a.type).link) });
    }
  }

  // Regions the PDSCH avoids as a whole, so that what lies in one is not counted twice.
  const avoided = slot.allocations
    .filter((a) => a.type === "PDCCH" || a.type === "PDCCH-DMRS")
    .map((a) => ({ symbols: [a.startSymbol, a.startSymbol + a.numSymbols], rbs: new Set(rbsLeftToPdcch(config, context.slots, slot, a, pdsch, bwps)) }));

  let ssbRe = 0;
  for (const known of ssbsKnownTo(config, bwps, ssb, pdsch)) {
    const span = ssbBlockedRbs(config, known);
    // A data symbol an SSB only partly covers is not usable by PDSCH at all. Two SSBs can share one.
    for (const symbol of ssbSymbolsInSlot(config, known, slot.index)) {
      ssbRe += overlap({ startSymbol: symbol, numSymbols: 1, ...span });
      avoided.push({ symbols: [symbol, symbol + 1], rbs: new Set(Array.from({ length: span.numRb }, (_, i) => span.startRb + i)) });
    }
  }

  const mine = new Set(prbs);
  const inside = (l: number) => l >= pdsch.startSymbol && l < pdsch.startSymbol + pdsch.numSymbols;
  const isAvoided = (rb: number, l: number) => avoided.some((r) => l >= r.symbols[0] && l < r.symbols[1] && r.rbs.has(rb));
  for (const { runs, symbols } of reservedBlocks(config, bwps, slot.index, pdsch, pdcch && dciFormat(pdcch))) {
    const rbs = new Set(runs.flatMap(([first, count]) => Array.from({ length: count }, (_, i) => first + i)).filter((rb) => mine.has(rb)));
    for (const l of symbols.filter(inside)) {
      otherRe += 12 * [...rbs].filter((rb) => !isAvoided(rb, l)).length;
      avoided.push({ symbols: [l, l + 1], rbs });
    }
  }

  const scattered = [
    ...slot.allocations.filter((a) => csiRsAvoidedBy(pdsch, knowsCsiRs(pdsch.params), a)).map((a) => csiRsPattern(config, bwps, a)),
    ...lteCrsAvoidedBy(config, pdsch, knowsReservedResources(pdsch.params), slot.index),
  ];
  if (scattered.length) {
    const nSym = symbolsPerSlot(config.cyclicPrefix);
    const { type, cdmGroups } = pdschDmrs(pdsch.params);
    const dmrsSymbols = new Set(dmrsSymbolsFor(pdsch, nSym));
    const dmrsK = new Set(Array.from({ length: cdmGroups }, (_, g) => dmrsSubcarriers(type, g)).flat());
    const free = (rb: number, l: number, k: number) =>
      inside(l) && !(dmrsSymbols.has(l) && dmrsK.has(k)) && !isAvoided(rb, l);
    const taken = new Set<number>();
    for (const [rb, l, k] of scattered.flatMap(patternElements)) {
      if (mine.has(rb) && free(rb, l, k)) taken.add((rb * 12 + k) * 14 + l);
    }
    otherRe += taken.size;
  }

  const availableRe = Math.max(0, totalRe - dmrsRe - pdcchRe - ssbRe - otherRe);
  const codedBits = availableRe * qm * layers;
  const effectiveCodeRate = codedBits > 0 ? (tbs + 24) / codedBits : Infinity;
  return { tbs, totalRe, dmrsRe, pdcchRe, ssbRe, otherRe, availableRe, codedBits, effectiveCodeRate };
}

// ---- Slot helpers ----

/** The default time-domain table a PDSCH's grant indexes (TS 38.214 Table 5.1.2.1.1-1). */
export function tdraTableFor(config: WaveformConfig, pdsch: ChannelAllocation, muxPattern = 1): string {
  const broadcast = ["SI-RNTI", "P-RNTI"].includes(rntiType(pdsch.params)) || mbsService(pdsch.params) === "broadcast";
  return siTimeDomainTable(config, broadcast ? muxPattern : 1);
}
