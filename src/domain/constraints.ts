import { slotFormat, symbolsPerSlot } from "./nr";
import { bwpForAllocation, type Bwp } from "./carrier";
import { csiRsSpan, fitCsiRsRbs } from "./csirs";
import { dciCount } from "./grants";
import { fitPrsRbs, fitPrsSymbols, prsComb } from "./prs";
import { pucchFormat, pucchRbSizes, pucchSymbolRange } from "./pucch";
import { isInterlaced, rbSetsCovered, rbSetsInBwp } from "./rbSets";
import { redCapMaxLayers } from "./redcap";
import { allocatedVrbs, bitsToHex, coresetGridOffset, coresetGroups, draggedRbgs, isCoreset0, isType0 } from "./scheduling";
import { srsBandwidth, srsSettings } from "./srs";
import { channelDef, type ChannelAllocation, type ChannelType, type Slot, type WaveformConfig } from "./types";

/**
 * Placement rules per channel. A pragmatic encoding of where each channel is
 * legally allowed to sit on the grid — enough to keep the editor honest.
 */
export interface ChannelConstraint {
  /** If set, numSymbols is locked to this value. */
  fixedSymbols?: number;
  minSymbols: number;
  maxSymbols: number;
  /** If set, startSymbol must snap to one of these (relative to slot start). */
  allowedStartSymbols?: number[];
  /** If set, numRb is locked to this value (clamped to grid). */
  fixedRb?: number;
  minRb: number;
  /** RB placement/size granularity (start and length are multiples of this). */
  rbStep: number;
}

const CONSTRAINTS: Record<ChannelType, ChannelConstraint> = {
  // SSB: 4 symbols × 20 RB, starting at fixed positions (Case A/C first slot).
  SSB: { fixedSymbols: 4, minSymbols: 4, maxSymbols: 4, allowedStartSymbols: [2, 8], fixedRb: 20, minRb: 20, rbStep: 1 },
  // PDCCH CORESET: 1–3 symbols, frequency in multiples of 6 RB.
  PDCCH: { minSymbols: 1, maxSymbols: 3, minRb: 6, rbStep: 6 },
  "PDCCH-DMRS": { minSymbols: 1, maxSymbols: 3, minRb: 6, rbStep: 6 },
  PDSCH: { minSymbols: 1, maxSymbols: 14, minRb: 1, rbStep: 1 },
  // `resolveAllocation` sizes these two, PUCCH and SRS: their steps are not counted from the BWP or depend on more.
  "CSI-RS": { minSymbols: 1, maxSymbols: 14, minRb: 1, rbStep: 1 },
  PRS: { minSymbols: 2, maxSymbols: 12, minRb: 1, rbStep: 1 },
  PRACH: { minSymbols: 1, maxSymbols: 14, minRb: 1, rbStep: 1 },
  PUSCH: { minSymbols: 1, maxSymbols: 14, minRb: 1, rbStep: 1 },
  PUCCH: { minSymbols: 1, maxSymbols: 14, minRb: 1, rbStep: 1 },
  SRS: { minSymbols: 1, maxSymbols: 14, minRb: 1, rbStep: 1 },
};

export function constraintFor(type: ChannelType): ChannelConstraint {
  return CONSTRAINTS[type];
}

/**
 * The contiguous symbol window [start, end) in which a channel of this link may
 * be placed within the given slot, or null if it may not be placed at all.
 * Flexible symbols are open to both links (TS 38.213 §11.1).
 */
export function symbolWindow(config: WaveformConfig, slot: Slot, type: ChannelType): [number, number] | null {
  const N = symbolsPerSlot(config.cyclicPrefix);
  const link = channelDef(type).link;
  if (config.duplexMode === "FDD") return [0, N];
  switch (slot.direction) {
    case "D":
      return link === "DL" ? [0, N] : null;
    case "U":
      return link === "UL" ? [0, N] : null;
    case "F":
      return [0, N];
    case "S": {
      const { downlink, uplink } = slotFormat(config, slot.index);
      const window: [number, number] = link === "DL" ? [0, N - uplink] : [downlink, N];
      return window[0] < window[1] ? window : null;
    }
  }
}

