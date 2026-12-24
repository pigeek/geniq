// SRS: what its parameters resolve to, and the resource elements it is on (TS 38.211 §6.4.1.4).

import type { ParamValue } from "./channelParams";
import { type Mu, slotsPerFrame } from "./nr";
import type { Piece } from "./pusch";
import type { ChannelAllocation, WaveformConfig } from "./types";

type Params = Record<string, ParamValue>;

/** m_SRS,b for b = 0 to 3, by C_SRS (Table 6.4.1.4.3-1). N_b is m_SRS,b-1 / m_SRS,b. */
export const SRS_BANDWIDTHS: readonly (readonly number[])[] = [
  [4, 4, 4, 4], [8, 4, 4, 4], [12, 4, 4, 4], [16, 4, 4, 4], [16, 8, 4, 4], [20, 4, 4, 4],
  [24, 4, 4, 4], [24, 12, 4, 4], [28, 4, 4, 4], [32, 16, 8, 4], [36, 12, 4, 4], [40, 20, 4, 4],
  [48, 16, 8, 4], [48, 24, 12, 4], [52, 4, 4, 4], [56, 28, 4, 4], [60, 20, 4, 4], [64, 32, 16, 4],
  [72, 24, 12, 4], [72, 36, 12, 4], [76, 4, 4, 4], [80, 40, 20, 4], [88, 44, 4, 4], [96, 32, 16, 4],
  [96, 48, 24, 4], [104, 52, 4, 4], [112, 56, 28, 4], [120, 60, 20, 4], [120, 40, 8, 4], [120, 24, 12, 4],
  [128, 64, 32, 4], [128, 64, 16, 4], [128, 16, 8, 4], [132, 44, 4, 4], [136, 68, 4, 4], [144, 72, 36, 4],
  [144, 48, 24, 12], [144, 48, 16, 4], [144, 16, 8, 4], [152, 76, 4, 4], [160, 80, 40, 4], [160, 80, 20, 4],
  [160, 32, 16, 4], [168, 84, 28, 4], [176, 88, 44, 4], [184, 92, 4, 4], [192, 96, 48, 4], [192, 96, 24, 4],
  [192, 64, 16, 4], [192, 24, 8, 4], [208, 104, 52, 4], [216, 108, 36, 4], [224, 112, 56, 4], [240, 120, 60, 4],
  [240, 80, 20, 4], [240, 48, 16, 8], [240, 24, 12, 4], [256, 128, 64, 4], [256, 128, 32, 4], [256, 16, 8, 4],
  [264, 132, 44, 4], [272, 136, 68, 4], [272, 68, 4, 4], [272, 16, 8, 4],
];

/** Cyclic shifts there are, by comb size (Table 6.4.1.4.2-1). */
export const SRS_CYCLIC_SHIFTS: Record<number, number> = { 2: 8, 4: 12, 8: 6 };

/** Symbols an SRS-Resource can have (TS 38.214 §6.2.1). */
export const SRS_SYMBOLS = [1, 2, 4, 8, 10, 12, 14];

/** k_offset of every symbol of an SRS-PosResource, by comb size and symbols (Table 6.4.1.4.3-2). */
export const SRS_POSITIONING_OFFSETS: Record<number, Record<number, number[]>> = {
  2: { 1: [0], 2: [0, 1], 4: [0, 1, 0, 1] },
  4: { 2: [0, 2], 4: [0, 2, 1, 3], 8: [0, 2, 1, 3, 0, 2, 1, 3], 12: [0, 2, 1, 3, 0, 2, 1, 3, 0, 2, 1, 3] },
  8: { 4: [0, 4, 2, 6], 8: [0, 4, 2, 6, 1, 5, 3, 7], 12: [0, 4, 2, 6, 1, 5, 3, 7, 0, 4, 2, 6] },
};

/** Largest freqDomainShift (TS 38.331). */
const MAX_SHIFT = 268;

export const isPositioning = (p: Params) => String(p.resource ?? "SRS-Resource") === "SRS-PosResource";

/** m_SRS,b. */
export function srsBandwidth(p: Params, b = 0): number {
  return (SRS_BANDWIDTHS[Number(p.cSrs ?? 0)] ?? SRS_BANDWIDTHS[0])[b];
}

/** Length of the sequence, with a part of 1 / `scaling` of the bandwidth. The specification has multiples of 6. */
export function srsSequenceLength(p: Params, scaling = srsSettings(p).scaling): number {
  return (srsBandwidth(p, srsSettings(p).bSrs) * 12) / (Number(p.combSize ?? 2) * scaling);
}

