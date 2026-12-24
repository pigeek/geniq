// SSB (SS/PBCH block) timing per 3GPP TS 38.213 §4.1.
// An SSB spans 4 OFDM symbols × 20 RB (240 subcarriers). Within a 5 ms
// half-frame, candidate SSBs start at case-specific OFDM symbol indices; the
// burst repeats every `periodicity` ms.

import { frequencyRange, isSharedFr1, scsKhz, slotsPerSubframe, symbolAt, symbolsPerSlot, symbolStartKappa, type Mu } from "./nr";
import type { WaveformConfig } from "./types";

/** What the rules for an SSB depend on besides its case. */
type Carrier = Pick<WaveformConfig, "carrierFreqMHz" | "mu" | "sharedSpectrum">;

export type SsbCase = "A" | "B" | "C" | "D" | "E" | "F" | "G";

export const SSB_NUM_RB = 20;
export const SSB_NUM_SYMBOLS = 4;
export const SSB_PERIODICITIES = [5, 10, 20, 40, 80, 160];

export interface SsbConfig {
  enabled: boolean;
  periodicityMs: number;
  ssbCase: SsbCase;
  /**
   * The common resource block the SSB is counted from, in the carrier's blocks from its first. Not a whole number
   * where those blocks are narrower than the carrier's: see `ssbStartStep`.
   */
  startRb: number;
  /** Which candidate SSBs are transmitted (as many as `ssbLMax`). See `transmittedSsbs` for what it means if left out. */
  positionsInBurst?: boolean[];
  /**
   * ssb-PositionQCL, N_SSB^QCL: in shared spectrum, candidates that are this many apart are places for the same SSB
   * (TS 38.213 §4.1). Not used elsewhere. The most there can be if left out: 8, or 64 above 52.6 GHz.
   */
  positionQcl?: SsbPositionQcl;
  /** discoveryBurstWindowLength in ms: how much of the half-frame has candidates in shared spectrum. All of it if left out. */
  discoveryWindowMs?: number;
  /** PSS power offset relative to SSS/PBCH, in dB (TS 38.213 §4.1). */
  betaPssDb: 0 | 3;
  /**
   * ssb-SubcarrierOffset (k_SSB) — subcarrier offset between the SSB's own
   * subcarrier 0 and the common RB grid (TS 38.211 §7.4.3.1). See `kSsbRange`
   * for its unit.
   * A non-zero k_SSB means the SSB is *not* aligned to the RB grid.
   */
  kSsb: number;
  /** How long after the start of SFN 0 the first burst is, in ms. Only an SSB besides the cell's own has it. */
  timeOffsetMs?: number;
}

/**
 * An SSB besides the one devices find the cell by, for RedCap devices whose bandwidth part does not have that one
 * (NonCellDefiningSSB, TS 38.331). Whatever is not here it has in common with the cell's.
 */
export interface NcdSsb {
  /** The downlink bandwidth part whose devices are told of it. */
  bwpId: string;
  startRb: number;
  kSsb: number;
  /** The cell's if left out, and otherwise a longer one. */
  periodicityMs?: number;
  /** ssb-TimeOffset: how much later than the cell's its first burst is. 0 if left out. */
  timeOffsetMs?: number;
}
/** What ssb-TimeOffset can be, besides absent. */
export const SSB_TIME_OFFSETS = [5, 10, 15, 20, 40, 80];

/** One of the SSBs a cell has in frequency. With a bandwidth part it is one that only devices there are told of. */
export interface CellSsb extends SsbConfig {
  bwpId?: string;
}

/** Every SSB of the cell, the one devices find it by first. */
export function cellSsbs(config: Pick<WaveformConfig, "redCap">, ssb: SsbConfig | undefined): CellSsb[] {
  if (!ssb?.enabled) return [];
  return [ssb, ...(config.redCap?.ssbs ?? []).map((own) => ({ ...ssb, ...own, periodicityMs: own.periodicityMs ?? ssb.periodicityMs }))];
}

