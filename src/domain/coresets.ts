// CORESETs: the blocks and symbols that PDCCHs can be in (TS 38.211 §7.3.2.2, TS 38.331 ControlResourceSet).
//
// They are set up once for the waveform, like bandwidth parts, and a PDCCH says which one it is in
// (`coresetId`). Everything else that reads a PDCCH finds the CORESET's values in the PDCCH's own
// parameters: `inCoreset` puts them there, and `resolveCoresets` does so whenever the waveform changes. The
// list is what counts, the copies only follow it.
//
// CORESET#0 is not in the list, because the MIB describes it. A PDCCH can be in it all the same
// (`CORESET_0`), and `allCoresets` has it where the bandwidth parts have room for it.
//
// A PDCCH without a `coresetId` describes a CORESET of its own. Recipes do that, and so do documents
// before version 2.1. `withCoresets` makes a list of what such PDCCHs describe.

import { allocationCarrierRb, bwpForAllocation, type Bwp } from "./carrier";
import { CHANNEL_PARAMS, defaultParams, resolveSpec, type ParamMap } from "./channelParams";
import { resolveAllocation } from "./constraints";
import { dciCount, dciRntis, grantLinks } from "./grants";
import { slotsPerFrame } from "./nr";
import { isDedicated, rntiInBwp } from "./redcap";
import { coresetGroups, coresetRbs, coresetRuns, hasWideDmrs, isCoreset0, pdcchPlaceOf, pdcchsCollide } from "./scheduling";
import { monitoredCces } from "./searchSpace";
import { CORESET_0, coreset0Bwp, coreset0Params, siInstancesForSlot, type SiInstance } from "./si";
import type { ChannelAllocation, Coreset, Slot, Waveform, WaveformConfig } from "./types";

/** The settings of a CORESET. Its place, `coresetRb` included, is not among them. */
export const CORESET_PARAMS = CHANNEL_PARAMS.PDCCH.filter((spec) => spec.group === "CORESET" && spec.key !== "coresetRb");
const KEYS = CORESET_PARAMS.map((spec) => spec.key);

/** controlResourceSetId goes from 1: 0 is the CORESET of the MIB. From 12 on they need two values of coresetPoolIndex, so those come last. */
const NUMBERS = Array.from({ length: 15 }, (_, i) => i + 1);

/** 96 blocks on two symbols are 32 CCEs, as many as a device has to monitor at any spacing up to 120 kHz (TS 38.213 Table 10.1-3). */
const DEFAULT_WIDTH = 96;

export const coresetNumber = (params: ParamMap): number => Number(params.coresetId ?? 1);
export const coresetName = (params: ParamMap): string => `CORESET ${coresetNumber(params)}`;

/** The CCEs a PDCCH is on, and with its CORESET before them where it is, in few words. */
export const cceRange = ({ params }: ChannelAllocation): string => `CCE ${Number(params.cceStart ?? 0)}+${Number(params.aggregationLevel ?? 4)}`;
export const pdcchPlace = (pdcch: ChannelAllocation): string => `${coresetName(pdcch.params)} · ${cceRange(pdcch)}`;

/** A CORESET as a PDCCH that has all of it, for whatever asks about blocks. */
export function wholeCoreset(c: Coreset): ChannelAllocation {
  const { id, bwpId, startRb, numRb, params } = c;
  return { id, type: "PDCCH", coresetId: id, bwpId, startRb, numRb, startSymbol: 0, numSymbols: Number(params.coresetDuration ?? 2), params };
}

export const cceCount = (config: WaveformConfig, bwps: Bwp[], pdcch: ChannelAllocation): number =>
  Math.floor((coresetRbs(pdcch, bwps, config.offsetToCarrier).length * pdcch.numSymbols) / 6);

/**
 * CORESET#0 as each downlink bandwidth part has it, if all of it is inside and the numerology is the same: only
 * then can a device in that part use it (TS 38.213 §10). None without SIB1, which is what the MIB has it for.
 */
export function coreset0In({ config, bwps, si, ssb }: Pick<Waveform, "config" | "bwps" | "si" | "ssb">): Coreset[] {
  const place = coreset0Bwp(config, si.sib1, ssb);
  if (!place) return [];
  const params = coreset0Params(config, si.sib1.coreset0.nSymb);
  return bwps
    .filter((b) => b.link === "DL" && b.mu === place.mu && b.cyclicPrefix === place.cyclicPrefix)
    .filter((b) => b.startRb <= place.startRb && place.startRb + place.numRb <= b.startRb + b.numRb)
    .map((b) => ({ id: CORESET_0, bwpId: b.id, startRb: place.startRb - b.startRb, numRb: place.numRb, params }));
}

