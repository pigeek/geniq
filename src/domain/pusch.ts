// What a PUSCH's parameters resolve to: DM-RS ports, precoder, PT-RS and UCI.
//
// Like `dmrs.ts`, mostly table lookups: the DCI signals rows, so a combination
// the tables do not hold cannot be scheduled. TS 38.212, 38.213 and 38.214 v17.5.0.

import { type AntennaPortRow, type DmrsConfig, pdschDmrs, portsFromHex } from "./dmrs";

type Params = Record<string, number | string | boolean>;
type Row = [cdmGroups: number, ports: number[], frontLoad?: 1 | 2];

const rows = (list: Row[]): AntennaPortRow[] =>
  list.map(([cdmGroups, ports, frontLoad = 1], value) => ({ value, cdmGroups, ports, frontLoad }));
const single = (cdmGroups: number, ports: number[], frontLoad: 1 | 2 = 1): Row[] =>
  ports.map((p) => [cdmGroups, [p], frontLoad]);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

// ---- Antenna ports (TS 38.212 §7.3.1.1.2) ----

/** Tables 7.3.1.1.2-8 to -11 and -12 to -15, by rank: type 1. The first rows of the latter are the former. */
const TYPE1_SINGLE: Row[][] = [
  [...single(1, [0, 1]), ...single(2, [0, 1, 2, 3])],
  [[1, [0, 1]], [2, [0, 1]], [2, [2, 3]], [2, [0, 2]]],
  [[2, [0, 1, 2]]],
  [[2, [0, 1, 2, 3]]],
];
const TYPE1_DOUBLE: Row[][] = [
  single(2, upTo(8), 2),
  [[2, [0, 1], 2], [2, [2, 3], 2], [2, [4, 5], 2], [2, [6, 7], 2], [2, [0, 4], 2], [2, [2, 6], 2]],
  [[2, [0, 1, 4], 2], [2, [2, 3, 6], 2]],
  [[2, [0, 1, 4, 5], 2], [2, [2, 3, 6, 7], 2], [2, [0, 2, 4, 6], 2]],
];

/** Tables 7.3.1.1.2-16 to -19 and -20 to -23, by rank: type 2. */
const TYPE2_SINGLE: Row[][] = [
  [...single(1, [0, 1]), ...single(2, [0, 1, 2, 3]), ...single(3, upTo(6))],
  [[1, [0, 1]], [2, [0, 1]], [2, [2, 3]], [3, [0, 1]], [3, [2, 3]], [3, [4, 5]], [2, [0, 2]]],
  [[2, [0, 1, 2]], [3, [0, 1, 2]], [3, [3, 4, 5]]],
  [[2, [0, 1, 2, 3]], [3, [0, 1, 2, 3]]],
];
const TYPE2_DOUBLE: Row[][] = [
  [...single(3, upTo(12), 2), ...single(1, [0, 1, 6, 7], 2)],
  [
    [3, [0, 1], 2], [3, [2, 3], 2], [3, [4, 5], 2], [3, [6, 7], 2], [3, [8, 9], 2], [3, [10, 11], 2],
    [1, [0, 1], 2], [1, [6, 7], 2], [2, [0, 1], 2], [2, [2, 3], 2], [2, [6, 7], 2], [2, [8, 9], 2],
  ],
  [[3, [0, 1, 6], 2], [3, [2, 3, 8], 2], [3, [4, 5, 10], 2]],
  [[3, [0, 1, 6, 7], 2], [3, [2, 3, 8, 9], 2], [3, [4, 5, 10, 11], 2]],
];

/** How many MCS rows, from 0, tp-pi2BPSK turns into π/2-BPSK (TS 38.214 Tables 6.1.4.1-1 and -2). */
const PI2_BPSK_ROWS: Record<string, number> = { "64QAM": 2, "low-SE": 6 };

/** Whether the data is π/2-BPSK, rather than only allowed to be. */
export function puschIsPi2Bpsk(params: Params): boolean {
  const rows = PI2_BPSK_ROWS[String(params.mcsTable ?? "64QAM")] ?? 0;
  return Boolean(params.transformPrecoding && params.pi2Bpsk) && Number(params.mcs ?? 16) < rows;
}

