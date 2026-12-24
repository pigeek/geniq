// PRACH occasions — derived, not placed.
//
// Where a preamble goes follows from prach-ConfigurationIndex (TS 38.211 §6.3.3.2) and, with TDD,
// from what else the cell does then (TS 38.213 §8.1). A preamble has a subcarrier spacing and
// symbols of its own, and a long one lasts for several slots, so none of it is a rectangle of
// the resource grid. All times here are exact, in units of κ·T_c = 1/30.72 MHz.

import {
  KAPPA_PER_SUBFRAME, slotFormat, scsKhz, slotsPerSubframe, symbolAt, symbolsPerSlot, symbolStartKappa, type Mu,
} from "./nr";
import { PRACH_TABLES, type PrachRow } from "./prachTables";
import type { Bwp } from "./carrier";
import { nominalRbSets } from "./rbSets";
import { ssbTimesInSubframe } from "./ssb";
import type { Slot, Waveform, WaveformConfig } from "./types";

export type PrachFormat =
  | "0" | "1" | "2" | "3" | "A1" | "A2" | "A3" | "B1" | "B2" | "B3" | "B4" | "C0" | "C2";

interface FormatInfo {
  /** Cyclic prefix and one repetition of the sequence, in κ·T_c; for short formats at 15 kHz. */
  prefix: number;
  sequence: number;
  repetitions: number;
  /** N_dur of Tables 6.3.3.2-2 to -4: symbols from one occasion to the next. 0 for long preambles. */
  symbols: number;
}

/** TS 38.211 Tables 6.3.3.1-1 and 6.3.3.1-2. */
const FORMATS: Record<PrachFormat, FormatInfo> = {
  "0": { prefix: 3168, sequence: 24576, repetitions: 1, symbols: 0 },
  "1": { prefix: 21024, sequence: 24576, repetitions: 2, symbols: 0 },
  "2": { prefix: 4688, sequence: 24576, repetitions: 4, symbols: 0 },
  "3": { prefix: 3168, sequence: 6144, repetitions: 4, symbols: 0 },
  A1: { prefix: 288, sequence: 2048, repetitions: 2, symbols: 2 },
  A2: { prefix: 576, sequence: 2048, repetitions: 4, symbols: 4 },
  A3: { prefix: 864, sequence: 2048, repetitions: 6, symbols: 6 },
  B1: { prefix: 216, sequence: 2048, repetitions: 2, symbols: 2 },
  B2: { prefix: 360, sequence: 2048, repetitions: 4, symbols: 4 },
  B3: { prefix: 504, sequence: 2048, repetitions: 6, symbols: 6 },
  B4: { prefix: 936, sequence: 2048, repetitions: 12, symbols: 12 },
  C0: { prefix: 1240, sequence: 2048, repetitions: 1, symbols: 2 },
  C2: { prefix: 2048, sequence: 2048, repetitions: 4, symbols: 6 },
};

/** Resource blocks of the uplink one preamble takes, by its length and "spacing:spacing of PUSCH" in kHz (Table 6.3.3.2-1). */
const BLOCKS: Record<number, Record<string, number>> = {
  839: { "1.25:15": 6, "1.25:30": 3, "1.25:60": 2, "5:15": 24, "5:30": 12, "5:60": 6 },
  139: {
    "15:15": 12, "15:30": 6, "15:60": 3, "30:15": 24, "30:30": 12, "30:60": 6, "60:60": 12, "60:120": 6,
    "120:60": 24, "120:120": 12, "120:480": 3, "120:960": 2, "480:120": 48, "480:480": 12, "480:960": 6,
    "960:120": 96, "960:480": 24, "960:960": 12,
  },
  571: {
    "30:15": 96, "30:30": 48, "30:60": 24, "120:120": 48, "120:480": 12, "120:960": 7, "480:120": 192, "480:480": 48,
    "480:960": 24,
  },
  1151: { "15:15": 96, "15:30": 48, "15:60": 24, "120:120": 97, "120:480": 25, "120:960": 13 },
};

