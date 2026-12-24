// Blocks that RRC tells devices to keep free of their PDSCHs: RateMatchPattern of TS 38.331, TS 38.214 §5.1.4.1. One is a
// pair of bitmaps, over resource blocks and symbols, that comes back with a period of up to 40 ms, or a CORESET. In one of
// two groups, it is the DCI that says whether it counts.

import type { Bwp } from "./carrier";
import { knowsReservedResources } from "./mbs";
import { slotsPerSubframe, symbolsPerSlot, type CyclicPrefix, type Mu } from "./nr";
import { isDedicated, isForRedCap } from "./redcap";
import { CORESET_0 } from "./si";
import { ssbBlockedRbs, ssbSpansForSlot, type CellSsb } from "./ssb";
import type { ChannelAllocation, Slot, WaveformConfig } from "./types";

export type RateMatchGroup = 1 | 2;

export interface RateMatchPattern {
  id: string;
  /** The bandwidth part it is given for (PDSCH-Config). Without one it is for the whole cell (ServingCellConfig). */
  bwpId?: string;
  /** Who has it: a kind of device, or some of them by RNTI. Without this, all, and the services of MBS. */
  devices?: Bwp["devices"];
  /** The groups it is in: rateMatchPatternGroup1 and 2. In none, it always counts. */
  groups?: RateMatchGroup[];
  /** The CORESET it covers, where and when it is. The rest is for one that is bitmaps. */
  coresetId?: string;
  /** Its resource blocks, counted from the carrier's first, such as "0-19, 40". */
  blocks: string;
  /** symbolsInResourceBlock: a bit for each symbol of one slot, or of two. */
  symbols: string;
  /** periodicityAndPattern: a bit for each time that is over, and "1" for always. */
  occasions: string;
}

/** Sizes of periodicityAndPattern (TS 38.331). Without one it is n1. */
export const OCCASION_COUNTS = [1, 2, 4, 5, 8, 10, 20, 40];
const PERIOD_MS = 40;
/** maxNrofRateMatchPatterns, and the length of resourceBlocks (TS 38.331). */
export const MAX_RATE_MATCH_PATTERNS = 4;
const BITMAP_BLOCKS = 275;

