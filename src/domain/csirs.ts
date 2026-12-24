// CSI-RS resources: which resource elements a row of the table puts its ports
// on, and which of those a PDSCH has to be mapped around.
//
// References: TS 38.211 §7.4.1.5, TS 38.214 §5.1.4.2, §5.1.6.1 and §5.2.2.3.1.

import { allocationCarrierRb, bwpForAllocation, type Bwp } from "./carrier";
import type { ParamMap } from "./channelParams";
import type { ChannelAllocation, WaveformConfig } from "./types";

export type CdmType = "noCDM" | "fd-CDM2" | "cdm4-FD2-TD2" | "cdm8-FD2-TD4";

export interface CsiRsRow {
  ports: number;
  cdm: CdmType;
  /** Densities ρ the row allows. */
  densities: number[];
  /** Bits of frequencyDomainAllocation, and how many of them are set. */
  bits: number;
  picks: number;
  /** k_i is this many times the number of the i-th set bit. */
  kStep: number;
  /** Subcarriers one k_i stands for, from it. */
  kOffsets: number[];
  /** Symbols from l0, and from l1 where the row has one. */
  symbols: number;
  usesL1: boolean;
}

const row = (
  ports: number,
  cdm: CdmType,
  densities: number[],
  picks: number,
  symbols: number,
  usesL1 = false,
): CsiRsRow => ({ ports, cdm, densities, bits: 6, picks, kStep: 2, kOffsets: [0, 1], symbols, usesL1 });

/** TS 38.211 Table 7.4.1.5.3-1. */
export const CSI_RS_ROWS: Record<number, CsiRsRow> = {
  1: { ...row(1, "noCDM", [3], 1, 1), bits: 4, kStep: 1, kOffsets: [0, 4, 8] },
  2: { ...row(1, "noCDM", [1, 0.5], 1, 1), bits: 12, kStep: 1, kOffsets: [0] },
  3: row(2, "fd-CDM2", [1, 0.5], 1, 1),
  4: { ...row(4, "fd-CDM2", [1], 1, 1), bits: 3, kStep: 4, kOffsets: [0, 1, 2, 3] },
  5: row(4, "fd-CDM2", [1], 1, 2),
  6: row(8, "fd-CDM2", [1], 4, 1),
  7: row(8, "fd-CDM2", [1], 2, 2),
  8: row(8, "cdm4-FD2-TD2", [1], 2, 2),
  9: row(12, "fd-CDM2", [1], 6, 1),
  10: row(12, "cdm4-FD2-TD2", [1], 3, 2),
  11: row(16, "fd-CDM2", [1, 0.5], 4, 2),
  12: row(16, "cdm4-FD2-TD2", [1, 0.5], 4, 2),
  13: row(24, "fd-CDM2", [1, 0.5], 3, 2, true),
  14: row(24, "cdm4-FD2-TD2", [1, 0.5], 3, 2, true),
  15: row(24, "cdm8-FD2-TD4", [1, 0.5], 3, 4),
  16: row(32, "fd-CDM2", [1, 0.5], 4, 2, true),
  17: row(32, "cdm4-FD2-TD2", [1, 0.5], 4, 2, true),
  18: row(32, "cdm8-FD2-TD4", [1, 0.5], 4, 4),
};

export const isTrs = (p: ParamMap) => String(p.csiType ?? "NZP") === "TRS";
export const isZeroPower = (p: ParamMap) => String(p.csiType ?? "NZP") === "ZP";

/** A tracking resource is always row 1 at density 3 (TS 38.214 §5.1.6.1.1). */
export const csiRsRowNumber = (p: ParamMap) => (isTrs(p) ? 1 : Number(p.rowNumber ?? 2));
export const csiRsRow = (p: ParamMap): CsiRsRow => CSI_RS_ROWS[csiRsRowNumber(p)] ?? CSI_RS_ROWS[2];
export const csiRsDensity = (p: ParamMap) => (isTrs(p) ? 3 : Number(p.density ?? 1));

/** Symbols between the two resources of a tracking set in one slot. */
export const TRS_SPACING = 4;

/** Numbers of the set bits of frequencyDomainAllocation, b_0 being the last bit of the hex number. */
export function csiRsSetBits(p: ParamMap): number[] {
  const digits = String(p.freqDomainAllocation ?? "1").replace(/\s+/g, "");
  if (!/^[0-9a-fA-F]+$/.test(digits)) return [];
  const value = BigInt(`0x${digits}`);
  return Array.from({ length: 4 * digits.length }, (_, i) => i).filter((i) => (value >> BigInt(i)) & 1n);
}