export type ShortSequenceLength = 139 | 571 | 1151;

export interface PrachConfig {
  enabled: boolean;
  /** prach-ConfigurationIndex: a row of the table for the carrier's frequency range and duplex mode. */
  configurationIndex: number;
  /** msg1-SubcarrierSpacing in kHz. Long preambles have their own. */
  scsKhz: number;
  /** Of short preambles. 571 and 1151 are for shared spectrum and for FR2-2. */
  sequenceLength: ShortSequenceLength;
  /** First resource block of the first occasion, counted from the start of the uplink bandwidth part. */
  msg1FrequencyStart: number;
  /** Occasions next to each other in frequency. */
  msg1Fdm: 1 | 2 | 4 | 8;
  rootSequenceIndex: number;
  zeroCorrelationZoneConfig: number;
  restrictedSetConfig: "unrestricted" | "typeA" | "typeB";
  /** The preamble sent, on every occasion that has no other. */
  preambleIndex: number;
  /** Those of single occasions, by their `key`. Devices pick a preamble anew each time. Not there if there are none. */
  preambles?: Record<string, number>;
  /** Power per Hz relative to the SSS. */
  powerControlOffsetSsDb: number;
}

export function defaultPrachConfig(): PrachConfig {
  return {
    enabled: false,
    configurationIndex: 159,
    scsKhz: 30,
    sequenceLength: 139,
    msg1FrequencyStart: 0,
    msg1Fdm: 1,
    rootSequenceIndex: 0,
    zeroCorrelationZoneConfig: 0,
    restrictedSetConfig: "unrestricted",
    preambleIndex: 0,
    powerControlOffsetSsDb: 0,
  };
}

const FR2_START_MHZ = 24_250;
const FR2_2_START_MHZ = 52_600;

/** The table prach-ConfigurationIndex points into (TS 38.211 §6.3.3.2). */
export function prachTable(config: Pick<WaveformConfig, "carrierFreqMHz" | "duplexMode">): PrachRow[] {
  if (config.carrierFreqMHz >= FR2_START_MHZ) return PRACH_TABLES.fr2;
  return config.duplexMode === "FDD" ? PRACH_TABLES.paired : PRACH_TABLES.unpaired;
}

export interface ResolvedPrach extends PrachRow {
  /** Long preambles have 839 elements and a subcarrier spacing given by their format. */
  long: boolean;
  /** In kHz. */
  spacing: number;
  sequenceLength: 839 | ShortSequenceLength;
  /** Numerology its symbols are counted in: 15 kHz for long preambles (§5.3.2). */
  mu: number;
  /** Resource blocks per occasion. Undefined for a combination of spacings that does not exist. */
  blocks: number | undefined;
}

/** What the configuration index and the carrier say about the preambles. Undefined without such a row. */
export function resolvePrach(config: WaveformConfig, prach: PrachConfig): ResolvedPrach | undefined {
  const row = prachTable(config)[prach.configurationIndex];
  if (!row) return undefined;
  const long = /^\d$/.test(row.format);
  const spacing = long ? (row.format === "3" ? 5 : 1.25) : prach.scsKhz;
  const sequenceLength = long ? 839 : prach.sequenceLength;
  return {
    ...row, long, spacing, sequenceLength,
    mu: long ? 0 : Math.log2(spacing / 15),
    blocks: BLOCKS[sequenceLength][`${spacing}:${scsKhz(config.mu as Mu)}`],
  };
}

/** Spacings a short preamble can have in this frequency range (TS 38.331, msg1-SubcarrierSpacing). */
export function shortSpacings(config: Pick<WaveformConfig, "carrierFreqMHz">, length: ShortSequenceLength): number[] {
  if (config.carrierFreqMHz < FR2_START_MHZ) return { 139: [15, 30], 571: [30], 1151: [15] }[length];
  if (config.carrierFreqMHz < FR2_2_START_MHZ) return { 139: [60, 120], 571: [], 1151: [] }[length];
  return { 139: [120, 480, 960], 571: [120, 480], 1151: [120] }[length];
}

