// The cell-specific reference signals (CRS) of an LTE carrier on the same
// frequencies. LTE sends them in every subframe, so a PDSCH that shares its
// spectrum is mapped around them (TS 38.214 §5.1.4.2). geniq does not send them:
// they belong to the LTE cell.
//
// Where they are comes from TS 36.211 §6.10.1.2. An NR slot at 15 kHz is an LTE
// subframe, two LTE slots.

import type { RePattern } from "./csirs";
import { symbolsPerSlot, type DuplexMode } from "./nr";
import type { ChannelAllocation, WaveformConfig } from "./types";

/** EUTRA-MBSFN-SubframeConfig: subframes in which LTE sends its CRS at the start only (TS 38.331, TS 36.331). */
export interface MbsfnSubframes {
  /** radioframeAllocationPeriod, in frames. */
  period: number;
  /** radioframeAllocationOffset. */
  offset: number;
  /** subframeAllocation1: 6 bits for one frame, or 24 for four in a row. */
  allocation1: string;
  /** subframeAllocation2, FDD only: 2 bits for one frame, or 8 for four. */
  allocation2?: string;
}

/** RateMatchPatternLTE-CRS (TS 38.331). */
export interface LteCrsPattern {
  /** Centre of the LTE carrier, in 15 kHz subcarriers from Point A. */
  carrierFreqDL: number;
  /** Its bandwidth in resource blocks. */
  carrierBandwidthDL: number;
  nrofCrsPorts: number;
  vShift: number;
  mbsfn: MbsfnSubframes[];
}

export const LTE_BANDWIDTHS = [6, 15, 25, 50, 75, 100];
export const LTE_CRS_PORTS = [1, 2, 4];
export const MBSFN_PERIODS = [1, 2, 4, 8, 16, 32];
export const MAX_LTE_CARRIER_FREQ = 16383;
/** maxLTE-CRS-Patterns-r16 and maxMBSFN-Allocations. */
export const MAX_LTE_CRS_PATTERNS = 3;
export const MAX_MBSFN_ALLOCATIONS = 8;

/** An LTE carrier in the middle of this one, as wide as fits. */
export function defaultLteCrsPattern(config: WaveformConfig): LteCrsPattern {
  return {
    carrierFreqDL: Math.min(MAX_LTE_CARRIER_FREQ, 12 * config.offsetToCarrier + 6 * config.nRB),
    carrierBandwidthDL: [...LTE_BANDWIDTHS].reverse().find((n) => n <= config.nRB) ?? LTE_BANDWIDTHS[0],
    nrofCrsPorts: 2,
    vShift: 0,
    mbsfn: [],
  };
}

/** Subframes the bits of the two allocations stand for (TS 36.331, MBSFN-SubframeConfig). */
const MBSFN_BITS: Record<DuplexMode, [number[], number[]]> = {
  FDD: [[1, 2, 3, 6, 7, 8], [4, 9]],
  TDD: [[3, 4, 7, 8, 9], []],
};

/** Whether LTE has made this subframe an MBSFN one. */
export function isMbsfnSubframe(duplexMode: DuplexMode, list: MbsfnSubframes[], frame: number, subframe: number): boolean {
  return list.some(({ period, offset, allocation1, allocation2 }) => {
    // The period says where the first frame is. With four, the bits go on over the next three.
    const since = (((frame - offset) % period) + period) % period;
    return [allocation1, allocation2 ?? ""].some((bits, i) => {
      const subframes = MBSFN_BITS[duplexMode][i];
      const frames = bits.length > [6, 2][i] ? 4 : 1;
      const bit = subframes.indexOf(subframe);
      return since < frames && bit >= 0 && bits[since * subframes.length + bit] === "1";
    });
  });
}

/** Symbols of the slot with CRS, and which of every six LTE subcarriers they are on. */
function crsSymbols(pattern: LteCrsPattern, nSym: number, mbsfn: boolean): Map<number, number[]> {
  const perSlot = nSym / 2;
  const out = new Map<number, number[]>();
  for (const slot of [0, 1]) {
    for (let port = 0; port < pattern.nrofCrsPorts; port++) {
      for (const l of port < 2 ? [0, perSlot - 3] : [1]) {
        // An MBSFN subframe starts with one or two ordinary symbols, two if there are four ports (TS 36.211 §6.7).
        if (mbsfn && (slot > 0 || l > 1)) continue;
        const v = port < 2 ? (port === 0) === (l === 0) ? 0 : 3 : 3 * slot + (port === 3 ? 3 : 0);
        const symbol = slot * perSlot + l;
        out.set(symbol, [...(out.get(symbol) ?? []), (v + pattern.vShift) % 6].sort((a, b) => a - b));
      }
    }
  }
  return out;
}

/** First and last subcarrier of the LTE carrier, from Point A. The centre one between its halves is never used (TS 36.211 §6.12). */
export function lteCarrierSpan({ carrierFreqDL, carrierBandwidthDL }: LteCrsPattern): [number, number] {
  return [carrierFreqDL - 6 * carrierBandwidthDL, carrierFreqDL + 6 * carrierBandwidthDL];
}

/**
 * The elements one LTE carrier's CRS take in a slot, on this carrier's grid.
 *
 * LTE's resource blocks need not line up with ours, and above its centre they are
 * one subcarrier further on. So the first, the middle and the last block of ours
 * have a mask of their own.
 */
