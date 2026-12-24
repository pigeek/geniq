// The uplink of a carrier in shared spectrum: RB sets, the guard bands between
// them, and the interlaces that spread a PUSCH or PUCCH over an RB set
// (TS 38.211 §4.4.4.6, TS 38.214 §6.1.2.2.3 and §7, TS 38.213 §9.2.1).

import type { Bwp } from "./carrier";
import { isTransformPrecodingSize } from "./pusch";
import type { ChannelAllocation, WaveformConfig } from "./types";

export interface SharedSpectrum {
  /** intraCellGuardBandsUL-List: first RB, from the carrier's, and size of each. Left out, the nominal ones. */
  guardBandsUl?: [start: number, size: number][];
  /** channelAccessMode is semiStatic: the cell takes turns with others in fixed periods. FR1 only. */
  semiStatic?: boolean;
  /** cp-ExtensionC2 and cp-ExtensionC3 (TS 38.211 §5.3.1), in symbols. Left out, the longest gap that needs no more than one. */
  cpExtensionC2?: number;
  cpExtensionC3?: number;
  /** T_TA of the devices, in T_c: how much earlier they send than they hear the cell. */
  timingAdvanceTc?: number;
  /** channelAccessMode2: DCIs say how to access the channel. FR2-2 only. */
  accessMode2?: boolean;
}

/** Blocks next to each other: an RB set, counted from the carrier's or a bandwidth part's first one. */
export interface RbSet {
  start: number;
  size: number;
}

/** Bands for shared spectrum in FR1: n46, n96 and n102 (TS 38.101-1 Table 5.2-1), in MHz. */
export const SHARED_SPECTRUM_MHZ: [number, number] = [5150, 7125];

/** Nominal RB sets and the guard bands between them, by numerology and carrier size (TS 38.101-1 Table 5.3.3-2). */
const NOMINAL: Record<string, number[]> = {
  "0:216": [105, 6, 105],
  "1:106": [50, 6, 50],
  "1:162": [50, 6, 50, 6, 50],
  "1:217": [50, 6, 50, 5, 50, 6, 50],
  "1:273": [50, 6, 50, 6, 49, 6, 50, 6, 50],
  "2:51": [23, 5, 23],
  "2:79": [23, 5, 23, 5, 23],
  "2:107": [23, 5, 23, 5, 23, 5, 23],
  "2:135": [23, 5, 23, 5, 23, 5, 23, 5, 23],
};

type Carrier = Pick<WaveformConfig, "mu" | "nRB" | "sharedSpectrum">;

export function nominalGuardBands(config: Carrier): [start: number, size: number][] {
  const widths = NOMINAL[`${config.mu}:${config.nRB}`] ?? [config.nRB];
  const bands: [number, number][] = [];
  let at = 0;
  widths.forEach((width, i) => {
    if (i % 2) bands.push([at, width]);
    at += width;
  });
  return bands;
}

function between(guardBands: [start: number, size: number][], nRB: number): RbSet[] {
  const starts = [0, ...guardBands.map(([start, size]) => start + size)];
  const ends = [...guardBands.map(([start]) => start), nRB];
  return starts.map((start, i) => ({ start, size: ends[i] - start }));
}

/** RB sets of a carrier whose guard bands nobody configured, which is what PRACH goes by. */
export const nominalRbSets = (config: Carrier): RbSet[] => between(nominalGuardBands(config), config.nRB);

/** The uplink RB sets of the carrier (TS 38.214 §7). */
export const uplinkRbSets = (config: Carrier): RbSet[] => {
  const configured = config.sharedSpectrum?.guardBandsUl;
  return configured ? between(configured, config.nRB) : nominalRbSets(config);
};

/** RB sets of an uplink bandwidth part, counted from its own first block. A bandwidth part starts and ends with one. */
export function rbSetsInBwp(config: Carrier, bwp: Pick<Bwp, "startRb" | "numRb"> | undefined): RbSet[] {
  const [first, end] = bwp ? [bwp.startRb, bwp.startRb + bwp.numRb] : [0, config.nRB];
  return uplinkRbSets(config).flatMap(({ start, size }) => {
    const [from, to] = [Math.max(start, first), Math.min(start + size, end)];
    return from < to ? [{ start: from - first, size: to - from }] : [];
  });
}

/** M, the number of interlaces (TS 38.211 Table 4.4.4.6-1), or null for a spacing that has none. */
export const interlaceCount = (mu: number): number | null => (mu === 0 ? 10 : mu === 1 ? 5 : null);

/** Whether a PUSCH has resource allocation type 2, or a PUCCH interlaced mapping. Neither goes with hopping. */
export function isInterlaced(a: Pick<ChannelAllocation, "type" | "params">): boolean {
  if (a.params.freqHopping) return false;
  if (a.type === "PUSCH") return Number(a.params.resourceAllocation ?? 1) === 2;
  return a.type === "PUCCH" && Boolean(a.params.interlaced) && Number(a.params.format ?? 1) <= 3;
}