/** Highest zeroCorrelationZoneConfig with a value in TS 38.211 Tables 6.3.3.1-5 to -7. */
export function maxZeroCorrelationZone(prach: PrachConfig, format: string): number {
  if (prach.restrictedSetConfig === "unrestricted") return 15;
  if (format === "3") return prach.restrictedSetConfig === "typeA" ? 15 : 13;
  return prach.restrictedSetConfig === "typeA" ? 14 : 12;
}

/** Random access settings, and the initial uplink bandwidth part that their frequencies count from. */
export interface PrachSetup {
  prach: PrachConfig;
  bwp: Bwp | undefined;
  isRedCap: boolean;
}

/** The cell's settings, and after them those of RedCap devices where they have their own (TS 38.213 §17.1). */
export function prachSetups({ config, bwps, prach }: Pick<Waveform, "config" | "bwps" | "prach">): PrachSetup[] {
  const own = config.redCap?.prach;
  const part = (isRedCap: boolean) => bwps.find((b) => b.link === "UL" && Boolean(b.isRedCapInitial) === isRedCap);
  return [{ prach, bwp: part(false), isRedCap: false }, ...(own ? [{ prach: own, bwp: part(true), isRedCap: true }] : [])];
}

/**
 * First resource block of an occasion, from the start of the carrier (TS 38.211
 * §5.3.2). Below 7 GHz, preambles of 571 and 1151 elements go into RB sets of
 * their own, as far from the start of theirs as the first one is; the RB sets are
 * the nominal ones. Undefined where the carrier has no RB set left.
 */
export function prachFirstRb(config: WaveformConfig, { prach, bwp }: Pick<PrachSetup, "prach" | "bwp">, fdmIndex: number): number | undefined {
  const resolved = resolvePrach(config, prach);
  if (!resolved?.blocks) return undefined;
  const first = (bwp?.startRb ?? 0) + prach.msg1FrequencyStart;
  if (!onePerRbSet(config, resolved)) return first + fdmIndex * resolved.blocks;
  const sets = nominalRbSets(config);
  const n0 = sets.findIndex((s) => first >= s.start && first < s.start + s.size);
  const own = sets[n0 + fdmIndex];
  return n0 < 0 || !own ? undefined : first + own.start - sets[n0].start;
}

/** Whether every occasion next to another is in an RB set of its own. */
export const onePerRbSet = (config: Pick<WaveformConfig, "carrierFreqMHz">, { sequenceLength }: ResolvedPrach): boolean =>
  config.carrierFreqMHz < FR2_START_MHZ && (sequenceLength === 571 || sequenceLength === 1151);

export interface PrachOccasion {
  /** How many occasions begin before it in the same slot of the carrier, not counting those next to each other in frequency. */
  nth: number;
  /** Of this occasion: with "A1/B1" the last one of a PRACH slot is B1. */
  format: PrachFormat;
  /** n_t and n_RA of §5.3.2. */
  timeIndex: number;
  fdmIndex: number;
  /** First symbol, counted from the start of the subframe in the preamble's own numerology. */
  symbol: number;
  /** When the preamble, prefix included, starts and ends, from the start of the subframe in κ·T_c. */
  start: number;
  end: number;
  /** The same in symbols of the carrier, counted from the start of the slot it begins in; fractions are parts of a symbol. */
  startSymbol: number;
  endSymbol: number;
}

type Cell = Pick<Waveform, "config" | "prach" | "ssb">;

const carrierSymbolAt = (config: WaveformConfig, time: number) => symbolAt(config.mu, time, config.cyclicPrefix);

function preambleTime(format: PrachFormat, mu: number, start: number): { start: number; end: number } {
  const { prefix, sequence, repetitions, symbols } = FORMATS[format];
  const end = start + (prefix + repetitions * sequence) / 2 ** mu;
  if (symbols === 0) return { start, end };
  // The prefix is 16 units longer for each start of a half subframe the preamble covers.
  const longer = [0, KAPPA_PER_SUBFRAME / 2].filter((half) => start <= half && half < end).length;
  return { start, end: end + 16 * longer };
}