export function lteCrsRegions(config: WaveformConfig, pattern: LteCrsPattern, slotIndex: number): RePattern[] {
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const mbsfn = isMbsfnSubframe(config.duplexMode, pattern.mbsfn, Math.floor(slotIndex / 10), slotIndex % 10);
  const [first, last] = lteCarrierSpan(pattern);
  const half = 6 * pattern.carrierBandwidthDL;

  const bySubcarriers = new Map<string, number[]>();
  for (const [symbol, offsets] of crsSymbols(pattern, nSym, mbsfn)) {
    bySubcarriers.set(offsets.join(), [...(bySubcarriers.get(offsets.join()) ?? []), symbol]);
  }
  const out: RePattern[] = [];
  for (const [key, symbols] of bySubcarriers) {
    const offsets = key.split(",").map(Number);
    const inBlock = (rb: number) =>
      Array.from({ length: 12 }, (_, k) => k).filter((k) => {
        const at = 12 * (config.offsetToCarrier + rb) + k - first;
        if (at < 0 || at > 2 * half || at === half) return false;
        return offsets.includes((at < half ? at : at - 1) % 6);
      });
    const from = Math.max(0, Math.floor(first / 12) - config.offsetToCarrier);
    const to = Math.min(config.nRB - 1, Math.floor(last / 12) - config.offsetToCarrier);
    let run: RePattern | undefined;
    for (let rb = from; rb <= to; rb++) {
      const subcarriers = inBlock(rb);
      if (run && run.subcarriers.join() === subcarriers.join()) {
        run.numRb++;
      } else {
        run = { startRb: rb, numRb: 1, rbStep: 1, subcarriers, symbols: symbols.sort((a, b) => a - b) };
        out.push(run);
      }
    }
  }
  return out.filter((r) => r.subcarriers.length > 0);
}

/**
 * The LTE carriers this PDSCH's device has been told of. Only a dedicated
 * configuration can say so (ServingCellConfig and ServingCellConfigCommon).
 */
export function lteCrsKnownTo(config: WaveformConfig, pdsch: ChannelAllocation, dedicated: boolean): LteCrsPattern[] {
  return dedicated && pdsch.params.avoidLteCrs !== false ? (config.lteCrs ?? []) : [];
}

/** What of the slot's CRS a PDSCH is mapped around. */
export function lteCrsAvoidedBy(config: WaveformConfig, pdsch: ChannelAllocation, dedicated: boolean, slotIndex: number): RePattern[] {
  return lteCrsKnownTo(config, pdsch, dedicated).flatMap((p) => lteCrsRegions(config, p, slotIndex));
}

/** Symbols on which any of these carriers sends CRS in an ordinary subframe. */
export function lteCrsSymbols(config: WaveformConfig, patterns: LteCrsPattern[]): Set<number> {
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  return new Set(patterns.flatMap((p) => [...crsSymbols(p, nSym, false).keys()]));
}

/** What is wrong with one LTE carrier's description, by field. */
export function lteCrsProblems(config: WaveformConfig, p: LteCrsPattern): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const add = (field: string, message: string) => out.push({ field, message });
  const whole = (n: number, from: number, to: number) => Number.isInteger(n) && n >= from && n <= to;
  if (!whole(p.carrierFreqDL, 0, MAX_LTE_CARRIER_FREQ)) add("carrierFreqDL", `The centre has to be 0–${MAX_LTE_CARRIER_FREQ} subcarriers above Point A.`);
  if (!LTE_BANDWIDTHS.includes(p.carrierBandwidthDL)) add("carrierBandwidthDL", `An LTE carrier has ${LTE_BANDWIDTHS.join(", ")} RBs.`);
  if (!LTE_CRS_PORTS.includes(p.nrofCrsPorts)) add("nrofCRS-Ports", "LTE has CRS on 1, 2 or 4 antenna ports.");
  if (!whole(p.vShift, 0, 5)) add("v-Shift", "v-Shift is 0–5.");
  if (p.mbsfn.length > MAX_MBSFN_ALLOCATIONS) add("mbsfn-SubframeConfigList", `At most ${MAX_MBSFN_ALLOCATIONS} MBSFN allocations.`);
  for (const [i, m] of p.mbsfn.entries()) {
    const mbsfn = (message: string) => add("mbsfn-SubframeConfigList", `MBSFN allocation ${i + 1}: ${message}`);
    const four = m.allocation1.length === 24;
    if (!/^([01]{6}|[01]{24})$/.test(m.allocation1)) mbsfn("the subframes take 6 bits for one frame or 24 for four.");
    if (m.allocation2) {
      if (config.duplexMode === "TDD") mbsfn("subframes 4 and 9 have bits of their own in FDD only.");
      else if (!new RegExp(`^[01]{${four ? 8 : 2}}$`).test(m.allocation2)) mbsfn(`subframes 4 and 9 take ${four ? "8 bits over four frames" : "2 bits"}.`);
    }
    if (!MBSFN_PERIODS.includes(m.period)) mbsfn(`the period is ${MBSFN_PERIODS.join(", ")} frames.`);
    else if (four && m.period < 4) mbsfn("four frames do not fit in a period of one or two (TS 36.331).");
    if (!whole(m.offset, 0, 7) || m.offset >= m.period) mbsfn("the offset is 0–7 and less than the period.");
  }
  return out;
}