/**
 * Whether the Release 16 DM-RS sequences apply: dmrs-Uplink, or with transform precoding
 * dmrs-UplinkTransformPrecoding, which goes with π/2-BPSK only (TS 38.211 §6.4.1.1.1).
 */
export function puschLowPaprDmrs(params: Params): boolean {
  return Boolean(params.lowPaprDmrs) && (!params.transformPrecoding || puschIsPi2Bpsk(params));
}

/** Whether n_SCID and the scrambling identities seed the DM-RS, and not nPUSCH-Identity. */
export const puschDmrsIsScrambled = (params: Params): boolean => !params.transformPrecoding || puschLowPaprDmrs(params);

/** The table a DCI format 0_1 indexes for this PUSCH. Tables -6 to -7A with transform precoding, which has type 1 only. */
export function puschPortTable(params: Params): AntennaPortRow[] {
  const both = Number(params.dmrsMaxLength ?? 1) === 2;
  if (params.transformPrecoding && puschLowPaprDmrs(params)) {
    // Each even port once per n_SCID: the odd ones would lose the low PAPR.
    const list: [port: number, frontLoad: 1 | 2][] = [[0, 1], [2, 1], ...(both ? upTo(4).map((i): [number, 2] => [2 * i, 2]) : [])];
    return list.flatMap(([port, frontLoad], i) =>
      ([0, 1] as const).map((nScid) => ({ value: 2 * i + nScid, cdmGroups: 2, ports: [port], frontLoad, nScid })),
    );
  }
  if (params.transformPrecoding) return rows([...single(2, upTo(4)), ...(both ? single(2, upTo(8), 2) : [])]);
  const rank = Number(params.numLayers ?? 1) - 1;
  const [one, two] = Number(params.dmrsType ?? 1) === 2 ? [TYPE2_SINGLE, TYPE2_DOUBLE] : [TYPE1_SINGLE, TYPE1_DOUBLE];
  return rows([...(one[rank] ?? []), ...(both ? (two[rank] ?? []) : [])]);
}

/** Resolve a PUSCH's DM-RS, as `pdschDmrs` does for a PDSCH. */
export function puschDmrs(params: Params): DmrsConfig {
  const type = Number(params.dmrsType ?? 1) === 2 && !params.transformPrecoding ? 2 : 1;
  const maxLength = Number(params.dmrsMaxLength ?? 1) === 2 ? 2 : 1;
  const frontLoad = maxLength === 2 && Number(params.dmrsFrontLoad ?? 2) === 2 ? 2 : 1;
  const cdmGroups = params.transformPrecoding ? 2 : Number(params.dmrsCdmGroups ?? 2);
  const nScid = Number(params.nSCID ?? 0);
  const wanted = portsFromHex(String(params.dmrsPorts ?? ""));
  const row = puschPortTable(params).find(
    (r) =>
      r.frontLoad === frontLoad && r.cdmGroups === cdmGroups && (r.nScid ?? nScid) === nScid && (wanted.length === 0 || r.ports.join() === wanted.join()),
  );
  const ports = row?.ports ?? (wanted.length ? wanted : upTo(Number(params.numLayers ?? 1)));
  return { type, maxLength, frontLoad, cdmGroups, ports, row: row ?? null };
}

// ---- Precoding (TS 38.211 §6.3.1.5) ----

/** Antenna ports the PUSCH is sent on: one per layer unless a codebook spreads the layers over more. */
export function puschAntennaPorts(params: Params): number {
  return String(params.txScheme ?? "nonCodebook") === "codebook"
    ? Number(params.numAntennaPorts ?? 1)
    : Number(params.numLayers ?? 1);
}

/**
 * How many precoders Tables 6.3.1.5-1 to -7 hold for a number of ports and
 * layers, and how many of the first use one port per layer (non-coherent) or
 * two (partially coherent). The rest combine every port (fully coherent).
 */
