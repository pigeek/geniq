// Emit waveform documents for the Python backend's test suite.
//
// The backend consumes the same JSON file the editor exports, so its fixtures
// must be produced by the real TypeScript serializer rather than hand-written —
// a hand-written fixture drifts silently the moment the projection changes.
// Regenerate with:
//
//   npx vite-node scripts/export-fixtures.ts
//
// Committed output lives in backend/tests/fixtures/, so running the Python
// tests never requires Node.

import type { SharedSpectrum } from "../src/domain/rbSets";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type Bwp, fullCarrierBwp, pointAForCentre } from "../src/domain/carrier";
import { defaultParams, type ParamMap } from "../src/domain/channelParams";
import { resolveAllocation } from "../src/domain/constraints";
import type { LteCrsPattern } from "../src/domain/lteCrs";
import { scsKhz, tddDirections } from "../src/domain/nr";
import { defaultPrachConfig, type PrachConfig } from "../src/domain/prach";
import { PRACH_TABLES } from "../src/domain/prachTables";
import { CODED_RECIPES, codedWaveform, counterUid } from "../src/domain/fixtures";
import { buildPreset, presetById, type PresetCarrier } from "../src/domain/presets";
import { serializeWaveformJson } from "../src/domain/serialize";
import { allCoresets, inCoreset, placeInCoreset, withCoresets } from "../src/domain/coresets";
import type { Coreset0 } from "../src/domain/coreset0";
import { withRoomForSib1 } from "../src/domain/sib1";
import { sib1Table } from "./sib1-table";
import { CORESET_0, defaultSiConfig, defaultSiMessage, searchSpaceZeroRows } from "../src/domain/si";
import type { RateMatchPattern } from "../src/domain/rateMatch";
import { SSB_NUM_RB, defaultSsbCase, type NcdSsb } from "../src/domain/ssb";
import { channelDef, type ChannelAllocation, type ChannelType, type Slot, type Waveform, type WaveformConfig } from "../src/domain/types";
import { validateWaveform } from "../src/domain/validate";

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../backend/tests/fixtures");

/**
 * These signals have no SSB, but every fixture that exercises the receiver needs
 * it: without SSB there is no PSS to acquire on and no MIB to decode.
 *
 * Turning it on is not enough. They place a full-bandwidth PDSCH from
 * symbol 2, and every SS/PBCH candidate starts at symbol 2 or 8 — so the block
 * would land on the PDSCH's DMRS, which cannot be rate-matched around and leaves
 * the transport block unrecoverable (the validator says so). The PDSCH is
 * therefore narrowed to the resource blocks below the SSB, giving a fixture that
 * is both decodable end to end and a schedule a real gNB could use.
 *
 * In TDD only the first three SSBs are sent. SIB1 follows each SSB one slot
 * apart, and the pattern has three downlink slots in a row, so a fourth would
 * land on uplink symbols.
 */
function withSsbAndSi(wf: Waveform, ssbStartRb = wf.ssb.startRb): Waveform {
  const ssb = {
    ...wf.ssb,
    enabled: true,
    startRb: ssbStartRb,
    ...(wf.config.duplexMode === "TDD" ? { positionsInBurst: Array.from({ length: 8 }, (_, i) => i < 3) } : {}),
  };
  const slots = wf.slots.map((slot) => ({
    ...slot,
    allocations: slot.allocations.map((a) =>
      a.type === "PDSCH" && a.startRb < ssb.startRb + SSB_NUM_RB && a.startRb + a.numRb > ssb.startRb
        ? { ...a, numRb: Math.max(1, ssb.startRb - a.startRb) }
        : a,
    ),
  }));
  const si = defaultSiConfig(wf.config);
  return { ...wf, ssb, slots, si: { ...si, sib1: { ...si.sib1, enabled: true } } };
}

/**
 * The same carrier starting above Point A. DMRS sequences, CORESET groups and the
 * SSB offset all count from Point A rather than from the carrier, which no other
 * fixture can tell apart; an offset of 9 is a multiple of none of the sizes
 * involved (2, 4 and 6). The PDCCH moves up to the first group of six blocks, which
 * leaves CORESET#0 clear of it.
 */
function offsetFromPointA(wf: Waveform, offsetToCarrier: number): Waveform {
  const { carrierFreqMHz, nRB, mu } = wf.config;
  return {
    ...wf,
    config: { ...wf.config, offsetToCarrier, pointAMHz: pointAForCentre(carrierFreqMHz, nRB, mu, offsetToCarrier) },
    slots: wf.slots.map((slot) => ({
      ...slot,
      allocations: slot.allocations.map((a) =>
        a.type === "PDCCH" ? { ...a, startRb: Math.ceil(offsetToCarrier / 6) * 6 - offsetToCarrier } : a,
      ),
    })),
  };
}

/** A CSI-RS or PRS next to the PDSCH. */
interface Signal {
  type: "CSI-RS" | "PRS";
  params: ParamMap;
  startSymbol: number;
  numSymbols?: number;
  startRb?: number;
  numRb?: number;
}

/** One PDSCH feature: what differs from a plain grant, for the channel and its PDCCH. */
interface Feature {
  data: ParamMap;
  signals?: Signal[];
  control?: ParamMap;
  startSymbol?: number;
  numSymbols?: number;
  startRb?: number;
  numRb?: number;
  controlRb?: number;
  /** Further devices in the slot, each with a PDCCH of its own. */
  others?: Omit<Feature, "signals" | "others">[];
}

/** One layer per PDSCH, so a single antenna carries all of it and any receiver can check it. */
const PDSCH_FEATURES: Feature[] = [
  { data: { mcsTable: "1024QAM", mcs: 26 } },
  { data: { resourceAllocation: 0, rbgConfig: 1, rbgBitmap: "b38" } },
  { data: { resourceAllocation: 0, rbgConfig: 2, rbgBitmap: "d8" } },
  { data: { vrbToPrbMapping: "interleaved", vrbToPrbInterleaverSize: 4 }, startRb: 9, numRb: 30 },
  { data: { vrbToPrbMapping: "interleaved", vrbToPrbInterleaverSize: 2 }, startRb: 2, numRb: 17 },
  { data: { dmrsPorts: "8", dmrsCdmGroups: 2, nSCID: 1, dmrsScramblingId0: 40000, dmrsScramblingId1: 50001 } },
  { data: { dmrsPorts: "2", dmrsCdmGroups: 1, dmrsAddPos: 3 } },
  { data: { ptrsEnabled: true, ptrsTimeDensity: 1, ptrsFreqDensity: 2, rnti: 4097 }, numRb: 31 },
  { data: { ptrsEnabled: true, ptrsTimeDensity: 4, ptrsFreqDensity: 4, ptrsReOffset: 3, rnti: 4098, rv: 2, mcs: 3 } },
  // Starts on the CORESET's second symbol, so it has to be mapped around it.
  { data: { mcs: 10 }, startSymbol: 1, numSymbols: 13 },
  { data: { mcsTable: "low-SE", mcs: 1, dmrsAddPos: 0, powerControlOffsetSsDb: -3 }, numSymbols: 5 },
  { data: { mcsTable: "256QAM", mcs: 27, xOverhead: 12, nIdPdsch: 1023, powerControlOffsetSsDb: 6 } },
  { data: { rnti: 0xabcd }, control: { pdcchDmrsScramblingId: 65535, aggregationLevel: 2 } },
  // A fallback grant from a common search space counts blocks from its CORESET.
  // Interleaved, it is spread over the initial bandwidth's size from there, which
  // is one block more than there is room for; these 20 stay clear of the last.
  {
    data: { mcs: 4, dmrsAddPos: 2, dmrsCdmGroups: 2, vrbToPrbMapping: "interleaved" },
    control: { dciFormat: "1_0", searchSpaceType: "common-Type3" },
    startRb: 7,
    numRb: 20,
  },
  {
    data: { mcs: 4, dmrsAddPos: 2, dmrsCdmGroups: 2 },
    control: { dciFormat: "1_0", searchSpaceType: "common-Type3" },
    startRb: 19,
    numRb: 20,
    controlRb: 13,
  },
  { data: { mcs: 23, dmrsAddPos: 0, dmrsCdmGroups: 1, rv: 3, maxMimoLayers: 1 }, numRb: 48 },
];

/** Up to four layers, where every port's DMRS and the layers' shared power show. */
const LAYER_FEATURES: Feature[] = [
  { data: { numLayers: 2, dmrsCdmGroups: 1, dmrsPorts: "3", mcs: 10 } },
  { data: { numLayers: 2, dmrsCdmGroups: 2, dmrsPorts: "c", mcs: 17, powerControlOffsetSsDb: 3 } },
  { data: { numLayers: 3, dmrsCdmGroups: 2, dmrsPorts: "7", mcs: 20, ptrsEnabled: true }, numRb: 31 },
  { data: { numLayers: 4, dmrsCdmGroups: 2, dmrsPorts: "f", mcs: 27, ptrsEnabled: true, ptrsEpreRatio: 1 } },
];

/** Mapping type B, two-symbol DM-RS and two codewords, all with DM-RS type 1. */
const DMRS_FEATURES: Feature[] = [
  { data: { mcs: 16, mappingType: "B", dmrsAddPos: 2 } },
  { data: { mcs: 10, mappingType: "B" }, startSymbol: 5, numSymbols: 7 },
  { data: { mcs: 4, mappingType: "B", dmrsAddPos: 0, dmrsCdmGroups: 1 }, startSymbol: 12, numSymbols: 2 },
  // These start on the CORESET, so their DM-RS waits: for one symbol, then for two,
  // where the 7-symbol one loses its additional position.
  { data: { mcs: 12, mappingType: "B", dmrsAddPos: 2 }, startSymbol: 1, numSymbols: 11 },
  { data: { mcs: 8, mappingType: "B" }, startSymbol: 0, numSymbols: 7 },
  { data: { mcs: 16, dmrsMaxLength: 2, dmrsPorts: "10" } },
  { data: { mcs: 16, dmrsMaxLength: 2, dmrsFrontLoad: 1, dmrsPorts: "4" } },
  { data: { mcs: 13, dmrsMaxLength: 2, mappingType: "B", numLayers: 2, dmrsPorts: "44" }, startSymbol: 3, numSymbols: 9 },
  { data: { mcs: 18, dmrsMaxLength: 2, numLayers: 4, dmrsPorts: "33", ptrsEnabled: true, ptrsTimeDensity: 2 } },
  { data: { mcs: 14, mcsCw1: 9, dmrsMaxLength: 2, numLayers: 5, maxMimoLayers: 8, dmrsAddPos: 0, ptrsEnabled: true } },
  { data: { mcs: 6, mcsCw1: 11, rvCw1: 1, dmrsMaxLength: 2, numLayers: 7, maxMimoLayers: 8 } },
  { data: { mcs: 20, mcsCw1: 24, rvCw1: 3, dmrsMaxLength: 2, numLayers: 8, maxMimoLayers: 8, dmrsAddPos: 0 } },
];

const csiRs = (startSymbol: number, params: ParamMap, rect: Partial<Signal> = {}): Signal => ({
  type: "CSI-RS",
  startSymbol,
  params: { density: 1, scramblingId: 700, ...params },
  ...rect,
});
const prs = (startSymbol: number, params: ParamMap, rect: Partial<Signal> = {}): Signal => ({
  type: "PRS",
  startSymbol,
  params,
  startRb: 27,
  numRb: 24,
  ...rect,
});

/**
 * CSI-RS that PDSCH is mapped around, and PRS beside it: the table rows of up to
 * eight ports, which is as many as ocudu has.
 */
const REFERENCE_SIGNAL_FEATURES: Feature[] = [
  { data: { mcs: 10 }, signals: [csiRs(4, { rowNumber: 1, density: 3, freqDomainAllocation: "4" })] },
  { data: { mcs: 12 }, signals: [csiRs(6, { rowNumber: 2, freqDomainAllocation: "200", scramblingId: 1023 })] },
  {
    data: { mcs: 12 },
    signals: [
      csiRs(6, { rowNumber: 2, density: 0.5, densityPrbs: "odd", freqDomainAllocation: "1", powerControlOffsetSsDb: 6 }, { startRb: 3, numRb: 28 }),
      csiRs(8, { rowNumber: 3, density: 0.5, densityPrbs: "even", freqDomainAllocation: "8", powerControlOffsetSsDb: -3 }),
    ],
  },
  { data: { mcs: 14, numLayers: 2, dmrsPorts: "3" }, signals: [csiRs(5, { rowNumber: 3, freqDomainAllocation: "20" })] },
  { data: { mcs: 14 }, signals: [csiRs(13, { rowNumber: 4, freqDomainAllocation: "2", powerControlOffsetSsDb: 3 })] },
  { data: { mcs: 16, ptrsEnabled: true, ptrsTimeDensity: 1 }, signals: [csiRs(5, { rowNumber: 5, freqDomainAllocation: "2" })] },
  { data: { mcs: 9 }, signals: [csiRs(6, { rowNumber: 6, freqDomainAllocation: "2d" })] },
  { data: { mcs: 9 }, signals: [csiRs(6, { rowNumber: 7, freqDomainAllocation: "12" })] },
  { data: { mcs: 9 }, signals: [csiRs(8, { rowNumber: 8, freqDomainAllocation: "21" }, { startRb: 7, numRb: 24 })] },
  // Tracking, and zero power for another cell's CSI-RS.
  { data: { mcs: 11 }, signals: [csiRs(4, { csiType: "TRS", freqDomainAllocation: "1" })] },
  {
    data: { mcs: 11 },
    signals: [
      csiRs(6, { csiType: "ZP", rowNumber: 4, freqDomainAllocation: "1" }),
      csiRs(7, { rowNumber: 2, freqDomainAllocation: "800" }),
    ],
  },
  // On the DM-RS symbol, in the CDM group this PDSCH leaves to others.
  { data: { mcs: 8, dmrsPorts: "1", dmrsCdmGroups: 2 }, signals: [csiRs(2, { rowNumber: 2, freqDomainAllocation: "2" })] },
  ...([[2, 2, 1, 4], [4, 4, 3, 5], [6, 12, 4, 2], [12, 12, 11, 2], [2, 12, 0, 2]] as const).map(
    ([combSize, numSymbols, combOffset, startSymbol]): Feature => ({
      data: { mcs: 10 },
      numRb: 27,
      signals: [prs(startSymbol, { combSize, combOffset, sequenceId: 4095 - 300 * combOffset, powerControlOffsetSsDb: combOffset - 3 }, { numSymbols })],
    }),
  ),
];

/** Rows of more than eight ports. Their CSI-RS takes a good part of the slot, so the PDSCH is a light one. */
const MANY_PORT_FEATURES: Feature[] = [
  { rowNumber: 9, freqDomainAllocation: "3f" },
  { rowNumber: 10, freqDomainAllocation: "15" },
  { rowNumber: 11, density: 0.5, densityPrbs: "odd", freqDomainAllocation: "2d" },
  { rowNumber: 12, freqDomainAllocation: "36" },
  { rowNumber: 13, freqDomainAllocation: "7", firstOfdmSymbol2: 8 },
  { rowNumber: 14, density: 0.5, densityPrbs: "even", freqDomainAllocation: "2a", firstOfdmSymbol2: 7 },
  { rowNumber: 15, freqDomainAllocation: "2c" },
  { rowNumber: 16, freqDomainAllocation: "33", firstOfdmSymbol2: 9 },
  { rowNumber: 17, density: 0.5, densityPrbs: "odd", freqDomainAllocation: "f", firstOfdmSymbol2: 8 },
  { rowNumber: 18, freqDomainAllocation: "3c" },
].map((params) => ({ data: { mcs: 5 }, signals: [csiRs(5, { ...params, scramblingId: 321 })] }));

/** What the specification has and ocudu does not (docs/conformance/ocudu-deviations.md). */
const BEYOND_OCUDU_FEATURES: Feature[] = [
  // OD-011: DMRS in every REG around the PDCCH.
  { data: { mcs: 5 }, control: { precoderGranularity: "allContiguousRBs", aggregationLevel: 2 } },
  // OD-002: PT-RS on a port other than 1000.
  { data: { mcs: 12, dmrsPorts: "8", dmrsCdmGroups: 2, ptrsEnabled: true, ptrsReOffset: 2 } },
  // OD-001: DMRS configuration type 2.
  { data: { mcs: 12, dmrsType: 2, dmrsPorts: "2", dmrsCdmGroups: 1 } },
  { data: { mcs: 15, dmrsType: 2, numLayers: 2, dmrsPorts: "30", dmrsCdmGroups: 3, ptrsEnabled: true, ptrsReOffset: 1 } },
  { data: { mcs: 9, dmrsType: 2, numLayers: 4, dmrsPorts: "f", dmrsCdmGroups: 2, dmrsAddPos: 2 } },
  { data: { mcs: 9, dmrsType: 2, dmrsMaxLength: 2, dmrsPorts: "800", dmrsCdmGroups: 3 } },
  { data: { mcs: 9, dmrsType: 2, dmrsMaxLength: 2, dmrsFrontLoad: 1, dmrsPorts: "5", dmrsCdmGroups: 2, numLayers: 2 } },
  { data: { mcs: 11, dmrsType: 2, dmrsMaxLength: 2, numLayers: 3, dmrsPorts: "430", dmrsCdmGroups: 3, mappingType: "B" }, startSymbol: 4, numSymbols: 10 },
  { data: { mcs: 7, mcsCw1: 13, dmrsType: 2, numLayers: 6, maxMimoLayers: 8, dmrsCdmGroups: 3, ptrsEnabled: true } },
  { data: { mcs: 17, mcsCw1: 10, dmrsType: 2, dmrsMaxLength: 2, numLayers: 5, maxMimoLayers: 8, dmrsCdmGroups: 2, ptrsEnabled: true } },
  { data: { mcs: 10, mcsCw1: 12, dmrsType: 2, dmrsMaxLength: 2, numLayers: 8, maxMimoLayers: 8, dmrsCdmGroups: 2 } },
];

/** Low-PAPR DM-RS on ports of one CDM group, for which ocudu can take the other n_SCID. */
const LOW_PAPR_ONE_GROUP: Feature[] = [
  { data: { mcs: 12, lowPaprDmrs: true, numLayers: 2, dmrsPorts: "3" } },
  { data: { mcs: 12, lowPaprDmrs: true, dmrsPorts: "4", dmrsScramblingId0: 77, dmrsScramblingId1: 4242 } },
  { data: { mcs: 12, lowPaprDmrs: true, numLayers: 2, dmrsPorts: "c", nSCID: 1, dmrsScramblingId0: 60001, dmrsScramblingId1: 5 } },
  { data: { mcs: 9, lowPaprDmrs: true, dmrsMaxLength: 2, dmrsPorts: "40", dmrsScramblingId1: 17, dmrsAddPos: 1 } },
];

const LOW_PAPR_GROUPS: Feature[] = [
  { data: { mcs: 9, lowPaprDmrs: true, numLayers: 4, dmrsPorts: "f", dmrsScramblingId0: 1000, dmrsScramblingId1: 2000 } },
  { data: { mcs: 9, lowPaprDmrs: true, numLayers: 2, dmrsPorts: "5", nSCID: 1, dmrsScramblingId1: 2000 } },
  { data: { mcs: 9, lowPaprDmrs: true, dmrsType: 2, dmrsPorts: "10", dmrsCdmGroups: 3, ptrsEnabled: true, ptrsReOffset: 1 } },
  { data: { mcs: 9, lowPaprDmrs: true, dmrsType: 2, numLayers: 4, dmrsPorts: "f", dmrsCdmGroups: 3, nSCID: 1, dmrsScramblingId0: 9 } },
  { data: { mcs: 7, mcsCw1: 13, lowPaprDmrs: true, dmrsType: 2, numLayers: 6, maxMimoLayers: 8, dmrsCdmGroups: 3, dmrsScramblingId0: 8, dmrsScramblingId1: 65535 } },
  { data: { mcs: 10, lowPaprDmrs: true, dmrsMaxLength: 2, numLayers: 4, dmrsPorts: "55" } },
];

/** PDSCHs from symbol 0 that only go around the PDCCH that schedules them, not all of its CORESET (TS 38.214 §5.1.4.1). */
const UNRESERVED_CORESET: Feature[] = [
  { data: { mcs: 9 }, control: { cceRegMappingType: "nonInterleaved" }, startSymbol: 0, numSymbols: 14 },
  { data: { mcs: 12, numLayers: 2 }, control: { cceRegMappingType: "interleaved", regBundleSize: 2 }, startSymbol: 0, numSymbols: 14 },
  { data: { mcs: 9, vrbToPrbMapping: "interleaved" }, control: { aggregationLevel: 2, cceStart: 4 }, startSymbol: 1, numSymbols: 13, startRb: 3, numRb: 20 },
  // Beside the CORESET altogether, and one that reserves it.
  { data: { mcs: 9 }, startSymbol: 0, numSymbols: 10, startRb: 30, numRb: 12 },
  { data: { mcs: 9 }, control: { rateMatchCoreset: true }, startSymbol: 0, numSymbols: 14 },
].map((f) => ({ ...f, control: { rateMatchCoreset: false, ...(f as Feature).control } }));

