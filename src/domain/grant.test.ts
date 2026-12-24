// The grant a PDCCH makes and what the projection hands the generator for it.
// Expected values come from the clauses named, worked by hand.

import { describe, expect, it } from "vitest";
import { defaultParams, type ParamMap } from "./channelParams";
import { resolveAllocation } from "./constraints";
import { resolveCoresets } from "./coresets";
import { makeAlloc, makeBwps, makeConfig, makeSlot } from "./fixtures";
import { fapiProjection, type FapiDlPdu } from "./fapi";
import { defaultPrachConfig } from "./prach";
import { dciForGrant } from "./dci";
import { allocatedPrbs, coresetRbs, pdschMapping, tbsLbrm } from "./scheduling";
import { defaultSiConfig, grantContext } from "./si";
import type { SsbConfig } from "./ssb";
import type { Slot, Waveform } from "./types";
import { validateWaveform } from "./validate";

const config = makeConfig({ nRB: 51, pci: 500 });
const bwps = makeBwps(config);

const pdcch = (params: ParamMap = {}) =>
  makeAlloc("PDCCH", { numSymbols: 2, numRb: 24, bwpId: "bwp-dl", params: { ...defaultParams("PDCCH"), ...params } });
const pdsch = (params: ParamMap = {}, patch = {}) =>
  makeAlloc("PDSCH", {
    startSymbol: 2,
    numSymbols: 12,
    numRb: 20,
    bwpId: "bwp-dl",
    scheduledBy: "alloc-PDCCH",
    params: { ...defaultParams("PDSCH"), ...params },
    ...patch,
  });
/** Everything DCI format 1_0 makes a UE assume (TS 38.214 §5.1.6.2). */
const fallback: ParamMap = { dmrsCdmGroups: 2, dmrsAddPos: 2, mcs: 4 };
const common = { dciFormat: "1_0", searchSpaceType: "common-Type3" };

function waveform(slots: Slot[], patch: Partial<Waveform> = {}): Waveform {
  const ssb: SsbConfig = { enabled: false, periodicityMs: 20, ssbCase: "C", startRb: 15, betaPssDb: 0, kSsb: 0 };
  return { config, bwps, coresets: [], slots, ssb, si: defaultSiConfig(config), prach: defaultPrachConfig(), ...patch };
}
const pdus = <T extends FapiDlPdu["pduType"]>(wf: Waveform, type: T, slot = 0) =>
  fapiProjection(wf).slots[slot].dlTti.pdus.filter((p): p is Extract<FapiDlPdu, { pduType: T }> => p.pduType === type);

/** SIB1 enabled with CORESET#0 starting at the given RB. */
function withSib1(ssbStartRb: number): Waveform {
  const si = defaultSiConfig(config);
  si.sib1.enabled = true;
  si.sib1.searchSpace0 = { O: 0, M: 1, firstSymbol: 0, nSlots: 1 };
  si.sib1.coreset0 = { ...si.sib1.coreset0, rbOffset: 0, nRb: 24 };
  const wf = waveform([0, 1, 2].map((i) => makeSlot(i)));
  return { ...wf, si, ssb: { ...wf.ssb, enabled: true, startRb: ssbStartRb } };
}
function sib1Slot(wf: Waveform) {
  const index = wf.slots.findIndex((_, i) => pdus(wf, "PDSCH", i).length > 0);
  return { pdsch: pdus(wf, "PDSCH", index)[0], pdcch: pdus(wf, "PDCCH", index)[0] };
}

describe("DCI format 1_0 layouts (TS 38.212 §7.3.1.2.1)", () => {
  const widths = (params: ParamMap) => {
    const dci = dciForGrant(config, pdcch(common), pdsch({ ...fallback, ...params }), bwps, { coreset0Size: 24 });
    // 24 RB: ceil(log2(24*25/2)) = 9 bits of frequency assignment.
    return { total: dci.sizeBits, names: dci.fields.filter((f) => f.bits).map((f) => [f.field, f.bits]) };
  };

  it("is the same length whatever the RNTI, so one blind decode serves all", () => {
    const kinds: ParamMap[] = [{}, { rnti: 0xffff }, { rnti: 0xfffe }, { rntiType: "RA-RNTI" }];
    const sizes = kinds.map((p) => widths(p).total);
    expect(new Set(sizes)).toEqual(new Set([37])); // 28 fixed bits + 9
  });

  it("carries the system information indicator and 15 reserved bits for SI-RNTI", () => {
    expect(widths({ rnti: 0xffff }).names).toEqual([
      ["Freq-domain resource assignment", 9],
      ["Time-domain resource assignment", 4],
      ["VRB-to-PRB mapping", 1],
      ["Modulation and coding scheme", 5],
      ["Redundancy version", 2],
      ["System information indicator", 1],
      ["Reserved bits", 15],
    ]);
  });
});