/** Runs of blocks as [first, count], in order and without overlaps, or null if the text says something else. */
export function parseBlocks(text: string): [number, number][] | null {
  const parts = text.split(",").map((x) => x.trim()).filter(Boolean);
  const blocks = new Set<number>();
  for (const part of parts) {
    const [, from, to = from] = /^(\d+)\s*(?:[-–]\s*(\d+))?$/.exec(part) ?? [];
    if (from === undefined || Number(to) < Number(from) || Number(to) > 9999) return null;
    for (let rb = Number(from); rb <= Number(to); rb++) blocks.add(rb);
  }
  const runs: [number, number][] = [];
  for (const rb of [...blocks].sort((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last && last[0] + last[1] === rb) last[1]++;
    else runs.push([rb, 1]);
  }
  return runs;
}

type Timing = { mu: Mu; cyclicPrefix: CyclicPrefix };

/** Slots that the symbol bitmap spans. */
const span = (config: Timing, p: RateMatchPattern) => (p.symbols.length > symbolsPerSlot(config.cyclicPrefix) ? 2 : 1);

/** The symbols a pair of bitmaps takes in a slot. The period starts with every fourth frame. */
export function patternSymbols(config: Timing, p: RateMatchPattern, slotIndex: number): number[] {
  if (p.coresetId !== undefined || !p.occasions) return [];
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const slots = span(config, p);
  if (p.occasions[Math.floor(slotIndex / slots) % p.occasions.length] !== "1") return [];
  const own = p.symbols.slice((slotIndex % slots) * nSym, ((slotIndex % slots) + 1) * nSym);
  return [...own].flatMap((bit, l) => (bit === "1" ? [l] : []));
}

/** What is wrong with a pattern, by the field of RateMatchPattern. */
export function patternProblems(
  config: Timing & Pick<WaveformConfig, "nRB" | "offsetToCarrier">,
  bwps: Bwp[],
  coresets: { id: string }[],
  p: RateMatchPattern,
): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const report = (field: string, message: string) => out.push({ field, message });
  const bwp = p.bwpId === undefined ? undefined : bwps.find((b) => b.id === p.bwpId && b.link === "DL");
  if (p.bwpId !== undefined && !bwp) report("bwp-Id", "Its bandwidth part is not there.");
  if (p.coresetId !== undefined) {
    if (!coresets.some((c) => c.id === p.coresetId)) report("controlResourceSet", "Its CORESET is not there.");
    return out;
  }
  const runs = parseBlocks(p.blocks);
  if (!runs?.length) {
    report("resourceBlocks", "Give its resource blocks as numbers and ranges, such as 0-19, 40.");
  } else {
    const last = runs.at(-1)![0] + runs.at(-1)![1] - 1;
    if (last >= config.nRB) report("resourceBlocks", `It goes to RB ${last}, and the carrier ends with ${config.nRB - 1}.`);
    else if (bwp && (runs[0][0] < bwp.startRb || last >= bwp.startRb + bwp.numRb)) {
      report("resourceBlocks", `It takes RB ${runs[0][0]} to ${last}, and is given for “${bwp.label}”, which has ${bwp.startRb} to ${bwp.startRb + bwp.numRb - 1}.`);
    } else if (!bwp && config.offsetToCarrier + last >= BITMAP_BLOCKS) {
      report("resourceBlocks", `A pattern for the whole cell counts from Point A and reaches ${BITMAP_BLOCKS} blocks, which end with RB ${BITMAP_BLOCKS - 1 - config.offsetToCarrier} here (TS 38.331). Give it for a bandwidth part.`);
    }
  }
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  if (!/^[01]+$/.test(p.symbols) || ![nSym, 2 * nSym].includes(p.symbols.length) || !p.symbols.includes("1")) {
    report("symbolsInResourceBlock", `Its symbols are ${nSym} bits for one slot or ${2 * nSym} for two, and at least one of them is 1.`);
    return out;
  }
  if (!/^[01]+$/.test(p.occasions) || !OCCASION_COUNTS.includes(p.occasions.length) || !p.occasions.includes("1")) {
    report("periodicityAndPattern", `It has a period of ${OCCASION_COUNTS.join(", ")} times its own length, and at least one of them is on (TS 38.331).`);
    return out;
  }
  const ms = (p.occasions.length * span(config, p)) / slotsPerSubframe(config.mu);
  if (ms > PERIOD_MS || !Number.isInteger(PERIOD_MS / ms)) {
    report("periodicityAndPattern", `Its period is ${ms} ms. It has to fit into ${PERIOD_MS} ms a whole number of times (TS 38.214 §5.1.4.1).`);
  }
  return out;
}

/** The patterns that the device or the service of a PDSCH has for its bandwidth part. */
export function patternsKnownTo(config: Pick<WaveformConfig, "redCap" | "rateMatchPatterns">, bwps: Bwp[], pdsch: ChannelAllocation): RateMatchPattern[] {
  if (!config.rateMatchPatterns?.length || !knowsReservedResources(pdsch.params)) return [];
  const has = ({ devices }: RateMatchPattern) => {
    if (devices === undefined) return true;
    if (!isDedicated(pdsch)) return false;
    return typeof devices === "string" ? (devices === "redcap") === isForRedCap(config.redCap, bwps, pdsch) : devices.includes(Number(pdsch.params.rnti ?? 1));
  };
  return config.rateMatchPatterns.filter((p) => (p.bwpId === undefined || p.bwpId === pdsch.bwpId) && has(p));
}

/** The groups that a PDSCH's grant can turn on and off: those its device has a pattern in. */
export const groupsOf = (patterns: RateMatchPattern[]): RateMatchGroup[] =>
  ([1, 2] as const).filter((g) => patterns.some((p) => p.groups?.includes(g)));

/** The groups a grant turns on. Without a choice it is both. */
export const groupsTurnedOn = ({ params }: Pick<ChannelAllocation, "params">): RateMatchGroup[] =>
  ([1, 2] as const).filter((g) => String(params.rateMatchGroups ?? "1 2").includes(String(g)));

