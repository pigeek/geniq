// CSI-RS and PRS. Expected values are read from the tables of TS 38.211
// §7.4.1.5.3 and §7.4.1.7.3, not from the code.

import { describe, expect, it } from "vitest";
import type { Bwp } from "./carrier";
import { resolveAllocation } from "./constraints";
import { csiRsPattern, csiRsReCount, csiRsSetBits, fitCsiRsRbs, patternElements } from "./csirs";
import { fapiProjection, type FapiCsiRsPdu, type FapiPdschPdu, type FapiPrsPdu } from "./fapi";
import { makeAlloc as alloc, makeConfig, makeSlot } from "./fixtures";
import { allocationPowerDbm } from "./power";
import { fitPrsRbs, fitPrsSymbols, prsSubcarriers } from "./prs";
import { reGroupsForSlot } from "./reMap";
import { dciForGrant } from "./dci";
import { pdschCapacity } from "./scheduling";
import { defaultPrachConfig } from "./prach";
import { defaultSiConfig } from "./si";
import type { ChannelAllocation, Slot, Waveform, WaveformConfig } from "./types";
import { validateSlotOnly } from "./validate";

const config = makeConfig({ nRB: 106, offsetToCarrier: 0 });
const bwps: Bwp[] = [{ id: "dl", label: "DL", link: "DL", startRb: 0, numRb: 106, mu: 1, cyclicPrefix: "normal", isInitial: true }];

const makeWaveform = (cfg: WaveformConfig, slots: Slot[], parts: Bwp[]): Waveform => ({
  config: cfg,
  slots,
  bwps: parts,
  ssb: { enabled: false, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0, positionsInBurst: Array(8).fill(true) },
  si: defaultSiConfig(cfg),
  prach: defaultPrachConfig(), coresets: [],
});

const csi = (params: Record<string, string | number | boolean>, rect: Partial<ChannelAllocation> = {}) =>
  alloc("CSI-RS", { id: "csi", startSymbol: 5, numSymbols: 1, startRb: 0, numRb: 24, bwpId: "dl", params, ...rect });

/** Elements of block 0 as [symbol, subcarrier]. */
const block0 = (a: ChannelAllocation) =>
  patternElements(csiRsPattern(config, bwps, a)).filter(([rb]) => rb === 0).map(([, l, k]) => `${l}:${k}`).sort();