const PRECODERS: Record<string, { count: number; nonCoherent: number; partial: number }> = {
  "1x1": { count: 1, nonCoherent: 1, partial: 0 },
  "2x1": { count: 6, nonCoherent: 2, partial: 0 },
  "2x2": { count: 3, nonCoherent: 1, partial: 0 },
  "4x1": { count: 28, nonCoherent: 4, partial: 8 },
  "4x2": { count: 22, nonCoherent: 6, partial: 8 },
  "4x3": { count: 7, nonCoherent: 1, partial: 2 },
  "4x4": { count: 5, nonCoherent: 1, partial: 2 },
};

/** Precoders to choose from; 0 when the layers do not fit the ports. */
export function tpmiCount(antennaPorts: number, layers: number): number {
  return PRECODERS[`${antennaPorts}x${layers}`]?.count ?? 0;
}

/**
 * What each value of the DCI's "Precoding information and number of layers"
 * means, [layers, TPMI]: TS 38.212 Tables 7.3.1.1.2-2 to -5 for a device that
 * can combine all its ports. The non-coherent precoders come first, then the
 * partially and the fully coherent ones, each by number of layers.
 */
export function precoderOrder(params: Params, maxRank: number): [layers: number, tpmi: number][] {
  const ports = puschAntennaPorts(params);
  if (String(params.txScheme ?? "nonCodebook") !== "codebook" || ports === 1) return [];
  const ranks = upTo(maxRank > 1 && !params.transformPrecoding ? ports : 1).map((n) => n + 1);
  const tables = ranks.map((rank) => ({ rank, ...PRECODERS[`${ports}x${rank}`] }));
  const range = (rank: number, from: number, to: number) => upTo(to - from).map((i): [number, number] => [rank, from + i]);
  return [
    ...tables.flatMap((t) => range(t.rank, 0, t.nonCoherent)),
    ...tables.flatMap((t) => range(t.rank, t.nonCoherent, t.nonCoherent + t.partial)),
    ...tables.flatMap((t) => range(t.rank, t.nonCoherent + t.partial, t.count)),
  ];
}

export type Coherence = "full" | "partial" | "non";

/** Whether the precoder combines all ports, pairs, or none; non-codebook transmission combines none. */
export function puschCoherence(params: Params): Coherence {
  if (String(params.txScheme ?? "nonCodebook") !== "codebook") return "non";
  const table = PRECODERS[`${puschAntennaPorts(params)}x${Number(params.numLayers ?? 1)}`];
  const tpmi = Number(params.tpmi ?? 0);
  if (!table || tpmi < table.nonCoherent) return "non";
  return tpmi < table.nonCoherent + table.partial ? "partial" : "full";
}

// ---- Transform precoding ----

/** M_RB = 2^a·3^b·5^c: the only bandwidths a transform-precoded PUSCH or a PUCCH format 3 has (TS 38.211 §6.3.1.4). */
export function isTransformPrecodingSize(numRb: number): boolean {
  let rest = numRb;
  for (const factor of [2, 3, 5]) while (rest > 1 && rest % factor === 0) rest /= factor;
  return rest === 1;
}

// ---- PT-RS (TS 38.214 §6.2.3) ----

/** [groups, samples per group], the rows of TS 38.214 Table 6.2.3.2-1. */
export const PTRS_GROUPS: Record<string, [number, number]> = {
  "2x2": [2, 2],
  "2x4": [2, 4],
  "4x2": [4, 2],
  "4x4": [4, 4],
  "8x4": [8, 4],
};

/** Table 6.2.3.1-3: PT-RS EPRE over PUSCH EPRE per layer, in dB. `state` is ptrs-Power. */
export function puschPtrsRatioDb(layers: number, coherence: Coherence, ptrsPorts: number, state: number): number {
  const full = [0, 3, 4.77, 6][layers - 1] ?? 0;
  if (state === 1 || coherence === "full") return full;
  if (layers === 1) return 0;
  return 3 * ptrsPorts - (coherence === "partial" && layers === 4 ? 0 : 3);
}