/** First symbols of the resources an allocation stands for: two for tracking, else one. */
export const csiRsStarts = (a: ChannelAllocation) =>
  isTrs(a.params) ? [a.startSymbol, a.startSymbol + TRS_SPACING] : [a.startSymbol];

/** Symbols with CSI-RS, ascending. The allocation starts at l0. */
export function csiRsSymbols(a: ChannelAllocation): number[] {
  const r = csiRsRow(a.params);
  const starts = [...csiRsStarts(a), ...(r.usesL1 ? [Number(a.params.firstOfdmSymbol2 ?? 0)] : [])];
  return starts.flatMap((l) => Array.from({ length: r.symbols }, (_, i) => l + i)).sort((x, y) => x - y);
}

/** Symbols from the first to the last one used, which is what the grid outlines. */
export function csiRsSpan(a: ChannelAllocation): number {
  const symbols = csiRsSymbols(a);
  return Math.max(1, symbols[symbols.length - 1] - a.startSymbol + 1);
}

/** Resource elements given as a product: every `rbStep`-th block, these subcarriers, these symbols. */
export interface RePattern {
  /** Carrier resource block. */
  startRb: number;
  numRb: number;
  rbStep: number;
  subcarriers: number[];
  symbols: number[];
}

/** Its elements one by one: carrier block, symbol, subcarrier. */
export function patternElements(r: RePattern): [number, number, number][] {
  const blocks = Array.from({ length: Math.ceil(r.numRb / r.rbStep) }, (_, i) => r.startRb + i * r.rbStep);
  return blocks.flatMap((rb) => r.symbols.flatMap((l) => r.subcarriers.map((k): [number, number, number] => [rb, l, k])));
}

/** Every resource element of a CSI-RS allocation. All rows are such a product. */
export function csiRsPattern(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation): RePattern {
  const r = csiRsRow(a.params);
  const { startRb, numRb } = allocationCarrierRb(bwps, a, "DL");
  const subcarriers = csiRsSetBits(a.params)
    .slice(0, r.picks)
    .flatMap((bit) => r.kOffsets.map((k) => r.kStep * bit + k))
    .filter((k) => k < 12);
  const symbols = csiRsSymbols(a);
  if (csiRsDensity(a.params) !== 0.5) return { startRb, numRb, rbStep: 1, subcarriers, symbols };
  // Even and odd are those of the common resource block (TS 38.214 §5.2.2.3.1).
  const parity = String(a.params.densityPrbs ?? "even") === "odd" ? 1 : 0;
  const skip = ((config.offsetToCarrier ?? 0) + startRb + parity) % 2;
  return { startRb: startRb + skip, numRb: numRb - skip, rbStep: 2, subcarriers, symbols };
}

/** Resource elements a CSI-RS puts energy on. */
export function csiRsReCount(a: ChannelAllocation): number {
  if (isZeroPower(a.params)) return 0;
  const r = csiRsRow(a.params);
  const blocks = csiRsDensity(a.params) === 0.5 ? a.numRb / 2 : a.numRb;
  return blocks * r.picks * r.kOffsets.length * csiRsSymbols(a).length;
}

/**
 * Where a CSI-RS may start and end (TS 38.214 §5.2.2.3.1): `startingRB` and
 * `nrofRBs` are multiples of four, counted from common RB 0, and what hangs over
 * the bandwidth part is cut off. So it can always reach the end of that, whatever
 * the width is.
 */
export function fitCsiRsRbs(startCrb: number, numRb: number, bwpStart: number, bwpSize: number) {
  const end = bwpStart + bwpSize;
  const least = Math.min(24, bwpSize);
  let start = Math.max(bwpStart, Math.min(Math.round(startCrb / 4) * 4, end));
  // The bandwidth part's own start is a place too, when `startingRB` lies below it.
  if (Math.abs(startCrb - bwpStart) <= Math.abs(startCrb - start)) start = bwpStart;
  if (end - start < least) start = Math.max(bwpStart, Math.floor((end - least) / 4) * 4);
  const room = end - start;
  const size = Math.min(room, Math.max(least, Math.round(numRb / 4) * 4));
  return { startCrb: start, numRb: Math.abs(room - numRb) <= Math.abs(size - numRb) ? room : size };
}

/** Code point of the DCI's ZP CSI-RS trigger; 0 triggers nothing (TS 38.214 §5.1.4.2). */
export function zpCsiRsTrigger(pdsch: ParamMap): number {
  const sets = pdsch.rateMatchAroundZpCsiRs === false ? 0 : Number(pdsch.zpCsiRsSets ?? 0);
  return Math.min(sets, Number(pdsch.zpCsiRsTrigger ?? 0));
}