/** A document with one feature of the PDSCH or its PDCCH in each slot. */
function pdschFeatures(name: string, features: Feature[], { preset = "fdd-16qam", lteCrs }: { preset?: keyof typeof CODED_RECIPES; lteCrs?: LteCrsPattern[] } = {}): Waveform {
  const uid = counterUid();
  const base = codedWaveform(preset, uid);
  const { carrierFreqMHz, nRB, mu } = base.config;
  const offsetToCarrier = 5;
  const config = {
    ...base.config,
    name,
    pci: 321,
    offsetToCarrier,
    pointAMHz: pointAForCentre(carrierFreqMHz, nRB, mu, offsetToCarrier),
    ...(lteCrs ? { lteCrs } : {}),
  };
  const slots = features.map((f, index): Slot => {
    const slot: Slot = { ...base.slots[0], id: uid("slot"), index, allocations: [] };
    const grant = (g: Feature, device: number): Slot["allocations"] => {
      const control = { id: uid("alloc"), type: "PDCCH" as const, bwpId: base.bwps[0].id };
      const pdcch = resolveAllocation(
        config,
        slot,
        {
          ...control,
          startSymbol: 0,
          numSymbols: 2,
          startRb: g.controlRb ?? 1,
          numRb: 24,
          params: { ...defaultParams("PDCCH"), coresetRb: 24, aggregationLevel: 4, ...g.control },
        },
        base.bwps,
      );
      const pdsch = resolveAllocation(
        config,
        { ...slot, allocations: [pdcch] },
        {
          id: uid("alloc"),
          type: "PDSCH",
          bwpId: base.bwps[0].id,
          scheduledBy: pdcch.id,
          startSymbol: g.startSymbol ?? 2,
          numSymbols: g.numSymbols ?? 12,
          startRb: g.startRb ?? 0,
          numRb: g.numRb ?? nRB,
          params: { ...defaultParams("PDSCH"), rnti: 100 + index + 1000 * device, ...g.data },
        },
        base.bwps,
      );
      return [pdcch, pdsch];
    };
    const granted = grant(f, 0);
    const signals = (f.signals ?? []).map((signal) => {
      const { type, params, startSymbol } = signal;
      const rect = { startSymbol, numSymbols: signal.numSymbols ?? 1, startRb: signal.startRb ?? 0, numRb: signal.numRb ?? nRB };
      const a = { id: uid("alloc"), type, bwpId: base.bwps[0].id, ...rect, params: { ...defaultParams(type), ...params } };
      return resolveAllocation(config, slot, a, base.bwps);
    });
    const others = (f.others ?? []).flatMap((other, i) => grant(other, i + 1));
    return { ...slot, allocations: [...granted, ...signals, ...others] };
  });
  return { ...base, config, slots };
}

/**
 * An LTE carrier under this one. Its blocks start on the 11th subcarrier of ours,
 * so every mask is out of step, and above its centre by one more.
 */
const LTE_CARRIER: LteCrsPattern = {
  carrierFreqDL: 370, carrierBandwidthDL: 50, nrofCrsPorts: 2, vShift: 4,
  mbsfn: [{ period: 1, offset: 0, allocation1: "000100" }],
};
/** With dmrs-TypeA-Position pos3 the first DM-RS lies between LTE's symbols 0, 4, 7 and 11. */
const LATE = { dmrsTypeAPosition: 3 };

/** PDSCH mapped around few enough different patterns for ocudu, with no DM-RS on LTE's symbols. */
const LTE_CRS_FEATURES: Feature[] = [
  { data: { ...LATE, mcs: 12, dmrsAddPos: 0 }, startRb: 2, numRb: 21 },
  { data: { ...LATE, mcs: 16, dmrsAddPos: 1, additionalDmrsDlAlt: true }, startRb: 2, numRb: 46 },
  { data: { ...LATE, mcs: 9, mappingType: "B", dmrsAddPos: 1 }, startSymbol: 4, numSymbols: 10, startRb: 25, numRb: 1 },
  { data: { ...LATE, mcs: 9, mappingType: "B", dmrsAddPos: 1 }, startSymbol: 5, numSymbols: 9, startRb: 26, numRb: 24 },
  { data: { ...LATE, mcs: 7, mappingType: "B", dmrsAddPos: 1 }, startSymbol: 2, numSymbols: 10, startRb: 20, numRb: 9 },
  { data: { ...LATE, mcs: 20, numLayers: 2, dmrsAddPos: 0 }, startRb: 3, numRb: 40 },
  // An MBSFN subframe: LTE has nothing after its first symbol.
  { data: { ...LATE, mcs: 14, dmrsAddPos: 1 } },
  { data: { ...LATE, mcs: 14, dmrsAddPos: 1, avoidLteCrs: false } },
];

/** Two LTE carriers, one with a single port and one with four. */
const LTE_CARRIERS: LteCrsPattern[] = [
  {
    carrierFreqDL: 220, carrierBandwidthDL: 25, nrofCrsPorts: 1, vShift: 2,
    mbsfn: [{ period: 2, offset: 1, allocation1: "100000" }, { period: 1, offset: 0, allocation1: "000000", allocation2: "01" }],
  },
  {
    carrierFreqDL: 500, carrierBandwidthDL: 15, nrofCrsPorts: 4, vShift: 5,
    mbsfn: [{ period: 4, offset: 0, allocation1: "010000".padEnd(24, "0"), allocation2: "00100000" }],
  },
];

/** The same with more patterns than ocudu has room for, or on the symbols of the DM-RS. */
const LTE_CRS_BEYOND_OCUDU: Feature[] = [
  { data: { ...LATE, mcs: 12, dmrsAddPos: 0 } },
  { data: { ...LATE, mcs: 16, dmrsAddPos: 1, additionalDmrsDlAlt: true } },
  { data: { ...LATE, mcs: 11, dmrsAddPos: 1, additionalDmrsDlAlt: true } },
  // The PDSCH shares its first symbols with the CORESET and with LTE.
  { data: { ...LATE, mcs: 10, dmrsAddPos: 0, numLayers: 4 }, startSymbol: 0, numSymbols: 14 },
  { data: { ...LATE, mcs: 10, dmrsAddPos: 0, vrbToPrbMapping: "interleaved", ptrsEnabled: true, rnti: 4097 }, startRb: 1, numRb: 37 },
  { data: { ...LATE, mcs: 10, dmrsAddPos: 0, resourceAllocation: 0, rbgConfig: 1, rbgBitmap: "b38" } },
  // DM-RS and LTE on the same symbol, next to each other.
  { data: { ...LATE, mcs: 6, mappingType: "B", dmrsAddPos: 0, dmrsType: 2, dmrsCdmGroups: 1 }, startSymbol: 4, numSymbols: 7, startRb: 1, numRb: 24 },
  { data: { ...LATE, mcs: 9, mappingType: "B", dmrsAddPos: 1, dmrsType: 2 }, startSymbol: 4, numSymbols: 10 },
  { data: { ...LATE, mcs: 13, dmrsAddPos: 0 }, signals: [csiRs(8, { rowNumber: 4, freqDomainAllocation: "2" }), csiRs(11, { rowNumber: 3, freqDomainAllocation: "4", csiType: "ZP" })] },
  { data: { ...LATE, mcs: 13, dmrsAddPos: 0 } },
  { data: { ...LATE, mcs: 13, dmrsAddPos: 0 } },
  { data: { ...LATE, mcs: 13, dmrsAddPos: 0 } },
];

/** PRS over a slot with two SS/PBCH blocks, whose symbols it has to skip whole. */
function prsAroundSsb(): Waveform {
  const wf = pdschFeatures("PRS around SSB", [
    { data: {}, signals: [prs(1, { combSize: 6, combOffset: 5, sequenceId: 3000 }, { numSymbols: 12 })] },
    { data: {}, signals: [prs(2, { combSize: 2, combOffset: 1, sequenceId: 12 }, { startRb: 3, numRb: 44, numSymbols: 12 })] },
  ]);
  const slots = wf.slots.map((slot) => ({ ...slot, allocations: slot.allocations.filter((a) => a.type === "PRS") }));
  return { ...wf, ssb: { ...wf.ssb, enabled: true, startRb: 2 }, slots };
}

/** One PUSCH, PUCCH or SRS. A slot has any number, each from another device. */
interface Uplink {
  type?: "PUSCH" | "PUCCH" | "SRS";
  params: ParamMap;
  startSymbol?: number;
  numSymbols?: number;
  startRb?: number;
  numRb?: number;
}

/** Aggregation level 2 at the n-th place of the CORESET, which has four. */
const nth = (n: number): ParamMap => ({ aggregationLevel: 2, cceStart: 2 * n });

/** Two PDCCHs of one CORESET, where DMRS in all of its contiguous blocks belongs to both (OD-011). */
const wideDmrs = (n: number, more: ParamMap = {}): ParamMap => ({ ...nth(n), precoderGranularity: "allContiguousRBs", ...more });
const SHARED_CORESET: Feature[] = [
  { data: { mcs: 5 }, numRb: 20, control: wideDmrs(0), others: [{ data: { mcs: 8 }, startRb: 24, numRb: 20, control: wideDmrs(1) }] },
  {
    data: { mcs: 9 }, numRb: 12, control: wideDmrs(3, { powerControlOffsetSsDb: 3 }),
    others: [{ data: { mcs: 4 }, startRb: 16, numRb: 25, control: wideDmrs(1, { powerControlOffsetSsDb: 3 }) }],
  },
];

/** Several devices on the same blocks, on four transmit ports together. */
const MU_MIMO_FEATURES: Feature[] = [
  // One CDM group, told apart by the frequency cover code.
  { data: { mcs: 9, dmrsPorts: "1" }, control: nth(0), others: [{ data: { mcs: 16, dmrsPorts: "2", firstTxPort: 1 }, control: nth(1) }] },
  // Two groups and two layers each, on blocks that only partly coincide.
  {
    data: { mcs: 12, numLayers: 2, dmrsPorts: "3" }, numRb: 31, control: nth(0),
    others: [{ data: { mcs: 7, numLayers: 2, dmrsPorts: "c", firstTxPort: 2, powerControlOffsetSsDb: 3 }, startRb: 17, numRb: 30, control: nth(1) }],
  },
  {
    data: { mcs: 5, dmrsPorts: "8", firstTxPort: 3 }, control: nth(0),
    others: ["1", "2", "4"].map((dmrsPorts, i) => ({ data: { mcs: 6 + i, dmrsPorts, firstTxPort: i }, control: nth(i + 1) })),
  },
  // The same port with two sequences, which are not orthogonal.
  {
    data: { mcs: 4, dmrsCdmGroups: 1, nSCID: 0 }, control: nth(0),
    others: [{ data: { mcs: 3, dmrsCdmGroups: 1, nSCID: 1, dmrsScramblingId1: 777, firstTxPort: 1 }, control: nth(1) }],
  },
  // One ends before the other, with the DM-RS of both on one symbol.
  {
    data: { mcs: 10, dmrsAddPos: 0, dmrsPorts: "1" }, control: nth(0),
    others: [{ data: { mcs: 14, dmrsAddPos: 0, dmrsPorts: "4", firstTxPort: 1 }, startSymbol: 2, numSymbols: 9, startRb: 7, numRb: 20, control: nth(1) }],
  },
];

/** Twelve layers for six devices, and what else ocudu has no part in. */
const MU_MIMO_BEYOND_OCUDU: Feature[] = [
  {
    data: { mcs: 9, numLayers: 2, dmrsType: 2, dmrsMaxLength: 2, dmrsCdmGroups: 3, dmrsPorts: "3" }, control: { aggregationLevel: 1, cceStart: 0 },
    others: ["c", "30", "c0", "300", "c00"].map((dmrsPorts, i) => ({
      data: { mcs: 10 + i, numLayers: 2, dmrsType: 2, dmrsMaxLength: 2, dmrsCdmGroups: 3, dmrsPorts, firstTxPort: 2 * i + 2 },
      control: { aggregationLevel: 1, cceStart: i + 1 },
    })),
  },
  // Each has PT-RS where the other has data.
  {
    data: { mcs: 12, dmrsPorts: "1", ptrsEnabled: true }, control: nth(0),
    others: [{ data: { mcs: 13, dmrsPorts: "2", ptrsEnabled: true, ptrsReOffset: 1, firstTxPort: 1 }, control: nth(1) }],
  },
];

const UCI = { uciOnPusch: true };
const TRANSFORM = { transformPrecoding: true };
const HOP = { freqHopping: true };
const codebook = (numAntennaPorts: number, numLayers: number, tpmi: number) => ({ txScheme: "codebook", numAntennaPorts, numLayers, tpmi });

/** PUSCH that ocudu, which only receives them, can decode: DM-RS type 1 on ports from 0, with nothing between them. */
const PUSCH_FEATURES: Uplink[][] = [
  [{ params: { mcs: 16 } }],
  [{ params: { mcsTable: "256QAM", mcs: 21, numLayers: 2, nSCID: 1, dmrsScramblingId1: 50001, nIdPusch: 1023 }, startRb: 3, numRb: 40 }],
  [{ params: { mcs: 11, numLayers: 3, dmrsAddPos: 2, powerControlOffsetSsDb: -3 }, numRb: 33 }],
  [{ params: { mcs: 19, numLayers: 4, dmrsAddPos: 3, powerControlOffsetSsDb: 6 } }],
  [{ params: { mcs: 12, ...codebook(2, 1, 4) } }],
  [{ params: { mcs: 12, ...codebook(4, 1, 13) } }],
  [{ params: { mcs: 14, ...codebook(4, 2, 14) } }],
  [{ params: { mcs: 10, ...codebook(4, 3, 4) } }],
  [{ params: { mcs: 15, ...codebook(4, 4, 4) } }],
  [{ params: { mcs: 8, mappingType: "B", dmrsAddPos: 1 }, startSymbol: 5, numSymbols: 7 }],
  [{ params: { mcs: 3, mappingType: "B", dmrsAddPos: 0 }, startSymbol: 11, numSymbols: 2 }],
  [{ params: { mcs: 9, resourceAllocation: 0, rbgBitmap: "7f0" } }],
  [{ params: { mcs: 26, rateMatching: "limited", maxMimoLayers: 1, dmrsAddPos: 0 } }],
  // Two devices, each with part of the band.
  [
    { params: { mcs: 7, rnti: 4000 }, startRb: 0, numRb: 20 },
    { params: { mcs: 18, rnti: 4001, numLayers: 2, powerControlOffsetSsDb: -6 }, startRb: 22, numRb: 25 },
  ],
  [{ params: { ...TRANSFORM, mcs: 14 }, startRb: 2, numRb: 45 }],
  [{ params: { ...TRANSFORM, mcsTable: "256QAM", mcs: 20, nPuschIdentity: 1007 }, startRb: 1, numRb: 36 }],
  [{ params: { ...TRANSFORM, mcs: 5, mappingType: "B" }, startSymbol: 3, numSymbols: 10, numRb: 6 }],
  [{ params: { ...UCI, mcs: 13, harqAckBitLen: 1, uciPayload: "8" } }],
  [{ params: { ...UCI, mcs: 13, harqAckBitLen: 2, csiPart1BitLen: 4, uciPayload: "68" } }],
  [{ params: { ...UCI, mcs: 16, harqAckBitLen: 7, csiPart1BitLen: 15, alphaScaling: 0.65 } }],
  [{ params: { ...UCI, mcs: 20, numLayers: 2, harqAckBitLen: 40, csiPart1BitLen: 11 } }],
  [{ params: { ...UCI, mcs: 10, csiPart1BitLen: 22 }, numRb: 20 }],
  [{ params: { ...UCI, ...TRANSFORM, mcs: 12, harqAckBitLen: 3, csiPart1BitLen: 60 }, numRb: 24 }],
  [{ params: { ...UCI, mcs: 4, ulSch: false, csiPart1BitLen: 31 }, numRb: 4 }],
  [{ params: { ...UCI, mcs: 9, ulSch: false, harqAckBitLen: 12, csiPart1BitLen: 25 }, numRb: 8 }],
  [{ params: { ...UCI, mcs: 15, harqAckBitLen: 400, csiPart1BitLen: 6, betaOffsetHarqAck: 3 } }],
  // Part 2, and a field so long that it is cut in two.
  [{ params: { ...UCI, mcs: 13, harqAckBitLen: 1, csiPart1BitLen: 18, csiPart2BitLen: 33 }, numRb: 30 }],
  [{ params: { ...UCI, mcs: 20, harqAckBitLen: 3, csiPart1BitLen: 1, csiPart2BitLen: 1100, betaOffsetCsi2: 3 } }],
  [{ params: { ...TRANSFORM, pi2Bpsk: true, mcs: 0 }, numRb: 30 }],
  [{ params: { ...TRANSFORM, mcs: 11, ...codebook(4, 1, 12) }, numRb: 20 }],
  [{ params: { ...TRANSFORM, mcs: 11, ...codebook(2, 1, 5) }, numRb: 20 }],
];

/** PUSCH that the specification has and ocudu does not receive. */
/** Several devices on the same blocks, each on receive antennas of its own. */
const PUSCH_MU_MIMO: Uplink[][] = [
  [
    { params: { mcs: 9, dmrsPorts: "1", rnti: 700 } },
    { params: { mcs: 16, dmrsPorts: "2", rnti: 701, firstTxPort: 1 } },
  ],
  [
    { params: { mcs: 12, numLayers: 2, dmrsPorts: "3", rnti: 700 }, numRb: 31 },
    { params: { mcs: 7, numLayers: 2, dmrsPorts: "c", rnti: 701, firstTxPort: 2, powerControlOffsetSsDb: 3 }, startRb: 17, numRb: 30 },
  ],
  ["1", "2", "4", "8"].map((dmrsPorts, i) => ({ params: { mcs: 5 + i, dmrsPorts, rnti: 700 + i, firstTxPort: i } })),
  // One transforms and one does not. Their DM-RS are in different CDM groups.
  [
    { params: { ...TRANSFORM, mcs: 8, dmrsPorts: "1", rnti: 700 }, startRb: 2, numRb: 30 },
    { params: { mcs: 11, dmrsPorts: "8", rnti: 701, firstTxPort: 1 } },
  ],
  // A codebook spreads one layer over two ports, and a PUCCH comes from the third.
  [
    { params: { mcs: 6, dmrsPorts: "1", rnti: 700, ...codebook(2, 1, 4) }, numRb: 40 },
    { params: { mcs: 10, dmrsPorts: "4", rnti: 701, firstTxPort: 2 }, startRb: 5, numRb: 35 },
    { type: "PUCCH", params: { format: 1, rnti: 702, harqAckBitLen: 2, firstTxPort: 2 }, startRb: 45, numRb: 1 },
  ],
];