/** Every CORESET that a PDCCH can be in. CORESET#0 comes last, once for each bandwidth part that has it. */
export const allCoresets = (wf: Waveform): Coreset[] => [...wf.coresets, ...coreset0In(wf)];

/** The CORESET that a PDCCH is in. Only CORESET#0 can be in several bandwidth parts, and is the PDCCH's own then. */
export function coresetOf(a: ChannelAllocation, coresets: Coreset[]): Coreset | undefined {
  if (a.type !== "PDCCH" || a.coresetId === undefined) return undefined;
  const same = coresets.filter(({ id }) => id === a.coresetId);
  return same.find((c) => c.bwpId === a.bwpId) ?? same[0];
}

/** Each CORESET once, for choosing one: CORESET#0 as this bandwidth part has it, if it does. */
export const coresetChoices = (wf: Waveform, bwpId?: string): Coreset[] => {
  const [own] = coreset0In(wf).sort((a, b) => Number(b.bwpId === bwpId) - Number(a.bwpId === bwpId));
  return own ? [...wf.coresets, own] : wf.coresets;
};

/** A CORESET that is used in a slot, by its place on the carrier, and the PDCCHs in it: system information's, then the author's. */
export interface UsedCoreset {
  id: string;
  name: string;
  /** Not for CORESET#0, which can be in several. */
  bwpId?: string;
  startRb: number;
  numRb: number;
  si: SiInstance[];
  pdcchs: ChannelAllocation[];
}

/** The CORESETs with a PDCCH in this slot, CORESET#0 first and then as in the list. */
export function usedCoresets(wf: Waveform, slot: Slot): UsedCoreset[] {
  const { config, bwps, coresets, si, ssb } = wf;
  const pdcchsOf = (id: string) => slot.allocations.filter((a) => a.type === "PDCCH" && a.coresetId === id);
  const place0 = coreset0Bwp(config, si.sib1, ssb);
  const zero = place0 && {
    id: CORESET_0, name: coresetName(coreset0Params(config, si.sib1.coreset0.nSymb)), startRb: place0.startRb, numRb: place0.numRb,
    si: siInstancesForSlot(config, si, ssb, slot.index).filter((inst) => inst.inSlot.pdcch), pdcchs: pdcchsOf(CORESET_0),
  };
  const listed = coresets.map((c) => ({ id: c.id, name: coresetName(c.params), bwpId: c.bwpId, ...allocationCarrierRb(bwps, c, "DL"), si: [], pdcchs: pdcchsOf(c.id) }));
  return [...(zero ? [zero] : []), ...listed].filter((c) => c.si.length + c.pdcchs.length > 0);
}

/** The PDCCHs of system information in this slot. They are in CORESET#0, next to those placed there. */
export const siPdcchs = ({ config, si, ssb }: Pick<Waveform, "config" | "si" | "ssb">, slot: Slot): ChannelAllocation[] =>
  siInstancesForSlot(config, si, ssb, slot.index).filter((inst) => inst.inSlot.pdcch).map((inst) => inst.pdcch);

/** A PDCCH with the values of the CORESET it is in. */
export function inCoreset(a: ChannelAllocation, coresets: Coreset[]): ChannelAllocation {
  const c = coresetOf(a, coresets);
  if (!c) return a;
  const params: ParamMap = { ...a.params, ...c.params, coresetRb: c.numRb };
  for (const key of [...KEYS, "coreset0"]) if (!(key in c.params)) delete params[key];
  return { ...a, bwpId: c.bwpId, startRb: c.startRb, numRb: c.numRb, params };
}

const sameParams = (a: ParamMap, b: ParamMap) => a === b || (Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((key) => a[key] === b[key]));

/**
 * Every PDCCH as its CORESET is now. One that describes a CORESET of its own is as wide as its DCIs need, so
 * adding a channel changes it, maybe in another slot. Slots where nothing changes stay the same objects.
 */
export function resolveCoresets(config: WaveformConfig, slots: Slot[], bwps: Bwp[] = [], coresets: Coreset[] = []): Slot[] {
  return slots.map((slot) => {
    let changed = false;
    const allocations = slot.allocations.map((a) => {
      if (a.type !== "PDCCH") return a;
      const b = resolveAllocation(config, slot, inCoreset(a, coresets), bwps, slots);
      const same = (["startSymbol", "numSymbols", "startRb", "numRb", "bwpId"] as const).every((k) => a[k] === b[k]) && sameParams(a.params, b.params);
      changed ||= !same;
      return same ? a : b;
    });
    return changed ? { ...slot, allocations } : slot;
  });
}

