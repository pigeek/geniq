// LTE's reference signals and what they do to an NR slot. Expected values are
// worked by hand from TS 36.211 §6.10.1.2, TS 36.331 and TS 38.211 §7.4.1.1.2.

import { describe, expect, it } from "vitest";
import { defaultParams, type ParamMap } from "./channelParams";
import { withCoresets } from "./coresets";
import { fapiProjection, type FapiPdschPdu } from "./fapi";
import { makeAlloc, makeBwps, makeConfig, makeSlot } from "./fixtures";
import { isMbsfnSubframe, lteCrsProblems, lteCrsRegions, type LteCrsPattern } from "./lteCrs";
import { defaultPrachConfig } from "./prach";
import { pdschCapacity } from "./scheduling";
import { deserializeWaveform, serializeWaveform } from "./serialize";
import { defaultSiConfig } from "./si";
import type { Slot, Waveform } from "./types";
import { validateWaveform } from "./validate";

/** 25 RB in the middle of a 52 RB carrier, in step with its resource blocks below the centre: 312 - 150 = 162 = 13·12 + 6. */
const lte: LteCrsPattern = { carrierFreqDL: 312, carrierBandwidthDL: 25, nrofCrsPorts: 2, vShift: 0, mbsfn: [] };
const config = makeConfig({ mu: 0, nRB: 52, duplexMode: "FDD", lteCrs: [lte] });
const bwps = makeBwps(config);

const pdcch = (params: ParamMap = {}, patch = {}) =>
  makeAlloc("PDCCH", { numSymbols: 1, startSymbol: 2, numRb: 24, bwpId: "bwp-dl", params: { ...defaultParams("PDCCH"), monitoringSymbolsInSlot: "2000", ...params }, ...patch });
const pdsch = (params: ParamMap = {}, patch = {}) =>
  makeAlloc("PDSCH", {
    startSymbol: 3, numSymbols: 11, numRb: 52, bwpId: "bwp-dl", scheduledBy: "alloc-PDCCH",
    params: { ...defaultParams("PDSCH"), dmrsTypeAPosition: 3, dmrsAddPos: 0, ...params },
    ...patch,
  });
function waveform(slots: Slot[], lteCrs: LteCrsPattern[] = [lte]): Waveform {
  return {
    config: { ...config, lteCrs }, bwps, slots,
    ssb: { enabled: false, periodicityMs: 20, ssbCase: "A", startRb: 15, betaPssDb: 0, kSsb: 0 },
    si: defaultSiConfig(config), prach: defaultPrachConfig(), coresets: [],
  };
}
const pdu = (wf: Waveform) => fapiProjection(wf).slots[0].dlTti.pdus.find((p) => p.pduType === "PDSCH") as FapiPdschPdu;
const dmrs = (wf: Waveform) => [...pdu(wf).dlDmrsSymbPos].flatMap((bit, i) => (bit === "1" ? [i] : []));
const messages = (wf: Waveform, severity: string) => validateWaveform(wf).findings.filter((f) => f.severity === severity).map((f) => f.message).join("\n");

describe("where LTE has its reference signals (TS 36.211 §6.10.1.2)", () => {
  it("steps over the unused centre subcarrier", () => {
    // Subcarriers 162–311 and 313–462, every third of them with two ports.
    expect(lteCrsRegions(config, lte, 0)).toEqual([
      { startRb: 13, numRb: 1, rbStep: 1, subcarriers: [6, 9], symbols: [0, 4, 7, 11] },
      { startRb: 14, numRb: 12, rbStep: 1, subcarriers: [0, 3, 6, 9], symbols: [0, 4, 7, 11] },
      { startRb: 26, numRb: 12, rbStep: 1, subcarriers: [1, 4, 7, 10], symbols: [0, 4, 7, 11] },
      { startRb: 38, numRb: 1, rbStep: 1, subcarriers: [1, 4], symbols: [0, 4, 7, 11] },
    ]);
  });

  it("counts from Point A and stops at the carrier's edge", () => {
    const shifted = { ...config, offsetToCarrier: 20 };
    expect(lteCrsRegions(shifted, lte, 0).map((r) => [r.startRb, r.numRb])).toEqual([[0, 6], [6, 12], [18, 1]]);
    expect(lteCrsRegions(config, { ...lte, carrierFreqDL: 5000 }, 0)).toEqual([]);
  });

  it("has one port on other subcarriers each time, and four on two more symbols", () => {
    const one = lteCrsRegions(config, { ...lte, nrofCrsPorts: 1, vShift: 4 }, 0).filter((r) => r.startRb === 14);
    expect(one).toMatchObject([
      { subcarriers: [4, 10], symbols: [0, 7] },
      { subcarriers: [1, 7], symbols: [4, 11] },
    ]);
    const four = lteCrsRegions(config, { ...lte, nrofCrsPorts: 4 }, 0).filter((r) => r.startRb === 14);
    expect(four).toMatchObject([{ subcarriers: [0, 3, 6, 9], symbols: [0, 1, 4, 7, 8, 11] }]);
  });

  it("sends them only at the start of an MBSFN subframe", () => {
    const mbsfn = [{ period: 1, offset: 0, allocation1: "100000" }];
    const symbols = (nrofCrsPorts: number, slot: number) => lteCrsRegions(config, { ...lte, nrofCrsPorts, mbsfn }, slot)[0].symbols;
    expect([symbols(2, 1), symbols(4, 1), symbols(2, 2), symbols(2, 11)]).toEqual([[0], [0, 1], [0, 4, 7, 11], [0]]);
  });

  it("reads the MBSFN bits as TS 36.331 does", () => {
    const four = [{ period: 8, offset: 2, allocation1: "000001" + "000000" + "010000" + "000000", allocation2: "00" + "01" + "0000" }];
    const found = Array.from({ length: 100 }, (_, i) => i).filter((i) => isMbsfnSubframe("FDD", four, Math.floor(i / 10), i % 10));
    expect(found).toEqual([28, 39, 42]);
    const tdd = [{ period: 2, offset: 1, allocation1: "100011" }];
    expect(Array.from({ length: 20 }, (_, i) => i).filter((i) => isMbsfnSubframe("TDD", tdd, Math.floor(i / 10), i % 10))).toEqual([13, 19]);
  });
});