export interface SrsSettings {
  ports: number;
  symbols: number;
  /** R: symbols in a row on the same subcarriers. */
  repetition: number;
  comb: number;
  bSrs: number;
  bHop: number;
  /** n_RRC. */
  position: number;
  /** P_F, k_F, and whether k_F moves. */
  scaling: number;
  startRbIndex: number;
  startRbHopping: boolean;
  /** T_SRS in slots, 0 when aperiodic. */
  period: number;
}

/** The parameters, without what an SRS for positioning has no field for. */
export function srsSettings(p: Params): SrsSettings {
  const symbols = Number(p.numSymbols ?? 1);
  const own = <T,>(value: T, positioning: T) => (isPositioning(p) ? positioning : value);
  const scaling = own(Number(p.freqScalingFactor ?? 1), 1);
  return {
    ports: own(Number(p.numPorts ?? 1), 1),
    symbols,
    repetition: own(Number(p.repetitionFactor ?? 0), 0) || symbols,
    comb: Number(p.combSize ?? 2),
    bSrs: own(Number(p.bSrs ?? 0), 0),
    bHop: own(Number(p.bHop ?? 0), 0),
    position: own(Number(p.freqDomainPosition ?? 0), 0),
    scaling,
    startRbIndex: scaling > 1 ? Number(p.startRbIndex ?? 0) : 0,
    startRbHopping: scaling > 1 && Boolean(p.startRbHopping),
    period: String(p.resourceType ?? "periodic") === "aperiodic" ? 0 : Number(p.periodSlots ?? 20),
  };
}

/** Slots since SFN 0. */
export function srsSlotNumber(config: WaveformConfig, slotIndex: number): number {
  return slotIndex % (1024 * slotsPerFrame(config.mu as Mu));
}

/** How many hops visit all of the bandwidth that frequency hopping covers. 1 without hopping. */
export function srsHopCount(p: Params): number {
  const { bSrs, bHop } = srsSettings(p);
  return bHop < bSrs ? srsBandwidth(p, bHop) / srsBandwidth(p, bSrs) : 1;
}

/** n_SRS of symbol `l` of the SRS. An authored SRS is sent in the slot it is in, which gives T_offset. */
function transmission(s: SrsSettings, slotNumber: number, l: number): number {
  const before = s.period ? Math.floor(slotNumber / s.period) * (s.symbols / s.repetition) : 0;
  return before + Math.floor(l / s.repetition);
}

/** First RB on symbol `l` and how many there are, counted from where the SRS bandwidth starts (§6.4.1.4.3). */
export function srsRbs(p: Params, slotNumber: number, l: number): { first: number; count: number } {
  const s = srsSettings(p);
  const n = transmission(s, slotNumber, l);
  const parts = (b: number) => (b === 0 ? 1 : srsBandwidth(p, b - 1) / srsBandwidth(p, b));
  let first = 0;
  let period = 1;
  for (let b = 0; b <= s.bSrs; b++) {
    const own = Math.floor((4 * s.position) / srsBandwidth(p, b));
    let hop = 0;
    if (b > s.bHop) {
      const visits = Math.floor(n / period);
      const turn = visits % parts(b);
      // Halves alternate, so that neighbouring hops are far apart.
      hop = parts(b) % 2 === 0 ? (parts(b) / 2) * turn + Math.floor(turn / 2) : Math.floor(parts(b) / 2) * visits;
      period *= parts(b);
    }
    first += srsBandwidth(p, b) * ((hop + own) % parts(b));
  }
  // Table 6.4.1.4.3-3 is the bit-reversed counter.
  const turn = Math.floor(n / period) % s.scaling;
  const moved = s.startRbHopping ? (s.scaling === 4 ? [0, 2, 1, 3][turn] : turn) : 0;
  const count = srsBandwidth(p, s.bSrs) / s.scaling;
  return { first: first + count * ((s.startRbIndex + moved) % s.scaling), count };
}

/** Subcarriers of a comb that one antenna port uses on one symbol. */
export interface SrsLine {
  symbol: number;
  port: number;
  /** From the carrier's first subcarrier. */
  first: number;
  count: number;
  comb: number;
  /** n_SRS^cs,i. */
  cyclicShift: number;
}