/** What one is called on the grid. NCD is for "non-cell-defining". */
export const ssbLabel = ({ bwpId }: CellSsb, index: number): string => `${bwpId === undefined ? "" : "NCD-"}SSB#${index}`;

export type SsbPositionQcl = 1 | 2 | 4 | 8 | 32 | 64;
/** What ssb-PositionQCL and discoveryBurstWindowLength (in ms) can be, TS 38.331. */
interface SharedPlaces {
  qcl: SsbPositionQcl[];
  windows: number[];
}
const SHARED_PLACES: Record<"FR1" | "FR2-2", SharedPlaces> = {
  FR1: { qcl: [1, 2, 4, 8], windows: [0.5, 1, 2, 3, 4, 5] },
  "FR2-2": { qcl: [32, 64], windows: [0.125, 0.25, 0.5, 0.75, 1, 1.25] },
};

/** In shared spectrum, where several candidates can be places for one SSB. Null elsewhere. */
export function sharedPlaces(config: Pick<Carrier, "carrierFreqMHz" | "sharedSpectrum">): SharedPlaces | null {
  const range = frequencyRange(config.carrierFreqMHz);
  return config.sharedSpectrum && range !== "FR2-1" ? SHARED_PLACES[range] : null;
}

/** The SSB cases for each frequency range (TS 38.213 §4.1). Which of them a band has is in TS 38.104 §5.4.3.3. */
export function ssbCases(config: Pick<Carrier, "carrierFreqMHz" | "sharedSpectrum">): SsbCase[] {
  if (isSharedFr1(config)) return ["A", "C"];
  return { FR1: ["A", "B", "C"], "FR2-1": ["D", "E"], "FR2-2": ["D", "F", "G"] }[frequencyRange(config.carrierFreqMHz)] as SsbCase[];
}

/**
 * Spacing of the common resource blocks the SSB is placed by, TS 38.211 §7.4.3.1: subCarrierSpacingCommon, which here
 * is the carrier's own, or the SSB's in FR2-2 and in shared spectrum. In FR1 the MIB can say 15 or 30 kHz, and says 15
 * on a carrier of 60.
 */
function commonScsKhz(config: Carrier, ssbCase: SsbCase): number {
  const { carrierFreqMHz, mu } = config;
  const range = frequencyRange(carrierFreqMHz);
  if (range === "FR2-2" || isSharedFr1(config)) return scsKhz(ssbCaseMu(ssbCase));
  return range === "FR1" && mu === 2 ? 15 : scsKhz(mu as Mu);
}

/**
 * k_SSB range and unit (TS 38.211 §7.4.3.1). The unit is 15 kHz in FR1, subCarrierSpacingCommon in FR2-1, and the
 * SSB's own spacing in FR2-2. The SSB has to begin in the common resource block it is counted from. In shared spectrum
 * k_SSB is even, because its lowest bit in the MIB is taken to say N_SSB^QCL (TS 38.213 Table 4.1-1).
 */
export function kSsbRange(config: Carrier, ssbCase: SsbCase) {
  const common = commonScsKhz(config, ssbCase);
  const unitKhz = frequencyRange(config.carrierFreqMHz) === "FR1" ? 15 : common;
  const step = isSharedFr1(config) ? 2 : 1;
  return { min: 0, max: (12 * common) / unitKhz - step, step, unitKhz };
}

/**
 * k_SSB of a MIB that points to no SIB1, nor to an SSB that would: with controlResourceSetZero and searchSpaceZero both
 * 0, 31 in FR1 and 15 in FR2 say there is none for GSCN offsets from 0 to 0 (TS 38.213 §13).
 */
export const noSib1KSsb = ({ carrierFreqMHz }: Pick<Carrier, "carrierFreqMHz">): number => (frequencyRange(carrierFreqMHz) === "FR1" ? 31 : 15);