/** N_gap, TS 38.213 Table 8.1-2, in symbols of the preamble. */
function gapSymbols(resolved: ResolvedPrach, format: PrachFormat): number {
  if (resolved.long || format === "B4") return 0;
  return { 480: 8, 960: 16 }[resolved.spacing] ?? 2;
}

/** Whether devices may use an occasion, TS 38.213 §8.1. `end` includes the occasion's guard time. */
function isValid(cell: Cell, resolved: ResolvedPrach, subframe: number, occasion: PrachOccasion, end: number): boolean {
  const { config, ssb } = cell;
  if (config.duplexMode === "FDD") return true;
  const mu = config.mu as Mu;
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const perSubframe = slotsPerSubframe(mu);
  const time = (l: number) => symbolStartKappa(mu, l, config.cyclicPrefix);
  const direction = (slot: number, l: number) => {
    const { downlink, uplink } = slotFormat(config, slot);
    return l < downlink ? "D" : l >= symbols - uplink ? "U" : "F";
  };

  const { start } = occasion;
  const earliest = symbolStartKappa(resolved.mu, occasion.symbol - gapSymbols(resolved, occasion.format));
  let uplinkOnly = true;
  let clear = true;
  const last = Math.ceil(carrierSymbolAt(config, end));
  for (let l = Math.floor(carrierSymbolAt(config, earliest)); l < last; l++) {
    const slot = subframe * perSubframe + Math.floor(l / symbols);
    if (slot < 0) continue;
    const kind = direction(slot, ((l % symbols) + symbols) % symbols);
    if (kind !== "U" && time(l + 1) > start) uplinkOnly = false;
    if (kind === "D") clear = false;
  }
  if (uplinkOnly) return true;

  // No SSB from N_gap symbols before it, and none after its start in the same PRACH slot.
  const prachSlot = Math.floor(occasion.symbol / 14);
  const until = Math.max(end, symbolStartKappa(resolved.mu, 14 * (prachSlot + 1)));
  for (let other = Math.max(0, subframe - 1); other < subframe + Math.ceil(until / KAPPA_PER_SUBFRAME); other++) {
    const shift = (other - subframe) * KAPPA_PER_SUBFRAME;
    if (ssbTimesInSubframe(config, ssb, other).some((block) => block.end + shift > earliest && block.start + shift < until)) clear = false;
  }
  return clear;
}

interface Known extends Pick<Cell, "config" | "ssb"> {
  bySubframe: Map<number, { occasion: PrachOccasion; valid: boolean }[]>;
}
/** Each slot asks for its subframe and those before, and at 960 kHz a subframe has 64 slots. */
const known = new WeakMap<PrachConfig, Known>();

/** Occasions that begin in a subframe, counted from SFN 0, whether devices may use them or not. */
function occasionsInSubframe({ config, prach, ssb }: Cell, subframe: number): { occasion: PrachOccasion; valid: boolean }[] {
  let own = known.get(prach);
  if (own?.config !== config || own.ssb !== ssb) known.set(prach, (own = { config, ssb, bySubframe: new Map() }));
  let found = own.bySubframe.get(subframe);
  if (!found) own.bySubframe.set(subframe, (found = findOccasions({ config, prach, ssb }, subframe)));
  return found;
}