describe("CSI-RS rows (TS 38.211 Table 7.4.1.5.3-1)", () => {
  const at = (symbols: number[], ks: number[]) => symbols.flatMap((l) => ks.map((k) => `${l}:${k}`)).sort();
  it.each<[string, Record<string, number | string>, number[], number[]]>([
    // Row 1: [b3…b0], k0 = f(1), and k0+4, k0+8.
    ["1", { rowNumber: 1, density: 3, freqDomainAllocation: "4" }, [5], [2, 6, 10]],
    // Row 2: [b11…b0], k0 = f(1).
    ["2", { rowNumber: 2, density: 1, freqDomainAllocation: "800" }, [5], [11]],
    // Row 3: k0 = 2f(1), CDM over k0 and k0+1.
    ["3", { rowNumber: 3, density: 1, freqDomainAllocation: "20" }, [5], [10, 11]],
    // Row 4: [b2…b0], k0 = 4f(1), and k0+2.
    ["4", { rowNumber: 4, density: 1, freqDomainAllocation: "4" }, [5], [8, 9, 10, 11]],
    // Row 5: k0 at l0 and l0+1.
    ["5", { rowNumber: 5, density: 1, freqDomainAllocation: "2" }, [5, 6], [2, 3]],
    ["6", { rowNumber: 6, density: 1, freqDomainAllocation: "2d" }, [5], [0, 1, 4, 5, 6, 7, 10, 11]],
    ["8", { rowNumber: 8, density: 1, freqDomainAllocation: "9" }, [5, 6], [0, 1, 6, 7]],
    ["13", { rowNumber: 13, density: 1, freqDomainAllocation: "15", firstOfdmSymbol2: 9 }, [5, 6, 9, 10], [0, 1, 4, 5, 8, 9]],
    ["14", { rowNumber: 14, density: 1, freqDomainAllocation: "7", firstOfdmSymbol2: 7 }, [5, 6, 7, 8], [0, 1, 2, 3, 4, 5]],
    ["18", { rowNumber: 18, density: 1, freqDomainAllocation: "3c" }, [5, 6, 7, 8], [4, 5, 6, 7, 8, 9, 10, 11]],
  ])("row %s", (_, params, symbols, ks) => {
    expect(block0(csi(params))).toEqual(at(symbols, ks));
  });

  it("numbers the bits from the end of the hexadecimal number", () => {
    expect(csiRsSetBits({ freqDomainAllocation: "2d" })).toEqual([0, 2, 3, 5]);
  });

  it("takes even or odd common resource blocks at density 1/2", () => {
    const shifted = makeConfig({ nRB: 106, offsetToCarrier: 3 });
    const blocks = (densityPrbs: string, from = 0) => {
      const a = csi({ rowNumber: 3, density: 0.5, densityPrbs }, { startRb: from });
      return [...new Set(patternElements(csiRsPattern(shifted, bwps, a)).map(([rb]) => rb))];
    };
    // Carrier block 1 is common block 4.
    expect(blocks("even", 1).slice(0, 3)).toEqual([1, 3, 5]);
    expect(blocks("odd", 1).slice(0, 3)).toEqual([2, 4, 6]);
    expect(blocks("odd", 1)).toHaveLength(12);
  });

  it("is two resources four symbols apart for tracking", () => {
    const wf = makeWaveform(config, [makeSlot(0, "D", [csi({ csiType: "TRS", freqDomainAllocation: "2" }, { startSymbol: 4, numRb: 52 })])], bwps);
    const pdus = fapiProjection(wf).slots[0].dlTti.pdus as FapiCsiRsPdu[];
    expect(pdus.map((p) => [p.Row, p.FreqDensity, p.FreqDomain, p.SymbL0])).toEqual([[1, "three", "0100", 4], [1, "three", "0100", 8]]);
  });
});

describe("CSI-RS placement (TS 38.214 §5.2.2.3.1)", () => {
  it("steps by 4 from common RB 0 and is cut at the bandwidth part", () => {
    // A bandwidth part of 51 blocks from common block 10.
    expect(fitCsiRsRbs(13, 30, 10, 51)).toEqual({ startCrb: 12, numRb: 32 });
    expect(fitCsiRsRbs(10, 200, 10, 51)).toEqual({ startCrb: 10, numRb: 51 });
    expect(fitCsiRsRbs(12, 200, 10, 51)).toEqual({ startCrb: 12, numRb: 49 });
    // At least 24 blocks, so it cannot start at 40 of 61.
    expect(fitCsiRsRbs(41, 8, 10, 51)).toEqual({ startCrb: 36, numRb: 24 });
    // A width that is no multiple of four: nrofRBs = 276 is cut to 273, and 28 to 25.
    expect(fitCsiRsRbs(0, 273, 0, 273)).toEqual({ startCrb: 0, numRb: 273 });
    expect(fitCsiRsRbs(0, 25, 0, 25)).toEqual({ startCrb: 0, numRb: 25 });
    expect(fitCsiRsRbs(0, 270, 0, 273)).toEqual({ startCrb: 0, numRb: 272 });
  });

  it("gives an allocation the symbols of its row", () => {
    const placed = (params: Record<string, number>) => resolveAllocation(config, makeSlot(0, "D"), csi(params), bwps).numSymbols;
    expect([placed({ rowNumber: 2 }), placed({ rowNumber: 5 }), placed({ rowNumber: 18 }), placed({ rowNumber: 17, firstOfdmSymbol2: 9 })]).toEqual([1, 2, 4, 6]);
  });
});

