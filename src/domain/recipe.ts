// Waveforms from a recipe: a configuration and what to send in each slot. The
// presets are recipes, and so are many test fixtures. What a recipe builds goes
// through the same `resolveAllocation` as hand-authored channels, so it can
// only be something that a user could have authored too. A PDCCH of a recipe
// describes its CORESET itself, and `withCoresets` makes the waveform's list of those.

import { DEFAULT_TDD_PATTERN, slotDirection, slotFormat, suggestNrb, symbolsPerSlot, type DuplexMode, type Mu, type TddPattern } from "./nr";
import { fullCarrierBwp, pointAForCentre, type Bwp } from "./carrier";
import { defaultParams, type ParamMap } from "./channelParams";
import { isAllowedInSlot, resolveAllocation } from "./constraints";
import { resolveCoresets, withCoresets } from "./coresets";
import { defaultPrachConfig } from "./prach";
import { defaultSiConfig } from "./si";
import { defaultSsbCase, SSB_NUM_RB, ssbForCarrier, type SsbConfig } from "./ssb";
import { channelDef, type ChannelAllocation, type ChannelType, type Slot, type Waveform, type WaveformConfig } from "./types";

/** One channel to place. */
export interface RecipeAllocation {
  type: ChannelType;
  startSymbol: number;
  numSymbols: number;
  /** Counted in the bandwidth part. */
  startRb: number;
  numRb: number;
  params?: ParamMap;
  /** Which of the recipe's own downlink bandwidth parts it is in, instead of the whole carrier. */
  part?: number;
  /** Which of the slot's channels, counted in this list, schedules it. */
  scheduledByIndex?: number;
}

export interface Recipe {
  name: string;
  config: {
    duplexMode: DuplexMode;
    mu: Mu;
    bandwidthMHz: number;
    pci: number;
    carrierFreqMHz: number;
    tddPattern?: TddPattern;
  };
  /** Downlink bandwidth parts next to the one that is the whole carrier. */
  parts?: { startRb: number; numRb: number }[];
  ssb?: Partial<SsbConfig>;
  numSlots: number;
  /** What is sent in a slot, given how many downlink symbols it begins with. */
  slot(index: number, downlinkSymbols: number): RecipeAllocation[];
}

export function recipeConfig(recipe: Recipe, id: string): WaveformConfig {
  const { duplexMode, mu, bandwidthMHz, pci, carrierFreqMHz, tddPattern } = recipe.config;
  const nRB = suggestNrb(bandwidthMHz, mu, carrierFreqMHz);
  return {
    id,
    name: recipe.name,
    duplexMode,
    mu,
    cyclicPrefix: "normal",
    bandwidthMHz,
    nRB,
    pci,
    carrierFreqMHz,
    offsetToCarrier: 0,
    ssbPowerDbm: 20,
    pointAMHz: pointAForCentre(carrierFreqMHz, nRB, mu, 0),
    tddPattern: tddPattern ?? DEFAULT_TDD_PATTERN,
  };
}

/** Expand a recipe into a complete waveform. */
export function buildRecipe(recipe: Recipe, uid: (prefix: string) => string): Waveform {
  const config = recipeConfig(recipe, uid("wf"));
  const bwps: Bwp[] = [
    fullCarrierBwp(uid("bwp"), "DL", config.nRB, config.mu, config.cyclicPrefix),
    fullCarrierBwp(uid("bwp"), "UL", config.nRB, config.mu, config.cyclicPrefix),
  ];
  const parts = (recipe.parts ?? []).map((part): Bwp => ({ ...bwps[0], id: uid("bwp"), label: `DL BWP from RB ${part.startRb}`, isInitial: false, ...part }));
  bwps.push(...parts);
  const partOf = ({ type, part }: RecipeAllocation) =>
    part !== undefined ? parts[part] : channelDef(type).link === "DL" ? bwps[0] : bwps[1];

  const slots = Array.from({ length: recipe.numSlots }, (_, index): Slot => {
    const slot: Slot = { id: uid("slot"), index, direction: slotDirection(config, index), allocations: [] };
    const symbols = config.duplexMode === "FDD" ? symbolsPerSlot(config.cyclicPrefix) : slotFormat(config, index).downlink;
    // `scheduledByIndex` names one that comes earlier in the list, so that one has its id by then.
    const built: ChannelAllocation[] = [];
    for (const spec of recipe.slot(index, symbols)) {
      if (!isAllowedInSlot(config, slot, spec.type)) continue;
      const raw: ChannelAllocation = {
        id: uid("alloc"),
        type: spec.type,
        startSymbol: spec.startSymbol,
        numSymbols: spec.numSymbols,
        startRb: spec.startRb,
        numRb: spec.numRb,
        bwpId: partOf(spec).id,
        params: { ...defaultParams(spec.type), ...(spec.params ?? {}) },
        scheduledBy: spec.scheduledByIndex !== undefined ? built[spec.scheduledByIndex]?.id : undefined,
      };
      built.push(resolveAllocation(config, { ...slot, allocations: built }, raw, bwps));
    }
    return { ...slot, allocations: resolveCoresets(config, [{ ...slot, allocations: built }], bwps)[0].allocations };
  });

  const ssb: SsbConfig = {
    enabled: false,
    periodicityMs: 20,
    ssbCase: defaultSsbCase(config.mu, config.carrierFreqMHz),
    startRb: Math.max(0, Math.floor(config.nRB / 2) - SSB_NUM_RB / 2),
    betaPssDb: 0,
    kSsb: 0,
    ...(recipe.ssb ?? {}),
  };

  return withCoresets({ config, bwps, coresets: [], slots, ssb: ssb.enabled ? ssbForCarrier(config, ssb) : ssb, si: defaultSiConfig(config), prach: defaultPrachConfig() });
}