/** The interlaces of a PUSCH or PUCCH. The setting has a bit for each, interlace 0 first. */
export function interlacesOf(params: ChannelAllocation["params"]): number[] {
  return [...String(params.interlaces ?? "").replace(/\s+/g, "")].flatMap((bit, m) => (bit === "1" ? [m] : []));
}

/**
 * Resource blocks an interlaced allocation takes of its bandwidth part. Its
 * rectangle covers RB sets and the guard bands between them. A PUSCH with
 * transform precoding leaves out the highest ones until a transform fits, and
 * PUCCH format 3 has ten in each interlace (TS 38.213 §9.2.1).
 */
export function interlacedRbs(a: ChannelAllocation, bwpStartCrb: number, mu: number): number[] {
  const count = interlaceCount(mu);
  if (count === null) return [];
  const chosen = interlacesOf(a.params);
  const rbs = Array.from({ length: a.numRb }, (_, i) => a.startRb + i).filter((rb) => chosen.includes((bwpStartCrb + rb) % count));
  if (a.type === "PUCCH") return Number(a.params.format ?? 1) === 3 ? rbs.slice(0, 10 * chosen.length) : rbs;
  if (!a.params.transformPrecoding) return rbs;
  let size = rbs.length;
  while (size > 0 && !isTransformPrecodingSize(size)) size--;
  return rbs.slice(0, size);
}

/** RB sets of `sets` that a drawn rectangle means: those it covers at least half of, or the one it covers most of. */
export function rbSetsCovered(sets: RbSet[], startRb: number, numRb: number): RbSet[] {
  const share = (s: RbSet) => (Math.min(s.start + s.size, startRb + numRb) - Math.max(s.start, startRb)) / s.size;
  const half = sets.filter((s) => share(s) >= 0.5);
  if (half.length) return half;
  return sets.length ? [sets.reduce((best, s) => (share(s) > share(best) ? s : best))] : [];
}

/** Sets of interlaces that have a value of their own from 55 on, for 15 kHz (TS 38.214 Table 6.1.2.2.3-1). */
const SPECIAL_SETS: [first: number, offsets: number[]][] = [
  [0, [0, 5]], [0, [0, 1, 5, 6]], [1, [0, 5]], [1, [0, 1, 2, 3, 5, 6, 7, 8]],
  [2, [0, 5]], [2, [0, 1, 2, 5, 6, 7]], [3, [0, 5]], [4, [0, 5]],
];

/** What a DCI says for a set of interlaces: a bitmap at 30 kHz and a number at 15 kHz, or null where it has none. */
export function interlaceField(interlaces: number[], mu: number): { value: number | null; bits: number } {
  if (mu === 1) return { value: interlaces.reduce((mask, m) => mask | (1 << (4 - m)), 0) || null, bits: 5 };
  const M = 10;
  const [first] = interlaces;
  const L = interlaces.length;
  if (L === 0) return { value: null, bits: 6 };
  if (interlaces.every((m, i) => m === first + i)) {
    return { value: L - 1 <= M / 2 ? M * (L - 1) + first : M * (M - L + 1) + (M - 1 - first), bits: 6 };
  }
  const row = SPECIAL_SETS.findIndex(([m0, offsets]) => offsets.map((l) => m0 + l).join() === interlaces.join());
  return { value: row < 0 ? null : (M * (M + 1)) / 2 + row, bits: 6 };
}

/** What is wrong with the RB sets of a carrier (TS 38.214 §7, TS 38.101-1 §5.3.3). */
export function rbSetProblems(config: Carrier): string[] {
  const bands = config.sharedSpectrum?.guardBandsUl;
  if (!bands) return [];
  const sets = uplinkRbSets(config);
  if (bands.some((band) => !band.every((n) => Number.isInteger(n) && n >= 0)) || sets.some((s) => s.size <= 0)) {
    return ["The guard bands have to follow each other with an RB set before, between and after them."];
  }
  const out: string[] = [];
  const nominal = nominalGuardBands(config);
  const none = bands.every(([, size]) => size === 0);
  if (!none && (bands.length !== nominal.length || bands.some(([, size], i) => size < nominal[i][1] || size > 15))) {
    out.push(
      nominal.length
        ? `This carrier has ${nominal.length} guard band(s) of at least ${nominal.map(([, size]) => size).join(", ")} RBs, or of none at all (TS 38.101-1 Table 5.3.3-2).`
        : "This carrier has a single RB set and no guard bands (TS 38.101-1 §5.3.3).",
    );
  }
  const [least, most] = config.mu === 0 ? [100, 110] : [50, 55];
  if (none && config.mu <= 1 && sets.length > 1) {
    const outside = sets.filter((s) => s.size < least || s.size > most);
    if (outside.length > (config.mu === 1 && outside.every((s) => s.size === 56) ? 1 : 0)) {
      out.push(`Without guard bands an RB set has ${least} to ${most} RBs${config.mu === 1 ? ", and one of them can have 56" : ""} (TS 38.214 §7).`);
    }
  }
  return out;
}