const PUSCH_BEYOND_OCUDU: Uplink[][] = [
  [{ params: { mcs: 9, resourceAllocation: 0, rbgBitmap: "b38" } }],
  [{ params: { ...TRANSFORM, pi2Bpsk: true, mcsTable: "low-SE", mcs: 5, dmrsPorts: "4" }, numRb: 5 }],
  // Every length of DM-RS sequence that has a table or a formula of its own.
  ...[1, 2, 3, 4].map((numRb, i): Uplink[] => [
    { params: { ...TRANSFORM, mcs: 6 + i, dmrsPorts: ["1", "2", "4", "8"][i], rnti: 3000 }, startRb: 4 * i + 1, numRb },
    { params: { ...TRANSFORM, mcs: 3, dmrsSequenceHopping: "groupHopping", nPuschIdentity: 40 + i, rnti: 3001 }, startRb: 30 - i, numRb },
  ]),
  [{ params: { ...TRANSFORM, mcs: 9, dmrsSequenceHopping: "groupHopping", nPuschIdentity: 517, dmrsAddPos: 3 }, numRb: 15 }],
  [{ params: { ...TRANSFORM, mcs: 9, dmrsSequenceHopping: "sequenceHopping", nPuschIdentity: 88, dmrsAddPos: 3 }, numRb: 27 }],
  [{ params: { ...TRANSFORM, mcs: 9, dmrsSequenceHopping: "groupHopping", dmrsMaxLength: 2, dmrsPorts: "20" }, numRb: 18 }],
  // PT-RS among the samples that are transformed, in each of its patterns.
  ...["2x2", "2x4", "4x2", "4x4", "8x4"].map((ptrsGroups, i): Uplink[] => [
    { params: { ...TRANSFORM, mcs: [2, 12, 19, 24, 10][i], ptrsEnabled: true, ptrsGroups, ptrsTimeDensity: 1 + (i % 2), rnti: 200 + i }, startRb: i, numRb: [3, 5, 9, 25, 32][i] },
  ]),
  // Hopping within the slot, with either mapping type.
  [{ params: { ...HOP, mcs: 14, secondHopPrb: 28 }, numRb: 18 }],
  [{ params: { ...HOP, mcs: 14, secondHopPrb: 0, dmrsAddPos: 0, dmrsTypeAPosition: 2 }, startRb: 20, numRb: 25, numSymbols: 11 }],
  [{ params: { ...HOP, mcs: 7, mappingType: "B", secondHopPrb: 30, numLayers: 2 }, startSymbol: 2, numSymbols: 11, numRb: 12 }],
  [{ params: { ...HOP, ...TRANSFORM, mcs: 10, secondHopPrb: 24, dmrsSequenceHopping: "groupHopping", ptrsEnabled: true, ptrsGroups: "4x2" }, numRb: 16 }],
  [{ params: { ...HOP, mcs: 16, secondHopPrb: 21, ptrsEnabled: true, ptrsTimeDensity: 2, rnti: 77 }, numRb: 21 }],
  [{ params: { ...HOP, ...UCI, mcs: 14, secondHopPrb: 21, harqAckBitLen: 2, csiPart1BitLen: 20, csiPart2BitLen: 14 }, numRb: 21 }],
  [{ params: { ...HOP, ...UCI, mcs: 14, secondHopPrb: 21, harqAckBitLen: 9, csiPart1BitLen: 20, csiPart2BitLen: 5, numLayers: 2 }, numRb: 21 }],
  [{ params: { ...HOP, ...UCI, mcs: 8, ulSch: false, secondHopPrb: 21, harqAckBitLen: 1, csiPart1BitLen: 20, csiPart2BitLen: 70 }, numRb: 7 }],
  [{ params: { ...HOP, ...UCI, mcs: 8, ulSch: false, secondHopPrb: 21, harqAckBitLen: 5, csiPart1BitLen: 20, csiPart2BitLen: 70 }, numRb: 7 }],
  [{ params: { ...HOP, ...UCI, mcs: 8, ulSch: false, secondHopPrb: 21, harqAckBitLen: 5, csiPart1BitLen: 20 }, numRb: 7 }],
  [{ params: { ...HOP, ...UCI, mcs: 8, ulSch: false, secondHopPrb: 21, harqAckBitLen: 1, csiPart1BitLen: 20 }, numRb: 7 }],
  [{ params: { ...HOP, ...UCI, mcs: 8, ulSch: false, secondHopPrb: 21, csiPart1BitLen: 20, csiPart2BitLen: 40 }, numRb: 7 }],
  // UCI with PT-RS in the way.
  [{ params: { ...UCI, mcs: 17, harqAckBitLen: 2, csiPart1BitLen: 2, csiPart2BitLen: 2, ptrsEnabled: true, ptrsFreqDensity: 4, rnti: 9 }, numRb: 26 }],
  [{ params: { ...UCI, ...TRANSFORM, pi2Bpsk: true, mcs: 1, harqAckBitLen: 1, csiPart1BitLen: 5, ptrsEnabled: true, ptrsGroups: "2x4" }, numRb: 12 }],
  // Reserved elements on DM-RS symbols that also carry data.
  [{ params: { ...UCI, mcs: 13, dmrsCdmGroups: 1, harqAckBitLen: 2, csiPart1BitLen: 30, csiPart2BitLen: 3 }, numRb: 24 }],
  // DM-RS types and ports.
  [{ params: { mcs: 13, dmrsCdmGroups: 1, dmrsPorts: "2" } }],
  [{ params: { mcs: 13, numLayers: 2, dmrsPorts: "5", dmrsMaxLength: 2, dmrsFrontLoad: 1 } }],
  [{ params: { mcs: 13, numLayers: 4, dmrsPorts: "55", dmrsMaxLength: 2 } }],
  [{ params: { mcs: 13, dmrsType: 2, numLayers: 3, dmrsPorts: "38", dmrsCdmGroups: 3 } }],
  [{ params: { mcs: 13, dmrsType: 2, numLayers: 2, dmrsPorts: "c00", dmrsCdmGroups: 3, dmrsMaxLength: 2, mappingType: "B" }, startSymbol: 1, numSymbols: 13 }],
  // PT-RS with resource elements of its own, on one port and on two.
  [{ params: { mcs: 20, ptrsEnabled: true, ptrsReOffset: 1, rnti: 11 }, numRb: 31 }],
  [{ params: { mcs: 20, numLayers: 3, ptrsEnabled: true, ptrsAssociation: 2, ptrsTimeDensity: 4 } }],
  [{ params: { mcs: 16, numLayers: 2, ptrsEnabled: true, ptrsPorts: 2 } }],
  [{ params: { mcs: 16, ...codebook(4, 2, 9), ptrsEnabled: true, ptrsPorts: 2, ptrsPower: 1 } }],
  [{ params: { mcs: 16, ...codebook(4, 4, 2), ptrsEnabled: true, ptrsPorts: 2, ptrsAssociation: 3 } }],
  [{ params: { mcs: 16, ...codebook(4, 2, 17), ptrsEnabled: true, ptrsFreqDensity: 4, dmrsType: 2, dmrsPorts: "30", dmrsCdmGroups: 3 } }],
];

/** Every codebook precoder there is, with a small PUSCH each. */
const PUSCH_PRECODERS: Uplink[][] = ([[2, 1, 6], [2, 2, 3], [4, 1, 28], [4, 2, 22], [4, 3, 7], [4, 4, 5]] as const).flatMap(
  ([ports, layers, count]) =>
    Array.from({ length: count }, (_, tpmi): Uplink[] => [
      { params: { mcs: 5, ...codebook(ports, layers, tpmi) }, startSymbol: 0, numSymbols: 4, startRb: tpmi % 7, numRb: 2 },
      ...(layers === 1
        ? [{ params: { ...TRANSFORM, mcs: 5, rnti: 900, ...codebook(ports, layers, tpmi) }, startSymbol: 0, numSymbols: 4, startRb: 20, numRb: 2 }]
        : []),
    ]),
);

/** A PUCCH, by its format. */
const pucch = (format: number, params: ParamMap, place: Omit<Uplink, "params" | "type"> = {}): Uplink => ({
  type: "PUCCH",
  numRb: 1,
  numSymbols: format === 0 || format === 2 ? 2 : 14,
  ...place,
  params: { format, harqAckBitLen: 0, ...params },
});

/** PUCCH that ocudu can decode. */
const PUCCH_FEATURES: Uplink[][] = [
  // Format 0: two devices on one resource block, told apart by cyclic shift. ocudu takes more of them for noise.
  [
    pucch(0, { harqAckBitLen: 1, uciPayload: "0" }, { startSymbol: 12 }),
    pucch(0, { harqAckBitLen: 1, uciPayload: "8", initialCyclicShift: 1 }, { startSymbol: 12 }),
    pucch(0, { harqAckBitLen: 2, uciPayload: "8", initialCyclicShift: 2 }, { startSymbol: 12, startRb: 3 }),
  ],
  [
    pucch(0, { harqAckBitLen: 1, srBitLen: 1, hoppingId: 77 }, { startSymbol: 3, numSymbols: 1, startRb: 4 }),
    pucch(0, { harqAckBitLen: 2, srBitLen: 1, freqHopping: true, secondHopPrb: 45 }, { startSymbol: 5, startRb: 7 }),
    pucch(0, { srBitLen: 1, initialCyclicShift: 5 }, { startSymbol: 9, startRb: 12 }),
  ],
  // Format 1: devices that share a block by time-domain sequence and cyclic shift.
  [0, 1, 2, 6].map((timeDomainOCC) => pucch(1, { harqAckBitLen: 1 + (timeDomainOCC % 2), timeDomainOCC, initialCyclicShift: 3 * (timeDomainOCC % 3) })),
  [0, 1, 2].map((timeDomainOCC) => pucch(1, { harqAckBitLen: 2, timeDomainOCC, freqHopping: true, secondHopPrb: 50, hoppingId: 1000 }, { startRb: 2 })),
  [
    pucch(1, { srBitLen: 1 }, { startSymbol: 10, numSymbols: 4 }),
    pucch(1, { harqAckBitLen: 2, freqHopping: true, secondHopPrb: 20 }, { startSymbol: 4, numSymbols: 5, startRb: 41 }),
  ],
  // Format 2, up to where polar codes begin and past it.
  [
    pucch(2, { harqAckBitLen: 3, srBitLen: 1 }, { numSymbols: 1, numRb: 2 }),
    pucch(2, { harqAckBitLen: 7, csiPart1BitLen: 20, nIdPucchDmrs: 40000, nIdPucchScrambling: 9 }, { startSymbol: 4, startRb: 11, numRb: 7 }),
    pucch(2, { csiPart1BitLen: 90, freqHopping: true, secondHopPrb: 35, maxCodeRate: 0.35 }, { startSymbol: 8, startRb: 3, numRb: 16 }),
  ],
  // Format 3: both modulations and every arrangement of DM-RS.
  [
    pucch(3, { harqAckBitLen: 12, srBitLen: 2 }, { numRb: 3 }),
    pucch(3, { harqAckBitLen: 400, addDmrs: true, freqHopping: true, secondHopPrb: 36 }, { startRb: 10, numRb: 15 }),
  ],
  [
    pucch(3, { csiPart1BitLen: 40, pi2Bpsk: true, addDmrs: true, nIdPucchScrambling: 1023 }, { startSymbol: 1, numSymbols: 11, numRb: 8 }),
    pucch(3, { harqAckBitLen: 11, freqHopping: true, secondHopPrb: 30 }, { startSymbol: 5, numSymbols: 4, startRb: 20, numRb: 5 }),
  ],
  // Format 4: every sequence that shares a block.
  [0, 1].map((occIndex) => pucch(4, { harqAckBitLen: 11, occIndex }, { startRb: 5 })),
  [0, 1, 2, 3].map((occIndex) => pucch(4, { harqAckBitLen: 5, srBitLen: 1, occLength: 4, occIndex, pi2Bpsk: true }, { startRb: 5 })),
  // With a PUSCH next to it, whose number in the slot it follows.
  [
    { params: { mcs: 10 }, startRb: 8, numRb: 40 },
    pucch(4, { csiPart1BitLen: 15, freqHopping: true, secondHopPrb: 50, addDmrs: true, maxCodeRate: 0.45 }, { startRb: 0 }),
  ],
];

/** PUCCH that the specification has and ocudu does not receive. */
const PUCCH_BEYOND_OCUDU: Uplink[][] = [
  // The base sequence changes with the slot and the hop.
  ...["enable", "disable"].map((groupHopping): Uplink[] => [
    pucch(0, { harqAckBitLen: 1, groupHopping, freqHopping: true, secondHopPrb: 49 }, { startSymbol: 12 }),
    pucch(1, { harqAckBitLen: 2, groupHopping, hoppingId: 700, freqHopping: true, secondHopPrb: 50 }, { startRb: 1 }),
    pucch(3, { harqAckBitLen: 700, maxCodeRate: 0.8, groupHopping, hoppingId: 728, freqHopping: true, secondHopPrb: 25 }, { startRb: 10, numRb: 8 }),
    pucch(4, { harqAckBitLen: 70, maxCodeRate: 0.8, groupHopping }, { startRb: 40 }),
  ]),
  // CSI of two parts: over one set of symbols, part of the first, and into the second and the third.
  [
    pucch(3, { harqAckBitLen: 4, csiPart1BitLen: 20, csiPart2BitLen: 60, addDmrs: true }, { numSymbols: 12, numRb: 10 }),
    pucch(3, { csiPart1BitLen: 60, csiPart2BitLen: 100, maxCodeRate: 0.25 }, { startRb: 20, numRb: 5 }),
  ],
  [
    pucch(3, { csiPart1BitLen: 100, csiPart2BitLen: 2, maxCodeRate: 0.25 }, { numRb: 5 }),
    pucch(3, { harqAckBitLen: 1, csiPart1BitLen: 30, csiPart2BitLen: 11, pi2Bpsk: true, freqHopping: true, secondHopPrb: 35 }, { startRb: 20, numRb: 10 }),
    pucch(4, { csiPart1BitLen: 8, csiPart2BitLen: 5, maxCodeRate: 0.35 }, { startSymbol: 2, numSymbols: 9, startRb: 50 }),
  ],
  // Two code blocks in part 1, with the CRC of one in its share.
  [pucch(3, { csiPart1BitLen: 500, csiPart2BitLen: 200, maxCodeRate: 0.35 }, { numRb: 16 })],
];

const HIGH: ParamMap = { ...UCI, priorityIndex: 1 };

/** Control information of two priorities, in every place it can have on a PUSCH and a PUCCH. */
const UCI_PRIORITIES: Uplink[][] = [
  // On a PUSCH of priority 1, HARQ-ACK of priority 0 comes after CSI part 1, or in its place.
  [{ params: { ...HIGH, mcs: 13, harqAckOtherBitLen: 5, betaOffsetHarqAckOther: 9 }, numRb: 20 }],
  [{ params: { ...HIGH, mcs: 13, harqAckOtherBitLen: 1, csiPart1BitLen: 18, betaOffsetHarqAckOther: 13 }, numRb: 20 }],
  [{ params: { ...HIGH, mcs: 15, harqAckBitLen: 2, harqAckOtherBitLen: 14, uciPayload: "9C3F" }, numRb: 20 }],
  [{ params: { ...HIGH, mcs: 15, harqAckBitLen: 7, harqAckOtherBitLen: 2, csiPart1BitLen: 25, numLayers: 2 }, numRb: 20 }],
  // On one of priority 0, HARQ-ACK of priority 1 goes first and moves the rest back.
  [{ params: { ...UCI, mcs: 13, harqAckOtherBitLen: 2, csiPart1BitLen: 20, csiPart2BitLen: 12, betaOffsetHarqAckOther: 12 }, numRb: 20 }],
  [{ params: { ...UCI, mcs: 13, harqAckOtherBitLen: 30 }, numRb: 20 }],
  [{ params: { ...UCI, ...TRANSFORM, mcs: 12, harqAckBitLen: 12, harqAckOtherBitLen: 1, betaOffsetHarqAck: 5 }, numRb: 20 }],
  [{ params: { ...UCI, mcs: 16, harqAckBitLen: 4, harqAckOtherBitLen: 11, csiPart1BitLen: 6, alphaScaling: 0.8 }, numRb: 20 }],
  // Without a transport block, one bit of HARQ-ACK next to CSI part 1 alone is padded to two.
  [{ params: { ...UCI, ulSch: false, mcs: 7, harqAckOtherBitLen: 1, csiPart1BitLen: 16 }, numRb: 6 }],
  // On a PUCCH, HARQ-ACK of priority 0 is the second bit.
  [
    pucch(0, { harqAckBitLen: 1, harqAckLowBitLen: 1, uciPayload: "4" }, { startSymbol: 12 }),
    pucch(1, { harqAckBitLen: 1, harqAckLowBitLen: 1, uciPayload: "8" }, { startRb: 2 }),
  ],
];
/** Three fields without a transport block, and a codeword of its own on a PUCCH. */
const UCI_PRIORITIES_BEYOND_OCUDU: Uplink[][] = [
  [{ params: { ...HIGH, ulSch: false, mcs: 9, harqAckBitLen: 3, harqAckOtherBitLen: 9, csiPart1BitLen: 12 }, numRb: 8 }],
  [{ params: { ...UCI, ulSch: false, mcs: 9, harqAckBitLen: 2, harqAckOtherBitLen: 1, csiPart1BitLen: 30, numLayers: 2 }, numRb: 8 }],
  [
    pucch(2, { harqAckBitLen: 5, srBitLen: 1, harqAckLowBitLen: 14, maxCodeRate: 0.35 }, { startSymbol: 0, startRb: 0, numRb: 4 }),
    pucch(2, { harqAckBitLen: 1, harqAckLowBitLen: 2, maxCodeRate: 0.15 }, { startSymbol: 4, startRb: 8, numRb: 1, numSymbols: 2 }),
    pucch(2, { harqAckBitLen: 2, harqAckLowBitLen: 1, freqHopping: true, secondHopPrb: 40, uciPayload: "A" }, { startSymbol: 8, startRb: 20, numRb: 1 }),
  ],
  [
    pucch(3, { harqAckBitLen: 2, harqAckLowBitLen: 1, pi2Bpsk: true }, { startRb: 0, numRb: 1, numSymbols: 6 }),
    pucch(3, { harqAckBitLen: 1, srBitLen: 1, harqAckLowBitLen: 2, freqHopping: true, secondHopPrb: 30, maxCodeRate: 0.08 }, { startRb: 3, numRb: 1 }),
    pucch(3, { harqAckBitLen: 6, srBitLen: 2, harqAckLowBitLen: 25 }, { startRb: 4, numRb: 1 }),
    pucch(4, { harqAckBitLen: 12, harqAckLowBitLen: 4, maxCodeRate: 0.45 }, { startRb: 12 }),
    pucch(3, { harqAckBitLen: 400, harqAckLowBitLen: 500, maxCodeRate: 0.45, maxCodeRateLow: 0.6 }, { startRb: 13, numRb: 8 }),
  ],
];

const TYPE_2: ParamMap = { ...TRANSFORM, pi2Bpsk: true, lowPaprDmrs: true, mcs: 1 };

/** The DM-RS sequences of Release 16: one per CDM group, and of type 2 with π/2-BPSK. */
const LOW_PAPR_UPLINK: Uplink[][] = [
  [{ params: { mcs: 9, lowPaprDmrs: true, numLayers: 4, dmrsPorts: "f", dmrsScramblingId0: 1000, dmrsScramblingId1: 2000 } }],
  [{ params: { mcs: 9, lowPaprDmrs: true, numLayers: 2, dmrsPorts: "5", nSCID: 1, dmrsScramblingId0: 31, ptrsEnabled: true, txScheme: "codebook", numAntennaPorts: 4, tpmi: 3 } }],
  [{ params: { mcs: 9, lowPaprDmrs: true, dmrsType: 2, numLayers: 3, dmrsPorts: "38", dmrsCdmGroups: 3, dmrsScramblingId1: 7 } }],
  [{ params: { ...HOP, mcs: 9, lowPaprDmrs: true, dmrsPorts: "4", dmrsScramblingId1: 7, secondHopPrb: 21, ptrsEnabled: true }, numRb: 21 }],
  // Lengths 6, 12, 18 and 24 have tables; from 30 on the sequence is pseudo-random.
  ...[1, 2, 3, 4, 5].map((numRb, i): Uplink[] => [
    { params: { ...TYPE_2, dmrsPorts: i % 2 ? "4" : "1", nSCID: i % 2, dmrsScramblingId0: 100 + 7 * i, dmrsScramblingId1: 60000 + i, rnti: 3000 }, startRb: 5 * i, numRb },
    { params: { ...TYPE_2, mcsTable: "low-SE", mcs: 5, dmrsSequenceHopping: "groupHopping", dmrsScramblingId0: 1040 + i, rnti: 3001 }, startRb: 32 - i, numRb },
  ]),
  [{ params: { ...TYPE_2, dmrsMaxLength: 2, dmrsPorts: "40", nSCID: 1, dmrsScramblingId1: 88, dmrsSequenceHopping: "groupHopping" }, numRb: 18 }],
  [{ params: { ...HOP, ...TYPE_2, secondHopPrb: 24, dmrsSequenceHopping: "sequenceHopping", ptrsEnabled: true, ptrsGroups: "2x2" }, numRb: 16 }],
  // Not π/2-BPSK in this row, so Release 15 applies.
  [{ params: { ...TYPE_2, mcs: 2 }, numRb: 12 }],
  [
    ...[1, 2, 5, 10].map((numRb, i) =>
      pucch(3, { harqAckBitLen: 5, pi2Bpsk: true, lowPaprDmrs: true, nIdPucchDmrs: 60000 + i, hoppingId: 11 * i, groupHopping: ["neither", "enable", "disable"][i % 3] }, { startRb: 8 * i, numRb }),
    ),
    pucch(4, { harqAckBitLen: 4, pi2Bpsk: true, lowPaprDmrs: true, freqHopping: true, secondHopPrb: 50, occIndex: 1 }, { startRb: 40 }),
  ],
];