export interface PtrsPort {
  /** PT-RS port, 0 or 1. */
  port: number;
  /** The DM-RS port it goes with. */
  dmrsPort: number;
}

/**
 * Which DM-RS port each PT-RS port goes with (TS 38.212 Tables 7.3.1.1.2-25 and
 * -26). With two PT-RS ports the layers are divided between them by the antenna
 * ports that carry them: 1000 and 1002 share the first, 1001 and 1003 the
 * second. Without a codebook, layers take ports in turn, so the even ones share
 * the first. `ptrsAssociation` is the DCI field.
 */
export function puschPtrsPorts(params: Params, dmrsPorts: number[]): PtrsPort[] {
  const association = Number(params.ptrsAssociation ?? 0);
  if (Number(params.ptrsPorts ?? 1) !== 2) {
    return [{ port: 0, dmrsPort: dmrsPorts[Math.min(association, dmrsPorts.length - 1)] }];
  }
  const share = [0, 1].map((side) => dmrsPorts.filter((_, layer) => ptrsSideOfLayer(params, layer) === side));
  return share.flatMap((ports, side) =>
    ports.length ? [{ port: side, dmrsPort: ports[Math.min((association >> (1 - side)) & 1, ports.length - 1)] }] : [],
  );
}

/** Layers each antenna port pair carries, for the precoders two PT-RS ports go with: partially and non-coherent ones. */
const TWO_PORT_LAYERS: Record<string, number[][]> = {
  // Layer -> 0 when on ports 1000/1002, 1 when on 1001/1003; by TPMI, read off Tables 6.3.1.5-1 to -7.
  "2x1": [[0], [1]],
  "2x2": [[0, 1]],
  "4x1": [[0], [1], [0], [1], [0], [0], [0], [0], [1], [1], [1], [1]],
  "4x2": [[0, 1], [0, 0], [0, 1], [1, 0], [1, 1], [0, 1], ...Array.from({ length: 8 }, () => [0, 1])],
  "4x3": [[0, 1, 0], [0, 1, 1], [0, 1, 1]],
  "4x4": [[0, 1, 0, 1], [0, 0, 1, 1], [0, 0, 1, 1]],
};

function ptrsSideOfLayer(params: Params, layer: number): number {
  if (String(params.txScheme ?? "nonCodebook") !== "codebook") return layer % 2;
  const table = TWO_PORT_LAYERS[`${puschAntennaPorts(params)}x${Number(params.numLayers ?? 1)}`];
  return table?.[Number(params.tpmi ?? 0)]?.[layer] ?? 0;
}

// ---- UCI on PUSCH (TS 38.213 §9.3) ----

/** Table 9.3-1, by I_offset. Later indices are reserved. */
const BETA_HARQ_ACK = [
  1, 2, 2.5, 3.125, 4, 5, 6.25, 8, 10, 12.625, 15.875, 20, 31, 50, 80, 126, 0.6, 0.4, 0.2, 0.1, 0.05,
];
/** Table 9.3-2, for either part of CSI. */
const BETA_CSI = [
  1.125, 1.25, 1.375, 1.625, 1.75, 2, 2.25, 2.5, 2.875, 3.125, 3.5, 4, 5, 6.25, 8, 10, 12.625, 15.875, 20,
];

export const MAX_BETA_INDEX = { harqAck: BETA_HARQ_ACK.length - 1, csi: BETA_CSI.length - 1 };

/** β_offset for a signalled index. */
export function betaOffset(kind: "harqAck" | "csi", index: number): number {
  const table = kind === "harqAck" ? BETA_HARQ_ACK : BETA_CSI;
  return table[Math.min(Math.max(0, index), table.length - 1)];
}

/** HARQ-ACK bits of the priority that the PUSCH does not have (uci-MuxWithDiffPrio, TS 38.213 §9). */
export const otherHarqAckBits = (p: Params): number => (p.uciOnPusch ? Number(p.harqAckOtherBitLen ?? 0) : 0);

