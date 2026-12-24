import { describe, expect, it } from "vitest";
import { alloc, makeBwps, makeConfig, makeSlot } from "./fixtures";
import type { SsbConfig } from "./ssb";
import {
  countRes,
  dmrsSubcarriers,
  dmrsSymbolsFor,
  reGroupsForSlot,
  ssbReGroups,
} from "./reMap";

const config = makeConfig({ nRB: 51 });
const bwps = makeBwps(config);
const dlBwp = bwps.find((b) => b.link === "DL")!;
const ulBwp = bwps.find((b) => b.link === "UL")!;

describe("DMRS symbols of an allocation", () => {
  it("keeps type A positions inside the allocation", () => {
    const a = alloc("PDSCH", { startSymbol: 2, numSymbols: 12, params: { dmrsAddPos: 3, dmrsTypeAPosition: 2 } });
    for (const s of dmrsSymbolsFor(a, 14)) {
      expect(s).toBeGreaterThanOrEqual(2);
      expect(s).toBeLessThan(14);
    }
  });

  it("occupies two symbols per position for double-symbol DMRS", () => {
    const single = alloc("PDSCH", { startSymbol: 0, numSymbols: 14, params: { dmrsAddPos: 0, dmrsMaxLength: 1 } });
    const dbl = alloc("PDSCH", { startSymbol: 0, numSymbols: 14, params: { dmrsAddPos: 0, dmrsMaxLength: 2 } });
    expect(dmrsSymbolsFor(single, 14)).toHaveLength(1);
    expect(dmrsSymbolsFor(dbl, 14)).toHaveLength(2);
  });
});

describe("DMRS subcarrier patterns (TS 38.211 §7.4.1.1.2)", () => {
  it("type 1 is comb-2, 6 RE per CDM group", () => {
    expect(dmrsSubcarriers(1, 0)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(dmrsSubcarriers(1, 1)).toEqual([1, 3, 5, 7, 9, 11]);
  });

  it("type 2 is adjacent pairs, 4 RE per CDM group", () => {
    expect(dmrsSubcarriers(2, 0)).toEqual([0, 1, 6, 7]);
    expect(dmrsSubcarriers(2, 1)).toEqual([2, 3, 8, 9]);
    expect(dmrsSubcarriers(2, 2)).toEqual([4, 5, 10, 11]);
  });

  it("partitions the PRB without overlap", () => {
    const t1 = [...dmrsSubcarriers(1, 0), ...dmrsSubcarriers(1, 1)].sort((a, b) => a - b);
    expect(t1).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const t2 = [0, 1, 2].flatMap((g) => dmrsSubcarriers(2, g)).sort((a, b) => a - b);
    expect(t2).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

describe("PDSCH DMRS resource elements", () => {
  it("matches the per-PRB count used by the TBS arithmetic", () => {
    const a = alloc("PDSCH", {
      id: "d", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 5, bwpId: dlBwp.id,
      params: { dmrsType: 1, dmrsAddPos: 1, dmrsCdmGroups: 2, dmrsMaxLength: 1, dmrsTypeAPosition: 2 },
    });
    const groups = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined);
    const dmrs = groups.filter((g) => g.kind === "dmrs");
    // 2 CDM groups x 6 RE x 2 symbols x 5 PRB
    expect(dmrs.reduce((n, g) => n + g.res.length, 0)).toBe(2 * 6 * 2 * 5);
  });

  it("emits one group per CDM group", () => {
    const a = alloc("PDSCH", {
      id: "d", numRb: 2, bwpId: dlBwp.id, params: { dmrsType: 2, dmrsCdmGroups: 3 },
    });
    const groups = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined);
    expect(groups.filter((g) => g.kind === "dmrs")).toHaveLength(3);
  });

  it("places every DMRS RE inside the allocation's frequency span", () => {
    const a = alloc("PDSCH", { id: "d", startRb: 10, numRb: 4, bwpId: dlBwp.id });
    const groups = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined);
    for (const g of groups) {
      for (const re of g.res) {
        expect(re.subcarrier).toBeGreaterThanOrEqual(10 * 12);
        expect(re.subcarrier).toBeLessThan(14 * 12);
      }
    }
  });
});

describe("PT-RS", () => {
  const base = {
    id: "d", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 8, bwpId: dlBwp.id,
  };

  it("is absent unless enabled", () => {
    const a = alloc("PDSCH", { ...base, params: { ptrsEnabled: false } });
    expect(reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined).some((g) => g.kind === "ptrs")).toBe(false);
  });

  it("occupies every K-th PRB", () => {
    const a = alloc("PDSCH", {
      ...base,
      params: { ptrsEnabled: true, ptrsFreqDensity: 4, ptrsTimeDensity: 1, rnti: 0, dmrsAddPos: 0 },
    });
    const g = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined).find((x) => x.kind === "ptrs")!;
    const prbs = new Set(g.res.map((re) => Math.floor(re.subcarrier / 12)));
    expect([...prbs].sort((x, y) => x - y)).toEqual([0, 4]); // 8 PRB, every 4th
  });

  it("skips DMRS symbols", () => {
    const a = alloc("PDSCH", {
      ...base,
      params: { ptrsEnabled: true, ptrsFreqDensity: 2, ptrsTimeDensity: 1, rnti: 0, dmrsAddPos: 0, dmrsTypeAPosition: 2 },
    });
    const groups = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined);
    const dmrsSyms = new Set(groups.filter((g) => g.kind === "dmrs").flatMap((g) => g.res.map((r) => r.symbol)));
    const ptrs = groups.find((g) => g.kind === "ptrs")!;
    for (const re of ptrs.res) expect(dmrsSyms.has(re.symbol)).toBe(false);
  });
});