/** Transmissions of one transport block: [slot, what differs from the first one, where it is]. */
type Sent = [slot: number, params: ParamMap, place?: Omit<Uplink, "params">];
const REPEATED: { params: ParamMap; place: Omit<Uplink, "params">; sent: Sent[] }[] = [
  // Type A, four times, hopping from slot to slot.
  { params: { mcs: 9 }, place: { startRb: 0, numRb: 4 }, sent: [0, 1, 2, 3].map((n) => [n, { occasion: n, rv: [0, 2, 3, 1][n] }, { startRb: n % 2 ? 30 : 0 }]) },
  // One transport block over four slots, with HARQ-ACK in one that the next slot takes no notice of.
  {
    params: { mcs: 11, slotsPerBlock: 4 }, place: { startRb: 4, numRb: 2 },
    sent: [0, 1, 2, 3].map((n) => [n, { occasion: n, ...(n === 2 ? { ...UCI, harqAckBitLen: 7 } : {}) }]),
  },
  // Over two slots and twice, around a limited buffer several times.
  {
    params: { ...TRANSFORM, mcs: 1, slotsPerBlock: 2, rv: 3, rateMatching: "limited", maxMimoLayers: 1 }, place: { startRb: 6, numRb: 3 },
    sent: [0, 1, 2, 3].map((n) => [n, { occasion: n, rv: n < 2 ? 3 : 1 }]),
  },
  // A rate so low that every slot goes around the buffer, and over the fillers, more than once.
  { params: { mcs: 0, mcsTable: "low-SE", slotsPerBlock: 8 }, place: { startRb: 34, numRb: 5 }, sent: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n, { occasion: n }]) },
  // Type B, 4 × 10 symbols from symbol 4 on, cut at every slot border and hopping by repetition. A short piece has no
  // PT-RS where the whole repetition would have.
  {
    params: { repetitionType: "B", nominalSymbols: 10, mappingType: "B", mcs: 5, ptrsEnabled: true, ptrsTimeDensity: 4, dmrsAddPos: 1 }, place: { startRb: 10, numRb: 6 },
    sent: [
      [0, { ...UCI, csiPart1BitLen: 9, csiPart2BitLen: 4 }, { startSymbol: 4, numSymbols: 10 }],
      [1, { occasion: 1, rv: 2, ...UCI, harqAckBitLen: 2 }, { startSymbol: 0, numSymbols: 10, startRb: 40 }],
      [1, { occasion: 2, rv: 3, ...UCI, harqAckBitLen: 5, betaOffsetHarqAck: 6 }, { startSymbol: 10, numSymbols: 4 }],
      [2, { occasion: 3, rv: 1 }, { startSymbol: 0, numSymbols: 6 }],
      [2, { occasion: 4, rv: 0, ...UCI, harqAckBitLen: 1 }, { startSymbol: 6, numSymbols: 8, startRb: 40 }],
      [3, { occasion: 5, rv: 2, ...UCI, harqAckBitLen: 14, betaOffsetHarqAck: 15, alphaScaling: 0.5 }, { startSymbol: 0, numSymbols: 2, startRb: 40 }],
    ],
  },
  // With transform precoding and PT-RS, two layers aside: repetitions of three symbols, and of one.
  {
    params: { ...TRANSFORM, repetitionType: "B", mappingType: "B", mcs: 6, ptrsEnabled: true, ptrsTimeDensity: 2 }, place: { startRb: 16, numRb: 4, numSymbols: 3 },
    sent: [0, 1, 2].map((n) => [4, { occasion: n, rv: [0, 2, 3][n], ...(n === 1 ? { ...UCI, harqAckBitLen: 3 } : {}) }, { startSymbol: 2 + 3 * n }]),
  },
  {
    params: { repetitionType: "B", mappingType: "B", mcs: 3, numLayers: 2, dmrsCdmGroups: 1, dmrsPorts: "3", dmrsAddPos: 0 }, place: { startRb: 20, numRb: 10, numSymbols: 1 },
    sent: [0, 1].map((n) => [4, { occasion: n, rv: n ? 2 : 0 }, { startSymbol: 5 + n }]),
  },
  // Nothing in it but data, so that ocudu can receive each piece: 3 × 9 symbols from symbol 8 on.
  {
    params: { repetitionType: "B", nominalSymbols: 9, mappingType: "B", mcs: 0, mcsTable: "low-SE", dmrsAddPos: 1 }, place: { startRb: 3, numRb: 20 },
    sent: [
      [5, {}, { startSymbol: 8, numSymbols: 6 }],
      [6, { occasion: 1, rv: 2 }, { startSymbol: 0, numSymbols: 3 }],
      [6, { occasion: 2, rv: 3 }, { startSymbol: 3, numSymbols: 9 }],
      [6, { occasion: 3, rv: 1 }, { startSymbol: 12, numSymbols: 2 }],
      [7, { occasion: 4, rv: 0 }, { startSymbol: 0, numSymbols: 7 }],
    ],
  },
  // Content of its own, given once.
  { params: { mcs: 2, data: "0123456789ABCDEF" }, place: { startRb: 46, numRb: 5 }, sent: [[5, {}], [6, { occasion: 1, rv: 2 }]] },
];
const REPETITIONS: Uplink[][] = Array.from({ length: 8 }, (_, slot) =>
  REPEATED.flatMap(({ params, place, sent }, device) =>
    sent.filter(([at]) => at === slot).map(([, own, moved]): Uplink => ({ ...place, ...moved, params: { ...params, ...own, rnti: 4000 + device } })),
  ),
);

/** An SRS, on the last symbols unless it says otherwise. */
const srs = (params: ParamMap, place: Omit<Uplink, "params" | "type"> = {}): Uplink => ({ type: "SRS", startSymbol: 13, ...place, params });

/** SRS that ocudu can measure. */
const SRS_FEATURES: Uplink[][] = [
  [srs({ cSrs: 13 })],
  // Devices on one comb, told apart by cyclic shift, and one on the other comb.
  [
    srs({ cSrs: 13, cyclicShift: 1, sequenceId: 77 }, { startRb: 3 }),
    srs({ cSrs: 13, cyclicShift: 5, sequenceId: 77 }, { startRb: 3 }),
    srs({ cSrs: 7, combOffset: 1, powerControlOffsetSsDb: -6 }, { startRb: 20 }),
  ],
  [srs({ cSrs: 12, bSrs: 1, bHop: 1, freqDomainPosition: 5, numPorts: 2, combSize: 4, combOffset: 3, numSymbols: 2, sequenceId: 1023 })],
  // Four ports on one comb, and on two.
  [srs({ cSrs: 13, numPorts: 4, combSize: 4, combOffset: 1, cyclicShift: 2, numSymbols: 4, powerControlOffsetSsDb: 3 }, { startRb: 1 })],
  [srs({ cSrs: 13, numPorts: 4, combSize: 4, combOffset: 1, cyclicShift: 7, numSymbols: 4 })],
  [srs({ cSrs: 11, numPorts: 4, cyclicShift: 5, numSymbols: 2, repetitionFactor: 1 }, { startRb: 9, startSymbol: 3 })],
  // The shortest sequences, and four devices that sound a quarter of the band each.
  [srs({ cSrs: 0 }, { startRb: 47 }), srs({ cSrs: 0, combSize: 4, numPorts: 2 }), srs({ cSrs: 2, combSize: 4 }, { startRb: 10 })],
  [0, 4, 8].map((freqDomainPosition, k) => srs({ cSrs: 12, bSrs: 1 + k, bHop: 3, freqDomainPosition, numSymbols: 4 })),
  // A device that has all three channels in one slot.
  [
    { params: { mcs: 9, rnti: 42 }, numSymbols: 10, numRb: 30 },
    pucch(2, { harqAckBitLen: 5, rnti: 42 }, { startSymbol: 10, startRb: 50 }),
    srs({ cSrs: 11, rnti: 42 }),
  ],
];

/** Hops of a periodic SRS go on from slot to slot. */
const HOPPING = { cSrs: 13, periodSlots: 1 };
/** SRS that the specification has and ocudu does not measure. */
const SRS_BEYOND_OCUDU: Uplink[][] = [
  [srs({ ...HOPPING, bSrs: 2 }), srs({ ...HOPPING, bSrs: 1, combOffset: 1, groupOrSequenceHopping: "groupHopping" })],
  [srs({ ...HOPPING, bSrs: 2 }), srs({ ...HOPPING, bSrs: 1, combOffset: 1, groupOrSequenceHopping: "groupHopping" })],
  [srs({ ...HOPPING, bSrs: 2, resourceType: "semiPersistent", freqDomainPosition: 7 })],
  // Twelve hops of one slot over the whole bandwidth, and six over half of it.
  [srs({ cSrs: 13, bSrs: 3, repetitionFactor: 1, numSymbols: 12, resourceType: "aperiodic", freqDomainPosition: 3 }, { startSymbol: 0 })],
  [srs({ cSrs: 13, bSrs: 3, bHop: 1, repetitionFactor: 2, numSymbols: 12, resourceType: "aperiodic", combSize: 4, numPorts: 4, cyclicShift: 6 }, { startSymbol: 2 })],
  [srs({ cSrs: 13, numSymbols: 8, sequenceId: 1000, groupOrSequenceHopping: "sequenceHopping" }, { startSymbol: 5 })],
  [srs({ cSrs: 11, numSymbols: 14, groupOrSequenceHopping: "groupHopping", sequenceId: 31 }, { startSymbol: 0, startRb: 5 })],
  // The comb of eight has so few cyclic shifts that four ports always take two combs.
  [1, 2, 4].map((numPorts, k) => srs({ cSrs: 5 + 3 * k, combSize: 8, combOffset: k, numPorts, cyclicShift: 1 + 2 * k, numSymbols: 10 }, { startSymbol: 4 })),
  // Parts of the bandwidth.
  [srs({ cSrs: 13, freqScalingFactor: 2, startRbIndex: 1, combSize: 4 }), srs({ cSrs: 13, freqScalingFactor: 4, startRbIndex: 1, combSize: 4, combOffset: 2 })],
  [srs({ cSrs: 9, bSrs: 1, freqScalingFactor: 4, startRbIndex: 3, startRbHopping: true, repetitionFactor: 1, numSymbols: 8, resourceType: "aperiodic" }, { startSymbol: 6 })],
  // For positioning.
  ...[[2, 1], [2, 4], [4, 2], [4, 12], [8, 4], [8, 8]].map(([combSize, numSymbols], k) => [
    srs({ resource: "SRS-PosResource", cSrs: 13, combSize, numSymbols, combOffset: k % combSize, sequenceId: 65535 - k, periodSlots: 81920, cyclicShift: k }, { startSymbol: 1, startRb: k % 3 }),
  ]),
];

/** An FDD document with uplink channels in each slot, and a downlink to show that the two are kept apart. */
function uplinkFeatures(name: string, features: Uplink[][]): Waveform {
  const base = pdschFeatures(name, features.map(() => ({ data: { mcs: 4 }, numRb: 10, startRb: 30 })));
  const config = { ...base.config, duplexMode: "FDD" as const, uplinkFreqMHz: 1950 };
  const ul = base.bwps.find((b) => b.link === "UL")!;
  const slots = base.slots.map((slot, i): Slot => ({
    ...slot,
    allocations: [
      ...slot.allocations,
      ...features[i].map((f, k) =>
        resolveAllocation(
          config,
          slot,
          {
            id: `${(f.type ?? "PUSCH").toLowerCase()}-${i + 1}-${k + 1}`,
            type: f.type ?? "PUSCH",
            bwpId: ul.id,
            startSymbol: f.startSymbol ?? 0,
            numSymbols: f.numSymbols ?? 14,
            startRb: f.startRb ?? 0,
            numRb: f.numRb ?? ul.numRb,
            params: { ...defaultParams(f.type ?? "PUSCH"), rnti: 500 + i + (f.type ? 100 * k : 0), ...f.params },
          },
          base.bwps,
        ),
      ),
    ],
  }));
  return { ...base, config, slots };
}

/** PRACH, whose occasions follow from an index, with nothing else but what `uplink` puts in single slots. */
function preambles(
  name: string,
  slotCount: number,
  prach: Partial<PrachConfig>,
  more: { config?: Partial<WaveformConfig>; uplink?: Record<number, Uplink[]> } = {},
): Waveform {
  const uplink = more.uplink ?? {};
  const base = uplinkFeatures(name, Array.from({ length: slotCount }, (_, i) => uplink[i] ?? []));
  const cell = { ...base.config, ...more.config };
  const config = { ...cell, pointAMHz: pointAForCentre(cell.carrierFreqMHz, cell.nRB, cell.mu, cell.offsetToCarrier) };
  const pattern = config.duplexMode === "TDD" ? tddDirections(config) : undefined;
  const bwps = base.bwps.map((b) => fullCarrierBwp(b.id, b.link, config.nRB, config.mu, config.cyclicPrefix));
  const slots = base.slots.map((slot, i) => ({
    ...slot,
    ...(pattern ? { direction: pattern[i % pattern.length] } : {}),
    allocations: slot.allocations.filter((a) => a.type !== "PDCCH" && a.type !== "PDSCH"),
  }));
  return { ...base, config, bwps, slots, prach: { ...defaultPrachConfig(), enabled: true, ...prach } };
}

const PREAMBLES: Record<string, Waveform> = {
  // Two next to each other in frequency, with a PUSCH and an SRS above them.
  "format-0": preambles(
    "PRACH format 0",
    4,
    { configurationIndex: 16, msg1FrequencyStart: 3, msg1Fdm: 2, rootSequenceIndex: 22, zeroCorrelationZoneConfig: 8, preambleIndex: 37 },
    { uplink: { 2: [{ params: { mcs: 9 }, startRb: 12, numRb: 20 }], 3: [srs({ cSrs: 7 }, { startRb: 20 })] } },
  ),
  // 3.4 ms, over a PUSCH's symbols in between.
  "format-2": preambles(
    "PRACH format 2",
    10,
    { configurationIndex: 58, msg1FrequencyStart: 40, rootSequenceIndex: 837, zeroCorrelationZoneConfig: 3, restrictedSetConfig: "typeB", preambleIndex: 63 },
    { uplink: { 5: [{ params: { mcs: 9 }, startRb: 12, numRb: 20 }] } },
  ),
  "format-3": preambles("PRACH format 3", 4, {
    configurationIndex: 75, rootSequenceIndex: 500, zeroCorrelationZoneConfig: 4, restrictedSetConfig: "typeA", preambleIndex: 9, powerControlOffsetSsDb: 3,
  }),
  // Six occasions in a slot, of which the last is B1, times four in frequency. Three have preambles of their own.
  "format-a1-b1": preambles(
    "PRACH formats A1 and B1",
    20,
    { configurationIndex: 219, msg1Fdm: 4, msg1FrequencyStart: 2, rootSequenceIndex: 137, zeroCorrelationZoneConfig: 11, preambleIndex: 20, preambles: { "19.0.1": 0, "19.2.3": 63, "19.5.0": 41 } },
    { config: { duplexMode: "TDD" } },
  ),
  "format-b4-fr2": preambles(
    "PRACH format B4 in FR2",
    16,
    { configurationIndex: 129, scsKhz: 120, msg1FrequencyStart: 7, rootSequenceIndex: 5, zeroCorrelationZoneConfig: 14, preambleIndex: 2, powerControlOffsetSsDb: -3 },
    { config: { duplexMode: "TDD", mu: 3, carrierFreqMHz: 28000, bandwidthMHz: 100, nRB: 66 } },
  ),
  // At 15 kHz only the last of three occasions of format A2 is in the uplink slot.
  "l1151": preambles(
    "PRACH of 1151 elements",
    20,
    { configurationIndex: 101, scsKhz: 15, sequenceLength: 1151, msg1FrequencyStart: 1, rootSequenceIndex: 1000, zeroCorrelationZoneConfig: 6, preambleIndex: 44 },
    { config: { duplexMode: "TDD" } },
  ),
};

/**
 * A carrier above 52.6 GHz: 28 downlink slots, then 10 uplink ones, with four SS/PBCH blocks, their SIB1, a few
 * channels of each kind and PRACH.
 */
function above52GHz(
  name: string,
  cell: Pick<WaveformConfig, "mu" | "bandwidthMHz" | "nRB"> & { periodMs: number; slotCount: number },
  broadcast: { startRb: number; kSsb: number; coreset0: Coreset0; searchSpaceZero: number },
  prach: Partial<PrachConfig>,
  shared?: { positionQcl: 32 | 64; sent: number[] },
): Waveform {
  const { periodMs, slotCount, ...carrier } = cell;
  const uid = counterUid();
  const period = periodMs * 2 ** cell.mu;
  const offsetToCarrier = 5;
  const config: WaveformConfig = {
    ...codedWaveform("full-band-qpsk", uid).config,
    ...carrier,
    name,
    duplexMode: "TDD",
    cyclicPrefix: "normal",
    pci: 700,
    carrierFreqMHz: 60480,
    offsetToCarrier,
    pointAMHz: pointAForCentre(60480, cell.nRB, cell.mu, offsetToCarrier),
    tddPattern: {
      periodicityMs: periodMs,
      nrofDownlinkSlots: Math.floor(0.7 * period),
      nrofDownlinkSymbols: 0,
      nrofUplinkSlots: Math.floor(0.25 * period),
      nrofUplinkSymbols: 0,
    },
    ...(shared ? { sharedSpectrum: { accessMode2: true } } : {}),
  };
  const pattern = tddDirections(config);
  const bwps = (["DL", "UL"] as const).map((link) => fullCarrierBwp(`bwp-${link}`, link, cell.nRB, cell.mu, "normal"));
  const firstUplink = pattern.indexOf("U");
  const above = broadcast.startRb + SSB_NUM_RB + 1; // clear of the SS/PBCH block
  const place = (type: ChannelType, rect: Omit<ChannelAllocation, "id" | "type" | "bwpId" | "params">, params: ParamMap): ChannelAllocation => ({
    id: uid(type.toLowerCase()), type, bwpId: channelDef(type).link === "UL" ? "bwp-UL" : "bwp-DL", ...rect, params: { ...defaultParams(type), ...params },
  });
  const grant = (startRb: number, numRb: number, params: ParamMap): ChannelAllocation[] => {
    const control = place("PDCCH", { startSymbol: 0, numSymbols: 1, startRb: 0, numRb: 24 }, { coresetDuration: 1, coresetRb: 24, aggregationLevel: 4 });
    const data = place("PDSCH", { startSymbol: 2, numSymbols: 12, startRb, numRb }, params);
    return [control, { ...data, scheduledBy: control.id }];
  };
  const wanted: Record<number, ChannelAllocation[]> = {
    // Beside an SS/PBCH block, on their own, and with CSI-RS.
    1: grant(above, cell.nRB - above, { mcs: 15, rnti: 100 }),
    2: grant(0, cell.nRB, { mcs: 20, rnti: 101, numLayers: 2, dmrsPorts: "3", ptrsEnabled: true, ptrsTimeDensity: 1, ptrsFreqDensity: 2 }),
    3: [
      ...grant(3, cell.nRB - 5, { mcs: 9, rnti: 102, mappingType: "B", dmrsType: 2, dmrsPorts: "4", dmrsCdmGroups: 2 }),
      place("CSI-RS", { startSymbol: 6, numSymbols: 1, startRb: 0, numRb: cell.nRB }, { rowNumber: 2, density: 1, freqDomainAllocation: "4", scramblingId: 5 }),
    ],
    [firstUplink]: [
      place("PUSCH", { startSymbol: 0, numSymbols: 14, startRb: 2, numRb: 20 }, { mcs: 16, rnti: 500, ptrsEnabled: true }),
      place("PUCCH", { startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 1 }, { format: 1, harqAckBitLen: 2, rnti: 501 }),
    ],
    [firstUplink + 1]: [
      place("PUSCH", { startSymbol: 0, numSymbols: 13, startRb: 0, numRb: 24 }, { transformPrecoding: true, mcs: 8, rnti: 500 }),
      place("SRS", { startSymbol: 13, numSymbols: 1, startRb: 0, numRb: 24 }, { cSrs: 5, rnti: 500 }),
    ],
    [firstUplink + 2]: [
      place("PUCCH", { startSymbol: 0, numSymbols: 14, startRb: 3, numRb: 6 }, { format: 3, harqAckBitLen: 300, rnti: 502 }),
      place("PUCCH", { startSymbol: 12, numSymbols: 2, startRb: 10, numRb: 1 }, { format: 0, harqAckBitLen: 1, rnti: 503 }),
    ],
  };
  const slots = Array.from({ length: slotCount }, (_, index): Slot => {
    const slot: Slot = { id: uid("slot"), index, direction: pattern[index % pattern.length], allocations: [] };
    return (wanted[index] ?? []).reduce(
      (soFar, a) => ({ ...soFar, allocations: [...soFar.allocations, resolveAllocation(config, soFar, a, bwps)] }),
      slot,
    );
  });
  const si = defaultSiConfig(config);
  const searchSpace0 = searchSpaceZeroRows(config, broadcast.coreset0.nSymb)[broadcast.searchSpaceZero];
  return {
    config,
    bwps,
    coresets: [],
    slots,
    ssb: {
      enabled: true,
      periodicityMs: 20,
      ssbCase: defaultSsbCase(cell.mu, config.carrierFreqMHz),
      startRb: broadcast.startRb,
      kSsb: broadcast.kSsb,
      betaPssDb: 0,
      positionsInBurst: Array.from({ length: 64 }, (_, i) => (shared ? shared.sent.includes(i) : i < 4)),
      ...(shared ? { positionQcl: shared.positionQcl } : {}),
    },
    si: { ...si, sib1: { ...si.sib1, enabled: true, coreset0: broadcast.coreset0, searchSpace0 } },
    prach: { ...defaultPrachConfig(), enabled: true, scsKhz: scsKhz(cell.mu), ...prach },
  };
}

