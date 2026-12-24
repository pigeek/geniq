// Shared test fixtures for the domain layer.

import {
  DEFAULT_TDD_PATTERN, fillTddPeriod, slotDirection, slotsPerFrame, suggestNrb, TDD_PERIODICITIES, tddPeriodIsValid, tddPeriodsFit, type Mu,
} from "./nr";
import { fullCarrierBwp, pointAForCentre, type Bwp } from "./carrier";
import { defaultParams, type ParamMap } from "./channelParams";
import { defaultCell, defaultUplinkMHz } from "./defaults";
import { defaultPrachConfig } from "./prach";
import { buildRecipe, type Recipe, type RecipeAllocation } from "./recipe";
import { defaultSiConfig } from "./si";
import type { SsbConfig } from "./ssb";
import type { ChannelAllocation, ChannelType, Slot, Waveform, WaveformConfig } from "./types";
import type { SlotDirection } from "./nr";

export function makeConfig(patch: Partial<WaveformConfig> = {}): WaveformConfig {
  const base = {
    id: "wf-test",
    name: "test",
    duplexMode: "TDD" as const,
    mu: 1 as Mu,
    cyclicPrefix: "normal" as const,
    bandwidthMHz: 20,
    nRB: 51,
    pci: 0,
    carrierFreqMHz: 3500,
    offsetToCarrier: 0,
    ssbPowerDbm: 20,
    tddPattern: DEFAULT_TDD_PATTERN,
    ...patch,
  };
  // Derive Point A from the carrier centre unless the caller pinned it.
  return {
    ...base,
    pointAMHz: patch.pointAMHz ?? pointAForCentre(base.carrierFreqMHz, base.nRB, base.mu, base.offsetToCarrier),
  };
}

/** One full-carrier BWP per link, matching what a new waveform starts with. */
export function makeBwps(config: WaveformConfig): Bwp[] {
  return [
    fullCarrierBwp("bwp-dl", "DL", config.nRB, config.mu, config.cyclicPrefix),
    fullCarrierBwp("bwp-ul", "UL", config.nRB, config.mu, config.cyclicPrefix),
  ];
}

export function makeSlot(index = 0, direction: SlotDirection = "D", allocations: ChannelAllocation[] = []): Slot {
  return { id: `slot-${index}`, index, direction, allocations };
}

export function makeAlloc(type: ChannelType, patch: Partial<ChannelAllocation> = {}): ChannelAllocation {
  return {
    id: `alloc-${type}`,
    type,
    startSymbol: 0,
    numSymbols: 14,
    startRb: 0,
    numRb: 51,
    params: {},
    ...patch,
  };
}

/** An allocation with its schema defaults filled in, as the store would create it. */
export function alloc(type: ChannelType, patch: Partial<ChannelAllocation> = {}): ChannelAllocation {
  return makeAlloc(type, { ...patch, params: { ...defaultParams(type), ...patch.params } });
}

export const ssbOff: SsbConfig = {
  enabled: false, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0,
};

/** A 51 RB waveform without SSB. */
export function makeWaveform(slots: Slot[] = [], patch: Partial<Waveform> = {}): Waveform {
  const config = makeConfig();
  return { config, bwps: makeBwps(config), coresets: [], slots, ssb: ssbOff, si: defaultSiConfig(config), prach: defaultPrachConfig(), ...patch };
}

// ---- Coded signals ----

/** A PDCCH and the PDSCHs it schedules, one slot in every `period`. */
function codedRecipe(name: string, config: Recipe["config"], numSlots: number, period: number, pdschs: (nRB: number) => { startRb: number; numRb: number; params: ParamMap }[]): Recipe {
  const { bandwidthMHz, mu, carrierFreqMHz } = config;
  const pdcch: RecipeAllocation = { type: "PDCCH", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 12, params: { aggregationLevel: 4, coresetDuration: 2 } };
  const data = pdschs(suggestNrb(bandwidthMHz, mu, carrierFreqMHz)).map(({ startRb, numRb, params }): RecipeAllocation => ({
    type: "PDSCH", startSymbol: 2, numSymbols: 12, startRb, numRb, scheduledByIndex: 0, params: { dmrsAddPos: 1, rnti: 1, ...params },
  }));
  return {
    name,
    config,
    // SSB is off: each candidate is on symbols where a PDSCH over the whole band has DM-RS.
    ssb: { ssbCase: mu === 0 ? "A" : "C" },
    numSlots,
    slot: (index) => (index % period === 0 ? [pdcch, ...data] : []),
  };
}