/** N_SSB^QCL. Outside shared spectrum every candidate is a block of its own. */
export function ssbPositionQcl(config: WaveformConfig, ssb: SsbConfig): number {
  return sharedPlaces(config) ? (ssb.positionQcl ?? sharedPlaces(config)!.qcl.at(-1)!) : ssbLMax(config, ssb.ssbCase);
}

/**
 * How far apart, in blocks of the carrier, the common resource blocks are that an SSB can be counted from. Below 1
 * where they are narrower than the carrier's.
 */
export function ssbStartStep(config: Carrier, ssbCase: SsbCase): number {
  return commonScsKhz(config, ssbCase) / scsKhz(config.mu as Mu);
}

/** An SSB made to fit a carrier: a case it has, a k_SSB in range, and a place where an SSB can be counted from. */
export function ssbForCarrier(config: WaveformConfig, ssb: SsbConfig): SsbConfig {
  const ssbCase = ssbCases(config).includes(ssb.ssbCase) ? ssb.ssbCase : defaultSsbCase(config.mu, config.carrierFreqMHz);
  const { max, step } = kSsbRange(config, ssbCase);
  const room = Math.max(0, config.nRB - SSB_NUM_RB * ssbToDataScale(config, { ...ssb, ssbCase }));
  const { positionQcl, discoveryWindowMs, ...rest } = ssb;
  const places = sharedPlaces(config);
  return {
    ...rest,
    ...(positionQcl !== undefined && places?.qcl.includes(positionQcl) ? { positionQcl } : {}),
    ...(discoveryWindowMs !== undefined && places?.windows.includes(discoveryWindowMs) ? { discoveryWindowMs } : {}),
    ssbCase,
    startRb: snapSsbStart(config, ssbCase, Math.min(room, Math.max(0, ssb.startRb))),
    kSsb: Math.min(max, Math.max(0, ssb.kSsb - (ssb.kSsb % step))),
  };
}

/**
 * Absolute frequency of the SSB's lowest subcarrier, given Point A and the
 * SSB's position on the carrier. k_SSB shifts it off the RB grid.
 */
export function ssbLowestSubcarrierMHz(
  config: WaveformConfig,
  ssb: SsbConfig,
  pointAMHz: number,
  offsetToCarrier: number,
): number {
  const mu = config.mu as Mu;
  const crb = offsetToCarrier + ssb.startRb;
  const rbGridMHz = pointAMHz + (crb * 12 * scsKhz(mu)) / 1000;
  const { unitKhz } = kSsbRange(config, ssb.ssbCase);
  return rbGridMHz + (ssb.kSsb * unitKhz) / 1000;
}

/**
 * ssb-OffsetPointA — the SSB's lowest resource block relative to Point A,
 * TS 38.211 §7.4.3.1.
 *
 * The units are **not** the carrier's**: the field counts resource blocks of
 * 15 kHz in FR1 and 60 kHz in FR2, whatever the carrier's own numerology. So a
 * 30 kHz carrier reports twice its CRB index. Passing the CRB index straight
 * through puts the SSB at half the intended offset — and, when the index is
 * odd, produces a value the field cannot represent at all, since an odd count
 * of 15 kHz blocks is not a whole number of 30 kHz ones.
 */
export function ssbOffsetToPointA(config: WaveformConfig, ssb: SsbConfig, offsetToCarrier: number): number {
  const crb = offsetToCarrier + ssb.startRb;
  return (crb * scsKhz(config.mu as Mu)) / (frequencyRange(config.carrierFreqMHz) === "FR1" ? 15 : 60);
}

export const SSB_CASE_LABEL: Record<SsbCase, string> = {
  A: "Case A · 15 kHz",
  B: "Case B · 30 kHz",
  C: "Case C · 30 kHz",
  D: "Case D · 120 kHz",
  E: "Case E · 240 kHz",
  F: "Case F · 480 kHz",
  G: "Case G · 960 kHz",
};