/** A CORESET where it can be: whole groups of six inside its bandwidth part, or in the first one if its own is gone. */
export function fitCoreset(config: WaveformConfig, bwps: Bwp[], c: Coreset): Coreset {
  const anywhere: Slot = { id: "", index: 0, direction: "D", allocations: [] };
  const { bwpId = c.bwpId, startRb, numRb } = resolveAllocation(config, anywhere, wholeCoreset(c), bwps);
  return bwpId === c.bwpId && startRb === c.startRb && numRb === c.numRb ? c : { ...c, bwpId, startRb, numRb };
}

/** The CORESETs after a change of the bandwidth parts. What was in one that is gone goes with it, unless a PDCCH is in it. */
export function fitCoresets(config: WaveformConfig, bwps: Bwp[], coresets: Coreset[], slots: Slot[]): Coreset[] {
  const used = new Set(slots.flatMap((slot) => slot.allocations.map((a) => a.coresetId)));
  return coresets.filter((c) => used.has(c.id) || bwps.some((b) => b.id === c.bwpId)).map((c) => fitCoreset(config, bwps, c));
}

/**
 * The numbers that no CORESET has. To a device it is what tells them apart, in all its bandwidth parts (TS 38.331).
 * Different devices could have the same, but then nobody could tell them apart in the editor, so here each has its own.
 */
export function freeNumbers(taken: Coreset[]): number[] {
  const used = new Set(taken.map((c) => coresetNumber(c.params)));
  return NUMBERS.filter((n) => !used.has(n));
}

/** The number for a new CORESET: the one wanted, or the first that is free. */
function freeNumber(taken: Coreset[], wanted?: number): number {
  const free = freeNumbers(taken);
  return wanted && free.includes(wanted) ? wanted : (free[0] ?? (wanted || 1));
}

/** The CORESETs of a document, where several could have the same number until the editor kept them apart: the first keeps it. */
export function withOwnNumbers(coresets: Coreset[], warnings: string[]): Coreset[] {
  const seen: Coreset[] = [];
  return coresets.map((c) => {
    const number = coresetNumber(c.params);
    const taken = seen.some((other) => coresetNumber(other.params) === number);
    // One further down can have the number that is free so far.
    const [free] = taken ? freeNumbers([...seen, ...coresets]) : [];
    const own = free === undefined ? c : { ...c, params: { ...c.params, coresetId: free } };
    if (own !== c) warnings.push(`Two CORESETs had the number ${number}. The one from RB ${c.startRb} on is CORESET ${free} now.`);
    seen.push(own);
    return own;
  });
}

const defaults = (): ParamMap => {
  const all = defaultParams("PDCCH");
  return Object.fromEntries(KEYS.filter((key) => key in all).map((key) => [key, all[key]]));
};

export function defaultCoreset(id: string, config: WaveformConfig, bwps: Bwp[], bwp: Bwp, others: Coreset[]): Coreset {
  return fitCoreset(config, bwps, {
    id, bwpId: bwp.id, startRb: 0, numRb: Math.min(DEFAULT_WIDTH, bwp.numRb), params: { ...defaults(), coresetId: freeNumber(others) },
  });
}

/** The symbols at which a device looks for this PDCCH, the first in the highest of 16 bits. */
export const monitoredSymbols = (params: ParamMap) => parseInt(String(params.monitoringSymbolsInSlot ?? "8000").padEnd(4, "0").slice(0, 4), 16) || 0;
export const symbolBit = (symbol: number) => 0x8000 >> symbol;
const toBitmap = (bits: number) => bits.toString(16).padStart(4, "0");

/** The search space of a PDCCH that moved to another symbol, if the author has not changed it as well. */
export function monitoringMoved(pdcch: ChannelAllocation, from: Pick<ChannelAllocation, "startSymbol" | "params">): ParamMap {
  const before = monitoredSymbols(from.params);
  if (pdcch.startSymbol === from.startSymbol || before !== monitoredSymbols(pdcch.params)) return {};
  return { monitoringSymbolsInSlot: toBitmap((before & ~symbolBit(from.startSymbol)) | symbolBit(pdcch.startSymbol)) };
}

