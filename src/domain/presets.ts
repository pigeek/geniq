// The standard signals a new waveform can start from: the FR1 test models of
// TS 38.141-1 §4.9.2 for base stations and the downlink reference channels of
// TS 38.101-1 Annex A.3 for devices.
//
// Each follows its tables for every carrier they have, and `presets.test.ts`
// holds it to them. What a standard leaves open, and what a waveform cannot
// have, is in `notes` and always shown.

import { carrierBandwidths, slotsPerFrame, suggestNrb, type DuplexMode, type Mu, type TddPattern } from "./nr";
import type { ParamMap } from "./channelParams";
import { buildRecipe, type Recipe, type RecipeAllocation } from "./recipe";
import { searchSpaceCandidates, searchSpaceY } from "./searchSpace";
import { SSB_NUM_RB } from "./ssb";
import type { Waveform } from "./types";
import { bitsToHex } from "./scheduling";
import { rbgs, rbgSize } from "./vrb";

/** What a standard signal can be built for. */
export interface PresetCarrier {
  duplexMode: DuplexMode;
  mu: Mu;
  bandwidthMHz: number;
}

export interface Preset {
  id: string;
  name: string;
  standard: string;
  description: string;
  /** What the standard leaves open and how it is settled here. */
  notes: string[];
  recipe(carrier: PresetCarrier): Recipe;
}

export const PRESET_NUMEROLOGIES: Mu[] = [0, 1, 2];

/** Neither standard fixes the band. These are the middle of n1 and of n78, or close to it. */
const CARRIER_MHZ: Record<DuplexMode, number> = { FDD: 2140, TDD: 3750 };

/** Table 4.9.2.2-1 of TS 38.141-1, and Table A.3.3.1-1 of TS 38.101-1 has the same slots. */
const TDD_PATTERNS: Partial<Record<Mu, TddPattern>> = {
  0: { periodicityMs: 5, nrofDownlinkSlots: 3, nrofDownlinkSymbols: 10, nrofUplinkSlots: 1, nrofUplinkSymbols: 2 },
  1: { periodicityMs: 5, nrofDownlinkSlots: 7, nrofDownlinkSymbols: 6, nrofUplinkSlots: 2, nrofUplinkSymbols: 4 },
  2: { periodicityMs: 5, nrofDownlinkSlots: 14, nrofDownlinkSymbols: 12, nrofUplinkSlots: 4, nrofUplinkSymbols: 8 },
};

const configOf = (carrier: PresetCarrier, pci: number): Recipe["config"] => ({
  ...carrier,
  pci,
  carrierFreqMHz: CARRIER_MHZ[carrier.duplexMode],
  tddPattern: TDD_PATTERNS[carrier.mu],
});

/** An MCS that stands for each modulation. */
const MODULATIONS = {
  QPSK: { mcsTable: "64QAM", mcs: 4 },
  "16QAM": { mcsTable: "64QAM", mcs: 13 },
  "64QAM": { mcsTable: "64QAM", mcs: 24 },
  "256QAM": { mcsTable: "256QAM", mcs: 23 },
  "1024QAM": { mcsTable: "1024QAM", mcs: 23 },
} satisfies Record<string, ParamMap>;
type Modulation = keyof typeof MODULATIONS;

// ---- Test models, TS 38.141-1 §4.9.2 ----

/** The PDCCH of every slot: one CCE on RB 0 to 2 (Table 4.9.2.2-2). */
const TEST_PDCCH: RecipeAllocation = {
  type: "PDCCH",
  startSymbol: 0,
  numSymbols: 2,
  startRb: 0,
  numRb: 6,
  params: { coresetRb: 6, coresetDuration: 2, cceRegMappingType: "nonInterleaved", aggregationLevel: 1, dciContent: "PN23", rateMatchCoreset: false },
};

/** What Tables 4.9.2.2-3 and -4 fix for each PDSCH. DM-RS is as strong as the data, so data is beside it. */
const testPdsch = (rnti: number, modulation: Modulation, startSymbol: number, symbols: number, place: Pick<RecipeAllocation, "startRb" | "numRb" | "part">, params: ParamMap = {}): RecipeAllocation => ({
  type: "PDSCH",
  startSymbol,
  numSymbols: symbols - startSymbol,
  ...place,
  params: { ...MODULATIONS[modulation], rnti, dmrsAddPos: 1, dmrsCdmGroups: 1, dmrsPorts: "1", dataContent: "PN23", ...params },
});