/** Formats with a rate matching indicator (TS 38.212 §7.3.1.2.2, §7.3.1.2.3, §7.3.1.5.3). For the others every pattern counts. */
const hasIndicator = (format: string | undefined) => format === undefined || ["1_1", "1_2", "4_2"].includes(format);

/**
 * Whether a PDSCH keeps off a pattern that its device has. `format` is of the DCI that schedules it; without one it is
 * taken to be semi-persistent and activated by a format 1_1.
 */
export const isInForce = (p: RateMatchPattern, pdsch: Pick<ChannelAllocation, "params">, format: string | undefined): boolean =>
  !p.groups?.length || !hasIndicator(format) || p.groups.some((g) => groupsTurnedOn(pdsch).includes(g));

/** Blocks and symbols of a slot that a PDSCH keeps off because of pairs of bitmaps. */
export function reservedBlocks(config: WaveformConfig, bwps: Bwp[], slotIndex: number, pdsch: ChannelAllocation, format: string | undefined): { runs: [number, number][]; symbols: number[] }[] {
  return patternsKnownTo(config, bwps, pdsch)
    .filter((p) => isInForce(p, pdsch, format))
    .map((p) => ({ runs: parseBlocks(p.blocks) ?? [], symbols: patternSymbols(config, p, slotIndex) }))
    .filter(({ runs, symbols }) => runs.length && symbols.length);
}

/** The patterns once these bandwidth parts and CORESETs are what is left. CORESET#0 is not among those. */
export const patternsWithin = (patterns: RateMatchPattern[], bwps: Bwp[], coresets: { id: string }[]): RateMatchPattern[] =>
  patterns.filter((p) => (p.bwpId === undefined || bwps.some((b) => b.id === p.bwpId)) && (p.coresetId === undefined || p.coresetId === CORESET_0 || coresets.some((c) => c.id === p.coresetId)));

/** A pattern that keeps the data of normal devices off an SSB, and as little else as one pattern can. */
export function patternAround(config: WaveformConfig, ssb: CellSsb, id: string): RateMatchPattern | null {
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const perMs = slotsPerSubframe(config.mu);
  // An SSB comes back after 160 ms at most.
  const used = new Map<number, Set<number>>();
  for (let slot = 0; slot < 160 * perMs; slot++) {
    const symbols = ssbSpansForSlot(config, ssb, slot, "assumed").flatMap((s) => s.symbols);
    if (symbols.length) used.set(slot, new Set(symbols));
  }
  if (!used.size) return null;
  let best: { cost: number; symbols: string; occasions: string } | null = null;
  for (const slots of [1, 2]) {
    for (const count of OCCASION_COUNTS) {
      const ms = (slots * count) / perMs;
      if (ms > PERIOD_MS || !Number.isInteger(PERIOD_MS / ms)) continue;
      const symbols = Array<string>(slots * nSym).fill("0");
      const occasions = Array<string>(count).fill("0");
      for (const [slot, own] of used) {
        occasions[Math.floor(slot / slots) % count] = "1";
        for (const l of own) symbols[(slot % slots) * nSym + l] = "1";
      }
      const ones = (bits: string[]) => bits.filter((b) => b === "1").length;
      // How much of the time is lost to it. Of two that are as good, the first has the shorter period.
      const cost = (ones(symbols) * ones(occasions)) / ms;
      if (!best || cost < best.cost - 1e-9) best = { cost, symbols: symbols.join(""), occasions: occasions.join("") };
    }
  }
  if (!best) return null;
  const { startRb, numRb } = ssbBlockedRbs(config, ssb);
  return { id, devices: "normal", blocks: `${startRb}-${startRb + numRb - 1}`, symbols: best.symbols, occasions: best.occasions };
}

/** The pairs of bitmaps that cover something in a slot, whoever has them. */
export const patternsInSlot = (config: WaveformConfig, slot: Pick<Slot, "index">): { pattern: RateMatchPattern; runs: [number, number][]; symbols: number[] }[] =>
  (config.rateMatchPatterns ?? []).flatMap((pattern) => {
    const symbols = patternSymbols(config, pattern, slot.index);
    const runs = parseBlocks(pattern.blocks);
    return symbols.length && runs?.length && pattern.coresetId === undefined ? [{ pattern, runs, symbols }] : [];
  });