/** Everything an SRS sends, given the carrier RB its bandwidth starts at. */
export function srsLines(config: WaveformConfig, a: ChannelAllocation, startRb: number, slotIndex: number): SrsLine[] {
  const s = srsSettings(a.params);
  const most = SRS_CYCLIC_SHIFTS[s.comb] ?? 8;
  const shift = Number(a.params.cyclicShift ?? 0);
  const offsets = isPositioning(a.params) ? SRS_POSITIONING_OFFSETS[s.comb]?.[s.symbols] : undefined;
  // Four ports take two combs when there are too few cyclic shifts, or the later half of them is meant for that.
  const twoCombs = s.ports === 4 && (most === 6 || shift >= most / 2);
  return Array.from({ length: s.symbols }, (_, l) => {
    const { first, count } = srsRbs(a.params, srsSlotNumber(config, slotIndex), l);
    return Array.from({ length: s.ports }, (_, port): SrsLine => {
      const apart = s.ports === 4 && most === 6 ? 3 * Math.floor(port / 2) : (most * port) / s.ports;
      const comb = Number(a.params.combOffset ?? 0) + (twoCombs && port % 2 ? s.comb / 2 : 0) + (offsets?.[l] ?? 0);
      return {
        symbol: a.startSymbol + l,
        port,
        first: 12 * (startRb + first) + (comb % s.comb),
        count: (12 * count) / s.comb,
        comb: s.comb,
        cyclicShift: (shift + apart) % most,
      };
    });
  }).flat();
}

/** The RBs of every symbol, with symbols that stay on the same ones together. */
export function srsPieces(config: WaveformConfig, a: ChannelAllocation, startRb: number, slotIndex: number): Piece[] {
  const out: Piece[] = [];
  for (let l = 0; l < srsSettings(a.params).symbols; l++) {
    const { first, count } = srsRbs(a.params, srsSlotNumber(config, slotIndex), l);
    const last = out[out.length - 1];
    if (last?.rbs[0] === startRb + first) last.numSymbols++;
    else out.push({ startSymbol: a.startSymbol + l, numSymbols: 1, rbs: Array.from({ length: count }, (_, i) => startRb + first + i) });
  }
  return out;
}

/** Resource elements, those that several ports share counted once per port. */
export function srsReCount(a: ChannelAllocation): number {
  return srsSequenceLength(a.params) * srsSettings(a.params).symbols;
}

/** Whether two lines have a subcarrier in common. Comb sizes are powers of two. */
function meet(x: SrsLine, y: SrsLine): boolean {
  if (x.symbol !== y.symbol) return false;
  const [coarse, fine] = x.comb >= y.comb ? [x, y] : [y, x];
  if ((coarse.first - fine.first) % fine.comb !== 0) return false;
  const skipped = Math.max(0, Math.ceil((fine.first - coarse.first) / coarse.comb));
  return skipped < coarse.count && coarse.first + skipped * coarse.comb <= fine.first + (fine.count - 1) * fine.comb;
}

/**
 * Whether two SRS would be told apart by a receiver: they share no resource
 * element, or have cyclic shifts of the same sequence on all they share.
 */
export function srsAreOrthogonal(x: ChannelAllocation, y: ChannelAllocation, xs: SrsLine[], ys: SrsLine[]): boolean {
  const mode = (a: ChannelAllocation) => String(a.params.groupOrSequenceHopping ?? "neither");
  const id = (a: ChannelAllocation) => Number(a.params.sequenceId ?? 0);
  const sameSequence = mode(x) === mode(y) && (mode(x) === "neither" ? id(x) % 30 === id(y) % 30 : id(x) === id(y));
  return xs.every((a) =>
    ys.every((b) => {
      if (!meet(a, b)) return true;
      const aligned = a.first === b.first && a.count === b.count && a.comb === b.comb;
      return sameSequence && aligned && a.cyclicShift !== b.cyclicShift;
    }),
  );
}

/**
 * freqDomainShift for an SRS bandwidth that starts at common RB `crb`, or null if
 * there is none. It counts from common RB 0 when that reaches the bandwidth part,
 * and from the bandwidth part otherwise (§6.4.1.4.3).
 */
export function srsFrequencyShift(crb: number, bwpStartCrb: number): number | null {
  if (crb <= MAX_SHIFT) return crb;
  const shift = crb - bwpStartCrb;
  return shift < bwpStartCrb && shift <= MAX_SHIFT ? shift : null;
}