const ABOVE_52_GHZ: Record<string, Waveform> = {
  // SIB1 of two beams in each slot, the second right after the first one's CORESET.
  "480khz": above52GHz(
    "480 kHz",
    { mu: 5, bandwidthMHz: 400, nRB: 66, periodMs: 1.25, slotCount: 50 },
    { startRb: 5, kSsb: 7, coreset0: { muxPattern: 1, nRb: 24, nSymb: 2, rbOffset: 4 }, searchSpaceZero: 7 },
    { configurationIndex: 28, sequenceLength: 571, msg1FrequencyStart: 15, preambleIndex: 5 },
  ),
  "960khz": above52GHz(
    "960 kHz",
    { mu: 6, bandwidthMHz: 400, nRB: 33, periodMs: 0.625, slotCount: 54 },
    { startRb: 1, kSsb: 0, coreset0: { muxPattern: 1, nRb: 24, nSymb: 2, rbOffset: 0 }, searchSpaceZero: 2 },
    { configurationIndex: 219, msg1FrequencyStart: 2, preambleIndex: 60 },
  ),
  // The same spacing as in FR2-1, with another table for CORESET#0.
  "120khz": above52GHz(
    "120 kHz above 52.6 GHz",
    { mu: 3, bandwidthMHz: 100, nRB: 66, periodMs: 2.5, slotCount: 26 },
    { startRb: 30, kSsb: 11, coreset0: { muxPattern: 1, nRb: 48, nSymb: 1, rbOffset: 28 }, searchSpaceZero: 2 },
    { configurationIndex: 47, msg1FrequencyStart: 40, preambleIndex: 33 },
  ),
  // The second block found the channel busy at its first place, and goes to the other one.
  "120khz-shared": above52GHz(
    "Shared spectrum above 52.6 GHz",
    { mu: 3, bandwidthMHz: 100, nRB: 66, periodMs: 2.5, slotCount: 26 },
    { startRb: 30, kSsb: 11, coreset0: { muxPattern: 1, nRb: 48, nSymb: 1, rbOffset: 28 }, searchSpaceZero: 2 },
    { configurationIndex: 47, msg1FrequencyStart: 40, preambleIndex: 33 },
    { positionQcl: 32, sent: [0, 2, 3, 33] },
  ),
};

/** What a fallback format leaves to the specification. */
const FALLBACK_UL = { dmrsAddPos: 2, dmrsCdmGroups: 2, txScheme: "nonCodebook" };

/** What goes in the uplink slots of a carrier in shared spectrum, and the grants for it in a downlink slot. */
interface Shared {
  slot: number;
  channel: Uplink;
  /** The PDCCH that schedules it, `k` slots before. */
  grant?: { k: number; params: ParamMap };
}

/** A TDD carrier in band n46 whose uplink is on interlaces: in every period of five slots the first is downlink. */
function sharedSpectrum(
  name: string,
  cell: Pick<WaveformConfig, "mu" | "bandwidthMHz" | "nRB"> & SharedSpectrum & { offsetToCarrier: number },
  slotCount: number,
  channels: Shared[],
  prach: Partial<PrachConfig>,
): Waveform {
  const { mu, bandwidthMHz, nRB, offsetToCarrier, ...rules } = cell;
  const carrier = { mu, bandwidthMHz, nRB, offsetToCarrier };
  const uid = counterUid();
  const carrierFreqMHz = 5500.02;
  const config: WaveformConfig = {
    ...codedWaveform("full-band-qpsk", uid).config,
    ...carrier,
    name,
    duplexMode: "TDD",
    cyclicPrefix: "normal",
    pci: 333,
    carrierFreqMHz,
    pointAMHz: pointAForCentre(carrierFreqMHz, cell.nRB, cell.mu, cell.offsetToCarrier),
    sharedSpectrum: rules,
    tddPattern: { periodicityMs: 5 / 2 ** cell.mu, nrofDownlinkSlots: 1, nrofDownlinkSymbols: 0, nrofUplinkSlots: 4, nrofUplinkSymbols: 0 },
  };
  const pattern = tddDirections(config);
  const bwps = (["DL", "UL"] as const).map((link) => fullCarrierBwp(`bwp-${link}`, link, cell.nRB, cell.mu, "normal"));
  const slots = Array.from({ length: slotCount }, (_, index): Slot => ({ id: uid("slot"), index, direction: pattern[index % pattern.length], allocations: [] }));
  const nextCce = new Map<number, number>();
  for (const [i, { slot, channel, grant }] of channels.entries()) {
    const type = channel.type ?? "PUSCH";
    const data: ChannelAllocation = {
      id: `${type.toLowerCase()}-${i + 1}`, type, bwpId: "bwp-UL",
      startSymbol: channel.startSymbol ?? 0, numSymbols: channel.numSymbols ?? 14, startRb: channel.startRb ?? 0, numRb: channel.numRb ?? cell.nRB,
      params: { ...defaultParams(type), rnti: 700 + i, ...({ PUSCH: { resourceAllocation: 2 }, PUCCH: { interlaced: true }, SRS: {} } as Record<string, ParamMap>)[type], ...channel.params },
    };
    if (grant) {
      const at = slot - grant.k;
      const cceStart = nextCce.get(at) ?? 0;
      nextCce.set(at, cceStart + 4);
      slots[at].allocations.push({
        id: `pdcch-${i + 1}`, type: "PDCCH", bwpId: "bwp-DL", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 48,
        params: { ...defaultParams("PDCCH"), coresetDuration: 2, coresetRb: 48, aggregationLevel: 4, cceStart, ...grant.params },
      });
      data.scheduledBy = `pdcch-${i + 1}`;
    }
    slots[slot].allocations.push(data);
  }
  return {
    config,
    bwps,
    coresets: [],
    slots: slots.map((slot) => ({ ...slot, allocations: slot.allocations.map((a) => resolveAllocation(config, slot, a, bwps, slots)) })),
    ssb: codedWaveform("full-band-qpsk", uid).ssb,
    si: defaultSiConfig(config),
    prach: { ...defaultPrachConfig(), enabled: true, scsKhz: scsKhz(cell.mu), ...prach },
  };
}

const CONFIGURED: ParamMap = { ...UCI, resourceAllocation: 1, cgUci: true, mcs: 11 };

const SHARED_SPECTRUM: Record<string, Waveform> = {
  // Two RB sets of 50 blocks with 6 between them, on a grid that starts at a block of another interlace.
  "interlaces-30khz": sharedSpectrum(
    "Interlaces at 30 kHz",
    { mu: 1, bandwidthMHz: 40, nRB: 106, offsetToCarrier: 7 },
    20,
    [
      { slot: 4, channel: { params: { interlaces: "10000", mcs: 9 } }, grant: { k: 4, params: { dciFormat: "0_1" } } },
      // One RB set each, with DCI 0_0: in its own search space, and in a common one.
      { slot: 2, channel: { params: { ...FALLBACK_UL, interlaces: "01010", mcs: 5 }, startRb: 56, numRb: 50 }, grant: { k: 2, params: { dciFormat: "0_0" } } },
      { slot: 3, channel: { params: { ...FALLBACK_UL, interlaces: "00100", mcs: 12 }, numRb: 50 }, grant: { k: 3, params: { dciFormat: "0_0", searchSpaceType: "common-Type3" } } },
      { slot: 3, channel: { params: { interlaces: "00011", mcs: 14, numLayers: 2, dmrsPorts: "3", ptrsEnabled: true, ptrsTimeDensity: 1, ptrsFreqDensity: 2 }, startRb: 56, numRb: 50 } },
      // Transform precoding: 11 and 22 blocks have no transform, so the highest are left out.
      { slot: 1, channel: { params: { transformPrecoding: true, interlaces: "11010", mcs: 7, harqAckBitLen: 20 } } },
      { slot: 6, channel: { params: { transformPrecoding: true, interlaces: "00001", mcs: 3, ptrsEnabled: true }, numRb: 50 } },
      // Three devices on an interlace each, one of which has format 0, and more on the other RB set.
      { slot: 7, channel: { type: "PUCCH", params: { format: 0, interlaces: "10000", initialCyclicShift: 3, harqAckBitLen: 2 }, startSymbol: 12, numSymbols: 2, numRb: 50 } },
      { slot: 7, channel: { type: "PUCCH", params: { format: 1, interlaces: "01000", initialCyclicShift: 7, timeDomainOcc: 1, harqAckBitLen: 2 }, numRb: 50 } },
      { slot: 7, channel: { type: "PUCCH", params: { format: 2, interlaces: "00100", interlaceOcc: 4, occIndex: 1, harqAckBitLen: 5 }, startSymbol: 12, numSymbols: 2, numRb: 50 } },
      { slot: 7, channel: { type: "PUCCH", params: { format: 2, interlaces: "00100", interlaceOcc: 4, occIndex: 2, harqAckBitLen: 7 }, startSymbol: 12, numSymbols: 2, numRb: 50 } },
      { slot: 7, channel: { type: "PUCCH", params: { format: 3, interlaces: "10000", interlaceOcc: 2, occIndex: 1, harqAckBitLen: 12 }, startRb: 56, numRb: 50 } },
      { slot: 7, channel: { type: "PUCCH", params: { format: 3, interlaces: "00011", maxCodeRate: 0.08, harqAckBitLen: 200, csiPart1BitLen: 100 }, startRb: 56, numRb: 50 } },
      { slot: 8, channel: { type: "PUCCH", params: { format: 2, interlaces: "10010", harqAckBitLen: 100 }, startSymbol: 0, numSymbols: 2, numRb: 50 } },
      { slot: 8, channel: { type: "PUCCH", params: { format: 3, interlaces: "00001", interlaceOcc: 4, occIndex: 3, pi2Bpsk: true, harqAckBitLen: 6 }, startSymbol: 3, numSymbols: 11, numRb: 50 } },
      { slot: 9, channel: { params: { ...CONFIGURED, resourceAllocation: 2, interlaces: "01000", harqProcess: 1, harqAckBitLen: 1, numLayers: 2, dmrsPorts: "3" } } },
    ],
    { configurationIndex: 219, sequenceLength: 571, msg1Fdm: 2, msg1FrequencyStart: 1, rootSequenceIndex: 300, zeroCorrelationZoneConfig: 5, preambleIndex: 11 },
  ),
  // A device that takes a configured grant when the channel is free says itself what it sends.
  "configured-grants": sharedSpectrum(
    "Configured grants with CG-UCI",
    { mu: 1, bandwidthMHz: 40, nRB: 106, offsetToCarrier: 7 },
    10,
    [
      { slot: 1, channel: { params: { ...CONFIGURED, harqProcess: 9, rv: 2, ndi: false }, startRb: 0, numRb: 20 } },
      { slot: 1, channel: { params: { ...CONFIGURED, cgHarqProcesses: 32, harqProcess: 21, cotSharingBits: 6, cotSharing: 37, betaOffsetCgUci: 14 }, startRb: 20, numRb: 20 } },
      { slot: 2, channel: { params: { ...CONFIGURED, harqProcess: 3, harqAckBitLen: 2, csiPart1BitLen: 20, csiPart2BitLen: 9 }, startRb: 0, numRb: 30 } },
      { slot: 2, channel: { params: { ...CONFIGURED, ...TRANSFORM, harqProcess: 4, harqAckBitLen: 10, cotSharingBits: 1, cotSharing: 1 }, startRb: 40, numRb: 16 } },
      // Next to HARQ-ACK of the other priority: of priority 1 in front of it, of priority 0 behind.
      { slot: 3, channel: { params: { ...CONFIGURED, priorityIndex: 1, harqProcess: 5, harqAckOtherBitLen: 4, csiPart1BitLen: 9 }, startRb: 0, numRb: 30 } },
      { slot: 3, channel: { params: { ...CONFIGURED, priorityIndex: 1, harqProcess: 6, harqAckBitLen: 3, harqAckOtherBitLen: 1 }, startRb: 56, numRb: 30 } },
      { slot: 4, channel: { params: { ...CONFIGURED, harqProcess: 7, harqAckOtherBitLen: 2, csiPart1BitLen: 14, betaOffsetCgUci: 7 }, startRb: 0, numRb: 30 } },
      { slot: 4, channel: { params: { ...CONFIGURED, harqProcess: 8, rv: 3, harqAckBitLen: 8, harqAckOtherBitLen: 13 }, startRb: 56, numRb: 30 } },
    ],
    { enabled: false },
  ),
  // First symbols that begin early, by each rule there is, also in the slot before. The last two are cut at a symbol.
  "extended-prefix-30khz": sharedSpectrum(
    "Extended cyclic prefixes at 30 kHz",
    { mu: 1, bandwidthMHz: 40, nRB: 106, offsetToCarrier: 7, cpExtensionC3: 28 },
    10,
    [
      { slot: 1, channel: { params: { ...FALLBACK_UL, interlaces: "10000", mappingType: "B", mcs: 5, channelAccess: "2A/1" }, startSymbol: 3, numSymbols: 9 }, grant: { k: 1, params: { dciFormat: "0_0" } } },
      { slot: 1, channel: { params: { rnti: 750, interlaces: "01000", mappingType: "B", mcs: 9, numLayers: 2, dmrsPorts: "3", channelAccess: "2C/2", accessPriority: 2 }, startSymbol: 3, numSymbols: 9 }, grant: { k: 1, params: { dciFormat: "0_1" } } },
      { slot: 2, channel: { params: { interlaces: "00100", mcs: 7, cgStartingOffset: 0 }, startSymbol: 0, numSymbols: 8 } },
      { slot: 2, channel: { params: { interlaces: "00010", mcs: 7, cgStartingOffset: 3 }, startSymbol: 0, numSymbols: 8 } },
      { slot: 2, channel: { type: "PUCCH", params: { format: 2, interlaces: "10000", harqAckBitLen: 5, cpExtension: 2 }, startSymbol: 12, numSymbols: 2, numRb: 50 } },
      { slot: 3, channel: { params: { rnti: 750, interlaces: "00001", mappingType: "B", mcs: 14, channelAccess: "1/3", accessPriority: 4 }, startSymbol: 1, numSymbols: 9 }, grant: { k: 3, params: { dciFormat: "0_1" } } },
      { slot: 3, channel: { type: "SRS", params: { cSrs: 13, cpExtension: 1 }, startSymbol: 13, numSymbols: 1 } },
      { slot: 6, channel: { type: "PUCCH", params: { format: 0, interlaces: "01000", harqAckBitLen: 1, cpExtension: 3 }, startSymbol: 0, numSymbols: 2, numRb: 50 } },
    ],
    { enabled: false },
  ),
  "extended-prefix-60khz": sharedSpectrum(
    "Extended cyclic prefixes at 60 kHz",
    { mu: 2, bandwidthMHz: 40, nRB: 51, offsetToCarrier: 2, semiStatic: true, cpExtensionC2: 3, cpExtensionC3: 5, timingAdvanceTc: 40000 },
    10,
    [
      { slot: 1, channel: { params: { resourceAllocation: 1, mappingType: "B", mcs: 11, semiStaticAccess: "1" }, startSymbol: 7, numSymbols: 7, startRb: 0, numRb: 23 }, grant: { k: 1, params: { dciFormat: "0_1" } } },
      { slot: 2, channel: { type: "PUCCH", params: { interlaced: false, format: 1, harqAckBitLen: 1, cpExtension: 1 }, startSymbol: 4, numSymbols: 6, startRb: 30, numRb: 1 } },
      { slot: 3, channel: { params: { resourceAllocation: 1, mcs: 3, ...TRANSFORM, cgStartingOffset: 3 }, startSymbol: 0, numSymbols: 10, startRb: 28, numRb: 20 } },
      { slot: 3, channel: { type: "PUCCH", params: { interlaced: false, format: 0, harqAckBitLen: 2, cpExtension: 3 }, startSymbol: 13, numSymbols: 1, startRb: 3, numRb: 1 } },
    ],
    { enabled: false },
  ),
  // Ten interlaces, and guard bands wider than they have to be.
  "interlaces-15khz": sharedSpectrum(
    "Interlaces at 15 kHz",
    { mu: 0, bandwidthMHz: 40, nRB: 216, offsetToCarrier: 3, guardBandsUl: [[105, 8]] },
    10,
    [
      { slot: 1, channel: { params: { interlaces: "0011000000", mcs: 9 } }, grant: { k: 1, params: { dciFormat: "0_1" } } },
      { slot: 2, channel: { params: { interlaces: "0100001000", mcs: 11 }, startRb: 113, numRb: 103 }, grant: { k: 2, params: { dciFormat: "0_1" } } },
      { slot: 3, channel: { type: "PUCCH", params: { format: 0, interlaces: "0000000001", harqAckBitLen: 1 }, startSymbol: 13, numSymbols: 1, numRb: 105 } },
      { slot: 3, channel: { type: "PUCCH", params: { format: 1, interlaces: "0000100000", harqAckBitLen: 1, groupHopping: "enable" }, startRb: 113, numRb: 103 } },
      { slot: 4, channel: { type: "PUCCH", params: { format: 3, interlaces: "0010000100", maxCodeRate: 0.08, harqAckBitLen: 300 }, startRb: 113, numRb: 103 } },
    ],
    { configurationIndex: 101, sequenceLength: 1151, msg1Fdm: 2, msg1FrequencyStart: 2, rootSequenceIndex: 77, zeroCorrelationZoneConfig: 3, preambleIndex: 9 },
  ),
};

/** Data of a slot, by its first symbol: its DM-RS is there, and the rest goes around the SSB. */
interface Beside {
  slot: number;
  startSymbol: number;
  numSymbols: number;
  startRb: number;
  numRb: number;
}

/** A carrier with an SSB that needs more than ocudu has, such as a spacing of its own. */
function ssbOfItsOwn(
  name: string,
  cell: Pick<WaveformConfig, "mu" | "bandwidthMHz" | "nRB" | "carrierFreqMHz"> & Partial<WaveformConfig> & { slotCount: number },
  ssb: Pick<SsbConfig, "ssbCase" | "startRb" | "kSsb" | "positionQcl" | "discoveryWindowMs"> & { sent: number | number[] },
  data: Beside[],
  sib1?: { coreset0: Coreset0; searchSpaceZero: number },
): Waveform {
  const { slotCount, ...carrier } = cell;
  const uid = counterUid();
  const offsetToCarrier = 9;
  const config: WaveformConfig = {
    ...codedWaveform("full-band-qpsk", uid).config,
    duplexMode: "FDD",
    cyclicPrefix: "normal",
    ...carrier,
    name,
    pci: 402,
    offsetToCarrier,
    pointAMHz: pointAForCentre(cell.carrierFreqMHz, cell.nRB, cell.mu, offsetToCarrier),
  };
  const bwps = (["DL", "UL"] as const).map((link) => fullCarrierBwp(`bwp-${link}`, link, cell.nRB, cell.mu, config.cyclicPrefix));
  const slots = Array.from({ length: slotCount }, (_, index): Slot => {
    const slot: Slot = { id: uid("slot"), index, direction: "D", allocations: [] };
    for (const { slot: at, ...rect } of data.filter((d) => d.slot === index)) {
      const control: ChannelAllocation = {
        id: uid("pdcch"), type: "PDCCH", bwpId: "bwp-DL", startSymbol: 0, numSymbols: 1, startRb: 3, numRb: 12,
        params: { ...defaultParams("PDCCH"), coresetDuration: 1, coresetRb: 12, aggregationLevel: 2 },
      };
      const pdsch: ChannelAllocation = {
        id: uid("pdsch"), type: "PDSCH", bwpId: "bwp-DL", ...rect, scheduledBy: control.id,
        params: { ...defaultParams("PDSCH"), mcs: 12, rnti: 300 + at, mappingType: "B", dmrsAddPos: 0, numLayers: 2, dmrsPorts: "3" },
      };
      for (const a of [control, pdsch]) slot.allocations.push(resolveAllocation(config, slot, a, bwps));
    }
    return slot;
  });
  const si = defaultSiConfig(config);
  const { coreset0 = si.sib1.coreset0, searchSpaceZero = 0 } = sib1 ?? {};
  const searchSpace0 = searchSpaceZeroRows(config, coreset0.nSymb)[searchSpaceZero];
  const { sent, ...placed } = ssb;
  const isSent = (i: number) => (typeof sent === "number" ? i < sent : sent.includes(i));
  return {
    config,
    bwps,
    coresets: [],
    slots,
    ssb: { enabled: true, periodicityMs: 20, betaPssDb: 3, ...placed, positionsInBurst: Array.from({ length: 64 }, (_, i) => isSent(i)) },
    si: { ...si, sib1: { ...si.sib1, enabled: sib1 !== undefined, coreset0, searchSpace0 } },
    prach: defaultPrachConfig(),
  };
}

/** A TDD pattern of 10 ms, almost all of it downlink. */
const mostlyDownlink = (slots: number) =>
  ({ periodicityMs: 10, nrofDownlinkSlots: slots, nrofDownlinkSymbols: 0, nrofUplinkSlots: 1, nrofUplinkSymbols: 0 }) as const;

/**
 * SSBs that found the channel free late, so that they are not in their first places. SIB1 and data are in slots with
 * places that stayed empty: SIB1 uses them, and data goes around them.
 */