/** The CG-UCI of a PUSCH with a configured grant, first bit first (TS 38.212 Table 6.3.2.1.3-1). Empty where there is none. */
export function cgUciBits(p: Params): string {
  if (!p.uciOnPusch || !p.cgUci) return "";
  const field = (value: unknown, width: number) => (width ? Number(value ?? 0).toString(2).padStart(width, "0").slice(-width) : "");
  return [
    field(p.harqProcess, Number(p.cgHarqProcesses ?? 16) > 16 ? 5 : 4),
    field(p.rv, 2),
    p.ndi === false ? "0" : "1",
    field(p.cotSharing, Number(p.cotSharingBits ?? 0)),
  ].join("");
}

/** One of the three places UCI has in a PUSCH: what is in it, how many bits, and β_offset. */
export interface UciPlace {
  name: string;
  bits: number;
  beta: number;
}

/**
 * What is where in the UCI of a PUSCH. The places are those of HARQ-ACK, CSI
 * part 1 and CSI part 2. HARQ-ACK of the other priority pushes the rest along
 * (TS 38.212 §6.3.2.7), so CSI part 2 has no place then, except on a PUSCH of
 * priority 0 with no other HARQ-ACK or CG-UCI. `leftOut` says how many bits of it are lost.
 */
export function uciPlaces(p: Params): { places: [UciPlace, UciPlace, UciPlace]; leftOut: number } {
  const ack = Number(p.harqAckBitLen ?? 0);
  const cg = cgUciBits(p).length;
  const other = otherHarqAckBits(p);
  const csi = (part: 1 | 2): UciPlace => ({
    name: `CSI part ${part}`,
    bits: Number(p[`csiPart${part}BitLen`] ?? 0),
    beta: betaOffset("csi", Number(p[`betaOffsetCsi${part}`] ?? 13)),
  });
  const own: UciPlace = {
    name: cg ? (ack ? "CG-UCI with HARQ-ACK" : "CG-UCI") : "HARQ-ACK",
    bits: cg + ack,
    // Together they have the offset of HARQ-ACK (TS 38.213 §9.3).
    beta: betaOffset("harqAck", Number((cg && !ack ? p.betaOffsetCgUci : p.betaOffsetHarqAck) ?? 11)),
  };
  const [csi1, csi2] = [csi(1), csi(2)];
  if (!other) return { places: [own, csi1, csi2], leftOut: 0 };
  const high = Number(p.priorityIndex ?? 0) === 1;
  const others: UciPlace = {
    name: `HARQ-ACK of priority ${high ? 0 : 1}`,
    bits: other,
    beta: betaOffset("harqAck", Number(p.betaOffsetHarqAckOther ?? 11)),
  };
  if (high) return { places: csi1.bits ? [own, csi1, others] : [own, others, csi1], leftOut: csi2.bits };
  return own.bits ? { places: [others, own, csi1], leftOut: csi2.bits } : { places: [others, csi1, csi2], leftOut: 0 };
}

/**
 * Splits explicit UCI, written as hex with the first bit first, into the fields
 * it holds. Null when it is left open or too short, and the generator fills it.
 */
export function splitUci(hex: string, lengths: number[]): (string | null)[] {
  const clean = hex.replace(/\s+/g, "");
  const bits = /^[0-9a-fA-F]+$/.test(clean)
    ? [...clean].map((h) => parseInt(h, 16).toString(2).padStart(4, "0")).join("")
    : "";
  const total = lengths.reduce((sum, n) => sum + n, 0);
  if (bits.length < total) return lengths.map(() => null);
  let at = 0;
  return lengths.map((n) => (n === 0 ? null : bits.slice(at, (at += n))));
}

// ---- What is sent, and where ----

/** Whether the PUSCH carries a transport block. Only one with UCI can go without. */
export function puschCarriesData(params: Params): boolean {
  return !params.uciOnPusch || params.ulSch !== false;
}

/** DM-RS of either shared channel. */
export function sharedChannelDmrs(alloc: { type: string; params: Params }): DmrsConfig {
  return alloc.type === "PUSCH" ? puschDmrs(alloc.params) : pdschDmrs(alloc.params);
}