describe("a PDSCH next to LTE", () => {
  it("is mapped around LTE only if its UE has been told", () => {
    const patterns = (params: ParamMap) => pdu(waveform([makeSlot(0, "D", [pdcch(), pdsch(params)])])).rateMatchPatterns.length;
    expect(patterns({})).toBe(4);
    expect(patterns({ avoidLteCrs: false })).toBe(0);
    expect(patterns({ rntiType: "TC-RNTI" })).toBe(0);
  });

  it("loses those elements from its capacity, once each", () => {
    const capacity = (allocations: Slot["allocations"], lteCrs: LteCrsPattern[]) => {
      const slot = makeSlot(0, "D", [pdcch(), pdsch(), ...allocations]);
      return pdschCapacity({ ...config, lteCrs }, slot, undefined, slot.allocations[1], bwps);
    };
    // Symbols 4, 7 and 11 of the PDSCH, 25 RB with four elements each.
    expect(capacity([], [lte]).otherRe).toBe(3 * 100);
    // A CSI-RS on symbol 4 that covers half of LTE's elements there.
    const csiRs = makeAlloc("CSI-RS", {
      startSymbol: 4, numSymbols: 1, numRb: 52, bwpId: "bwp-dl",
      params: { ...defaultParams("CSI-RS"), rowNumber: 3, freqDomainAllocation: "1", density: 1 },
    });
    const alone = capacity([csiRs], []).otherRe;
    const both = capacity([csiRs], [lte]).otherRe;
    expect(alone).toBe(2 * 52);
    // Subcarriers 0 and 1 of each block. LTE has 0 in RB 14–25, and 1 in RB 26–38.
    expect(both).toBe(alone + 300 - 25);
  });

  it("moves a late DM-RS from symbol 11 to 12, if the UE can (TS 38.211 §7.4.1.1.2)", () => {
    const at = (params: ParamMap, lteCrs = [lte]) => dmrs(waveform([makeSlot(0, "D", [pdcch(), pdsch({ dmrsAddPos: 1, ...params })])], lteCrs));
    expect(at({ additionalDmrsDlAlt: true })).toEqual([3, 12]);
    expect(at({ additionalDmrsDlAlt: true }, [])).toEqual([3, 11]);
    expect(at({ additionalDmrsDlAlt: true, avoidLteCrs: false })).toEqual([3, 11]);
    expect(at({ additionalDmrsDlAlt: true, dmrsTypeAPosition: 2 })).toEqual([11]);
    expect(at({})).toEqual([3, 11]);
  });

  it("moves the DM-RS of a 10-symbol type B PDSCH by one", () => {
    const at = (startSymbol: number, numSymbols: number, params: ParamMap = {}) =>
      dmrs(waveform([makeSlot(0, "D", [pdcch(), pdsch({ mappingType: "B", dmrsAddPos: 1, ...params }, { startSymbol, numSymbols })])]));
    expect(at(4, 10)).toEqual([5, 12]);
    expect(at(4, 9)).toEqual([4, 11]);
    expect(at(3, 10)).toEqual([3, 10]);
    expect(at(4, 10, { dmrsMaxLength: 2, dmrsPorts: "10" })).toEqual([4, 5, 11, 12]);
    // The rule is about the slots in general, so it holds in an MBSFN subframe as well.
    const mbsfn = [{ period: 1, offset: 0, allocation1: "100000" }];
    const slots = [makeSlot(0, "D"), makeSlot(1, "D", [pdcch(), pdsch({ mappingType: "B", dmrsAddPos: 1 }, { startSymbol: 4, numSymbols: 10 })])];
    const inMbsfn = fapiProjection(waveform(slots, [{ ...lte, mbsfn }])).slots[1].dlTti.pdus.find((p) => p.pduType === "PDSCH") as FapiPdschPdu;
    expect(inMbsfn.dlDmrsSymbPos).toBe("00000100000010");
  });
});