function findOccasions(cell: Cell, subframe: number): { occasion: PrachOccasion; valid: boolean }[] {
  const { config, prach } = cell;
  const resolved = resolvePrach(config, prach);
  if (!prach.enabled || !resolved?.blocks) return [];
  if (!resolved.y.includes(Math.floor(subframe / 10) % resolved.x)) return [];

  const { mu, startingSymbol, spacing } = resolved;
  const fr2 = config.carrierFreqMHz >= FR2_START_MHZ;
  // The table counts subframes in FR1 and slots of 60 kHz in FR2.
  const units = fr2 ? [0, 1, 2, 3] : [0];
  const unitSymbols = fr2 ? 14 * 2 ** (mu - 2) : 0;
  const starting = units.filter((unit) => resolved.slots.includes((subframe % 10) * units.length + unit));
  // n_slot of §5.3.2.
  const slotsOf: Record<number, [one: number[], more: number[]]> = {
    30: [[1], [0, 1]], 120: [[1], [0, 1]], 480: [[7], [3, 7]], 960: [[15], [7, 15]],
  };
  const slots = slotsOf[spacing]?.[resolved.prachSlots === 1 ? 0 : 1] ?? [0];
  const [first, atTheEnd = first] = resolved.format.split("/") as PrachFormat[];
  const inSlot = Math.max(1, resolved.occasions);

  const out: { occasion: PrachOccasion; valid: boolean }[] = [];
  const begun = new Map<number, number>();
  for (const unit of starting) {
    for (const slot of slots) {
      for (let timeIndex = 0; timeIndex < inSlot; timeIndex++) {
        const format = timeIndex === inSlot - 1 ? atTheEnd : first;
        const { symbols } = FORMATS[format];
        const symbol = unit * unitSymbols + 14 * slot + startingSymbol + timeIndex * symbols;
        const times = preambleTime(format, mu, symbolStartKappa(mu, symbol));
        const startSymbol = carrierSymbolAt(config, times.start);
        const before = Math.floor(startSymbol / symbolsPerSlot(config.cyclicPrefix)) * symbolsPerSlot(config.cyclicPrefix);
        const nth = begun.get(before) ?? 0;
        begun.set(before, nth + 1);
        const occasion = {
          nth, format, timeIndex, fdmIndex: 0, symbol, ...times,
          startSymbol: startSymbol - before, endSymbol: carrierSymbolAt(config, times.end) - before,
        };
        const end = symbols > 0 ? symbolStartKappa(mu, symbol + symbols) : times.end;
        const valid = isValid(cell, resolved, subframe, occasion, end);
        for (let fdmIndex = 0; fdmIndex < prach.msg1Fdm; fdmIndex++) out.push({ occasion: { ...occasion, fdmIndex }, valid });
      }
    }
  }
  return out;
}

function occasionsFrom(cell: Cell, slot: number): { occasion: PrachOccasion; valid: boolean }[] {
  const { config } = cell;
  const perSubframe = slotsPerSubframe(config.mu as Mu);
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const from = symbolStartKappa(config.mu, (slot % perSubframe) * symbols, config.cyclicPrefix);
  const to = symbolStartKappa(config.mu, ((slot % perSubframe) + 1) * symbols, config.cyclicPrefix);
  return occasionsInSubframe(cell, Math.floor(slot / perSubframe)).filter(({ occasion }) => occasion.start >= from && occasion.start < to);
}

/** The occasions devices may use that begin in a slot. */
export function prachOccasionsForSlot(cell: Cell, slot: number): PrachOccasion[] {
  return occasionsFrom(cell, slot).filter(({ valid }) => valid).map(({ occasion }) => occasion);
}

/** How many occasions beginning in a slot fall to the downlink (TS 38.213 §8.1). */
export function unusablePrachOccasions(cell: Cell, slot: number): number {
  return occasionsFrom(cell, slot).filter(({ valid }) => !valid).length;
}

/** What part of a slot preambles are on the air in, those that began in an earlier slot included. */
export interface PrachSpan {
  occasion: PrachOccasion;
  /** The slot it began in. */
  slot: number;
  /** In symbols of this slot. */
  from: number;
  to: number;
  /** It began before this slot, or goes on after it. */
  continued: boolean;
  continues: boolean;
}

/** The longest preamble, format 2, lasts 3.4 ms. */
const LONGEST_MS = 4;