/** Why no device looks for this PDCCH in this slot, or at its symbol, or cannot be told to look at its symbols (TS 38.213 §10.1). */
export function monitoringProblems({ params, startSymbol, numSymbols }: ChannelAllocation, slot: number, symbolsInSlot: number): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const [period, offset, duration] = [Number(params.monitoringPeriodicitySlots ?? 1), Number(params.monitoringOffsetSlots ?? 0), Number(params.searchSpaceDuration ?? 1)];
  if ((((slot - offset) % period) + period) % period >= duration) {
    out.push({ field: "monitoringSlotPeriodicityAndOffset", message: `Its search space is not monitored in slot ${slot}: the period is ${period} slots, the offset ${offset} and the duration ${duration}.` });
  }
  if (!(monitoredSymbols(params) & symbolBit(startSymbol))) {
    out.push({ field: "monitoringSymbolsWithinSlot", message: `Its search space is not monitored from symbol ${startSymbol} on, where this PDCCH starts.` });
  }
  const starts = Array.from({ length: 14 }, (_, l) => l).filter((l) => monitoredSymbols(params) & symbolBit(l));
  const late = starts.find((l) => l + numSymbols > symbolsInSlot);
  if (late !== undefined) {
    out.push({ field: "monitoringSymbolsWithinSlot", message: `Its search space is monitored from symbol ${late} on, but a CORESET of ${numSymbols} symbols does not end within the slot from there.` });
  }
  const close = starts.find((l, i) => i > 0 && l - starts[i - 1] < numSymbols);
  if (close !== undefined) {
    out.push({ field: "monitoringSymbolsWithinSlot", message: `Its search space is monitored from symbol ${close} on, before the CORESET of ${numSymbols} symbols that begins earlier is over.` });
  }
  return out;
}

/** Aggregation levels (TS 38.211 Table 7.3.2.1-1). */
const LEVELS = [16, 8, 4, 2, 1];

/** As many candidates as there are places, if a device can be told to look at that many. */
function candidates(places: number, most: number): number {
  return [0, 1, 2, 3, 4, 5, 6, 8].find((n) => n >= Math.min(places, most)) ?? most;
}

/**
 * The search space of a new PDCCH: a candidate at every place of the default CORESET, so that the device finds the
 * PDCCH in any slot and with any RNTI. With 8, 4 and 2 candidates it is within what a device can do at any spacing
 * (TS 38.213 Table 10.1-2).
 */
function searchSpaceFor(cces: number, level: number): ParamMap {
  const places = (al: number) => Math.floor(cces / al);
  return {
    nrofCandidatesAL4: candidates(places(4), 8),
    nrofCandidatesAL8: candidates(places(8), 4),
    nrofCandidatesAL16: candidates(places(16), 2),
    ...(level < 4 ? { [`nrofCandidatesAL${level}`]: candidates(places(level), 4) } : {}),
  };
}

/**
 * The first CCEs of its CORESET where a PDCCH meets no other, in an overlapping CORESET neither. At its aggregation
 * level or, without room for that, a smaller one, and where its device looks for it if any such place is free.
 */
function freePlace(wf: Waveform, slot: Slot, pdcch: ChannelAllocation): { level: number; cce: number } | undefined {
  const { config, bwps, slots, si, ssb } = wf;
  const coreset0 = coreset0Bwp(config, si.sib1, ssb);
  const placeOf = (a: ChannelAllocation, within: Bwp[], dcis: number) => pdcchPlaceOf(a, within, config.offsetToCarrier, dcis);
  // One without a DCI yet will get at least one.
  const others = [
    ...slot.allocations.filter((a) => a.type === "PDCCH" && a.id !== pdcch.id).map((a) => placeOf(a, bwps, Math.max(1, dciCount(slots, slot, a)))),
    ...siPdcchs(wf, slot).map((a) => placeOf(a, coreset0 ? [...bwps, coreset0] : bwps, 1)),
  ];
  const own = dciRntis(slots, slot, pdcch);
  const rntis = own.length > 0 ? own : [rntiInBwp(config.redCap, bwps.find((b) => b.id === pdcch.bwpId)) ?? Number(defaultParams("PDSCH").rnti)];
  const cces = cceCount(config, bwps, pdcch);
  let unwatched: { level: number; cce: number } | undefined;
  for (const level of LEVELS.filter((al) => al <= Number(pdcch.params.aggregationLevel ?? 4))) {
    const params = { ...pdcch.params, ...searchSpaceFor(cces, level), aggregationLevel: level };
    const watched = rntis.map((rnti) => monitoredCces(params, cces, level, rnti, slot.index % slotsPerFrame(config.mu)));
    for (let cce = 0; cce + level * rntis.length <= cces; cce += level) {
      const here = placeOf({ ...pdcch, params: { ...params, cceStart: cce } }, bwps, rntis.length);
      if (others.some((other) => pdcchsCollide(here, other))) continue;
      if (watched.every((from, i) => from.includes(cce + i * level))) return { level, cce };
      unwatched ??= { level, cce };
    }
  }
  return unwatched;
}