/**
 * Symbols of each hop when a PUSCH or PUCCH hops within the slot (TS 38.214
 * §6.3.1, TS 38.211 §6.3.2.1), counted from its start.
 */
export function slotHops(params: Params, numSymbols: number): { offset: number; length: number }[] {
  if (!params.freqHopping) return [{ offset: 0, length: numSymbols }];
  const first = Math.floor(numSymbols / 2);
  return [{ offset: 0, length: first }, { offset: first, length: numSymbols - first }];
}

/**
 * Where PT-RS samples go in each symbol before transform precoding, as positions
 * m in 0..M_sc-1 (TS 38.211 Table 6.4.1.2.2.2-1).
 */
export function transformPtrsPositions(groups: number, samples: number, subcarriers: number): number[] {
  const M = subcarriers;
  const run = (start: number, n = samples) => upTo(n).map((k) => start + k);
  if (samples === 2) return upTo(groups).flatMap((g) => run(Math.floor(((2 * g + 1) * M) / (2 * groups)) - 1));
  if (groups === 2) return [...run(0), ...run(M - 4)];
  // The outer groups sit at the edges, the inner ones half a spacing further on.
  const inner = groups === 4 ? [1, 2] : [1, 2, 3, 4, 5, 6];
  const half = Math.floor(M / (2 * groups));
  return [...run(0), ...inner.flatMap((s) => run(Math.floor((s * M) / groups) + half - 2)), ...run(M - 4)];
}

/** Resource blocks a channel is on for part of its symbols. */
export interface Piece {
  startSymbol: number;
  numSymbols: number;
  /** Carrier RBs, ascending. */
  rbs: number[];
}

/**
 * A channel's resources, split where it changes frequency. `rbs` are the blocks
 * it starts on. Everything but a hopping channel is one piece.
 */
export function frequencyPieces(
  alloc: { type: string; params: Params; startSymbol: number; numSymbols: number; startRb: number },
  rbs: number[],
): Piece[] {
  // A PUCCH of one symbol stays where it starts.
  const hopping = alloc.type === "PUSCH" || (alloc.type === "PUCCH" && alloc.numSymbols > 1);
  const hops = hopping ? slotHops(alloc.params, alloc.numSymbols) : [{ offset: 0, length: alloc.numSymbols }];
  const shift = Number(alloc.params.secondHopPrb ?? 0) - alloc.startRb;
  return hops.map(({ offset, length }, i) => ({
    startSymbol: alloc.startSymbol + offset,
    numSymbols: length,
    rbs: i === 0 ? rbs : rbs.map((rb) => rb + shift),
  }));
}

// ---- How much of a PUSCH its UCI takes (TS 38.212 §6.3.2.4) ----

/** Lifting sizes (TS 38.212 Table 5.3.2-1), ascending. */
const LIFTING_SIZES = [2, 3, 5, 7, 9, 11, 13, 15]
  .flatMap((a) => upTo(8).map((j) => a * 2 ** j))
  .filter((z) => z <= 384)
  .sort((a, b) => a - b);

/** Bits in all code blocks of a transport block, filler included (TS 38.212 §5.2.2, §6.2.2). */
export function codeBlockBits(tbs: number, codeRate: number): number {
  const second = tbs <= 292 || (tbs <= 3824 && codeRate <= 0.67) || codeRate <= 0.25;
  const withCrc = tbs + (tbs > 3824 ? 24 : 16);
  const limit = second ? 3840 : 8448;
  const blocks = withCrc <= limit ? 1 : Math.ceil(withCrc / (limit - 24));
  const each = (withCrc + (blocks > 1 ? 24 * blocks : 0)) / blocks;
  const columns = !second ? 22 : withCrc > 640 ? 10 : withCrc > 560 ? 9 : withCrc > 192 ? 8 : 6;
  const lifting = LIFTING_SIZES.find((z) => columns * z >= each) ?? 384;
  return blocks * lifting * (second ? 10 : 22);
}