export function prachSpansForSlot(cell: Cell, slot: number): PrachSpan[] {
  const { config, prach } = cell;
  if (!prach.enabled) return [];
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const back = resolvePrach(config, prach)?.long ? LONGEST_MS * slotsPerSubframe(config.mu as Mu) : slotsPerSubframe(config.mu as Mu);
  const spans: PrachSpan[] = [];
  for (let began = Math.max(0, slot - back); began <= slot; began++) {
    const passed = (slot - began) * symbols;
    for (const occasion of prachOccasionsForSlot(cell, began)) {
      if (occasion.endSymbol <= passed) continue;
      spans.push({
        occasion,
        slot: began,
        from: Math.max(0, occasion.startSymbol - passed),
        to: Math.min(symbols, occasion.endSymbol - passed),
        continued: began < slot,
        continues: occasion.endSymbol - passed > symbols,
      });
    }
  }
  return spans;
}

/** Slots of the carrier from the one an occasion begins in to the one it ends in. */
export function prachSlotCount(config: WaveformConfig, occasion: PrachOccasion): number {
  return Math.ceil(occasion.endSymbol / symbolsPerSlot(config.cyclicPrefix));
}

/** What `preambles` knows an occasion by. */
export const occasionKey = (slot: number, { nth, fdmIndex }: PrachOccasion): string => `${slot}.${nth}.${fdmIndex}`;

/** The preamble sent on an occasion that begins in this slot. */
export const preambleOf = (prach: PrachConfig, slot: number, occasion: PrachOccasion): number =>
  prach.preambles?.[occasionKey(slot, occasion)] ?? prach.preambleIndex;

/** The settings with this preamble on some occasions. Where it is the usual one, they have none of their own. */
export function withPreamble({ preambles, ...prach }: PrachConfig, occasions: Pick<PrachSpan, "slot" | "occasion">[], preambleIndex: number): PrachConfig {
  const own = { ...preambles };
  for (const { slot, occasion } of occasions) {
    if (preambleIndex === prach.preambleIndex) delete own[occasionKey(slot, occasion)];
    else own[occasionKey(slot, occasion)] = preambleIndex;
  }
  return Object.keys(own).length ? { ...prach, preambles: own } : prach;
}

/** Every preamble that is sent on the occasions of these slots, in order, or the usual one if there are none. */
export function preamblesSent(cell: Cell, slots: Pick<Slot, "index">[]): number[] {
  const { prach } = cell;
  if (!prach.preambles) return [prach.preambleIndex];
  const sent = new Set(slots.flatMap(({ index }) => prachOccasionsForSlot(cell, index).map((occasion) => preambleOf(prach, index, occasion))));
  return sent.size ? [...sent].sort((a, b) => a - b) : [prach.preambleIndex];
}

/** The preambles of one kind of device that are on the air in a slot. */
export interface PrachInSlot {
  /** For selecting them. That of a single one goes on with its `occasionKey`. */
  id: string;
  setup: PrachSetup;
  /** Resource blocks of each, from `firstRb` of the carrier on. */
  blocks: number;
  spans: (PrachSpan & { id: string; firstRb: number; preambleIndex: number })[];
}

export function prachInSlot(wf: Pick<Waveform, "config" | "bwps" | "prach" | "ssb">, slot: number): PrachInSlot[] {
  return prachSetups(wf).flatMap((setup) => {
    const { prach, isRedCap } = setup;
    const id = isRedCap ? "PRACH-RedCap" : "PRACH";
    const blocks = resolvePrach(wf.config, prach)?.blocks ?? 0;
    const spans = (blocks ? prachSpansForSlot({ ...wf, prach }, slot) : []).flatMap((span) => {
      const firstRb = prachFirstRb(wf.config, setup, span.occasion.fdmIndex);
      return firstRb === undefined ? [] : [{ ...span, id: `${id}:${occasionKey(span.slot, span.occasion)}`, firstRb, preambleIndex: preambleOf(prach, span.slot, span.occasion) }];
    });
    return spans.length ? [{ id, setup, blocks, spans }] : [];
  });
}

/** Whether these, or one of them, are what is selected. */
export const isPrachSelected = (id: string, selected: string | null): boolean => selected === id || Boolean(selected?.startsWith(`${id}:`));