const SHARED_SPECTRUM_SSB: Record<string, Waveform> = {
  "ssb-shared-30khz": ssbOfItsOwn(
    "SSBs of shared spectrum at 30 kHz",
    { mu: 1, bandwidthMHz: 40, nRB: 106, carrierFreqMHz: 5500, slotCount: 18, duplexMode: "TDD", tddPattern: mostlyDownlink(18), sharedSpectrum: {} },
    { ssbCase: "C", startRb: 40, kSsb: 14, positionQcl: 4, sent: [1, 6, 11, 16] },
    [
      { slot: 1, startSymbol: 6, numSymbols: 7, startRb: 20, numRb: 60 },
      { slot: 8, startSymbol: 6, numSymbols: 8, startRb: 50, numRb: 40 },
    ],
    { coreset0: { muxPattern: 1, nRb: 48, nSymb: 2, rbOffset: 3 }, searchSpaceZero: 0 },
  ),
  "ssb-shared-15khz": ssbOfItsOwn(
    "SSBs of shared spectrum at 15 kHz",
    { mu: 0, bandwidthMHz: 20, nRB: 106, carrierFreqMHz: 6200, slotCount: 8, duplexMode: "TDD", tddPattern: mostlyDownlink(8), sharedSpectrum: {} },
    { ssbCase: "A", startRb: 20, kSsb: 2, positionQcl: 2, sent: [5, 8] },
    [{ slot: 1, startSymbol: 6, numSymbols: 7, startRb: 30, numRb: 60 }],
    { coreset0: { muxPattern: 1, nRb: 96, nSymb: 1, rbOffset: 12 }, searchSpaceZero: 1 },
  ),
};

const SSB_OF_ITS_OWN: Record<string, Waveform> = {
  // Shared spectrum counts from a block of the SSB's own spacing, which can be half a block of the carrier.
  "15-on-30khz-shared": ssbOfItsOwn(
    "15 kHz SSB on 30 kHz in shared spectrum",
    { mu: 1, bandwidthMHz: 40, nRB: 106, carrierFreqMHz: 5500, slotCount: 10, duplexMode: "TDD", tddPattern: mostlyDownlink(18), sharedSpectrum: {} },
    { ssbCase: "A", startRb: 40.5, kSsb: 10, positionQcl: 1, sent: [9], discoveryWindowMs: 5 },
    [{ slot: 2, startSymbol: 2, numSymbols: 12, startRb: 20, numRb: 80 }],
  ),
  // Half a subcarrier off its own grid, as is every odd k_SSB at 30 kHz.
  "30-on-15khz": ssbOfItsOwn(
    "30 kHz SSB on 15 kHz",
    { mu: 0, bandwidthMHz: 20, nRB: 106, carrierFreqMHz: 2140, slotCount: 8 },
    { ssbCase: "B", startRb: 40, kSsb: 3, sent: 4 },
    [{ slot: 0, startSymbol: 6, numSymbols: 8, startRb: 20, numRb: 80 }],
    { coreset0: { muxPattern: 1, nRb: 48, nSymb: 2, rbOffset: 2 }, searchSpaceZero: 2 },
  ),
  "15-on-30khz": ssbOfItsOwn(
    "15 kHz SSB on 30 kHz",
    { mu: 1, bandwidthMHz: 40, nRB: 106, carrierFreqMHz: 2600, slotCount: 16 },
    { ssbCase: "A", startRb: 40, kSsb: 5, sent: 4 },
    [{ slot: 0, startSymbol: 2, numSymbols: 12, startRb: 20, numRb: 80 }],
    { coreset0: { muxPattern: 1, nRb: 24, nSymb: 2, rbOffset: 6 }, searchSpaceZero: 4 },
  ),
  "30khz-between": ssbOfItsOwn(
    "30 kHz SSB between subcarriers",
    { mu: 1, bandwidthMHz: 20, nRB: 51, carrierFreqMHz: 3500, slotCount: 16 },
    { ssbCase: "C", startRb: 20, kSsb: 7, sent: 3 },
    [{ slot: 1, startSymbol: 6, numSymbols: 7, startRb: 16, numRb: 35 }],
    { coreset0: { muxPattern: 1, nRb: 24, nSymb: 2, rbOffset: 0 }, searchSpaceZero: 4 },
  ),
  // The second block of case E is in two slots of its own.
  "240-on-120khz": ssbOfItsOwn(
    "240 kHz SSB on 120 kHz",
    { mu: 3, bandwidthMHz: 100, nRB: 66, carrierFreqMHz: 28000, slotCount: 28 },
    { ssbCase: "E", startRb: 10, kSsb: 5, sent: 5 },
    [{ slot: 0, startSymbol: 2, numSymbols: 12, startRb: 20, numRb: 46 }],
    { coreset0: { muxPattern: 1, nRb: 48, nSymb: 1, rbOffset: 8 }, searchSpaceZero: 2 },
  ),
  // It goes on in the next slot of the carrier. The MIB has no way to say 60 kHz here, so there is no SIB1.
  "15-on-60khz": ssbOfItsOwn(
    "15 kHz SSB on 60 kHz",
    { mu: 2, bandwidthMHz: 40, nRB: 51, carrierFreqMHz: 2600, slotCount: 8 },
    { ssbCase: "A", startRb: 20.25, kSsb: 7, sent: 3 },
    [
      { slot: 0, startSymbol: 2, numSymbols: 12, startRb: 16, numRb: 35 },
      { slot: 1, startSymbol: 10, numSymbols: 4, startRb: 16, numRb: 35 },
    ],
  ),
  // Three quarters of a subcarrier off, which a fronthaul message cannot say.
  "240-on-60khz-extended": ssbOfItsOwn(
    "240 kHz SSB on 60 kHz with extended prefix",
    { mu: 2, bandwidthMHz: 100, nRB: 132, carrierFreqMHz: 28000, slotCount: 8, cyclicPrefix: "extended" },
    { ssbCase: "E", startRb: 40, kSsb: 3, sent: 64 },
    [{ slot: 0, startSymbol: 0, numSymbols: 6, startRb: 20, numRb: 36 }],
  ),
  // SIB1 at the same time as its SSB, above it: multiplexing pattern 2.
  "120-on-60khz-beside-sib1": ssbOfItsOwn(
    "SIB1 beside a 120 kHz SSB",
    { mu: 2, bandwidthMHz: 100, nRB: 132, carrierFreqMHz: 28000, slotCount: 8 },
    { ssbCase: "D", startRb: 40, kSsb: 4, sent: 6 },
    [{ slot: 0, startSymbol: 1, numSymbols: 13, startRb: 0, numRb: 80 }],
    { coreset0: { muxPattern: 2, nRb: 48, nSymb: 1, rbOffset: -42 }, searchSpaceZero: 0 },
  ),
  // The fifth and sixth beams have their PDCCH in the slot before.
  "240-on-120khz-beside-sib1": ssbOfItsOwn(
    "SIB1 beside a 240 kHz SSB",
    { mu: 3, bandwidthMHz: 100, nRB: 66, carrierFreqMHz: 28000, slotCount: 8 },
    { ssbCase: "E", startRb: 26, kSsb: 0, sent: 10 },
    [],
    { coreset0: { muxPattern: 2, nRb: 24, nSymb: 1, rbOffset: 25 }, searchSpaceZero: 0 },
  ),
  "480-on-120khz": ssbOfItsOwn(
    "480 kHz SSB on 120 kHz",
    { mu: 3, bandwidthMHz: 400, nRB: 264, carrierFreqMHz: 60480, slotCount: 8 },
    { ssbCase: "F", startRb: 71, kSsb: 11, sent: 9 },
    [{ slot: 1, startSymbol: 4, numSymbols: 9, startRb: 50, numRb: 200 }],
  ),
  "120-on-480khz": ssbOfItsOwn(
    "120 kHz SSB on 480 kHz",
    { mu: 5, bandwidthMHz: 400, nRB: 66, carrierFreqMHz: 60480, slotCount: 32 },
    { ssbCase: "D", startRb: 30.75, kSsb: 11, sent: 2 },
    [{ slot: 1, startSymbol: 1, numSymbols: 13, startRb: 20, numRb: 46 }],
  ),
};

/** SIB1 beside an SSB on the carrier's own grid: multiplexing pattern 3. */
const BESIDE_SSB = {
  "120khz": ssbOfItsOwn(
    "SIB1 beside its SSB",
    { mu: 3, bandwidthMHz: 100, nRB: 66, carrierFreqMHz: 28000, slotCount: 8 },
    { ssbCase: "D", startRb: 30, kSsb: 0, sent: 6 },
    [{ slot: 0, startSymbol: 1, numSymbols: 13, startRb: 52, numRb: 14 }],
    { coreset0: { muxPattern: 3, nRb: 24, nSymb: 2, rbOffset: 24 }, searchSpaceZero: 0 },
  ),
  "480khz": ssbOfItsOwn(
    "SIB1 beside its SSB at 480 kHz",
    { mu: 5, bandwidthMHz: 400, nRB: 66, carrierFreqMHz: 60480, slotCount: 32 },
    { ssbCase: "F", startRb: 5, kSsb: 6, sent: 5 },
    [],
    { coreset0: { muxPattern: 3, nRb: 24, nSymb: 2, rbOffset: -21 }, searchSpaceZero: 0 },
  ),
};

interface Fixture {
  file: string;
  waveform: Waveform;
}

// ---- Grants ----

interface GrantSpec {
  /** Slot of the PDCCH, and how many slots later the channel is. */
  slot: number;
  k?: number;
  format: string;
  common?: boolean;
  type?: ChannelType;
  startSymbol?: number;
  numSymbols?: number;
  startRb: number;
  numRb: number;
  bwpId?: string;
  control?: ParamMap;
  params: ParamMap;
  /** The symbol that the PDCCH begins on. */
  controlSymbol?: number;
  /** First block and size of the PDCCH's CORESET, and the bandwidth part it is in. */
  coreset?: [startRb: number, numRb: number, bwpId?: string];
  /** Reference signals in the slot of the channel. */
  signals?: Signal[];
}

/**
 * Every DCI format, to devices that were told different things. Both links have
 * an initial bandwidth part of 24 resource blocks and an active one of all 51, so
 * the sizes of TS 38.212 §7.3.1.0 come from different numbers. A `cell` can have others.
 */
function grants(
  name: string,
  slotCount: number,
  specs: GrantSpec[],
  groups: { slot: number; params: ParamMap }[] = [],
  cell?: { config: Partial<WaveformConfig>; bwps: Bwp[] },
): Waveform {
  const base = uplinkFeatures(name, Array.from({ length: slotCount }, () => []));
  const config = { ...base.config, ...cell?.config };
  if (cell) config.pointAMHz = pointAForCentre(config.carrierFreqMHz, config.nRB, config.mu, config.offsetToCarrier);
  const bwps: Bwp[] = cell?.bwps ?? (["DL", "UL"] as const).flatMap((link) => [
    { ...fullCarrierBwp(`${link}-0`, link, 24, config.mu, "normal"), isInitial: true },
    { ...fullCarrierBwp(`${link}-1`, link, config.nRB, config.mu, "normal"), isInitial: false },
  ]);
  const slots = base.slots.map((slot): Slot => ({ ...slot, allocations: [] }));
  const nextCce = new Map<number, number>();
  const control = (slot: number, id: string, params: ParamMap, [startRb, numRb, bwpId = "DL-1"]: [number, number, string?] = [0, 48]): ChannelAllocation => {
    const cceStart = nextCce.get(slot) ?? 0;
    nextCce.set(slot, cceStart + 4);
    return {
      id, type: "PDCCH", bwpId, startSymbol: 0, numSymbols: 2, startRb, numRb,
      params: { ...defaultParams("PDCCH"), coresetDuration: 2, coresetRb: numRb, aggregationLevel: 4, cceStart, ...params },
    };
  };
  for (const [i, g] of specs.entries()) {
    const pdcch = control(g.slot, `pdcch-${i + 1}`, {
      dciFormat: g.format, searchSpaceType: g.common ? "common-Type3" : "ue-Specific", ...g.control,
    }, g.coreset);
    pdcch.startSymbol = g.controlSymbol ?? 0;
    const type = g.type ?? (g.format.startsWith("0") ? "PUSCH" : "PDSCH");
    slots[g.slot].allocations.push(pdcch);
    slots[g.slot + (g.k ?? 0)].allocations.push({
      id: `data-${i + 1}`, type, bwpId: g.bwpId ?? (type === "PUSCH" ? "UL-1" : "DL-1"), scheduledBy: pdcch.id,
      startSymbol: g.startSymbol ?? (type === "PUSCH" ? 0 : 2), numSymbols: g.numSymbols ?? (type === "PUSCH" ? 14 : 12),
      startRb: g.startRb, numRb: g.numRb, params: { ...defaultParams(type), ...g.params },
    });
    for (const [n, s] of (g.signals ?? []).entries()) {
      slots[g.slot + (g.k ?? 0)].allocations.push({
        id: `signal-${i + 1}-${n + 1}`, type: s.type, bwpId: "DL-1", startSymbol: s.startSymbol, numSymbols: s.numSymbols ?? 1,
        startRb: s.startRb ?? 0, numRb: s.numRb ?? config.nRB, params: { ...defaultParams(s.type), ...s.params },
      });
    }
  }
  for (const [i, g] of groups.entries()) {
    slots[g.slot].allocations.push(control(g.slot, `group-${i + 1}`, { searchSpaceType: "common-Type3", ...g.params }));
  }
  const settled = slots.map((slot): Slot => ({
    ...slot,
    allocations: slot.allocations.map((a) => resolveAllocation(config, slot, a, bwps, slots)),
  }));
  return { ...base, config, bwps, slots: settled };
}

// ---- PDCCHs late in a slot ----

// What a fallback format leaves to the specification.
const FALLBACK_DL = { dmrsAddPos: 2, dmrsCdmGroups: 2 };

/** The search space of a PDCCH that begins on this symbol. */
const from = (symbol: number, more: ParamMap = {}): Pick<GrantSpec, "controlSymbol" | "control"> => ({
  controlSymbol: symbol,
  control: { monitoringSymbolsInSlot: (0x8000 >> symbol).toString(16).padStart(4, "0"), ...more },
});
const LATE_TYPE_B = { mappingType: "B", dmrsAddPos: 0, numLayers: 1 };

const LATE_PDCCHS: GrantSpec[] = [
  // Its PDSCH follows it. Only one with mapping type B can, in the same slot (TS 38.214 §5.1.2.1).
  { slot: 0, format: "1_1", ...from(5), startSymbol: 7, numSymbols: 7, startRb: 0, numRb: 30, params: { ...LATE_TYPE_B, rnti: 100, mcs: 9 } },
  // The PDSCH begins with its PDCCH, on the same blocks: it goes around the CORESET, and its DM-RS waits until that is over.
  { slot: 1, format: "1_1", ...from(4), coreset: [1, 24], startSymbol: 4, numSymbols: 7, startRb: 0, numRb: 40, params: { ...LATE_TYPE_B, rnti: 101, mcs: 6 } },
  // The last symbols of the slot, and of one symbol the very last, for a PDSCH in the slot after.
  { slot: 2, k: 1, format: "1_1", ...from(12), startRb: 0, numRb: 25, params: { rnti: 102, mcs: 12, numLayers: 2 } },
  { slot: 3, k: 1, format: "1_1", ...from(13, { coresetDuration: 1, aggregationLevel: 2 }), startRb: 25, numRb: 20, params: { rnti: 103, mcs: 5, numLayers: 1 } },
  // A device whose PDSCH lasts the whole slot goes around the PDCCH of another in the middle of it.
  { slot: 5, format: "1_1", coreset: [1, 24], startRb: 0, numRb: 51, params: { rnti: 104, mcs: 14, numLayers: 1, dmrsAddPos: 1 } },
  { slot: 5, k: 1, format: "1_1", ...from(8), coreset: [25, 24], startRb: 0, numRb: 20, params: { rnti: 105, mcs: 3, numLayers: 1 } },
  // The fallback format in a common search space, with a time from the default table.
  { slot: 7, format: "1_0", common: true, ...from(3), coreset: [1, 24], startSymbol: 5, numSymbols: 7, startRb: 1, numRb: 20, params: { ...FALLBACK_DL, mappingType: "B", rnti: 106, mcs: 4 } },
];

// ---- PDCCHs in CORESET#0 ----

/** What a PDCCH in CORESET#0 sends besides system information. It begins on RB 16 of the carrier, common RB 25. */
interface InCoreset0 {
  slot: number;
  control: ParamMap;
  /** The PDSCH, if there is one. */
  data?: { startRb: number; numRb: number; params: ParamMap };
}
const IN_CORESET_0: InCoreset0[] = [
  // A slot where SIB1's PDCCH has the first CCEs.
  { slot: 3, control: { dciFormat: "1_1" }, data: { startRb: 41, numRb: 11, params: { mcs: 11, rnti: 100, numLayers: 1 } } },
  // Paging. Its bundles count from the common grid, where SIB1's count from CORESET#0.
  { slot: 7, control: { dciFormat: "1_0", searchSpaceType: "common-Type2" }, data: { startRb: 19, numRb: 10, params: { ...FALLBACK_DL, mcs: 3, rnti: 0xfffe, tbsScaling: 0.5, vrbToPrbMapping: "interleaved" } } },
  // A random access response, and next to it a device that is connected already.
  { slot: 8, control: { dciFormat: "1_0", searchSpaceType: "common-Type1" }, data: { startRb: 16, numRb: 24, params: { ...FALLBACK_DL, mcs: 2, rnti: 15, rntiType: "RA-RNTI" } } },
  { slot: 8, control: { dciFormat: "1_1" }, data: { startRb: 42, numRb: 8, params: { mcs: 14, rnti: 101, numLayers: 1 } } },
];

function inCoreset0(name: string, cell: Waveform, grants: InCoreset0[]): Waveform {
  const empty: Waveform = { ...cell, config: { ...cell.config, name }, slots: cell.slots.map((slot) => ({ ...slot, allocations: [] })) };
  const bwpId = empty.bwps[0].id;
  return grants.reduce((wf, { slot: index, control, data }, i) => {
    const slot = wf.slots[index];
    const pdcch: ChannelAllocation = inCoreset({
      id: `pdcch-${i + 1}`, type: "PDCCH", bwpId, coresetId: CORESET_0, startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 0, params: { ...defaultParams("PDCCH"), ...control },
    }, allCoresets(wf));
    pdcch.params = { ...pdcch.params, ...placeInCoreset(wf, slot, pdcch) };
    const pdsch: ChannelAllocation[] = data
      ? [{ id: `data-${i + 1}`, type: "PDSCH", bwpId, scheduledBy: pdcch.id, startSymbol: 2, numSymbols: 12, ...data, params: { ...defaultParams("PDSCH"), ...data.params } }]
      : [];
    const allocations = [...slot.allocations, ...[pdcch, ...pdsch].map((a) => resolveAllocation(wf.config, slot, a, wf.bwps))];
    return { ...wf, slots: wf.slots.map((s) => (s === slot ? { ...slot, allocations } : s)) };
  }, empty);
}

// ---- RedCap devices beside normal ones ----

const redCapPart = (id: string, link: Bwp["link"], startRb: number, numRb: number, more: Partial<Bwp> = {}): Bwp => ({
  ...fullCarrierBwp(id, link, numRb, 1, "normal"), label: id, startRb, isInitial: false, ...more,
});

/** Random access of RedCap devices with settings of their own, in blocks 43 to 66 of a carrier of 40 MHz. */
function redCapPreambles(name: string, slotCount: number, cells: Partial<PrachConfig>, own: Partial<PrachConfig>): Waveform {
  const wf = preambles(name, slotCount, cells, { config: { nRB: 106, bandwidthMHz: 40 } });
  return {
    ...wf,
    config: { ...wf.config, redCap: { rntis: [300], prach: { ...defaultPrachConfig(), enabled: true, ...own } } },
    bwps: [...wf.bwps, redCapPart("DL-R0", "DL", 43, 24, { isRedCapInitial: true }), redCapPart("UL-R0", "UL", 43, 24, { isRedCapInitial: true })],
  };
}

const REDCAP_PREAMBLES: Record<string, Waveform> = {
  // Two long ones of other devices in blocks 3 to 8, and three short ones in the slot in which those go on.
  "redcap": redCapPreambles(
    "PRACH of RedCap devices' own",
    4,
    { configurationIndex: 16, msg1FrequencyStart: 3, msg1Fdm: 2, rootSequenceIndex: 22, zeroCorrelationZoneConfig: 8, preambleIndex: 37 },
    { configurationIndex: 128, msg1FrequencyStart: 2, rootSequenceIndex: 60, zeroCorrelationZoneConfig: 11, preambleIndex: 9, powerControlOffsetSsDb: -3 },
  ),
  // Occasions at 31 and 43 for one kind of device, and at 43 and 55 for the other. In the second slot both send others there.
  "redcap-shared": redCapPreambles(
    "PRACH occasions that RedCap devices share",
    4,
    { configurationIndex: 209, msg1FrequencyStart: 31, msg1Fdm: 2, rootSequenceIndex: 5, zeroCorrelationZoneConfig: 11, preambleIndex: 20, preambles: { "3.0.1": 7 } },
    { configurationIndex: 209, msg1Fdm: 2, rootSequenceIndex: 5, zeroCorrelationZoneConfig: 11, preambleIndex: 45, preambles: { "3.0.0": 58 }, powerControlOffsetSsDb: -3 },
  ),
};