describe("PRS (TS 38.211 §7.4.1.7.3)", () => {
  it("staggers its comb", () => {
    const first = (combSize: number, i: number, combOffset = 0) => prsSubcarriers({ combSize, combOffset }, i)[0];
    expect(Array.from({ length: 12 }, (_, i) => first(12, i))).toEqual([0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11]);
    expect(Array.from({ length: 6 }, (_, i) => first(6, i))).toEqual([0, 3, 1, 4, 2, 5]);
    expect(Array.from({ length: 5 }, (_, i) => first(4, i, 3))).toEqual([3, 1, 0, 2, 3]);
    expect(prsSubcarriers({ combSize: 4, combOffset: 3 }, 1)).toEqual([1, 5, 9]);
  });

  it("has the lengths and widths the clauses list", () => {
    expect([fitPrsSymbols(4, 7, 14), fitPrsSymbols(4, 9, 14), fitPrsSymbols(6, 12, 10), fitPrsSymbols(2, 5, 14)]).toEqual([4, 12, 6, 4]);
    expect([fitPrsRbs(10, 106), fitPrsRbs(273, 273), fitPrsRbs(50, 106), fitPrsRbs(200, 106)]).toEqual([24, 272, 52, 104]);
  });

  it("skips symbols an SSB uses", () => {
    const wf = makeWaveform(config, [makeSlot(0, "D", [alloc("PRS", { id: "prs", startSymbol: 0, numSymbols: 12, startRb: 0, numRb: 24, bwpId: "dl", params: { combSize: 4 } })])], bwps);
    wf.ssb = { ...wf.ssb, enabled: true, startRb: 60 };
    const pdu = fapiProjection(wf).slots[0].dlTti.pdus.find((p) => p.pduType === "PRS") as FapiPrsPdu;
    const ssb = fapiProjection(wf).slots[0].dlTti.pdus.filter((p) => p.pduType === "SSB") as { StartSymbolIndex: number }[];
    const used = new Set(ssb.flatMap((p) => [0, 1, 2, 3].map((i) => p.StartSymbolIndex + i)));
    expect(used.size).toBeGreaterThan(0);
    expect(pdu.symbPos).toBe(Array.from({ length: 14 }, (_, l) => (l < 12 && !used.has(l) ? "1" : "0")).join(""));
    const drawn = reGroupsForSlot(config, bwps, wf.slots[0], wf.ssb).find((g) => g.kind === "prs")!;
    expect(new Set(drawn.res.map((re) => re.symbol))).toEqual(new Set([...pdu.symbPos].flatMap((c, l) => (c === "1" ? [l] : []))));
    expect(validateSlotOnly(wf, wf.slots[0]).filter((f) => f.pdu === "DL_TTI.request/PRS").map((f) => f.severity)).toEqual(["warning"]);
  });
});