/** The PDSCH after the PDCCH on its blocks, for n_RNTI = 2. */
const afterPdcch = (modulation: Modulation, symbols: number, params?: ParamMap) => testPdsch(2, modulation, 2, symbols, { startRb: 0, numRb: 3 }, params);

const PAYLOAD_NOTE = "PDCCH and PDSCH carry PN23 bits without any coding, as the standard has it, so no device can decode them.";
const PN23_NOTE = "The bits are inverted, as in ITU-T O.150 §5.6, and each PDSCH user has a sequence of its own. In TDD only downlink symbols count.";

function testModel(model: {
  id: string;
  name: string;
  clause: string;
  description: string;
  parts?: (nRB: number) => Recipe["parts"];
  /** The PDSCHs of a slot that has downlink symbols. */
  pdschs(nRB: number, symbols: number, slotInFrame: number): RecipeAllocation[];
}): Preset {
  return {
    id: model.id,
    name: model.name,
    standard: "TS 38.141-1 §4.9.2, test models for FR1",
    description: `${model.description} (TS 38.141-1 §${model.clause}).`,
    notes: [PAYLOAD_NOTE, PN23_NOTE],
    recipe(carrier) {
      const config = configOf(carrier, 1);
      const nRB = suggestNrb(carrier.bandwidthMHz, carrier.mu, config.carrierFreqMHz);
      const perFrame = slotsPerFrame(carrier.mu);
      return {
        name: `${model.name} · ${carrierName(carrier)}`,
        config,
        parts: model.parts?.(nRB),
        // §4.9.2.2: one frame in FDD and two in TDD.
        numSlots: perFrame * (carrier.duplexMode === "TDD" ? 2 : 1),
        slot: (index, symbols) => (symbols > 0 ? [TEST_PDCCH, ...model.pdschs(nRB, symbols, index % perFrame)] : []),
      };
    },
  };
}

/** TM1.1 and TM3.1: one modulation on everything but the PDCCH. */
const uniform = (modulation: Modulation, params?: ParamMap) => (nRB: number, symbols: number) => [
  testPdsch(0, modulation, 0, symbols, { startRb: 3, numRb: nRB - 3 }, params),
  afterPdcch(modulation, symbols, params),
];

/** TM2: a single PRB that is at the bottom, in the middle and at the top of the carrier in turn. */
const singlePrb = (modulation: Modulation) => (nRB: number, symbols: number, slot: number) => [
  testPdsch(2, modulation, 2, symbols, { startRb: [0, Math.floor(nRB / 2), nRB - 1][slot % 3], numRb: 1 }),
];

/** Which resource block groups of a bandwidth part from RB 3 on TM1.2, TM3.2 and TM3.3 single out. */
export function chosenGroups(nRB: number, share: number): number[] {
  const size = nRB - 3;
  const P = rbgSize(size, 1);
  const A = size + (3 % P);
  const steps = Math.floor((A - P) / P);
  // `share` is in percent: 0.6 · 10 is not 6 in floating point.
  const count = Math.min(Math.floor((share * size) / (100 * P)), (steps - (steps % 2)) / 2 + 1);
  return [...Array.from({ length: Math.max(0, count - 1) }, (_, i) => 2 * i + 1), Math.floor(A / P) - 1];
}

/** TM1.2, TM3.2 and TM3.3: some groups at a power of their own, and the rest makes up for it. */
function twoLevels(share: number, chosen: { rnti: number; modulation: Modulation; db: number }) {
  return {
    parts: (nRB: number) => [{ startRb: 3, numRb: nRB - 3 }],
    pdschs(nRB: number, symbols: number) {
      const size = nRB - 3;
      const mine = chosenGroups(nRB, share);
      const blocks = mine.length * rbgSize(size, 1);
      const restDb = 10 * Math.log10((size - 10 ** (chosen.db / 10) * blocks) / (size - blocks));
      const groups = rbgs(3, size, 1).map((_, i) => mine.includes(i));
      const type0 = (rnti: number, modulation: Modulation, db: number, wanted: boolean) =>
        testPdsch(rnti, modulation, 0, symbols, { startRb: 0, numRb: size, part: 0 }, {
          resourceAllocation: 0, rbgConfig: 1, rbgBitmap: bitsToHex(groups.map((g) => Number(g === wanted))), powerControlOffsetSsDb: db,
        });
      return [type0(chosen.rnti, chosen.modulation, chosen.db, true), type0(1 - chosen.rnti, "QPSK", restDb, false), afterPdcch("QPSK", symbols)];
    },
  };
}