describe("grants from a common search space (TS 38.214 §5.1.2.2.2)", () => {
  it("count from the CORESET's first RB over CORESET#0's size", () => {
    const control = pdcch({ ...common, freqDomainResources: "300000000000" }); // groups 2 and 3: RB 12-23
    const data = pdsch({ ...fallback }, { startRb: 14, numRb: 6 });
    const mapping = pdschMapping(data, control, bwps, { coreset0Size: 24 });
    expect(mapping).toMatchObject({ transType: "nonInterleavedCommon", coresetStart: 12, initialSize: 24 });
    const riv = dciForGrant(config, control, data, bwps, { coreset0Size: 24 }).fields.find((f) => f.field.startsWith("Freq"))!;
    expect(riv.raw).toBe(24 * 5 + 2); // N(L-1) + start, start = 14 - 12
  });

  it("are refused when interleaving takes them out of the bandwidth part", () => {
    // CORESET from RB 6, 51 RBs from there: 26 bundles, 13 columns. VRB 43 is in
    // bundle 21, an odd one, which goes to bundle 13 + 10 = 23: RB 6 + 47 = 53.
    const control = pdcch({ ...common, freqDomainResources: "780000000000" });
    const grant = (vrbToPrbMapping: string) => {
      const data = pdsch({ ...fallback, vrbToPrbMapping }, { startRb: 49, numRb: 1 });
      const found = validateWaveform(waveform([makeSlot(0, "D", [control, data])])).findings;
      return { prbs: allocatedPrbs(data, control, bwps), messages: found.map((f) => f.message).join() };
    };
    expect(grant("interleaved").prbs).toEqual([53]);
    expect(grant("interleaved").messages).toContain("outside its bandwidth part, the first at RB 53");
    expect(grant("nonInterleaved").prbs).toEqual([49]);
    expect(grant("nonInterleaved").messages).not.toContain("outside its bandwidth part");
  });

  it("are refused when they reach past that size", () => {
    const slot = makeSlot(0, "D", [pdcch(common), pdsch(fallback, { startRb: 0, numRb: 51 })]);
    const wf = { ...withSib1(15), slots: [slot] };
    expect(validateWaveform(wf).findings.map((f) => f.message).join()).toContain("reaches 24 RBs");
  });
});

describe("VRB-to-PRB mapping in use", () => {
  it("anchors bundles to the common grid, including offsetToCarrier", () => {
    const data = pdsch({ vrbToPrbMapping: "interleaved" }, { startRb: 0, numRb: 4 });
    // 51 RBs from CRB 0: 26 bundles, so bundle 1 lands on 13 (RB 26).
    expect(allocatedPrbs(data, pdcch(), bwps)).toEqual([0, 1, 26, 27]);
    // From CRB 1 the first bundle is one RB: bundles 0, 1 (13) and half of 2 (1).
    expect(allocatedPrbs(data, pdcch(), bwps, { offsetToCarrier: 1 })).toEqual([0, 1, 25, 26]);
  });
});

describe("SIB1 as a phone expects it", () => {
  it("comes from CORESET#0 with its own mapping and DMRS reference", () => {
    for (const start of [14, 15]) {
      const { pdsch: data, pdcch: control } = sib1Slot(withSib1(start));
      expect(control).toMatchObject({
        CoreSetType: "coreset0",
        BWPStart: start,
        BWPSize: 24,
        FreqDomainResource: "1111".padEnd(45, "0"),
        RegBundleSize: 6,
        InterleaverSize: 2,
        ShiftIndex: 500,
      });
      expect(data).toMatchObject({
        pdschTransType: "interleavedCoreset0",
        refPoint: 1,
        numDmrsCdmGrpsNoData: 2,
        dmrsPorts: 1,
        initialDlBwpSize: 24,
        VRBtoPRBBundleSize: 2,
        rateMatchPatterns: [],
      });
    }
  });

  it("uses a time allocation the default table holds", () => {
    const { pdsch: data } = sib1Slot(withSib1(15));
    // Row 1 of Table 5.1.2.1.1-2 for pos2, with pos2 additional DMRS: symbols 2, 7 and 11.
    expect([data.StartSymbolIndex, data.NrOfSymbols]).toEqual([2, 12]);
    expect(data.dlDmrsSymbPos).toBe("00100001000100");
  });
});