const wide = { duplexMode: "TDD", mu: 1, bandwidthMHz: 100, pci: 1, carrierFreqMHz: 3750 } as const;
const fdd = { duplexMode: "FDD", pci: 0, carrierFreqMHz: 2140 } as const;
const wholeBand = (mcs: number) => (nRB: number) => [{ startRb: 0, numRb: nRB, params: { mcs } }];

/** Simple signals with real transport blocks and DCIs, that a receiver can decode. */
export const CODED_RECIPES = {
  "full-band-qpsk": codedRecipe("Whole band, QPSK", wide, 20, 5, wholeBand(4)),
  "boosted-prb": codedRecipe("One PRB at another power", wide, 20, 5, (nRB): { startRb: number; numRb: number; params: ParamMap }[] => [
    { startRb: 0, numRb: 1, params: { mcs: 24, rnti: 2, powerControlOffsetSsDb: 3 } },
    { startRb: 1, numRb: nRB - 1, params: { mcs: 4, powerControlOffsetSsDb: -3 } },
  ]),
  "full-band-64qam": codedRecipe("Whole band, 64QAM", wide, 20, 5, wholeBand(24)),
  "full-band-16qam": codedRecipe("Whole band, 16QAM", wide, 20, 5, wholeBand(13)),
  "fdd-qpsk": codedRecipe("FDD, QPSK", { ...fdd, mu: 0, bandwidthMHz: 10 }, 10, 1, wholeBand(4)),
  "fdd-16qam": codedRecipe("FDD, 16QAM", { ...fdd, mu: 1, bandwidthMHz: 20 }, 10, 1, wholeBand(13)),
  "fdd-64qam": codedRecipe("FDD, 64QAM", { ...fdd, mu: 1, bandwidthMHz: 100 }, 10, 1, wholeBand(24)),
} satisfies Record<string, Recipe>;

/** Ids that are the same in every run. */
export function counterUid(): (prefix: string) => string {
  const counts = new Map<string, number>();
  return (prefix) => {
    const n = (counts.get(prefix) ?? 0) + 1;
    counts.set(prefix, n);
    return `${prefix}-${n}`;
  };
}

export const codedWaveform = (id: keyof typeof CODED_RECIPES, uid = counterUid()): Waveform => buildRecipe(CODED_RECIPES[id], uid);

export interface NewCarrier {
  carrierFreqMHz: number;
  mu: Mu;
  bandwidthMHz: number;
  duplexMode: "TDD" | "FDD";
  /** The usual one, if it is left out. */
  periodicityMs?: number;
}

/** What the dialog for a new waveform makes of these choices, with two frames. */
export function newWaveform({ carrierFreqMHz, mu, bandwidthMHz, duplexMode, periodicityMs }: NewCarrier): Waveform {
  const nRB = suggestNrb(bandwidthMHz, mu, carrierFreqMHz);
  const periods = TDD_PERIODICITIES.filter((p) => tddPeriodIsValid(p, mu) && tddPeriodsFit(p));
  const period = periodicityMs ?? (periods.includes(DEFAULT_TDD_PATTERN.periodicityMs) ? DEFAULT_TDD_PATTERN.periodicityMs : periods[0]);
  const uplinkFreqMHz = defaultUplinkMHz({ duplexMode, carrierFreqMHz, bandwidthMHz });
  const config: WaveformConfig = {
    ...(uplinkFreqMHz ? { uplinkFreqMHz } : {}),
    id: "w", name: "w", duplexMode, mu, cyclicPrefix: "normal", bandwidthMHz, nRB, pci: 0, carrierFreqMHz, offsetToCarrier: 0, ssbPowerDbm: 20,
    pointAMHz: pointAForCentre(carrierFreqMHz, nRB, mu, 0), tddPattern: fillTddPeriod(period, mu),
  };
  const slots = Array.from({ length: 2 * slotsPerFrame(mu) }, (_, index) => ({ id: `s${index}`, index, direction: slotDirection(config, index), allocations: [] }));
  return { config, bwps: [fullCarrierBwp("dl", "DL", nRB, mu, "normal"), fullCarrierBwp("ul", "UL", nRB, mu, "normal")], coresets: [], slots, ...defaultCell(config) };
}