/**
 * The CSI-RS a PDSCH is mapped around: non-zero-power ones unless aperiodic or
 * for mobility (TS 38.211 §7.3.1.5), and zero-power ones unless aperiodic and not
 * triggered by the DCI (TS 38.214 §5.1.4.2). Only a UE with a dedicated
 * configuration knows of any. Every such UE is taken to know all in the slot.
 */
export function csiRsAvoidedBy(pdsch: ChannelAllocation, dedicated: boolean, a: ChannelAllocation): boolean {
  if (a.type !== "CSI-RS" || !dedicated) return false;
  const aperiodic = String(a.params.resourceType ?? "periodic") === "aperiodic";
  if (!isZeroPower(a.params)) return !aperiodic && !(a.params.mobility && !isTrs(a.params));
  if (pdsch.params.rateMatchAroundZpCsiRs === false) return false;
  return !aperiodic || zpCsiRsTrigger(pdsch.params) > 0;
}

/** Bandwidths a tracking CSI-RS may have (TS 38.214 §5.1.6.1.1). */
function trsWidths(config: WaveformConfig, bwpSize: number): number[] {
  const out = [Math.min(52, bwpSize), bwpSize];
  // Bands n46, n96 and n102: shared spectrum.
  if (config.carrierFreqMHz >= 5150 && config.carrierFreqMHz <= 7125) out.push(Math.min(48, bwpSize));
  // A 10 MHz FDD carrier at 15 kHz may leave the rest to another technology.
  if (config.nRB === 52 && bwpSize === 52 && config.mu === 0 && config.duplexMode === "FDD") {
    out.push(28, 32, 36, 40, 44, 48);
  }
  return out;
}

/** What Table 7.4.1.5.3-1 or the clauses around it rule out for one allocation. */
export function csiRsProblems(config: WaveformConfig, bwps: Bwp[], a: ChannelAllocation, nSym: number): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const p = a.params;
  const r = csiRsRow(p);
  const number = csiRsRowNumber(p);
  const set = csiRsSetBits(p);
  const l0 = a.startSymbol;

  if (set.length !== r.picks || set.some((bit) => bit >= r.bits)) {
    out.push({
      field: "FreqDomain",
      message: `frequencyDomainAllocation needs exactly ${r.picks} of the ${r.bits} lowest bits set for row ${number} (TS 38.211 §7.4.1.5.3).`,
    });
  }
  if (r.usesL1) {
    const l1 = Number(p.firstOfdmSymbol2 ?? 0);
    if (l1 < 2 || l1 > 12 || l1 < l0 + r.symbols) {
      out.push({
        field: "SymbL1",
        message: `Row ${number} needs its second symbol position l1 in 2–12 and after the ${r.symbols} symbols from l0 = ${l0} (TS 38.211 §7.4.1.5.3).`,
      });
    }
  }
  const last = Math.max(...csiRsSymbols(a));
  if (last >= nSym) out.push({ field: "SymbL0", message: `CSI-RS reaches symbol ${last}, past the ${nSym}-symbol slot.` });

  const bwp = bwpForAllocation(bwps, a.bwpId, "DL");
  if (bwp) {
    const base = (config.offsetToCarrier ?? 0) + bwp.startRb;
    const fit = fitCsiRsRbs(base + a.startRb, a.numRb, base, bwp.numRb);
    if (fit.startCrb !== base + a.startRb || fit.numRb !== a.numRb) {
      out.push({
        field: "StartRB/NrOfRBs",
        message: `CSI-RS starts and extends in steps of 4 RB from common RB 0, over at least ${Math.min(24, bwp.numRb)} RB (TS 38.214 §5.2.2.3.1).`,
      });
    }
    if (isTrs(p) && !trsWidths(config, bwp.numRb).includes(a.numRb)) {
      out.push({
        field: "NrOfRBs",
        message: `A tracking CSI-RS spans ${[...new Set([Math.min(52, bwp.numRb), bwp.numRb])].join(" or ")} RB of this bandwidth part (TS 38.214 §5.1.6.1.1).`,
      });
    }
  }
  if (isTrs(p)) {
    const fr2 = config.carrierFreqMHz >= 24_250;
    if (!(fr2 ? l0 <= 9 : l0 >= 4 && l0 <= 6)) {
      out.push({
        field: "SymbL0",
        message: `The two tracking symbols are l and l+4, with l in ${fr2 ? "0–9" : "4–6"} (TS 38.214 §5.1.6.1.1).`,
      });
    }
  }
  if (p.mobility && !isTrs(p) && !isZeroPower(p) && !(number === 1 || (number === 2 && csiRsDensity(p) === 1))) {
    out.push({ field: "Row", message: "CSI-RS for mobility has one port: row 1, or row 2 at density 1 (TS 38.331 CSI-RS-ResourceConfigMobility)." });
  }
  return out;
}