/** Whether a new PDCCH has a place in a CORESET at the start of this slot. */
export function hasRoom(wf: Waveform, slot: Slot, c: Coreset): boolean {
  const pdcch = { ...wholeCoreset(c), coresetId: c.id, params: { ...defaultParams("PDCCH"), ...c.params } };
  return freePlace(wf, slot, resolveAllocation(wf.config, slot, inCoreset(pdcch, [c]), wf.bwps)) !== undefined;
}

/** What a PDCCH gets that is new in its CORESET: a place, with the aggregation level it has room for there, and a search space. */
export function placeInCoreset(wf: Waveform, slot: Slot, pdcch: ChannelAllocation): ParamMap {
  const cces = cceCount(wf.config, wf.bwps, pdcch);
  const wanted = Number(pdcch.params.aggregationLevel ?? 4);
  // In a full CORESET it goes on top of another, and the validator says so.
  const { level, cce } = freePlace(wf, slot, pdcch) ?? { level: LEVELS.find((al) => al <= wanted && al <= cces) ?? wanted, cce: 0 };
  return { aggregationLevel: level, cceStart: cce, ...searchSpaceFor(cces, level) };
}

/** The waveform with the CORESETs in its list that PDCCHs describe themselves. Those that are the same are one. */
export function withCoresets(wf: Waveform): Waveform {
  const known = new Set(wf.coresets.map((c) => c.id));
  const coresets = [...wf.coresets];
  const found = new Map<string, Coreset>();
  const adopt = (a: ChannelAllocation): ChannelAllocation => {
    if (a.type !== "PDCCH" || a.coresetId === CORESET_0 || (a.coresetId !== undefined && known.has(a.coresetId))) return a;
    const params = { ...defaults(), ...Object.fromEntries(KEYS.filter((key) => a.params[key] !== undefined).map((key) => [key, a.params[key]])) };
    const bwpId = bwpForAllocation(wf.bwps, a.bwpId, "DL")?.id ?? a.bwpId ?? "";
    // The number alone does not make it another CORESET: until there was a list, nobody looked at it.
    const key = JSON.stringify([bwpId, a.startRb, a.numRb, KEYS.filter((k) => k !== "coresetId").map((k) => params[k] ?? (k === "rateMatchCoreset" ? true : null))]);
    let coreset = found.get(key);
    if (!coreset) {
      let n = coresets.length + 1;
      while (known.has(`coreset-${n}`)) n++;
      const id = `coreset-${n}`;
      coreset = { id, bwpId, startRb: a.startRb, numRb: a.numRb, params: { ...params, coresetId: freeNumber(coresets, coresetNumber(params)) } };
      known.add(id);
      coresets.push(coreset);
      found.set(key, coreset);
    }
    return inCoreset({ ...a, coresetId: coreset.id }, [coreset]);
  };
  const slots = wf.slots.map((slot) => (slot.allocations.some((a) => a.type === "PDCCH") ? { ...slot, allocations: slot.allocations.map(adopt) } : slot));
  return coresets.length === wf.coresets.length ? wf : { ...wf, coresets, slots };
}

/** The waveform with every PDCCH as its CORESET is. One whose CORESET is gone, such as a copy made before, brings it back. */
export function settled(wf: Waveform): Waveform {
  return withCoresets({ ...wf, slots: resolveCoresets(wf.config, wf.slots, wf.bwps, allCoresets(wf)) });
}