/**
 * L̄_max — candidate SSBs in a half-frame (TS 38.213 §4.1). A UE derives the PBCH
 * DMRS and the block index from it, so a wrong value is not a missing beam but an
 * undecodable MIB. Case C on unpaired spectrum has its own threshold. In shared
 * spectrum there are more candidates than the 8 blocks a cell can have.
 */
export function ssbLMax(
  config: Pick<WaveformConfig, "carrierFreqMHz" | "duplexMode" | "sharedSpectrum">,
  ssbCase: SsbCase,
): 4 | 8 | 10 | 20 | 64 {
  const { carrierFreqMHz, duplexMode } = config;
  if (isSharedFr1(config) && ssbCase !== "B") return ssbCase === "A" ? 10 : 20;
  if (frequencyRange(carrierFreqMHz) !== "FR1") return 64;
  if (ssbCase === "C" && duplexMode === "TDD") return carrierFreqMHz < 1880 ? 4 : 8;
  return carrierFreqMHz <= 3000 ? 4 : 8;
}

/** A reasonable default SSB case from the data numerology and band. */
export function defaultSsbCase(mu: Mu, carrierFreqMHz: number): SsbCase {
  if (frequencyRange(carrierFreqMHz) === "FR1") return mu === 0 ? "A" : "C";
  return mu === 5 ? "F" : mu === 6 ? "G" : "D";
}

/** SCS numerology (µ) implied by the SSB case, for grid alignment. */
export function ssbCaseMu(ssbCase: SsbCase): Mu {
  switch (ssbCase) {
    case "A":
      return 0;
    case "B":
    case "C":
      return 1;
    case "D":
      return 3;
    case "E":
      return 4;
    case "F":
      return 5;
    case "G":
      return 6;
  }
}

/**
 * Candidate SSB first-symbol indices within a 5 ms half-frame (TS 38.213 §4.1),
 * ordered ascending, truncated to L_max.
 */
export function ssbCandidateFirstSymbols(ssbCase: SsbCase, lMax: number): number[] {
  const build = (offsets: number[], ns: number[], stride: number): number[] => {
    const out: number[] = [];
    for (const n of ns) for (const o of offsets) out.push(o + stride * n);
    return out.sort((a, b) => a - b);
  };

  let all: number[];
  switch (ssbCase) {
    case "A": // {2,8} + 14n
    case "C":
      all = build([2, 8], Array.from({ length: Math.ceil(lMax / 2) }, (_, n) => n), 14);
      break;
    case "B": // {4,8,16,20} + 28n
      all = build([4, 8, 16, 20], [0, 1], 28);
      break;
    case "D": // {4,8,16,20} + 28n
      all = build([4, 8, 16, 20], [0, 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 15, 16, 17, 18], 28);
      break;
    case "E": // {8,12,16,20,32,36,40,44} + 56n
      all = build([8, 12, 16, 20, 32, 36, 40, 44], [0, 1, 2, 3, 5, 6, 7, 8], 56);
      break;
    case "F": // {2,9} + 14n
    case "G":
      all = build([2, 9], Array.from({ length: 32 }, (_, n) => n), 14);
      break;
  }
  return all.slice(0, lMax);
}

/**
 * Size ratio between the SSB numerology and the data numerology: 2^(µ_ssb − µ_data).
 *
 * SSB is transmitted with its own SCS (given by the SSB case), which need not
 * match the data SCS. A higher SSB numerology means *shorter* symbols and
 * *wider* RBs, so time offsets scale by 1/ratio and frequency spans by ratio.
 */
export function ssbToDataScale(config: WaveformConfig, ssb: SsbConfig): number {
  return 2 ** (ssbCaseMu(ssb.ssbCase) - (config.mu as Mu));
}

/** The nearest place, not above the given one, that an SSB of this case can be counted from. */
export function snapSsbStart(config: WaveformConfig, ssbCase: SsbCase, startRb: number): number {
  const step = ssbStartStep(config, ssbCase);
  const snapped = Math.floor((config.offsetToCarrier + startRb) / step) * step - config.offsetToCarrier;
  return snapped < 0 ? snapped + step * Math.ceil(-snapped / step) : snapped;
}

