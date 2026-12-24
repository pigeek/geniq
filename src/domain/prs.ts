// Downlink positioning reference signals (TS 38.211 §7.4.1.7, TS 38.214 §5.1.6.5).

import type { ParamMap } from "./channelParams";
import type { ChannelAllocation } from "./types";

/** Lengths each comb size allows: the {L_PRS, K_comb} pairs of TS 38.211 §7.4.1.7.3. */
export const PRS_LENGTHS: Record<number, number[]> = { 2: [2, 4, 6, 12], 4: [4, 12], 6: [6, 12], 12: [12] };

/** TS 38.211 Table 7.4.1.7.3-1, one cycle: k' by symbol of the resource. */
const PRS_OFFSETS: Record<number, number[]> = {
  2: [0, 1],
  4: [0, 2, 1, 3],
  6: [0, 3, 1, 4, 2, 5],
  12: [0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11],
};

export const PRS_MIN_RB = 24;
export const PRS_MAX_RB = 272;

export const prsComb = (p: ParamMap) => Number(p.combSize ?? 4);

/** Comb offset in each symbol of a resource, before its own offset. */
export function prsStagger(comb: number, numSymbols: number): number[] {
  const cycle = PRS_OFFSETS[comb] ?? PRS_OFFSETS[4];
  return Array.from({ length: numSymbols }, (_, i) => cycle[i % cycle.length]);
}

/** Subcarriers of a resource block the resource uses in its symbol `i`. */
export function prsSubcarriers(p: ParamMap, i: number): number[] {
  const comb = prsComb(p);
  const first = (Number(p.combOffset ?? 0) + prsStagger(comb, i + 1)[i]) % comb;
  return Array.from({ length: 12 / comb }, (_, m) => m * comb + first);
}

/** Symbols the resource is sent on: a symbol any SSB of the cell uses carries none. */
export function prsSymbols(a: ChannelAllocation, ssbSymbols: ReadonlySet<number>): number[] {
  return Array.from({ length: a.numSymbols }, (_, i) => a.startSymbol + i).filter((l) => !ssbSymbols.has(l));
}

/** The nearest width a resource can have within `room` blocks: 24 to 272, in steps of 4. */
export function fitPrsRbs(numRb: number, room: number): number {
  const most = Math.floor(Math.min(PRS_MAX_RB, room) / 4) * 4;
  return Math.min(room, Math.max(PRS_MIN_RB, Math.min(most, Math.round(numRb / 4) * 4)));
}

/** The nearest length a comb allows, no longer than `room` if there is one. */
export function fitPrsSymbols(comb: number, numSymbols: number, room: number): number {
  const lengths = PRS_LENGTHS[comb] ?? PRS_LENGTHS[4];
  const fitting = lengths.filter((n) => n <= room);
  const from = fitting.length ? fitting : lengths.slice(0, 1);
  return from.reduce((best, n) => (Math.abs(n - numSymbols) < Math.abs(best - numSymbols) ? n : best));
}

export function prsProblems(a: ChannelAllocation): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const comb = prsComb(a.params);
  const lengths = PRS_LENGTHS[comb] ?? [];
  if (!lengths.includes(a.numSymbols)) {
    out.push({
      field: "NrOfSymbols",
      message: `A PRS with comb size ${comb} lasts ${lengths.join(", ")} symbols, not ${a.numSymbols} (TS 38.211 §7.4.1.7.3).`,
    });
  }
  if (a.numRb % 4 !== 0 || a.numRb < PRS_MIN_RB || a.numRb > PRS_MAX_RB) {
    out.push({
      field: "NrOfRBs",
      message: `A PRS spans ${PRS_MIN_RB} to ${PRS_MAX_RB} RB in steps of 4, not ${a.numRb} (TS 38.214 §5.1.6.5).`,
    });
  }
  return out;
}