const TEST_MODELS: Preset[] = [
  testModel({
    id: "nr-fr1-tm1-1", name: "NR-FR1-TM1.1", clause: "4.9.2.2.1",
    description: "The whole carrier in QPSK at one level, for output power, occupied bandwidth, ACLR and emissions",
    pdschs: uniform("QPSK"),
  }),
  testModel({
    id: "nr-fr1-tm1-1-two-layers", name: "NR-FR1-TM1.1, two layers", clause: "4.9.2.2.1",
    description: "TM1.1 on ports 1000 and 1001 without precoding, for the time alignment error of MIMO",
    pdschs: uniform("QPSK", { numLayers: 2, dmrsPorts: "3" }),
  }),
  testModel({
    id: "nr-fr1-tm1-2", name: "NR-FR1-TM1.2", clause: "4.9.2.2.2",
    description: "QPSK with up to 40 % of the carrier raised by 3 dB and the rest lowered, for ACLR and emissions",
    ...twoLevels(40, { rnti: 0, modulation: "QPSK", db: 3 }),
  }),
  testModel({
    id: "nr-fr1-tm2", name: "NR-FR1-TM2", clause: "4.9.2.2.3",
    description: "A single 64QAM block that moves from slot to slot, for EVM, frequency error and dynamic range at the lowest power",
    pdschs: singlePrb("64QAM"),
  }),
  testModel({
    id: "nr-fr1-tm2a", name: "NR-FR1-TM2a", clause: "4.9.2.2.4",
    description: "TM2 with 256QAM",
    pdschs: singlePrb("256QAM"),
  }),
  testModel({
    id: "nr-fr1-tm2b", name: "NR-FR1-TM2b", clause: "4.9.2.2.4A",
    description: "TM2 with 1024QAM",
    pdschs: singlePrb("1024QAM"),
  }),
  testModel({
    id: "nr-fr1-tm3-1", name: "NR-FR1-TM3.1", clause: "4.9.2.2.5",
    description: "The whole carrier in 64QAM at one level, for EVM and frequency error at the highest power",
    pdschs: uniform("64QAM"),
  }),
  testModel({
    id: "nr-fr1-tm3-1a", name: "NR-FR1-TM3.1a", clause: "4.9.2.2.6",
    description: "TM3.1 with 256QAM",
    pdschs: uniform("256QAM"),
  }),
  testModel({
    id: "nr-fr1-tm3-1b", name: "NR-FR1-TM3.1b", clause: "4.9.2.2.6A",
    description: "TM3.1 with 1024QAM",
    pdschs: uniform("1024QAM"),
  }),
  testModel({
    id: "nr-fr1-tm3-2", name: "NR-FR1-TM3.2", clause: "4.9.2.2.7",
    description: "Up to 60 % of the carrier in 16QAM, 3 dB down, and QPSK that makes up for it, for the EVM of 16QAM",
    ...twoLevels(60, { rnti: 1, modulation: "16QAM", db: -3 }),
  }),
  testModel({
    id: "nr-fr1-tm3-3", name: "NR-FR1-TM3.3", clause: "4.9.2.2.8",
    description: "Up to 50 % of the carrier 6 dB down and QPSK that makes up for it, for the EVM of QPSK",
    ...twoLevels(50, { rnti: 1, modulation: "QPSK", db: -6 }),
  }),
];

// ---- Downlink reference channels, TS 38.101-1 Annex A.3 ----

/** The slots of a frame that carry the PDSCH: not the first ones, and in TDD only whole downlink slots. */
export function referenceSlot({ duplexMode, mu }: Pick<PresetCarrier, "duplexMode" | "mu">, slotInFrame: number): boolean {
  if (slotInFrame < mu + 2) return false;
  return duplexMode === "FDD" || slotInFrame % (5 * 2 ** mu) < TDD_PATTERNS[mu]!.nrofDownlinkSlots;
}