describe("PDSCH and CSI-RS", () => {
  const pdcch = alloc("PDCCH", { id: "pdcch", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 48, bwpId: "dl", params: { coresetDuration: 2, coresetRb: 48, aggregationLevel: 4, dciFormat: "1_1" } });
  const pdsch = (params: Record<string, string | number | boolean> = {}) =>
    alloc("PDSCH", { id: "pdsch", startSymbol: 2, numSymbols: 12, startRb: 0, numRb: 50, bwpId: "dl", scheduledBy: "pdcch", params: { mcs: 10, rnti: 100, ...params } });
  const slotWith = (...a: ChannelAllocation[]): Slot => makeSlot(0, "D", [pdcch, ...a]);
  const patterns = (slot: Slot) => {
    const pdus = fapiProjection(makeWaveform(config, [slot], bwps)).slots[0].dlTti.pdus;
    return (pdus.find((p) => p.pduType === "PDSCH") as FapiPdschPdu).rateMatchPatterns.map((r) => `${r.reMask} ${r.symbPos}`);
  };
  const errors = (slot: Slot) =>
    validateSlotOnly(makeWaveform(config, [slot], bwps), slot).filter((f) => f.severity === "error" && f.pdu === "DL_TTI.request/CSI-RS").map((f) => f.message);
  const row4 = { rowNumber: 4, density: 1, freqDomainAllocation: "2" };
  const mask = "000011110000 00000100000000";

  it("maps a dedicated PDSCH around periodic CSI-RS", () => {
    expect(patterns(slotWith(pdsch(), csi(row4)))).toContain(mask);
    expect(errors(slotWith(pdsch(), csi(row4)))).toEqual([]);
  });

  it("does not map it around aperiodic or mobility CSI-RS, and says so", () => {
    const kinds: Record<string, string | number | boolean>[] = [{ resourceType: "aperiodic" }, { mobility: true, rowNumber: 2, freqDomainAllocation: "10" }];
    for (const extra of kinds) {
      const slot = slotWith(pdsch(), csi({ ...row4, ...extra }));
      expect(patterns(slot).filter((r) => r.endsWith("00000100000000"))).toEqual([]);
      expect(errors(slot)[0]).toMatch(/not mapped around it/);
    }
  });

  it("accepts an aperiodic one under a zero-power one", () => {
    const zp = csi({ ...row4, csiType: "ZP" }, { id: "zp", numRb: 52 });
    expect(errors(slotWith(pdsch(), csi({ ...row4, resourceType: "aperiodic" }), zp))).toEqual([]);
  });

  it("needs a trigger for aperiodic zero-power CSI-RS", () => {
    const zp = csi({ ...row4, csiType: "ZP", resourceType: "aperiodic" });
    expect(patterns(slotWith(pdsch({ zpCsiRsSets: 2 }), zp))).not.toContain(mask);
    expect(patterns(slotWith(pdsch({ zpCsiRsSets: 2, zpCsiRsTrigger: 1 }), zp))).toContain(mask);
    const field = dciForGrant(config, pdcch, pdsch({ zpCsiRsSets: 2, zpCsiRsTrigger: 1 }), bwps).fields.find((f) => f.field === "ZP CSI-RS trigger")!;
    expect([field.bits, field.raw]).toEqual([2, 1]);
  });

  it("refuses CSI-RS on the DM-RS, and allows it in the other CDM group", () => {
    // DM-RS of port 1000 is on the even subcarriers of symbol 2.
    const on = (bitmap: string) => errors(slotWith(pdsch({ dmrsCdmGroups: 2 }), csi({ rowNumber: 2, density: 1, freqDomainAllocation: bitmap }, { startSymbol: 2 })));
    expect(on("1")[0]).toMatch(/on the DMRS/);
    expect(on("2")).toEqual([]);
  });

  it("refuses CSI-RS in the blocks of a CORESET", () => {
    expect(errors(slotWith(csi(row4, { startSymbol: 1 })))[0]).toMatch(/CORESET/);
    expect(errors(slotWith(csi(row4, { startSymbol: 1, startRb: 48 })))).toEqual([]);
  });

  it("takes exactly the shared elements from the PDSCH's capacity", () => {
    const free = pdschCapacity(config, slotWith(pdsch()), undefined, pdsch(), bwps).availableRe;
    const with4 = pdschCapacity(config, slotWith(pdsch(), csi(row4)), undefined, pdsch(), bwps).availableRe;
    expect(free - with4).toBe(4 * 24);
  });
});

describe("power", () => {
  it("counts only the elements that carry something", () => {
    const a = csi({ rowNumber: 1, density: 3, freqDomainAllocation: "1" });
    expect(csiRsReCount(a)).toBe(3 * 24);
    expect(allocationPowerDbm(config, a)).toBeCloseTo(config.ssbPowerDbm + 10 * Math.log10(72), 9);
    expect(allocationPowerDbm(config, csi({ csiType: "ZP" }))).toBe(-Infinity);
  });
});