/** The part of a slot meant for a channel's own link, or its whole window where nothing is. */
export function ownWindow(config: WaveformConfig, slot: Slot, type: ChannelType): [number, number] | null {
  const window = symbolWindow(config, slot, type);
  if (!window || config.duplexMode === "FDD" || slot.direction !== "S") return window;
  const { downlink, uplink } = slotFormat(config, slot.index);
  const N = symbolsPerSlot(config.cyclicPrefix);
  const own: [number, number] = channelDef(type).link === "DL" ? [0, downlink] : [N - uplink, N];
  return own[0] < own[1] ? own : window;
}

export function isAllowedInSlot(config: WaveformConfig, slot: Slot, type: ChannelType): boolean {
  return symbolWindow(config, slot, type) !== null;
}

function snapStep(v: number, step: number): number {
  return Math.round(v / step) * step;
}
function nearest(values: number[], target: number): number | undefined {
  if (values.length === 0) return undefined;
  return values.reduce((best, v) => (Math.abs(v - target) < Math.abs(best - target) ? v : best));
}
function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** First BWP-relative RB on a channel's frequency grid. */
export function rbGridOrigin(config: WaveformConfig, type: ChannelType, bwpStartRb: number): number {
  return type === "PDCCH" || type === "PDCCH-DMRS" ? coresetGridOffset((config.offsetToCarrier ?? 0) + bwpStartRb) : 0;
}

/**
 * RBs that a CORESET described by its PDCCH alone needs for the DCIs: whole groups
 * of six, and enough of them that the interleaver comes out even — N_REG/(L·R)
 * must be an integer (TS 38.211 §7.3.2.2).
 */
export function coresetWidth(slot: Slot, pdcch: ChannelAllocation, slots?: Slot[]): number {
  const p = pdcch.params;
  const duration = Number(p.coresetDuration ?? 2);
  const dcis = dciCount(slots, slot, pdcch);
  const cces = Number(p.cceStart ?? 0) + Number(p.aggregationLevel ?? 4) * Math.max(1, dcis);
  const step =
    String(p.cceRegMappingType ?? "interleaved") === "interleaved"
      ? Number(p.regBundleSize ?? 6) * Number(p.interleaverSize ?? 2)
      : 1;
  let numRb = Math.max(6, Math.ceil(Math.max(Number(p.coresetRb ?? 0), (6 * cces) / duration) / 6) * 6);
  // Six consecutive widths cover every (L, R) the spec allows.
  for (let i = 0; i < 6 && (numRb * duration) % step !== 0; i++) numRb += 6;
  return numRb;
}

/**
 * Clamp/snap an allocation to its channel's legal region within the slot.
 *
 * Frequency is clamped to the allocation's **bandwidth part**, since startRb is
 * BWP-relative. With no BWP list supplied the carrier is used, which keeps the
 * single-full-carrier-BWP case behaving identically.
 */
export function clampAllocation(
  config: WaveformConfig,
  slot: Slot,
  alloc: ChannelAllocation,
  bwps: Bwp[] = [],
): ChannelAllocation {
  const c = constraintFor(alloc.type);
  const N = symbolsPerSlot(config.cyclicPrefix);
  const win = symbolWindow(config, slot, alloc.type) ?? [0, N];
  const [ws, we] = win;
  const winLen = we - ws;

  // Symbols
  let numSymbols = c.fixedSymbols ?? clampNum(alloc.numSymbols, c.minSymbols, Math.min(c.maxSymbols, winLen));
  numSymbols = Math.min(numSymbols, winLen);
  let startSymbol: number;
  if (c.allowedStartSymbols) {
    const fits = c.allowedStartSymbols.filter((s) => s >= ws && s + numSymbols <= we);
    startSymbol = nearest(fits, alloc.startSymbol) ?? ws;
  } else {
    startSymbol = clampNum(alloc.startSymbol, ws, we - numSymbols);
  }

  // CORESET#0 is where the MIB has it: not on the groups of six of the others.
  if (alloc.type === "PDCCH" && isCoreset0(alloc)) return { ...alloc, startSymbol, numSymbols };

  // Resource blocks — bounded by the BWP the allocation belongs to.
  const bwp = bwpForAllocation(bwps, alloc.bwpId, channelDef(alloc.type).link);
  const nRB = bwp?.numRb ?? config.nRB;
  // Where the channel's RB grid starts. A CORESET's groups of six are counted
  // from common RB 0, not from the BWP (TS 38.213 §10.1).
  const origin = rbGridOrigin(config, alloc.type, bwp?.startRb ?? 0);
  let numRb = c.fixedRb ?? Math.max(c.minRb, snapStep(alloc.numRb, c.rbStep));
  const room = Math.max(Math.min(c.minRb, nRB), Math.floor((nRB - origin) / c.rbStep) * c.rbStep);
  numRb = clampNum(numRb, Math.min(c.minRb, nRB), room);
  // Clamp, then floor onto the grid: flooring only moves down, so it stays in
  // bounds, where rounding after the clamp could step past the edge.
  const wanted = origin + snapStep(alloc.startRb - origin, c.rbStep);
  const last = Math.max(0, nRB - numRb);
  const startRb = Math.max(
    Math.min(origin, last),
    origin + Math.floor((clampNum(wanted, 0, last) - origin) / c.rbStep) * c.rbStep,
  );

  return { ...alloc, startSymbol, numSymbols, startRb, numRb, bwpId: bwp?.id ?? alloc.bwpId };
}