describe("what a PDSCH is mapped around (TS 38.214 §5.1.4)", () => {
  it("covers a CORESET it overlaps, and nothing it does not", () => {
    const slot = makeSlot(0, "D", [pdcch(), pdsch({}, { startSymbol: 0, numSymbols: 14, numRb: 51 })]);
    expect(pdus(waveform([slot]), "PDSCH")[0].rateMatchPatterns).toEqual([
      { rbStart: 0, rbSize: 24, rbStep: 1, reMask: "111111111111", symbPos: "11000000000000" },
    ]);
    const clear = makeSlot(0, "D", [pdcch(), pdsch()]);
    expect(pdus(waveform([clear]), "PDSCH")[0].rateMatchPatterns).toEqual([]);
  });
});

describe("soft buffer size (TS 38.212 §5.4.2.1)", () => {
  it("follows the cell: 66 RB, one layer, 64QAM", () => {
    // N_info = 156·66·(948/1024)·6 = 57190.2; n = 10, so 1024·round((57190.2-24)/1024) = 57344;
    // R > 1/4 and above 8424, so C = ceil(57368/8424) = 7 and TBS = 8·7·ceil(57368/56) - 24.
    expect(tbsLbrm(52, 1, "64QAM")).toBe(57376);
  });
});

describe("CORESET placement", () => {
  const place = (params: ParamMap, startRb = 0, scheduled = 1) => {
    const control = { ...pdcch(params), startRb };
    const slot = makeSlot(0, "D", [control, ...Array.from({ length: scheduled }, (_, i) => ({ ...pdsch(), id: `p${i}` }))]);
    return resolveCoresets(config, [slot], bwps)[0].allocations[0];
  };

  it("grows with the DCIs it carries", () => {
    expect(place({ aggregationLevel: 4 }).numRb).toBe(12); // 4 CCEs = 24 REGs over 2 symbols
    expect(place({ aggregationLevel: 4 }, 0, 3).numRb).toBe(36);
  });

  it("widens until the interleaver comes out even", () => {
    // AL4 over 3 symbols fits 8 RBs -> 12; L=6, R=6 needs a multiple of 36 REGs = 12 RBs.
    expect(place({ aggregationLevel: 4, coresetDuration: 3, interleaverSize: 6 }).numRb).toBe(12);
    expect(place({ aggregationLevel: 4, interleaverSize: 6 }).numRb).toBe(18);
  });

  it("counts groups of six from common RB 0 (TS 38.213 §10.1)", () => {
    const shifted = { ...config, offsetToCarrier: 4 };
    const control = resolveAllocation(shifted, makeSlot(), { ...pdcch(), startRb: 7 }, bwps);
    expect(control.startRb).toBe(8); // CRB 12
    expect(coresetRbs(control, bwps, 4)[0]).toBe(8);
  });

  it("takes its outline from an explicit bitmap", () => {
    const control = place({ freqDomainResources: "500000000000" }); // groups 1 and 3
    expect([control.startRb, control.numRb]).toEqual([6, 18]);
    expect(coresetRbs(control, bwps)).toEqual([6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23]);
  });
});