/** The subcarriers an SSB takes, counted from the carrier's first in the carrier's own. Not always whole ones. */
export function ssbExtent(config: WaveformConfig, ssb: SsbConfig): { first: number; count: number } {
  const { unitKhz } = kSsbRange(config, ssb.ssbCase);
  return {
    first: 12 * ssb.startRb + (ssb.kSsb * unitKhz) / scsKhz(config.mu as Mu),
    count: 12 * SSB_NUM_RB * ssbToDataScale(config, ssb),
  };
}

/** Whether the SSB's subcarriers are among the carrier's. If not, it is generated as a signal of its own. */
export function ssbIsOnCarrierGrid(config: WaveformConfig, ssb: SsbConfig): boolean {
  return ssbToDataScale(config, ssb) === 1 && Number.isInteger(ssbExtent(config, ssb).first);
}

/** Resource blocks of the carrier an SSB touches. No other channel can use them on its symbols (TS 38.214 §5.1.4). */
export function ssbBlockedRbs(config: WaveformConfig, ssb: SsbConfig): { startRb: number; numRb: number } {
  const { first, count } = ssbExtent(config, ssb);
  const startRb = Math.floor(first / 12);
  return { startRb, numRb: Math.ceil((first + count) / 12) - startRb };
}

/** The candidates that are inside the discovery burst transmission window: all of them outside shared spectrum. */
function candidatesInWindow(config: WaveformConfig, ssb: SsbConfig): { ssbIndex: number; symbol: number }[] {
  const window = sharedPlaces(config) ? (ssb.discoveryWindowMs ?? 5) : 5;
  const end = window * 14 * 2 ** ssbCaseMu(ssb.ssbCase);
  return ssbCandidateFirstSymbols(ssb.ssbCase, ssbLMax(config, ssb.ssbCase))
    .map((symbol, ssbIndex) => ({ ssbIndex, symbol }))
    .filter(({ symbol }) => symbol + SSB_NUM_SYMBOLS <= end);
}

/**
 * Which candidates are transmitted, one entry for each. Without a choice it is
 * all of them, or in shared spectrum the first place of each block.
 */
export function transmittedSsbs(config: WaveformConfig, ssb: SsbConfig): boolean[] {
  const count = ssbCandidateFirstSymbols(ssb.ssbCase, ssbLMax(config, ssb.ssbCase)).length;
  const chosen = ssb.positionsInBurst;
  const shared = sharedPlaces(config) !== null;
  return Array.from({ length: count }, (_, i) => {
    if (!shared) return chosen?.[i] !== false;
    return chosen ? chosen[i] === true : i < ssbPositionQcl(config, ssb);
  });
}

/**
 * Whether a device takes a candidate to be used. In shared spectrum that is every place in the window of a block that
 * is sent at all, since it does not know where the cell found the channel free (TS 38.213 §4.1, TS 38.214 §5.1.4).
 */
function assumedSsbs(config: WaveformConfig, ssb: SsbConfig): boolean[] {
  const sent = transmittedSsbs(config, ssb);
  if (!sharedPlaces(config)) return sent;
  const qcl = ssbPositionQcl(config, ssb);
  const blocks = new Set(sent.flatMap((on, i) => (on ? [i % qcl] : [])));
  const inWindow = new Set(candidatesInWindow(config, ssb).map(({ ssbIndex }) => ssbIndex));
  return sent.map((_, i) => inWindow.has(i) && blocks.has(i % qcl));
}

/** What is asked for: the SSBs that are sent, or those a device has to expect. */
type Which = "sent" | "assumed";