describe("what is said about it", () => {
  const slot = (...allocations: Slot["allocations"]) => waveform([makeSlot(0, "D", allocations)]);

  it("accepts a PDCCH and a PDSCH that keep clear", () => {
    expect(validateWaveform(slot(pdcch(), pdsch())).findings.map((f) => f.message)).toEqual([]);
  });

  it("refuses DM-RS on LTE's elements, but not next to them", () => {
    expect(messages(slot(pdcch(), pdsch({ dmrsAddPos: 1 })), "error")).toMatch(/DMRS where LTE has its reference signals, on symbol 11/);
    // Type 2, CDM group 0: subcarriers 0, 1, 6 and 7. LTE has 2, 5, 8 and 11 below its centre with v-Shift 2.
    const beside = slot(pdcch(), pdsch({ mappingType: "B", dmrsType: 2, dmrsCdmGroups: 1 }, { startSymbol: 4, numSymbols: 7, startRb: 14, numRb: 12 }));
    expect(messages({ ...beside, config: { ...config, lteCrs: [{ ...lte, vShift: 2 }] } }, "error")).toBe("");
    expect(messages(beside, "error")).toMatch(/on symbol 4/);
  });

  it("warns of a PDCCH on LTE's symbols, and refuses one with DMRS all over", () => {
    const early = { startSymbol: 0, startRb: 14 };
    expect(messages(slot(pdcch({}, early), pdsch()), "warning")).toMatch(/need not look for it \(TS 38.213 §10.1\).*0, 4, 7, 11/);
    expect(messages(slot(pdcch({ precoderGranularity: "allContiguousRBs" }, early), pdsch()), "error")).toMatch(/allContiguousRBs/);
  });

  it("warns that a common PDSCH is not mapped around LTE", () => {
    const wf = slot(pdcch({ dciFormat: "1_0", searchSpaceType: "common-Type1" }), pdsch({ rntiType: "TC-RNTI", dmrsCdmGroups: 2, dmrsAddPos: 2, mcs: 4 }));
    // Symbols 4, 7 and 11.
    expect(messages(wf, "warning")).toMatch(/disturb 300 elements of PDSCH/);
  });

  it("knows what an LTE carrier can be", () => {
    const fields = (p: Partial<LteCrsPattern>) => lteCrsProblems(config, { ...lte, ...p }).map((x) => x.field);
    expect(fields({})).toEqual([]);
    expect(fields({ carrierFreqDL: 16384 })).toEqual(["carrierFreqDL"]);
    expect(fields({ carrierBandwidthDL: 20 })).toEqual(["carrierBandwidthDL"]);
    expect(fields({ nrofCrsPorts: 3, vShift: 6 })).toEqual(["nrofCRS-Ports", "v-Shift"]);
    const mbsfn = (m: object) => fields({ mbsfn: [{ period: 4, offset: 0, allocation1: "000000", ...m }] }).length;
    expect([mbsfn({}), mbsfn({ allocation1: "00" }), mbsfn({ offset: 4 }), mbsfn({ allocation2: "11110000" })]).toEqual([0, 1, 1, 1]);
    expect(mbsfn({ period: 2, allocation1: "0".repeat(24) })).toBe(1);
  });

  it("wants 15 kHz, three carriers at most, and none on top of another", () => {
    const at = (lteCrs: LteCrsPattern[], mu: 0 | 1 = 0) => messages({ ...waveform([], lteCrs), config: { ...config, mu, lteCrs } }, "error");
    expect(at([lte], 1)).toMatch(/Only a PDSCH at 15 kHz/);
    expect(at([lte, { ...lte, carrierFreqDL: 612 }])).toMatch(/1 and 2 overlap/);
    expect(at([lte, { ...lte, carrierFreqDL: 613 }])).toBe("");
    expect(at([0, 1, 2, 3].map((i) => ({ ...lte, carrierBandwidthDL: 6, carrierFreqDL: 60 + 100 * i })))).toMatch(/3 LTE carriers at most/);
  });
});

describe("documents", () => {
  it("keeps the LTE carriers, and drops the switch that did nothing", () => {
    const wf = withCoresets(waveform([makeSlot(0, "D", [pdcch({ coresetDuration: 1 }), pdsch({ avoidLteCrs: false })])]));
    const document = serializeWaveform(wf);
    expect(deserializeWaveform(document).waveform).toEqual(wf);
    const old = JSON.parse(JSON.stringify(document).replace('"avoidLteCrs":false', '"rateMatchAroundLteCrs":false'));
    expect(pdu(deserializeWaveform(old).waveform!).rateMatchPatterns).toHaveLength(4);
  });
});