/**
 * A carrier of 40 MHz. Its initial bandwidth parts are too wide for RedCap devices, which have their own. Phone 200
 * has two parts in the downlink, phone 201 a third, and sensor 300 two that neither of them has.
 */
const REDCAP_CELL = {
  config: { bandwidthMHz: 40, nRB: 106, carrierFreqMHz: 3500, redCap: { rntis: [300] } },
  bwps: [
    redCapPart("DL-0", "DL", 0, 106, { isInitial: true }),
    redCapPart("DL-1", "DL", 0, 80, { devices: "normal" }),
    redCapPart("DL-2", "DL", 56, 50, { devices: [201] }),
    redCapPart("DL-R0", "DL", 43, 24, { isRedCapInitial: true }),
    redCapPart("DL-R1", "DL", 31, 48, { devices: "redcap" }),
    redCapPart("UL-0", "UL", 0, 106, { isInitial: true }),
    redCapPart("UL-R0", "UL", 43, 24, { isRedCapInitial: true }),
    redCapPart("UL-R1", "UL", 31, 48, { devices: "redcap" }),
  ],
};
const SENSOR = { rnti: 300, maxMimoLayers: 2 };
const SENSOR_UL = { rnti: 300, maxMimoLayers: 1 };


const REDCAP_DOWNLINK: GrantSpec[] = [
  // The sensor and a phone in one slot, each with the bandwidth part indicator of a device that has two.
  { slot: 0, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 48, params: { ...SENSOR, mcs: 10, numLayers: 1 } },
  { slot: 0, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 25, params: { rnti: 200, mcs: 12, numLayers: 2 } },
  // A phone with three parts, whose indicator is a bit longer.
  { slot: 1, format: "1_1", bwpId: "DL-2", coreset: [5, 24, "DL-2"], startRb: 30, numRb: 20, params: { rnti: 201, mcs: 15, numLayers: 1 } },
  { slot: 1, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 25, params: { rnti: 201, mcs: 6, numLayers: 1 } },
  // The fallback format in a common search space counts over the initial part: 24 blocks for one, 106 for the other.
  { slot: 2, format: "1_0", common: true, bwpId: "DL-R0", coreset: [0, 24, "DL-R0"], startRb: 2, numRb: 20, params: { ...FALLBACK_DL, ...SENSOR, mcs: 4 } },
  { slot: 2, format: "1_0", common: true, bwpId: "DL-0", coreset: [1, 24, "DL-0"], startRb: 1, numRb: 30, params: { ...FALLBACK_DL, rnti: 200, mcs: 4 } },
  // A block so large that the size of the receive buffer decides where the last redundancy version begins.
  { slot: 3, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 48, params: { ...SENSOR, mcs: 24, numLayers: 2, rv: 3 } },
  { slot: 3, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 25, params: { rnti: 200, mcs: 24, numLayers: 2, rv: 3 } },
];