describe("scrambling identities", () => {
  const ids = (cch: ParamMap, sch: ParamMap = {}) => {
    const wf = waveform([{ ...makeSlot(0), allocations: [pdcch(cch), pdsch({ rnti: 77, ...sch })] }]);
    const [control] = pdus(wf, "PDCCH");
    const [data] = pdus(wf, "PDSCH");
    return {
      control: [control.dmrsScramblingId, control.dci[0].ScramblingId, control.dci[0].ScramblingRNTI],
      data: [data.nIdPdsch, data.dlDmrsScramblingId, data.dlDmrsScramblingId1],
    };
  };

  it("fall back to the cell ID when nothing configures them (TS 38.211 §7.3.1.1, §7.4.1.1.1)", () => {
    expect(ids({})).toEqual({ control: [500, 500, 0], data: [500, 500, 500] });
  });

  it("move the DCI to the C-RNTI once pdcch-DMRS-ScramblingID is set, 0 included (§7.3.2.3)", () => {
    expect(ids({ pdcchDmrsScramblingId: 9 }).control).toEqual([9, 9, 77]);
    expect(ids({ pdcchDmrsScramblingId: 0 }).control).toEqual([0, 0, 77]);
  });

  it("leave a common search space's DCI on the cell ID", () => {
    expect(ids({ ...common, pdcchDmrsScramblingId: 9 }, fallback).control).toEqual([9, 500, 0]);
  });
});

describe("what a UE could not receive", () => {
  const fields = (control: ParamMap, data: ParamMap, patch = {}) =>
    validateWaveform(waveform([makeSlot(0, "D", [pdcch(control), pdsch(data, patch)])]))
      .findings.filter((f) => f.severity === "error")
      .map((f) => f.field);

  it("accepts a fallback grant that says nothing 1_0 cannot", () => {
    expect(fields(common, fallback)).toEqual([]);
  });

  it("rejects one that does (TS 38.214 §5.1.6.2)", () => {
    expect(fields(common, { ...fallback, dmrsAddPos: 1, numLayers: 2 })).toEqual(
      expect.arrayContaining(["dmrsAddPos", "numLayers"]),
    );
  });

  it("holds system information to QPSK and 2976 bits (TS 38.214 §5.1.3)", () => {
    const control = { dciFormat: "1_0", searchSpaceType: "common-Type0A" };
    expect(fields(control, { ...fallback, rnti: 0xffff, mcs: 10 })).toContain("mcs");
    expect(fields(control, { ...fallback, rnti: 0xffff, mcs: 9 }, { numRb: 24 })).toContain("TBSize");
    expect(fields(control, { ...fallback, rnti: 0xffff, mcs: 1 })).toEqual([]);
  });

  it("ties each MCS table to the grants that can use it (TS 38.214 §5.1.3.1)", () => {
    expect(fields({ dciFormat: "1_0" }, { ...fallback, mcsTable: "256QAM" })).toContain("mcsTable");
    expect(fields({}, { ...fallback, mcsTable: "256QAM" })).not.toContain("mcsTable");
    expect(fields(common, { ...fallback, mcsTable: "low-SE" })).toContain("mcsTable");
    expect(fields({ dciFormat: "1_0" }, { ...fallback, mcsTable: "low-SE" })).not.toContain("mcsTable");
  });

  it("holds a common grant to the cell's own scrambling (TS 38.211 §7.3.1.1)", () => {
    expect(fields(common, { ...fallback, nIdPdsch: 3 })).toContain("nIdPdsch");
    expect(fields(common, { ...fallback, nIdPdsch: 500 })).not.toContain("nIdPdsch");
    expect(fields({ dciFormat: "1_0" }, { ...fallback, nIdPdsch: 3 })).not.toContain("nIdPdsch");
    expect(fields(common, { ...fallback, rnti: 0xffff, dmrsScramblingId0: 3 })).toContain("dlDmrsScramblingId");
  });

  it("knows CORESET#0's blocks when a user PDSCH shares the slot", () => {
    const wf = withSib1(15);
    const index = wf.slots.findIndex((_, i) => pdus(wf, "PDSCH", i).length > 0);
    wf.slots[index] = makeSlot(index, "D", [pdcch(), pdsch({}, { startRb: 30, numRb: 10 })]);
    expect(validateWaveform(wf).findings.map((f) => f.message).join("\n")).toMatch(/PDSCH overlaps SIB1.* PDSCH/);
    wf.slots[index] = makeSlot(index, "D", [pdcch(), pdsch({}, { startRb: 40, numRb: 10 })]);
    expect(validateWaveform(wf).findings.map((f) => f.message).join("\n")).not.toMatch(/PDSCH overlaps SIB1.* PDSCH/);
    expect(grantContext(config, wf.si, wf.ssb).coreset0Size).toBe(24);
  });
});