/** What makes a CORESET one that nobody can be given. */
export function coresetProblems(pdcch: ChannelAllocation, bwps: Bwp[], offsetToCarrier: number): { field: string; message: string }[] {
  const { params, numSymbols: duration } = pdcch;
  const out: { field: string; message: string }[] = [];
  const nRb = coresetRbs(pdcch, bwps, offsetToCarrier).length;
  if (nRb === 0) out.push({ field: "frequencyDomainResources", message: "The CORESET holds no complete group of 6 RBs inside its bandwidth part." });
  if (hasWideDmrs(pdcch)) {
    // An SSB in the way is reported with the other overlaps.
    const runs = coresetRuns(pdcch, bwps, offsetToCarrier).length;
    if (runs > 4) out.push({ field: "precoderGranularity", message: `allContiguousRBs allows a CORESET of at most four separate pieces; this one has ${runs} (TS 38.213 §10.1).` });
  }
  const asked = String(params.freqDomainResources ?? "").replace(/\s+/g, "");
  const groups = [...asked].flatMap((h) => [3, 2, 1, 0].map((i) => (parseInt(h, 16) >> i) & 1));
  if (groups.lastIndexOf(1) >= coresetGroups(pdcch, bwps, offsetToCarrier).length) {
    out.push({ field: "frequencyDomainResources", message: "The bitmap selects groups of 6 RBs outside the bandwidth part." });
  }
  // Interleaved mapping requires the REG bundle size to divide the CORESET.
  if (String(params.cceRegMappingType ?? "interleaved") === "interleaved") {
    const bundle = Number(params.regBundleSize ?? 6);
    const interleaver = Number(params.interleaverSize ?? 2);
    const nReg = nRb * duration;
    if (nReg % bundle !== 0) {
      out.push({ field: "regBundleSize", message: `CORESET has ${nReg} REGs, not a multiple of the REG bundle size ${bundle}.` });
    } else if ((nReg / bundle) % interleaver !== 0) {
      out.push({ field: "interleaverSize", message: `${nReg / bundle} REG bundles is not a multiple of the interleaver size ${interleaver}.` });
    }
    if (duration !== 1 && bundle !== duration && bundle !== 6) {
      out.push({ field: "regBundleSize", message: `For a ${duration}-symbol CORESET the REG bundle size must be ${duration} or 6 (got ${bundle}).` });
    }
  }
  return out;
}

/** The settings with the REG bundle size one that the duration allows. */
export function withBundleSize(params: ParamMap): ParamMap {
  const { options } = resolveSpec(CORESET_PARAMS.find((spec) => spec.key === "regBundleSize")!, params);
  return options!.some((o) => o.value === Number(params.regBundleSize)) ? params : { ...params, regBundleSize: 6 };
}

/** Which CORESETs a device's PDCCHs are in, and what its configuration cannot have of that (TS 38.213 §10.1). */
export function deviceCoresetProblems(wf: Waveform): { slot: Slot; pdcch: ChannelAllocation; message: string }[] {
  const seen = new Map<number, Map<string, ChannelAllocation>>();
  const inSlot = new Map<string, ChannelAllocation[]>();
  const out: { slot: Slot; pdcch: ChannelAllocation; message: string }[] = [];
  for (const { data, pdcch, pdcchSlot: slot } of grantLinks(wf.slots).all) {
    if (pdcch.coresetId === undefined || !isDedicated(data)) continue;
    const rnti = Number(data.params.rnti ?? 1);
    const key = `${slot.index} ${rnti} ${pdcch.coresetId}`;
    const before = inSlot.get(key) ?? [];
    inSlot.set(key, [...before, pdcch]);
    if (before.some((other) => other.startSymbol !== pdcch.startSymbol && Math.abs(other.startSymbol - pdcch.startSymbol) < pdcch.numSymbols)) {
      out.push({ slot, pdcch, message: `RNTI ${rnti} has two PDCCHs of this CORESET whose symbols overlap in part. A device looks at a CORESET again only when it is over, or at the same symbols (TS 38.213 §10.1).` });
    }
    const own = seen.get(rnti) ?? new Map<string, ChannelAllocation>();
    seen.set(rnti, own);
    if (own.has(pdcch.coresetId)) continue;
    const number = coresetNumber(pdcch.params);
    if ([...own.values()].some((other) => coresetNumber(other.params) === number)) {
      out.push({ slot, pdcch, message: `RNTI ${rnti} has two different CORESETs with the number ${number}. A device tells them apart by it (TS 38.331).` });
    }
    own.set(pdcch.coresetId, pdcch);
    // CORESET#0 does not count: the limit is on what ControlResourceSet describes.
    if (!isCoreset0(pdcch) && [...own.values()].filter((other) => other.bwpId === pdcch.bwpId && !isCoreset0(other)).length === 4) {
      out.push({ slot, pdcch, message: `RNTI ${rnti} has more than three CORESETs in this bandwidth part. A device can have that many only with two values of coresetPoolIndex (TS 38.213 §10.1).` });
    }
  }
  return out;
}