export interface SsbOccurrence {
  slotIndex: number;
  /**
   * First symbol within the slot, in symbols of the carrier's spacing with a normal cyclic prefix, 14 per slot.
   * Fractional when the SSB has a higher spacing and starts within such a symbol.
   */
  startSymbol: number;
  /** Duration in the same symbols (4 SSB symbols rescaled). */
  numSymbols: number;
  /** First symbol within the half-frame, in the SSB's own numerology. */
  ssbSymbolInHalfFrame: number;
  /** Of the candidate. In shared spectrum the block is this modulo `ssbPositionQcl`. */
  ssbIndex: number;
}

/** The blocks of a burst: index, and first symbol in the half-frame in the SSB's own numerology. */
function burst(config: WaveformConfig, ssb: SsbConfig, which: Which = "sent"): { ssbIndex: number; symbol: number }[] {
  const chosen = which === "sent" ? transmittedSsbs(config, ssb) : assumedSsbs(config, ssb);
  return ssbCandidateFirstSymbols(ssb.ssbCase, ssbLMax(config, ssb.ssbCase))
    .map((symbol, ssbIndex) => ({ ssbIndex, symbol }))
    .filter(({ ssbIndex }) => chosen[ssbIndex]);
}

/** How far into its period an SSB is at a time, both counted in units of which a millisecond has so many. */
function timeInPeriod({ periodicityMs, timeOffsetMs = 0 }: SsbConfig, time: number, perMs = 1): number {
  const period = Math.max(1, Math.round(periodicityMs * perMs));
  return (((time - Math.round(timeOffsetMs * perMs)) % period) + period) % period;
}

/**
 * SSBs that start in a specific timeline slot. Slots use the data numerology µ; the burst sits in the first
 * half-frame of each periodicity window.
 *
 * Candidate first-symbol indices from TS 38.213 §4.1 are expressed in the SSB's
 * own numerology, so they are rescaled to the data numerology before being
 * split into (slot, symbol).
 */
export function ssbOccurrencesForSlot(config: WaveformConfig, ssb: SsbConfig, slotIndex: number): SsbOccurrence[] {
  if (!ssb.enabled) return [];
  const offsetInPeriod = timeInPeriod(ssb, slotIndex, slotsPerSubframe(config.mu as Mu));
  const scale = ssbToDataScale(config, ssb);
  return burst(config, ssb).flatMap(({ ssbIndex, symbol }) => {
    const startSymbol = symbol / scale - 14 * offsetInPeriod;
    if (startSymbol < 0 || startSymbol >= 14) return [];
    return [{ slotIndex, startSymbol, numSymbols: SSB_NUM_SYMBOLS / scale, ssbSymbolInHalfFrame: symbol, ssbIndex }];
  });
}

/**
 * When the SSBs of a subframe, counted from SFN 0, are sent: in κ·T_c from its start, and the first symbol in their
 * own numerology. None reaches into another subframe.
 */
export function ssbTimesInSubframe(
  config: WaveformConfig,
  ssb: SsbConfig,
  subframe: number,
  which: Which = "sent",
): { ssbIndex: number; symbol: number; start: number; end: number }[] {
  if (!ssb.enabled) return [];
  const mu = ssbCaseMu(ssb.ssbCase);
  const first = 14 * 2 ** mu * timeInPeriod(ssb, subframe);
  return burst(config, ssb, which)
    .filter(({ symbol }) => symbol >= first && symbol < first + 14 * 2 ** mu)
    .map(({ ssbIndex, symbol }) => ({
      ssbIndex,
      symbol: symbol - first,
      start: symbolStartKappa(mu, symbol - first),
      end: symbolStartKappa(mu, symbol - first + SSB_NUM_SYMBOLS),
    }));
}

/** The part of an SSB that is in one slot. */
export interface SsbSpan {
  ssbIndex: number;
  /** In symbols of the carrier, or parts of one. */
  from: number;
  to: number;
  /** Carrier symbols it uses, wholly or in part. */
  symbols: number[];
  /** Whether it began before the slot. */
  continued: boolean;
}