/**
 * Channels whose footprint is fully determined (both time and frequency) and so
 * are placed by position ("stamp"), not by drawing an arbitrary rectangle.
 */
export function isFixedFootprint(type: ChannelType): boolean {
  return type === "PDCCH" || type === "PDCCH-DMRS" || type === "SSB" || type === "SRS";
}

/** Whether a channel can be made longer and wider by dragging, or its settings alone say how many symbols and blocks it has. */
export function resizable(config: WaveformConfig, a: ChannelAllocation): { symbols: boolean; blocks: boolean } {
  if (isFixedFootprint(a.type)) return { symbols: false, blocks: false };
  const oneSize = a.type === "PUCCH" && !isInterlaced(a) && pucchRbSizes(pucchFormat(a.params), config.carrierFreqMHz).length === 1;
  return { symbols: a.type !== "CSI-RS", blocks: !oneSize };
}

/** Whether a bitmap says which blocks a PDSCH or PUSCH has (resource allocation type 0), so that they are not set as a start and a length. */
export const hasRbgBitmap = (a: ChannelAllocation): boolean =>
  (a.type === "PDSCH" || a.type === "PUSCH") && isType0(a) && /[1-9a-fA-F]/.test(String(a.params.rbgBitmap ?? ""));

/** An allocation dragged to another place. It still has to go through `resolveAllocation`. */
export function dragged(
  config: WaveformConfig,
  a: ChannelAllocation,
  to: Pick<ChannelAllocation, "startSymbol" | "numSymbols" | "startRb" | "numRb">,
  bwps: Bwp[],
): ChannelAllocation {
  if (!hasRbgBitmap(a)) return { ...a, ...to };
  const bwp = bwpForAllocation(bwps, a.bwpId, channelDef(a.type).link);
  const bits = draggedRbgs(a, to, (config.offsetToCarrier ?? 0) + (bwp?.startRb ?? 0), bwp?.numRb ?? config.nRB);
  return { ...a, ...to, params: { ...a.params, rbgBitmap: bitsToHex(bits) } };
}

/**
 * Fully resolve an allocation to what it will actually become on the grid:
 * channel-specific derivation (the CORESET's extent, from its bitmap or from the
 * DCIs it carries; the symbols of a CSI-RS row; the bandwidth of an SRS) followed by clamping/snapping to the legal region. Used by
 * both the store (on commit) and the grid (for the live drag preview) so the
 * preview is always exactly what gets created. `slots` is the whole waveform: a
 * PDCCH can carry DCIs for channels of later slots. A PDCCH in a CORESET of the
 * waveform has to go through `inCoreset` first (`coresets.ts`).
 */