/** CRC bits of `n` bits of UCI (TS 38.212 §6.3.1.2.1); 360 bits and more count one CRC here even when split. */
export const uciCrcBits = (n: number) => (n >= 20 ? 11 : n >= 12 ? 6 : 0);

export interface UciSizes {
  /** Resource elements per layer. */
  harqAck: number;
  csiPart1: number;
  csiPart2: number;
  /** What is left for the transport block, before one or two HARQ-ACK bits are written over it. */
  data: number;
}

/**
 * Resource elements per layer that each part of the UCI gets. `perSymbol` holds
 * the elements UCI may use on each symbol, 0 where there is DM-RS, and `total`
 * all those that carry data. `sentBits` is `codeBlockBits`, or null without a
 * transport block. One that is spread over `slots` slots has its bits in all of
 * them, and a repetition of type B counts `nominal` elements for UCI, which it had
 * before it was cut.
 */
export function uciSizes(r: {
  bits: [harqAck: number, csiPart1: number, csiPart2: number];
  beta: [number, number, number];
  alpha: number;
  qm: number;
  codeRate: number;
  perSymbol: number[];
  total: number;
  sentBits: number | null;
  slots?: number;
  nominal?: number;
}): UciSizes {
  const available = r.perSymbol.reduce((sum, n) => sum + n, 0);
  // HARQ-ACK starts after the first DM-RS symbols, so it cannot use the ones before.
  const firstDmrs = r.perSymbol.indexOf(0);
  const afterDmrs = r.perSymbol.slice(Math.max(0, firstDmrs)).reduce((sum, n) => sum + n, 0);
  // Whole numbers throughout: β has three decimals, the code rate is a multiple of 1/2048.
  const ceilDiv = (a: number, b: number) => Math.ceil(a / b - 1e-12);
  const share = (n: number) => ceilDiv(Math.round(r.alpha * 100) * n, 100);
  const whole = r.nominal ?? available;
  const wanted = (bits: number, beta: number) => {
    const scaled = (bits + uciCrcBits(bits)) * Math.round(beta * 1000);
    return r.sentBits != null
      ? ceilDiv(scaled * whole, 1000 * (r.slots ?? 1) * r.sentBits)
      : ceilDiv(scaled * 2048, 1000 * Math.round(r.codeRate * 2048) * r.qm);
  };
  // What is left when a repetition was cut can be less than the share of the whole one.
  const limit = r.nominal === undefined ? share(available) : Math.min(share(whole), available);
  const ack = (bits: number) => Math.min(wanted(bits, r.beta[0]), r.nominal === undefined ? share(afterDmrs) : limit);
  const [, csi1Bits, csi2Bits] = r.bits;
  // CSI part 1 alone, without a transport block, comes with two HARQ-ACK bits, zeros if need be (TS 38.212 §6.3.2.1.1).
  const ackBits = r.sentBits == null && csi1Bits > 0 && csi2Bits === 0 ? Math.max(2, r.bits[0]) : r.bits[0];
  const harqAck = ackBits > 0 ? ack(ackBits) : 0;
  // Up to two HARQ-ACK bits overwrite elements the rest is sized around as if there were two.
  const kept = ackBits > 2 ? harqAck : ack(2);
  let csiPart1 = 0;
  if (csi1Bits > 0) {
    if (r.sentBits != null) csiPart1 = Math.min(wanted(csi1Bits, r.beta[1]), limit - kept);
    else csiPart1 = csi2Bits > 0 ? Math.min(wanted(csi1Bits, r.beta[1]), available - kept) : available - kept;
  }
  const taken = (ackBits > 2 ? harqAck : 0) + csiPart1;
  let csiPart2 = 0;
  if (csi2Bits > 0) {
    csiPart2 = r.sentBits != null ? Math.min(wanted(csi2Bits, r.beta[2]), limit - taken) : available - taken;
  }
  return { harqAck, csiPart1, csiPart2, data: r.sentBits != null ? r.total - taken - csiPart2 : 0 };
}