/** SSBs on the air in a slot. One at a lower spacing than the carrier's may have started in the slot before. */
export function ssbSpansForSlot(config: WaveformConfig, ssb: SsbConfig | undefined, slotIndex: number, which: Which = "sent"): SsbSpan[] {
  if (!ssb?.enabled) return [];
  const perSubframe = slotsPerSubframe(config.mu as Mu);
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const before = (slotIndex % perSubframe) * symbols;
  return ssbTimesInSubframe(config, ssb, Math.floor(slotIndex / perSubframe), which).flatMap(({ ssbIndex, start, end }) => {
    const [begins, ends] = [start, end].map((time) => symbolAt(config.mu, time, config.cyclicPrefix) - before);
    const [from, to] = [Math.max(0, begins), Math.min(symbols, ends)];
    if (from >= to) return [];
    const used = Array.from({ length: Math.ceil(to) - Math.floor(from) }, (_, i) => Math.floor(from) + i);
    return [{ ssbIndex, from, to, symbols: used, continued: begins < 0 }];
  });
}

/** Carrier symbols a device takes to be used by an SSB, wholly or in part. */
export function ssbSymbolsInSlot(config: WaveformConfig, ssb: SsbConfig | undefined, slotIndex: number): Set<number> {
  return new Set(ssbSpansForSlot(config, ssb, slotIndex, "assumed").flatMap(({ symbols }) => symbols));
}

/** The same for all SSBs of the cell together. */
export const cellSsbSymbolsInSlot = (config: WaveformConfig, ssb: SsbConfig | undefined, slotIndex: number): Set<number> =>
  new Set(cellSsbs(config, ssb).flatMap((one) => [...ssbSymbolsInSlot(config, one, slotIndex)]));

/** Total transmitted SSBs per burst (respecting the positions bitmap). */
export function ssbCountPerBurst(config: WaveformConfig, ssb: SsbConfig): number {
  return transmittedSsbs(config, ssb).filter(Boolean).length;
}

/** What is wrong with the places chosen in shared spectrum (TS 38.213 §4.1). */
export function ssbPlacesProblems(config: WaveformConfig, ssb: SsbConfig): { field: string; message: string }[] {
  const places = sharedPlaces(config);
  if (!places) return [];
  const out: { field: string; message: string }[] = [];
  const qcl = ssbPositionQcl(config, ssb);
  if (!places.qcl.includes(qcl as SsbPositionQcl)) {
    return [{ field: "ssb-PositionQCL", message: `ssb-PositionQCL is ${places.qcl.join(", ").replace(/, (\d+)$/, " or $1")} here, not ${qcl} (TS 38.213 §4.1).` }];
  }
  // Left out, it is all of the half frame.
  const window = ssb.discoveryWindowMs ?? 5;
  if (ssb.discoveryWindowMs !== undefined && !places.windows.includes(window)) {
    out.push({ field: "discoveryBurstWindowLength", message: `A discovery burst transmission window has ${places.windows.join(", ")} ms here, not ${window}.` });
  }
  const sent = transmittedSsbs(config, ssb).flatMap((on, i) => (on ? [i] : []));
  const inWindow = new Set(candidatesInWindow(config, ssb).map(({ ssbIndex }) => ssbIndex));
  const outside = sent.filter((i) => !inWindow.has(i));
  if (outside.length) {
    out.push({ field: "ssb-PositionsInBurst", message: `Candidate${outside.length > 1 ? "s" : ""} ${outside.join(", ")} would be sent after the discovery burst transmission window of ${window} ms (TS 38.213 §4.1).` });
  }
  for (let block = 0; block < qcl; block++) {
    const taken = sent.filter((i) => i % qcl === block);
    if (taken.length > 1) {
      out.push({ field: "ssb-PositionsInBurst", message: `Candidates ${taken.join(", ")} are places for the same SSB #${block}, which is sent once in a half frame at most (TS 38.213 §4.1).` });
    }
  }
  return out;
}