function referenceChannel(channel: { id: string; name: string; modulation: Modulation; tables: string; description: string }): Preset {
  return {
    id: channel.id,
    name: channel.name,
    standard: "TS 38.101-1 Annex A.3, reference channels of the downlink",
    description: `${channel.description} (TS 38.101-1 Tables ${channel.tables}).`,
    notes: [
      "The annex does not say which DCI schedules the PDSCH. It is format 1_1 here, at aggregation level 4 where the CORESET has room for that. Nor does it say where in the carrier the SSB is.",
      "Nothing fills the rest of the carrier. The tests that want it full add the noise of Annex A.5.",
      "The tables leave out some bandwidths, such as 35 and 45 MHz. There the same MCS and rules give the transport block size.",
      "Every transport block is a new one: a waveform has no HARQ feedback to act on.",
    ],
    recipe(carrier) {
      const config = configOf(carrier, 0);
      const { duplexMode, mu } = carrier;
      const nRB = suggestNrb(carrier.bandwidthMHz, mu, config.carrierFreqMHz);
      const perFrame = slotsPerFrame(mu);
      const coresetRb = 6 * Math.floor(nRB / 6);
      const cces = coresetRb / 3;
      const level = cces >= 4 ? 4 : 2;
      const processes = duplexMode === "FDD" ? 4 : mu === 2 ? 16 : 8;
      const rnti = 1;
      const before = (slot: number) => Array.from({ length: slot }, (_, i) => i).filter((i) => referenceSlot(carrier, i % perFrame)).length;
      const trs: RecipeAllocation = { type: "CSI-RS", startSymbol: 6, numSymbols: 1, startRb: 0, numRb: nRB, params: { csiType: "TRS" } };
      return {
        name: `${channel.name} · ${carrierName(carrier)}`,
        config,
        // An SSB in slot 0 of each frame. One of 30 kHz does not fit into the narrowest carriers.
        ssb: {
          enabled: true,
          periodicityMs: 10,
          positionsInBurst: Array.from({ length: 8 }, (_, i) => i === 0),
          startRb: 0,
          ...(mu === 0 || nRB * 2 ** mu < 2 * SSB_NUM_RB ? { ssbCase: "A" as const } : {}),
        },
        // Two frames, which is how often the TRS comes.
        numSlots: 2 * perFrame,
        slot(index): RecipeAllocation[] {
          const slot = index % perFrame;
          if (index === mu || index === mu + 1) return [trs];
          if (!referenceSlot(carrier, slot)) return [];
          const [cceStart] = searchSpaceCandidates(cces, level, 1, searchSpaceY(rnti, slot, 1, "ue-Specific"));
          return [
            {
              type: "PDCCH", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: coresetRb,
              params: {
                coresetRb, coresetDuration: 2, cceRegMappingType: "nonInterleaved", aggregationLevel: level, cceStart,
                nrofCandidatesAL2: level === 2 ? 1 : 0, nrofCandidatesAL4: level === 4 ? 1 : 0,
              },
            },
            {
              type: "PDSCH", startSymbol: 2, numSymbols: 12, startRb: 0, numRb: nRB, scheduledByIndex: 0,
              params: { ...MODULATIONS[channel.modulation], rnti, dmrsAddPos: 2, dmrsCdmGroups: 2, harqProcess: before(index) % processes },
            },
          ];
        },
      };
    },
  };
}

const REFERENCE_CHANNELS: Preset[] = [
  referenceChannel({
    id: "dl-rmc-qpsk", name: "Downlink RMC, QPSK 1/3", modulation: "QPSK", tables: "A.3.2.2 and A.3.3.2",
    description: "The whole carrier at the lowest rate, for sensitivity, selectivity and blocking",
  }),
  referenceChannel({
    id: "dl-rmc-64qam", name: "Downlink RMC, 64QAM 3/4", modulation: "64QAM", tables: "A.3.2.3 and A.3.3.3",
    description: "The whole carrier in 64QAM, for the maximum input level",
  }),
  referenceChannel({
    id: "dl-rmc-256qam", name: "Downlink RMC, 256QAM 4/5", modulation: "256QAM", tables: "A.3.2.4 and A.3.3.4",
    description: "The whole carrier in 256QAM, for the maximum input level",
  }),
  referenceChannel({
    id: "dl-rmc-1024qam", name: "Downlink RMC, 1024QAM 0.78", modulation: "1024QAM", tables: "A.3.2.5 and A.3.3.5",
    description: "The whole carrier in 1024QAM, for the maximum input level",
  }),
];

export const PRESETS: Preset[] = [...TEST_MODELS, ...REFERENCE_CHANNELS];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}

export function carrierName({ duplexMode, mu, bandwidthMHz }: PresetCarrier): string {
  return `${bandwidthMHz} MHz · ${15 * 2 ** mu} kHz · ${duplexMode}`;
}

/** The bandwidths in MHz that a standard signal can have. */
export const presetBandwidths = ({ duplexMode, mu }: Omit<PresetCarrier, "bandwidthMHz">): number[] => carrierBandwidths(CARRIER_MHZ[duplexMode], mu);

export function buildPreset(preset: Preset, carrier: PresetCarrier, uid: (prefix: string) => string): Waveform {
  return buildRecipe(preset.recipe(carrier), uid);
}