export function resolveAllocation(
  config: WaveformConfig,
  slot: Slot,
  alloc: ChannelAllocation,
  bwps: Bwp[] = [],
  slots?: Slot[],
): ChannelAllocation {
  let a = { ...alloc };
  if (a.type === "PDCCH" || a.type === "PDCCH-DMRS") {
    // A CORESET can begin on any symbol from which it ends within the slot (TS 38.213 §10.1): `clampAllocation` sees to it.
    a = { ...a, startSymbol: Number(a.startSymbol ?? 0), numSymbols: Number(a.params.coresetDuration ?? 2) };
    if (/[1-9a-fA-F]/.test(String(a.params.freqDomainResources ?? ""))) {
      // An explicit bitmap places the CORESET; the rectangle is its outline.
      const bwp = bwpForAllocation(bwps, a.bwpId, "DL");
      const bits = coresetGroups(a, bwps, config.offsetToCarrier ?? 0);
      const first = bits.indexOf(1);
      if (first >= 0) {
        a.startRb = rbGridOrigin(config, a.type, bwp?.startRb ?? 0) + 6 * first;
        a.numRb = 6 * (bits.lastIndexOf(1) - first + 1);
      }
    } else if (a.coresetId === undefined) {
      a.numRb = coresetWidth(slot, a, slots);
    }
  }
  if (hasRbgBitmap(a)) {
    const bwp = bwpForAllocation(bwps, a.bwpId, channelDef(a.type).link);
    const rbs = allocatedVrbs(a, (config.offsetToCarrier ?? 0) + (bwp?.startRb ?? 0), bwp?.numRb ?? config.nRB);
    if (rbs.length) a = { ...a, startRb: rbs[0], numRb: rbs[rbs.length - 1] - rbs[0] + 1 };
  }
  if (a.type === "CSI-RS") {
    const bwp = bwpForAllocation(bwps, a.bwpId, "DL");
    const base = (config.offsetToCarrier ?? 0) + (bwp?.startRb ?? 0);
    const fit = fitCsiRsRbs(base + a.startRb, a.numRb, base, bwp?.numRb ?? config.nRB);
    a = { ...a, startRb: fit.startCrb - base, numRb: fit.numRb };
    a = { ...a, numSymbols: csiRsSpan(a) };
  }
  if (a.type === "PRS") {
    const [start, end] = symbolWindow(config, slot, a.type) ?? [0, symbolsPerSlot(config.cyclicPrefix)];
    const room = bwpForAllocation(bwps, a.bwpId, "DL")?.numRb ?? config.nRB;
    a = { ...a, numRb: fitPrsRbs(a.numRb, room), numSymbols: fitPrsSymbols(prsComb(a.params), a.numSymbols, end - start) };
  }
  if (isInterlaced(a)) {
    // Whole RB sets: a PUCCH is in one, a PUSCH in several next to each other.
    const bwp = bwpForAllocation(bwps, a.bwpId, "UL");
    const covered = a.type === "PUCCH"
      ? rbSetsCovered(rbSetsInBwp(config, bwp), a.startRb + Math.floor(a.numRb / 2), 1)
      : rbSetsCovered(rbSetsInBwp(config, bwp), a.startRb, a.numRb);
    const last = covered[covered.length - 1];
    if (last) a = { ...a, startRb: covered[0].start, numRb: last.start + last.size - covered[0].start };
    if (a.type === "PUCCH") a.numSymbols = clampNum(a.numSymbols, ...pucchSymbolRange(pucchFormat(a.params)));
  } else if (a.type === "PUCCH") {
    const format = pucchFormat(a.params);
    const [fewest, most] = pucchSymbolRange(format);
    const room = bwpForAllocation(bwps, a.bwpId, "UL")?.numRb ?? config.nRB;
    const sizes = pucchRbSizes(format, config.carrierFreqMHz).filter((n) => n <= room);
    a = { ...a, numSymbols: clampNum(a.numSymbols, fewest, most), numRb: nearest(sizes, a.numRb) ?? 1 };
  }
  if (a.type === "SRS") {
    // The outline is the whole bandwidth of C-SRS. What it sends on each symbol may be a part of that.
    a = { ...a, numSymbols: srsSettings(a.params).symbols, numRb: srsBandwidth(a.params) };
  }
  // A RedCap device cannot be configured for more layers than it has.
  const most = redCapMaxLayers(config.redCap, a);
  if (most !== undefined && (a.type === "PDSCH" || a.type === "PUSCH") && Number(a.params.maxMimoLayers ?? 4) > most) {
    a = { ...a, params: { ...a.params, maxMimoLayers: Math.max(most, a.type === "PDSCH" ? Number(a.params.numLayers ?? 1) : 1) } };
  }
  return clampAllocation(config, slot, a, bwps);
}