const REDCAP_UPLINK: GrantSpec[] = [
  { slot: 0, k: 2, format: "0_1", bwpId: "UL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 40, params: { ...SENSOR_UL, mcs: 10, numLayers: 1 } },
  { slot: 0, k: 2, format: "0_1", bwpId: "UL-0", coreset: [1, 24], startRb: 0, numRb: 30, params: { rnti: 200, mcs: 12, numLayers: 1 } },
  { slot: 1, k: 2, format: "0_0", common: true, bwpId: "UL-R0", coreset: [0, 24, "DL-R0"], startRb: 3, numRb: 16, params: { ...FALLBACK_UL, ...SENSOR_UL, mcs: 6 } },
  { slot: 1, k: 2, format: "0_0", common: true, bwpId: "UL-0", coreset: [1, 24, "DL-0"], startRb: 70, numRb: 20, params: { ...FALLBACK_UL, rnti: 200, mcs: 6 } },
];

/** The cell's own SSB, and others that only RedCap devices are told of. */
function withSsbs(
  wf: Waveform,
  { sent, ...ssb }: Partial<SsbConfig> & { startRb: number; sent: number | number[] },
  ssbs: NcdSsb[],
  searchSpaceZero?: number,
): Waveform {
  const config = { ...wf.config, redCap: { ...wf.config.redCap!, ssbs } };
  const si = defaultSiConfig(config);
  const sib1 = searchSpaceZero === undefined ? si.sib1 : { ...si.sib1, enabled: true, searchSpace0: searchSpaceZeroRows(config, si.sib1.coreset0.nSymb)[searchSpaceZero] };
  return {
    ...wf,
    config,
    si: { ...si, sib1 },
    ssb: { ...wf.ssb, enabled: true, ssbCase: defaultSsbCase(config.mu, config.carrierFreqMHz), kSsb: 0, positionsInBurst: Array.from({ length: 64 }, (_, i) => (typeof sent === "number" ? i < sent : sent.includes(i))), ...ssb },
  };
}

// A PDSCH that begins after the first SSB of a slot and goes around the second: symbols 6 to 12, DM-RS in the first.
const BETWEEN_SSBS = { startSymbol: 6, numSymbols: 7 };
const BETWEEN_DMRS = { mappingType: "B", dmrsAddPos: 0 };

// The sensor's SSB comes 5 ms after the cell's, so in the first slots its part is as free as any. Its k_SSB is the
// block's place, and one with the fifth bit that its MIB has, so ocudu can send it (OD-049).
const REDCAP_SSB: GrantSpec[] = [
  { slot: 0, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 48, params: { ...SENSOR, mcs: 10, numLayers: 1 } },
  { slot: 10, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 48, ...BETWEEN_SSBS, params: { ...SENSOR, ...BETWEEN_DMRS, mcs: 9, numLayers: 2 } },
  { slot: 10, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 25, params: { rnti: 200, mcs: 12, numLayers: 2 } },
  { slot: 11, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 24, numRb: 24, params: { ...SENSOR, mcs: 14, numLayers: 1 } },
];

/**
 * Blocks that phones keep free: 33 to 53, where the sensors' SSB is, and in the part of 80 blocks two more sets that a
 * grant turns on and off. One differs between even and odd slots, the other is on in some of ten.
 */
const RESERVED_BLOCKS: RateMatchPattern[] = [
  { id: "around-ssb", devices: "normal", blocks: "33-53", symbols: "00111100111100", occasions: "00000000001100000000" },
  { id: "first", bwpId: "DL-1", devices: "normal", groups: [1], blocks: "10-14, 20", symbols: "0000000011100000000000000011", occasions: "1" },
  { id: "second", bwpId: "DL-1", devices: "normal", groups: [2], blocks: "40-51", symbols: "00011110000000", occasions: "1111101000" },
];
const RESERVED: GrantSpec[] = [
  { slot: 0, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 80, params: { rnti: 200, mcs: 10, numLayers: 1, rateMatchGroups: "1" } },
  { slot: 1, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 80, params: { rnti: 200, mcs: 12, numLayers: 2, rateMatchGroups: "2" } },
  { slot: 2, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 80, params: { rnti: 200, mcs: 14, numLayers: 1, rateMatchGroups: "none" } },
  { slot: 3, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 80, params: { rnti: 200, mcs: 14, numLayers: 1, rateMatchGroups: "1 2" } },
  // A format without the field keeps off all of them.
  { slot: 4, format: "1_0", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 60, params: { ...FALLBACK_DL, rnti: 200, mcs: 6 } },
  // This part has only the pattern of the whole cell, so its DCI has no field.
  { slot: 5, format: "1_1", bwpId: "DL-2", coreset: [5, 24, "DL-2"], startRb: 0, numRb: 50, params: { rnti: 201, mcs: 9, numLayers: 1 } },
  // What the phone leaves free, the sensor gets.
  { slot: 6, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 80, params: { rnti: 200, mcs: 9, numLayers: 1, rateMatchGroups: "2", dmrsAddPos: 0 } },
  { slot: 6, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 9, numRb: 12, startSymbol: 3, numSymbols: 4, params: { ...SENSOR, ...BETWEEN_DMRS, mcs: 8, numLayers: 1 } },
  // Around the SSB that the phone is not told of.
  { slot: 10, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 80, ...BETWEEN_SSBS, params: { rnti: 200, ...BETWEEN_DMRS, mcs: 9, numLayers: 2, rateMatchGroups: "none" } },
];

/** A carrier of one width with a RedCap part in it, both from block 0 of a group of six. */
const redCapCell = (config: Partial<WaveformConfig> & { nRB: number; mu: number }, startRb: number, numRb: number, initial = 24) => ({
  config: { ...config, redCap: { rntis: [300] } },
  bwps: (["DL", "UL"] as const).flatMap((link) => [
    redCapPart(`${link}-0`, link, 0, config.nRB, { isInitial: true, mu: config.mu }),
    redCapPart(`${link}-1`, link, 0, config.nRB, { devices: "normal", mu: config.mu }),
    redCapPart(`${link}-R0`, link, startRb, initial, { isRedCapInitial: true, mu: config.mu }),
    redCapPart(`${link}-R1`, link, startRb, numRb, { devices: "redcap", mu: config.mu }),
  ]),
});

// Both SSBs in the same slot, in FR2 where the MIB says 15. All its bits are in the MIB, so ocudu can send any.
const REDCAP_SSB_FR2: GrantSpec[] = [
  { slot: 0, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 66, params: { ...SENSOR, mcs: 9, numLayers: 1, dmrsAddPos: 0 } },
  { slot: 1, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 20, params: { rnti: 200, mcs: 12, numLayers: 2 } },
];

// Two more SSBs than the cell's, in parts of their own. Their k_SSB is below 16, and ocudu cannot say 31 there.
const REDCAP_SSBS: GrantSpec[] = [
  { slot: 0, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 100, ...BETWEEN_SSBS, params: { ...SENSOR, ...BETWEEN_DMRS, mcs: 9, numLayers: 1 } },
  // Only the other part's SSB is sent here, which this device is not told of.
  { slot: 5, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 25, numRb: 75, params: { ...SENSOR, mcs: 9, numLayers: 2 } },
];

const REDCAP_SSB_BETWEEN: GrantSpec[] = [
  { slot: 0, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 51, ...BETWEEN_SSBS, params: { ...SENSOR, ...BETWEEN_DMRS, mcs: 9, numLayers: 2 } },
];

// Shared spectrum. Four blocks in the first four slots, that all found the channel busy at their first place or not at
// all, and two sets of 50 blocks with a guard band between. Both SSBs have the same places, sent and empty.
const REDCAP_SSB_SHARED: GrantSpec[] = [
  { slot: 0, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 50, ...BETWEEN_SSBS, params: { ...SENSOR, ...BETWEEN_DMRS, mcs: 9, numLayers: 2 } },
  { slot: 1, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 50, ...BETWEEN_SSBS, params: { ...SENSOR, ...BETWEEN_DMRS, mcs: 11, numLayers: 1 } },
  // A phone's data in both sets, which goes around the cell's SSB, and around the sensors' because of its reserved blocks.
  { slot: 2, format: "1_1", bwpId: "DL-1", coreset: [1, 24], startRb: 0, numRb: 106, ...BETWEEN_SSBS, params: { rnti: 200, ...BETWEEN_DMRS, mcs: 12, numLayers: 2 } },
  // After the window there are no places.
  { slot: 4, format: "1_1", bwpId: "DL-R1", coreset: [0, 48, "DL-R1"], startRb: 0, numRb: 50, params: { ...SENSOR, mcs: 13, numLayers: 1 } },
];
const REDCAP_SHARED_CELL = redCapCell(
  {
    mu: 1, nRB: 106, bandwidthMHz: 40, carrierFreqMHz: 5500, duplexMode: "TDD", tddPattern: mostlyDownlink(18), sharedSpectrum: {},
    rateMatchPatterns: [{ id: "around-ssb", devices: "normal", blocks: "71-91", symbols: "00111100111100", occasions: "11110000000000000000" }],
  },
  56, 50, 50,
);

const REDCAP_SSB_CELLS: Record<string, Waveform> = {
  "redcap-ssb": withSsbs(
    grants("An SSB of RedCap devices' own", 12, REDCAP_SSB, [], REDCAP_CELL),
    { startRb: 80, sent: 4, periodicityMs: 10 },
    [{ bwpId: "DL-R1", startRb: 33, kSsb: 16, periodicityMs: 20, timeOffsetMs: 5 }],
    2,
  ),
  "reserved-blocks": withSsbs(
    grants("Blocks reserved for others", 12, RESERVED, [], { ...REDCAP_CELL, config: { ...REDCAP_CELL.config, rateMatchPatterns: RESERVED_BLOCKS } }),
    { startRb: 85, sent: 4, periodicityMs: 10 },
    [{ bwpId: "DL-R1", startRb: 33, kSsb: 16, periodicityMs: 20, timeOffsetMs: 5 }],
  ),
  "redcap-ssb-fr2": withSsbs(
    grants("An SSB of RedCap devices' own in FR2", 8, REDCAP_SSB_FR2, [], redCapCell({ mu: 3, nRB: 132, bandwidthMHz: 200, carrierFreqMHz: 28000, duplexMode: "TDD", tddPattern: mostlyDownlink(7) }, 61, 66)),
    { startRb: 20, sent: 3, betaPssDb: 3 },
    [{ bwpId: "DL-R1", startRb: 80, kSsb: 3 }],
  ),
  "beyond-ocudu/redcap-ssb-shared": withSsbs(
    grants("An SSB of RedCap devices' own in shared spectrum", 10, REDCAP_SSB_SHARED, [], REDCAP_SHARED_CELL),
    { startRb: 20, kSsb: 14, sent: [2, 3, 4, 5], positionQcl: 4, discoveryWindowMs: 2, periodicityMs: 10 },
    [{ bwpId: "DL-R1", startRb: 71, kSsb: 8, periodicityMs: 20 }],
  ),
  // Above 52.6 GHz a cell has the same 64 places as elsewhere, here for 32 blocks.
  "redcap-ssb-shared-fr2-2": withSsbs(
    grants("An SSB of RedCap devices' own in shared spectrum above 52.6 GHz", 24, REDCAP_SSB_FR2, [], redCapCell({ mu: 3, nRB: 264, bandwidthMHz: 400, carrierFreqMHz: 60000, duplexMode: "TDD", tddPattern: mostlyDownlink(7), sharedSpectrum: {} }, 121, 66)),
    { startRb: 20, sent: [1, 2, 35], positionQcl: 32 },
    [{ bwpId: "DL-R1", startRb: 140, kSsb: 3 }],
  ),
  "beyond-ocudu/redcap-ssb": withSsbs(
    grants("Two SSBs of RedCap devices' own", 10, REDCAP_SSBS, [], redCapCell({ mu: 0, nRB: 216, bandwidthMHz: 40, carrierFreqMHz: 2140 }, 103, 106)),
    { startRb: 20, sent: 2, periodicityMs: 5 },
    [{ bwpId: "DL-R1", startRb: 130, kSsb: 4, periodicityMs: 20 }, { bwpId: "DL-R0", startRb: 104, kSsb: 0, periodicityMs: 40, timeOffsetMs: 5 }],
  ),
  // None of them is on the carrier's grid, and in the capture each has flows of its own.
  "ssb/redcap-between": withSsbs(
    grants("SSBs of RedCap devices' own between subcarriers", 8, REDCAP_SSB_BETWEEN, [], redCapCell({ mu: 1, nRB: 106, bandwidthMHz: 40, carrierFreqMHz: 3500 }, 55, 51)),
    { startRb: 10, kSsb: 7, sent: 2, periodicityMs: 5 },
    [{ bwpId: "DL-R1", startRb: 70, kSsb: 3 }],
  ),
};

const GRANTS: GrantSpec[] = [
  // 100: only the fallback formats, in its own search space.
  { slot: 0, k: 2, format: "0_0", startRb: 5, numRb: 20, params: { ...FALLBACK_UL, rnti: 100, mcs: 10, harqProcess: 3, rv: 2 } },
  { slot: 0, format: "1_0", startRb: 0, numRb: 30, params: { ...FALLBACK_DL, rnti: 100, mcs: 9, harqProcess: 7, ndi: false } },
  // 101: codebook transmission over four ports, hopping and CSI reports.
  { slot: 1, k: 2, format: "0_1", startRb: 0, numRb: 25, params: { rnti: 101, mcs: 12, txScheme: "codebook", numAntennaPorts: 4, numLayers: 2, tpmi: 7, dmrsPorts: "C" } },
  { slot: 1, format: "1_1", startRb: 10, numRb: 20, params: { rnti: 101, mcs: 14, numLayers: 2, vrbToPrbMapping: "interleaved", nSCID: 1, tciState: 5 } },
  { slot: 2, k: 2, format: "0_1", startRb: 3, numRb: 9, params: { rnti: 101, mcs: 6, txScheme: "codebook", numAntennaPorts: 4, numLayers: 1, tpmi: 13, freqHopping: true, secondHopPrb: 33, dmrsAddPos: 1, nSCID: 1, harqProcess: 9 } },
  { slot: 3, k: 2, format: "0_1", startRb: 0, numRb: 51, params: { rnti: 101, mcs: 8, txScheme: "codebook", numAntennaPorts: 4, numLayers: 1, tpmi: 0, uciOnPusch: true, harqAckBitLen: 6, csiPart1BitLen: 20 } },
  { slot: 3, format: "1_1", startRb: 24, numRb: 20, params: { rnti: 101, mcs: 5, rv: 3 } },
  // 102: the same formats from a common search space, where 0_0 is as long as 1_0.
  { slot: 4, k: 2, format: "0_0", common: true, startRb: 2, numRb: 4, params: { ...FALLBACK_UL, rnti: 102, mcs: 4, freqHopping: true, secondHopPrb: 32, dmrsAddPos: 1 } },
  { slot: 4, format: "1_0", common: true, startRb: 2, numRb: 20, params: { ...FALLBACK_DL, rnti: 102, mcs: 4, vrbToPrbMapping: "interleaved" } },
  // 103: all four formats. That is one size too many, so the fallback ones count in steps of two resource blocks.
  { slot: 5, k: 3, format: "0_0", startRb: 4, numRb: 16, params: { ...FALLBACK_UL, rnti: 103, mcs: 7 } },
  { slot: 5, format: "1_0", startRb: 8, numRb: 30, params: { ...FALLBACK_DL, rnti: 103, mcs: 3 } },
  { slot: 6, k: 1, format: "0_1", startRb: 0, numRb: 40, params: { rnti: 103, mcs: 11, numLayers: 1 } },
  { slot: 6, format: "1_1", startRb: 2, numRb: 40, params: { rnti: 103, mcs: 11, numLayers: 2 } },
  // 104: resource block groups on one occasion and a run of blocks on another.
  { slot: 7, k: 2, format: "0_1", startRb: 0, numRb: 51, params: { rnti: 104, mcs: 9, resourceAllocation: 0, rbgBitmap: "B2480000", dmrsType: 2, dmrsCdmGroups: 2 } },
  { slot: 7, format: "1_1", startRb: 0, numRb: 51, params: { rnti: 104, mcs: 9, resourceAllocation: 0, rbgBitmap: "6D000000", dmrsType: 2, dmrsCdmGroups: 2, dmrsPorts: "8" } },
  { slot: 8, k: 2, format: "0_1", startRb: 7, numRb: 9, params: { rnti: 104, mcs: 9, numLayers: 1, dmrsType: 2, dmrsCdmGroups: 3, dmrsPorts: "10" } },
  { slot: 8, format: "1_1", startRb: 7, numRb: 9, params: { rnti: 104, mcs: 9, dmrsType: 2, dmrsCdmGroups: 3, dmrsPorts: "4", zpCsiRsSets: 2, zpCsiRsTrigger: 2 } },
  // 105: a list of time allocations of its own, with a PDSCH in the slot after its PDCCH, and DFT-s-OFDM.
  { slot: 9, k: 1, format: "1_1", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 25, params: { rnti: 105, mcs: 7, dmrsTypeAPosition: 2 } },
  { slot: 9, k: 4, format: "0_1", startRb: 0, numRb: 25, startSymbol: 1, numSymbols: 9, params: { rnti: 105, mcs: 7, transformPrecoding: true, mappingType: "B" } },
  { slot: 11, format: "1_1", startRb: 0, numRb: 25, params: { rnti: 105, mcs: 7, dmrsTypeAPosition: 2 } },
  { slot: 11, k: 3, format: "0_1", startRb: 25, numRb: 25, params: { rnti: 105, mcs: 7, transformPrecoding: true } },
  // 106: the compact formats, over groups of four resource blocks. The carrier starts at common
  // resource block 5, so the first group has three.
  { slot: 12, k: 2, format: "0_2", startRb: 7, numRb: 16, control: { dciGranularity: 4 }, params: { rnti: 106, mcs: 5, harqProcess: 1, rv: 3 } },
  { slot: 12, format: "1_2", startRb: 3, numRb: 20, control: { dciGranularity: 4 }, params: { rnti: 106, mcs: 6, harqProcess: 2, rv: 0 } },
  { slot: 13, k: 1, format: "1_2", startRb: 0, numRb: 51, startSymbol: 0, numSymbols: 14, control: { dciGranularity: 4 }, params: { rnti: 106, mcs: 6, harqProcess: 3, rv: 3, numLayers: 2 } },
  // 107: non-codebook transmission of three layers, and PT-RS.
  { slot: 13, k: 2, format: "0_1", startRb: 0, numRb: 30, params: { rnti: 107, mcs: 9, numLayers: 3, dmrsType: 2, dmrsCdmGroups: 2, ptrsEnabled: true } },
];

// A common frequency resource of broadcast, which has the initial bandwidth part in it, and one of
// multicast that starts at common resource block 9, so its first group of four blocks has three.
const BROADCAST: ParamMap = { ...FALLBACK_DL, cfrStartRb: 0, cfrNumRb: 50 };
const MULTICAST: ParamMap = { cfrStartRb: 4, cfrNumRb: 45, rnti: 0x2002, rntiType: "G-RNTI" };
const MULTICAST_CONTROL: ParamMap = { pdcchDmrsScramblingId: 4660 };
const MULTICAST_CORESET: [number, number] = [7, 36];

/** Multicast and broadcast services: the PDSCHs of DCI formats 4_0 to 4_2, which ocudu sends once it is told where they are. */
const SERVICES: GrantSpec[] = [
  // The assignment of 4_0 and 4_1 counts over the 24 blocks of the initial bandwidth part, here in steps of two.
  { slot: 0, format: "4_0", startRb: 2, numRb: 40, control: { searchSpaceType: "common-Type0B" }, params: { ...BROADCAST, rnti: 0xfffd, mcs: 4, mcchChange: 2, vrbToPrbMapping: "interleaved" } },
  { slot: 1, format: "4_0", startRb: 10, numRb: 12, control: { searchSpaceType: "common-Type0B", pdcchDmrsScramblingId: 77 }, params: { ...BROADCAST, rnti: 0x2001, rntiType: "G-RNTI (broadcast)", mcs: 22, mcsTable: "256QAM", nIdPdsch: 901, dmrsScramblingId0: 40001, xOverhead: 6 } },
  { slot: 2, format: "4_1", common: true, startRb: 7, numRb: 20, coreset: MULTICAST_CORESET, control: MULTICAST_CONTROL, params: { ...MULTICAST, ...FALLBACK_DL, mcs: 9, harqProcess: 6, rv: 3, nIdPdsch: 902, vrbToPrbMapping: "interleaved", vrbToPrbInterleaverSize: 4, ptrsEnabled: true } },
  { slot: 3, format: "4_1", common: true, startRb: 4, numRb: 24, coreset: MULTICAST_CORESET, control: MULTICAST_CONTROL, params: { ...MULTICAST, ...FALLBACK_DL, rnti: 0x2003, rntiType: "G-CS-RNTI", mcs: 5, ndi: false, mcsTable: "low-SE" } },
  // With 45 blocks the step is one, and 4_1 reaches the first 24 of them.
  // 4_2 with a run of blocks, then with groups of them. The devices know of the CSI-RS.
  {
    slot: 4, format: "4_2", common: true, startRb: 6, numRb: 31, coreset: MULTICAST_CORESET, control: { ...MULTICAST_CONTROL, dciSize: 60 },
    params: { ...MULTICAST, mcs: 14, numLayers: 2, harqProcess: 9, nSCID: 1, dmrsScramblingId1: 40002, tciState: 3, vrbToPrbMapping: "interleaved" },
    signals: [csiRs(6, { rowNumber: 2, freqDomainAllocation: "200" })],
  },
  { slot: 5, format: "4_2", common: true, startRb: 4, numRb: 45, coreset: MULTICAST_CORESET, control: { ...MULTICAST_CONTROL, dciSize: 60 }, params: { ...MULTICAST, mcs: 11, resourceAllocation: 0, rbgBitmap: "B5200000" } },
];

// ---- A SIB1 with something to say about everything ----

const withPci = (wf: Waveform, pci: number): Waveform => ({ ...wf, config: { ...wf.config, pci } });

/** Each kind of common PDCCH has a search space of its own, but for random access and SI messages, which share one. */
const TOLD_IN_SIB1: InCoreset0[] = [
  // An early indication for the two paging occasions of the frame after it.
  { slot: 22, control: { dciFormat: "2_7", dciRnti: 0x1008, dciBits: "10010110 01", searchSpaceType: "common-Type2A", searchSpaceId: 3, monitoringPeriodicitySlots: 10, monitoringOffsetSlots: 2, nrofCandidatesAL8: 1 } },
  // The second occasion of a paging frame: the third and fourth place, for the two SSBs.
  { slot: 13, control: { dciFormat: "1_0", searchSpaceType: "common-Type2", searchSpaceId: 2, monitoringPeriodicitySlots: 10, monitoringOffsetSlots: 3, searchSpaceDuration: 2 }, data: { startRb: 46, numRb: 12, params: { ...FALLBACK_DL, mcs: 3, rnti: 0xfffe } } },
  // What broadcast services there are, and one of them.
  { slot: 10, control: { dciFormat: "4_0", searchSpaceType: "common-Type0B", searchSpaceId: 4 }, data: { startRb: 44, numRb: 20, params: { ...BROADCAST, cfrNumRb: 106, rnti: 0xfffd, mcs: 4 } } },
  { slot: 11, control: { dciFormat: "4_0", searchSpaceType: "common-Type0B", searchSpaceId: 4 }, data: { startRb: 44, numRb: 16, params: { ...BROADCAST, cfrNumRb: 106, rnti: 0x2001, rntiType: "G-RNTI (broadcast)", mcs: 9 } } },
];

/** An FDD cell of 40 MHz. RedCap devices have parts of 20 MHz around its SSB, and share its random access occasions. */
function everythingInSib1(): Waveform {
  const name = "SIB1 of a cell with RedCap devices";
  const rach = { configurationIndex: 209, msg1Fdm: 2 as const, rootSequenceIndex: 5, zeroCorrelationZoneConfig: 11 };
  const cell = withPci(redCapPreambles(name, 40, { ...rach, msg1FrequencyStart: 31, preambleIndex: 20 }, { ...rach, preambleIndex: 45 }), 77);
  const { config } = cell;
  const si = defaultSiConfig(config);
  const message = defaultSiMessage(config, "si-1");
  const wf: Waveform = {
    ...cell,
    config: { ...config, name, redCap: { ...config.redCap!, halfDuplex: [300] } },
    bwps: cell.bwps.map((b) => (b.id === "DL-R0" ? { ...b, startRb: 36, numRb: 51 } : b)),
    ssb: { ...cell.ssb, enabled: true, startRb: 44, kSsb: 0, periodicityMs: 20, positionsInBurst: Array.from({ length: 64 }, (_, i) => i === 0 || i === 2) },
    si: {
      sib1: {
        ...si.sib1,
        enabled: true,
        settings: {
          mcc: "310", mnc: "410", trackingAreaCode: 0xabcdef, cellIdentity: 0x123456789, minLevelDbm: -124, pagingCycle: 64, pagingFrames: "halfT", pagingOccasions: 2,
          earlyPaging: { occasions: 2, groups: 4, framesAhead: 1 }, pucchResource: 11, preamblePowerDbm: -110, semiStaticPeriodMs: 10, bars1Rx: true, barsFrequency: true,
        },
      },
      messages: [{ ...message, sibs: ["SIB2", "SIB6"], template: { ...message.template, slotOffsetInWindow: 8 } }],
    },
  };
  return inCoreset0(name, wf, TOLD_IN_SIB1);
}

/** Formats for groups of devices, which ocudu sends like any other payload. */
const GROUP_DCIS: { slot: number; params: ParamMap }[] = [
  { slot: 0, params: { dciFormat: "2_0", dciRnti: 0x1001, dciBits: "000000101 000011100", dciSize: 32 } },
  { slot: 0, params: { dciFormat: "2_1", dciRnti: 0x1002, dciBits: "00000011110000 10000000000001" } },
  { slot: 0, params: { dciFormat: "2_2", dciRnti: 0x1003, dciBits: "01 10 11 00 01 10" } },
  { slot: 0, params: { dciFormat: "2_3", dciRnti: 0x1004, dciBits: "0110 1101" } },
  { slot: 1, params: { dciFormat: "2_4", dciRnti: 0x1005, dciBits: "1100000011" } },
  { slot: 1, params: { dciFormat: "2_5", dciRnti: 0x1006, dciBits: "101 010 001", dciSize: 128, aggregationLevel: 8, cceStart: 8 } },
  { slot: 2, params: { dciFormat: "2_6", dciRnti: 0x1007, dciBits: "1 01 0 11" } },
  { slot: 2, params: { dciFormat: "2_7", dciRnti: 0x1008, dciBits: "1010 011", searchSpaceType: "common-Type2A" } },
  // A PDCCH order (TS 38.212 §7.3.1.2.1): all ones where the frequency assignment is, then the preamble.
  { slot: 2, params: { dciFormat: "1_0", dciContent: "bits", dciRnti: 0x1009, dciBits: "1 111111111 001010 0 000000 0000" } },
  // Grants for a sidelink: each is for one device, so its own identity can scramble them.
  { slot: 3, params: { dciFormat: "3_0", dciRnti: 0x100a, dciBits: "01 0011 1 0000101 1010 1 01", searchSpaceType: "ue-Specific", pdcchDmrsScramblingId: 1234, cceStart: 12 } },
  { slot: 3, params: { dciFormat: "3_1", dciRnti: 0x100b, dciBits: "011 100 0101 1 01101 00", dciSize: 30, searchSpaceType: "ue-Specific", cceStart: 0 } },
];

/** Presets as they are, on carriers small enough for the slower generators. */
const STANDARD_SIGNALS: [string, PresetCarrier][] = [
  ["nr-fr1-tm1-1-two-layers", { duplexMode: "TDD", mu: 0, bandwidthMHz: 5 }],
  ["nr-fr1-tm1-2", { duplexMode: "FDD", mu: 0, bandwidthMHz: 10 }],
  ["nr-fr1-tm2a", { duplexMode: "TDD", mu: 1, bandwidthMHz: 10 }],
  ["nr-fr1-tm3-1b", { duplexMode: "FDD", mu: 1, bandwidthMHz: 10 }],
  ["nr-fr1-tm3-2", { duplexMode: "TDD", mu: 1, bandwidthMHz: 20 }],
  ["nr-fr1-tm3-3", { duplexMode: "FDD", mu: 2, bandwidthMHz: 20 }],
  ["dl-rmc-qpsk", { duplexMode: "FDD", mu: 0, bandwidthMHz: 5 }],
  ["dl-rmc-256qam", { duplexMode: "TDD", mu: 1, bandwidthMHz: 20 }],
];

function fixtures(): Fixture[] {
  const out: Fixture[] = [];
  for (const id of Object.keys(CODED_RECIPES) as (keyof typeof CODED_RECIPES)[]) {
    const base = codedWaveform(id);
    out.push({ file: `${id}.json`, waveform: base });
    // Two SSB+SI variants: a wide one for the full receiver chain, and a 10 MHz
    // one so acquisition tests — which run many impairment cases — do not each
    // have to modulate a 100 MHz carrier. Generating a variant of every signal
    // would just make the fixture directory noisy.
    if (id === "full-band-64qam" || id === "fdd-qpsk") {
      out.push({ file: `${id}-ssb-si.json`, waveform: withSsbAndSi(base) });
    }
    // CORESET#0 on an odd resource block. SIB1's VRB bundles count from
    // CORESET#0 and everyone else's from the common grid, so only an odd start
    // tells the two rules of TS 38.211 §7.3.1.6 apart.
    if (id === "fdd-qpsk") {
      out.push({ file: `${id}-ssb-si-odd.json`, waveform: withSsbAndSi(base, base.ssb.startRb + 1) });
      // From symbol 1 on, so that SIB1 shares that one with the PDCCH that schedules it.
      const { si, ...rest } = withSsbAndSi(base);
      const { template } = si.sib1;
      out.push({ file: "sib1-on-its-pdcch.json", waveform: { ...rest, si: { ...si, sib1: { ...si.sib1, template: { ...template, pdsch: { ...template.pdsch, symbols: { 0: [1, 13] } } } } } } });
      out.push({ file: `${id}-ssb-si-offset.json`, waveform: withSsbAndSi(offsetFromPointA(base, 9)) });
    }
  }
  out.push({ file: "coreset-0.json", waveform: inCoreset0("PDCCHs in CORESET 0", withPci(withSsbAndSi(offsetFromPointA(codedWaveform("fdd-qpsk"), 9)), 5), IN_CORESET_0) });
  out.push({ file: "sib1.json", waveform: everythingInSib1() });
  out.push({ file: "late-pdcchs.json", waveform: grants("PDCCHs late in a slot", 8, LATE_PDCCHS) });
  out.push({ file: "pdsch-features.json", waveform: pdschFeatures("PDSCH features", PDSCH_FEATURES) });
  out.push({ file: "pdsch-layers.json", waveform: pdschFeatures("PDSCH layers", LAYER_FEATURES) });
  out.push({ file: "pdsch-dmrs.json", waveform: pdschFeatures("PDSCH DM-RS", DMRS_FEATURES) });
  out.push({ file: "unreserved-coreset.json", waveform: pdschFeatures("PDSCH beside a PDCCH", UNRESERVED_CORESET) });
  out.push({ file: "reference-signals.json", waveform: pdschFeatures("CSI-RS and PRS", REFERENCE_SIGNAL_FEATURES) });
  out.push({ file: "mu-mimo.json", waveform: pdschFeatures("Devices on the same blocks", MU_MIMO_FEATURES) });
  out.push({ file: "lte-crs.json", waveform: pdschFeatures("Beside LTE", LTE_CRS_FEATURES, { preset: "fdd-qpsk", lteCrs: [LTE_CARRIER] }) });
  out.push({ file: "sib1-beside-ssb.json", waveform: BESIDE_SSB["120khz"] });
  out.push({ file: "redcap.json", waveform: grants("RedCap devices beside normal ones", 4, REDCAP_DOWNLINK, [], REDCAP_CELL) });
  // Not for ocudu: these are checked against the reference implementation.
  out.push({ file: "beyond-ocudu/pdsch.json", waveform: pdschFeatures("PDSCH beyond ocudu", BEYOND_OCUDU_FEATURES) });
  out.push({ file: "pdsch-low-papr.json", waveform: pdschFeatures("Low-PAPR DMRS in one CDM group", LOW_PAPR_ONE_GROUP) });
  out.push({ file: "beyond-ocudu/shared-coreset.json", waveform: pdschFeatures("PDCCHs that share DMRS", SHARED_CORESET) });
  out.push({ file: "beyond-ocudu/low-papr.json", waveform: pdschFeatures("Low-PAPR DMRS in several CDM groups", LOW_PAPR_GROUPS) });
  out.push({ file: "beyond-ocudu/csi-rs.json", waveform: pdschFeatures("CSI-RS beyond ocudu", MANY_PORT_FEATURES) });
  out.push({ file: "beyond-ocudu/mu-mimo.json", waveform: pdschFeatures("Twelve layers on the same blocks", MU_MIMO_BEYOND_OCUDU) });
  out.push({ file: "beyond-ocudu/lte-crs.json", waveform: pdschFeatures("Beside two LTE carriers", LTE_CRS_BEYOND_OCUDU, { preset: "fdd-qpsk", lteCrs: LTE_CARRIERS }) });
  out.push({ file: "beyond-ocudu/prs.json", waveform: prsAroundSsb() });
  // ocudu sends no uplink at all; it can receive some of it.
  out.push({ file: "uplink/pusch.json", waveform: uplinkFeatures("PUSCH", PUSCH_FEATURES) });
  out.push({ file: "uplink/pusch-beyond-ocudu.json", waveform: uplinkFeatures("PUSCH beyond ocudu", PUSCH_BEYOND_OCUDU) });
  out.push({ file: "uplink/repetitions.json", waveform: uplinkFeatures("Repetitions and transport blocks over several slots", REPETITIONS) });
  out.push({ file: "uplink/low-papr.json", waveform: uplinkFeatures("Low-PAPR DMRS", LOW_PAPR_UPLINK) });
  out.push({ file: "uplink/pusch-precoders.json", waveform: uplinkFeatures("PUSCH precoders", PUSCH_PRECODERS) });
  out.push({ file: "uplink/mu-mimo.json", waveform: uplinkFeatures("PUSCHs on the same blocks", PUSCH_MU_MIMO) });
  out.push({ file: "uplink/pucch.json", waveform: uplinkFeatures("PUCCH", PUCCH_FEATURES) });
  out.push({ file: "uplink/pucch-beyond-ocudu.json", waveform: uplinkFeatures("PUCCH beyond ocudu", PUCCH_BEYOND_OCUDU) });
  out.push({ file: "uplink/uci-priorities.json", waveform: uplinkFeatures("UCI of two priorities", UCI_PRIORITIES) });
  out.push({ file: "uplink/uci-priorities-beyond-ocudu.json", waveform: uplinkFeatures("UCI of two priorities beyond ocudu", UCI_PRIORITIES_BEYOND_OCUDU) });
  out.push({ file: "uplink/srs.json", waveform: uplinkFeatures("SRS", SRS_FEATURES) });
  out.push({ file: "uplink/srs-beyond-ocudu.json", waveform: uplinkFeatures("SRS beyond ocudu", SRS_BEYOND_OCUDU) });
  out.push({ file: "uplink/grants.json", waveform: grants("Grants of every format", 16, GRANTS) });
  out.push({ file: "uplink/redcap.json", waveform: grants("RedCap devices beside normal ones, uplink", 4, REDCAP_UPLINK, [], REDCAP_CELL) });
  out.push({ file: "group-dcis.json", waveform: grants("DCIs for groups of devices", 4, [], GROUP_DCIS) });
  out.push({ file: "mbs.json", waveform: grants("Multicast and broadcast services", 6, SERVICES) });
  for (const [name, waveform] of Object.entries(REDCAP_SSB_CELLS)) out.push({ file: `${name}.json`, waveform });
  for (const [name, waveform] of Object.entries({ ...PREAMBLES, ...REDCAP_PREAMBLES })) out.push({ file: `prach/${name}.json`, waveform });
  for (const [name, waveform] of Object.entries(SHARED_SPECTRUM)) out.push({ file: `shared-spectrum/${name}.json`, waveform });
  for (const [name, waveform] of Object.entries(SHARED_SPECTRUM_SSB)) out.push({ file: `beyond-ocudu/${name}.json`, waveform });
  for (const [name, waveform] of Object.entries(ABOVE_52_GHZ)) out.push({ file: `fr2-2/${name}.json`, waveform });
  out.push({ file: "beyond-ocudu/sib1-beside-ssb.json", waveform: BESIDE_SSB["480khz"] });
  for (const [name, waveform] of Object.entries(SSB_OF_ITS_OWN)) out.push({ file: `ssb/${name}.json`, waveform });
  for (const [id, carrier] of STANDARD_SIGNALS) {
    // Test models have no coding, which ocudu cannot leave out.
    const file = id.startsWith("nr-") ? `beyond-ocudu/${id}.json` : `${id}.json`;
    out.push({ file, waveform: buildPreset(presetById(id)!, carrier, counterUid()) });
  }
  return out;
}

function main(): void {
  for (const dir of ["beyond-ocudu", "uplink", "prach", "shared-spectrum", "fr2-2", "ssb", "tables"]) mkdirSync(resolve(OUT_DIR, dir), { recursive: true });
  const cells: { file: string; waveform: Waveform }[] = [];
  for (const { file, waveform: built } of fixtures()) {
    // Some take the slots of another one's away, and with them who was in its CORESETs.
    const used = new Set(built.slots.flatMap((slot) => slot.allocations.map((a) => a.coresetId)));
    const waveform = withRoomForSib1(withCoresets({ ...built, coresets: built.coresets.filter((c) => used.has(c.id)) }));
    cells.push({ file, waveform });
    const errors = validateWaveform(waveform).findings.filter((f) => f.severity === "error");
    if (errors.length > 0) {
      // A fixture the editor would refuse tests nothing a user could produce.
      throw new Error(`${file}: ${errors.map((f) => f.message).join("; ")}`);
    }
    const path = resolve(OUT_DIR, file);
    // No exportedAt: a timestamp would make every regeneration a diff.
    writeFileSync(path, serializeWaveformJson(waveform));
    console.log(`wrote ${file}`);
  }
  // Not a document: the editor's tables, for the comparison with ocudu's.
  const rows = Object.entries(PRACH_TABLES).map(([name, table]) => `"${name}": [\n${table.map((row) => JSON.stringify(row)).join(",\n")}\n]`);
  writeFileSync(resolve(OUT_DIR, "tables/prach-configurations.json"), `{\n${rows.join(",\n")}\n}\n`);
  writeFileSync(resolve(OUT_DIR, "tables/sib1.json"), `[\n${sib1Table(cells).map((row) => JSON.stringify(row)).join(",\n")}\n]\n`);
}

main();