describe("PDCCH DMRS", () => {
  it("sits on subcarriers 1, 5, 9 of every RB", () => {
    const a = alloc("PDCCH", { id: "p", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 6, bwpId: dlBwp.id });
    const g = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined).find((x) => x.kind === "pdcch-dmrs")!;
    expect(g.res).toHaveLength(3 * 6 * 2);
    expect(new Set(g.res.map((re) => re.subcarrier % 12))).toEqual(new Set([1, 5, 9]));
  });
});

describe("PUCCH DMRS", () => {
  const dmrs = (params: Record<string, number | boolean>, numSymbols: number, numRb: number) => {
    const a = alloc("PUCCH", { startSymbol: 2, numSymbols, startRb: 0, numRb, bwpId: ulBwp.id, params });
    return reGroupsForSlot(config, bwps, makeSlot(0, "U", [a]), undefined).find((x) => x.kind === "dmrs")?.res ?? [];
  };

  it("sits on every third subcarrier of format 2", () => {
    const res = dmrs({ format: 2 }, 2, 3);
    expect(res).toHaveLength(4 * 3 * 2);
    expect(new Set(res.map((re) => re.subcarrier % 12))).toEqual(new Set([1, 4, 7, 10]));
  });

  it("fills whole symbols of format 1 and moves with the hop", () => {
    const res = dmrs({ format: 1, freqHopping: true, secondHopPrb: 20 }, 6, 1);
    const at = (rb: number) => [...new Set(res.filter((re) => Math.floor(re.subcarrier / 12) === rb).map((re) => re.symbol))];
    expect(res).toHaveLength(12 * 3);
    expect([at(0), at(20)]).toEqual([[2, 4], [6]]);
  });

  it("is absent from format 0", () => expect(dmrs({ format: 0 }, 2, 1)).toEqual([]));
});

describe("SRS", () => {
  it("occupies its comb", () => {
    const a = alloc("SRS", {
      id: "s", startSymbol: 13, numSymbols: 1, startRb: 0, numRb: 4, bwpId: ulBwp.id,
      params: { combSize: 4, combOffset: 1, numSymbols: 1 },
    });
    const g = reGroupsForSlot(config, bwps, makeSlot(0, "U", [a]), undefined).find((x) => x.kind === "srs")!;
    expect(g.res).toHaveLength((12 / 4) * 4); // 3 RE per PRB x 4 PRB
    expect(new Set(g.res.map((re) => re.subcarrier % 4))).toEqual(new Set([1]));
  });
});

describe("SSB internal structure (TS 38.211 §7.4.3.1)", () => {
  it("lays out PSS/SSS/PBCH across the four symbols", () => {
    const groups = ssbReGroups(0, 0, 0);
    const byKind = Object.fromEntries(groups.map((g) => [g.kind, g]));
    expect(byKind.pss.res).toHaveLength(127);
    expect(byKind.sss.res).toHaveLength(127);
    expect(byKind.pss.res.every((re) => re.symbol === 0)).toBe(true);
    expect(byKind.sss.res.every((re) => re.symbol === 2)).toBe(true);
    // PBCH occupies symbols 1 and 3 fully plus the edges of symbol 2.
    expect(new Set([...byKind.pbch.res, ...byKind["pbch-dmrs"].res].map((re) => re.symbol))).toEqual(new Set([1, 2, 3]));
  });

  it("puts PBCH DMRS on every 4th subcarrier, shifted by PCI mod 4", () => {
    for (const pci of [0, 1, 2, 3, 7]) {
      const g = ssbReGroups(pci, 0, 0).find((x) => x.kind === "pbch-dmrs")!;
      expect(new Set(g.res.map((re) => re.subcarrier % 4))).toEqual(new Set([pci % 4]));
    }
  });

  it("splits PBCH REs one-in-four to DMRS", () => {
    const groups = ssbReGroups(0, 0, 0);
    const data = groups.find((g) => g.kind === "pbch")!.res.length;
    const dmrs = groups.find((g) => g.kind === "pbch-dmrs")!.res.length;
    expect(dmrs * 3).toBe(data);
    expect(data + dmrs).toBe(240 + 96 + 240); // symbols 1, 2 (edges), 3
  });
});

describe("slot assembly", () => {
  it("includes the SSB overlay when enabled", () => {
    const ssb: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0 };
    const groups = reGroupsForSlot(config, bwps, makeSlot(0, "D", []), ssb);
    expect(groups.some((g) => g.kind === "pss")).toBe(true);
    expect(groups.some((g) => g.kind === "sss")).toBe(true);
  });

  it("deduplicates overlapping resource elements when counting", () => {
    const a = alloc("PDSCH", { id: "d", numRb: 2, bwpId: dlBwp.id });
    const groups = reGroupsForSlot(config, bwps, makeSlot(0, "D", [a]), undefined);
    const total = groups.reduce((n, g) => n + g.res.length, 0);
    expect(countRes(groups)).toBeLessThanOrEqual(total);
    expect(countRes(groups)).toBeGreaterThan(0);
  });

  it("returns nothing for an empty slot with no SSB", () => {
    expect(reGroupsForSlot(config, bwps, makeSlot(0, "D", []), undefined)).toEqual([]);
  });
});
