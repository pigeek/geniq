import { describe, expect, it } from "vitest";
import { makeConfig, makeAlloc, makeSlot } from "./fixtures";
import type { Bwp } from "./carrier";
import { bwpIndicatorBits, dciForGrant, fdRaBitsType1 } from "./dci";
import {
  computeRIV,
  computeSLIV,
  computeTbs,
  defaultTimeDomainRow,
  dmrsRePerPrb,
  dmrsRePerSymbol,
  maxMcsIndex,
  mcsInfo,
  modulationName,
  pdcchSize,
  pdschCapacity,
  tbsFromNInfo,
} from "./scheduling";

describe("PDCCH/CORESET sizing (TS 38.211 §7.3.2)", () => {
  it("derives RB count from AL x 6 REG / duration", () => {
    expect(pdcchSize(4, 2)).toEqual({ numSymbols: 2, numRb: 12 });
    expect(pdcchSize(8, 1)).toEqual({ numSymbols: 1, numRb: 48 });
    expect(pdcchSize(16, 3)).toEqual({ numSymbols: 3, numRb: 32 });
    expect(pdcchSize(1, 1)).toEqual({ numSymbols: 1, numRb: 6 });
  });

  it("clamps CORESET duration to 1..3 symbols", () => {
    expect(pdcchSize(4, 0).numSymbols).toBe(1);
    expect(pdcchSize(4, 9).numSymbols).toBe(3);
  });
});

describe("RIV (TS 38.214 §5.1.2.2.2)", () => {
  it("uses the low branch when L-1 <= floor(N/2)", () => {
    // N=52, S=4, L=8 -> 52*7 + 4
    expect(computeRIV(52, 4, 8)).toBe(368);
  });

  it("uses the high branch when L-1 > floor(N/2)", () => {
    // N=52, S=0, L=52 -> 52*(52-52+1) + (51-0)
    expect(computeRIV(52, 0, 52)).toBe(103);
  });

  it("is invertible over the valid (S,L) space", () => {
    const N = 51;
    const seen = new Set<number>();
    for (let s = 0; s < N; s++) {
      for (let l = 1; l <= N - s; l++) {
        seen.add(computeRIV(N, s, l));
      }
    }
    // Each (S,L) pair must map to a distinct RIV.
    expect(seen.size).toBe((N * (N + 1)) / 2);
  });
});

describe("SLIV (TS 38.214 §5.1.2.1)", () => {
  it("uses the low branch when L-1 <= 7", () => {
    expect(computeSLIV(2, 4)).toBe(44); // 14*3 + 2
    expect(computeSLIV(0, 1)).toBe(0);
  });

  it("uses the high branch when L-1 > 7", () => {
    expect(computeSLIV(2, 12)).toBe(53); // 14*(14-12+1) + (13-2)
    expect(computeSLIV(0, 14)).toBe(27); // 14*1 + 13
  });

  it("is invertible over the valid (S,L) space", () => {
    const seen = new Set<number>();
    for (let s = 0; s < 14; s++) {
      for (let l = 1; l <= 14 - s; l++) seen.add(computeSLIV(s, l));
    }
    expect(seen.size).toBe((14 * 15) / 2);
  });
});

describe("MCS tables (TS 38.214 Tables 5.1.3.1-1/-2)", () => {
  it("resolves Qm and target code rate for table 1", () => {
    expect(mcsInfo(0, "64QAM")).toEqual({ qm: 2, codeRate: 120 / 1024 });
    expect(mcsInfo(28, "64QAM")).toEqual({ qm: 6, codeRate: 948 / 1024 });
  });

  it("resolves table 2 (256QAM)", () => {
    expect(mcsInfo(0, "256QAM")).toEqual({ qm: 2, codeRate: 120 / 1024 });
    expect(mcsInfo(20, "256QAM")).toEqual({ qm: 8, codeRate: 682.5 / 1024 });
  });

  it("resolves table 3 (qam64LowSE) rather than silently falling back to table 1", () => {
    // Table 3 starts far lower than table 1: MCS 0 is R=30/1024, not 120/1024.
    expect(mcsInfo(0, "low-SE")).toEqual({ qm: 2, codeRate: 30 / 1024 });
    expect(mcsInfo(0, "low-SE")).not.toEqual(mcsInfo(0, "64QAM"));
    expect(mcsInfo(28, "low-SE")).toEqual({ qm: 6, codeRate: 772 / 1024 });
  });

  it("reports the highest valid index per table", () => {
    expect(maxMcsIndex("64QAM")).toBe(28);
    expect(maxMcsIndex("low-SE")).toBe(28);
    expect(maxMcsIndex("256QAM")).toBe(27); // table 2 has no MCS 28
  });

  it("names modulation orders", () => {
    expect([1, 2, 4, 6, 8].map(modulationName)).toEqual(["pi/2-BPSK", "QPSK", "16QAM", "64QAM", "256QAM"]);
  });
});

describe("TBS quantization (TS 38.214 §5.1.3.2)", () => {
  it("snaps to a table entry for N_info <= 3824", () => {
    // N_info = 36.5625 -> n=3, N' = 32 -> table lookup 32
    expect(tbsFromNInfo(36.5625, 120 / 1024)).toBe(32);
    // Never below the 24-bit floor.
    expect(tbsFromNInfo(1, 120 / 1024)).toBe(24);
  });

  it("returns 0 for a non-allocation", () => {
    expect(tbsFromNInfo(0, 0.5)).toBe(0);
  });

  it("uses the >3824 formula with code-rate-dependent segmentation", () => {
    // N_info ~= 192157 at R=0.889 -> C=23 -> TBS 192624
    expect(tbsFromNInfo(192156.9, 910 / 1024)).toBe(192624);
  });

  it("uses the low-rate (<=0.25) segmentation branch", () => {
    // R <= 0.25 segments at 3816 rather than 8424:
    // n=10, N'=50176, C=ceil(50200/3816)=14, TBS=112*449-24
    expect(tbsFromNInfo(50000, 0.2)).toBe(50264);
    // The same N_info at a higher rate segments at 8424 -> C=6, fewer CBs.
    expect(tbsFromNInfo(50000, 0.5)).toBe(50184);
  });
});

describe("DMRS RE accounting", () => {
  it("counts RE per DMRS symbol from the CDM groups, type 1", () => {
    // type 1, 2 CDM groups -> 6*2 = 12 RE per symbol.
    expect(dmrsRePerSymbol({ dmrsType: 1, dmrsCdmGroups: 2 })).toBe(12);
    expect(dmrsRePerSymbol({ dmrsType: 1, dmrsCdmGroups: 1 })).toBe(6);
  });

  it("caps CDM groups at the type maximum and RE at 12 per symbol", () => {
    // type 1 allows at most 2 CDM groups even if 3 is requested.
    expect(dmrsRePerSymbol({ dmrsType: 1, dmrsCdmGroups: 3 })).toBe(12);
    expect(dmrsRePerSymbol({ dmrsType: 2, dmrsCdmGroups: 3 })).toBe(12);
    expect(dmrsRePerSymbol({ dmrsType: 2, dmrsCdmGroups: 1 })).toBe(4);
  });

  it("multiplies by the DMRS symbols actually placed (front-loaded + additional)", () => {
    // Mapping A, ld = 2 + 12 = 14: addPos 0 -> 1 symbol, addPos 1 -> 2 (l0 and 11).
    const p = { dmrsType: 1, dmrsCdmGroups: 2, dmrsTypeAPosition: 2, mappingType: "A" };
    const alloc = (params: Record<string, string | number | boolean>) =>
      makeAlloc("PDSCH", { startSymbol: 2, numSymbols: 12, params });
    expect(dmrsRePerPrb(alloc({ ...p, dmrsAddPos: 0 }))).toBe(12);
    expect(dmrsRePerPrb(alloc({ ...p, dmrsAddPos: 1 }))).toBe(24);
  });

  it("doubles the overhead for double-symbol DMRS (maxLength = len2)", () => {
    const p = { dmrsType: 1, dmrsCdmGroups: 2, dmrsTypeAPosition: 2, mappingType: "A", dmrsAddPos: 0 };
    const alloc = (params: Record<string, string | number | boolean>) =>
      makeAlloc("PDSCH", { startSymbol: 2, numSymbols: 12, params });
    expect(dmrsRePerPrb(alloc({ ...p, dmrsMaxLength: 1 }))).toBe(12);
    expect(dmrsRePerPrb(alloc({ ...p, dmrsMaxLength: 2 }))).toBe(24);
  });

  it("does not count additional positions a short allocation cannot carry", () => {
    // TS 38.211 Table 7.4.1.1.2-3: ld = 2 + 7 = 9 admits only one additional
    // position, so dmrsAddPos 3 still places 2 DMRS symbols, not 4. The old
    // nominal (1 + addPos) count would have wrongly returned 12 * 4 = 48.
    const short = makeAlloc("PDSCH", {
      startSymbol: 2,
      numSymbols: 7,
      params: { dmrsType: 1, dmrsCdmGroups: 2, dmrsTypeAPosition: 2, mappingType: "A", dmrsAddPos: 3 },
    });
    expect(dmrsRePerPrb(short)).toBe(24);
  });
});

describe("computeTbs", () => {
  it("caps N_RE per PRB at 156", () => {
    const alloc = makeAlloc("PDSCH", {
      numSymbols: 14,
      numRb: 1,
      params: { mcs: 0, mcsTable: "64QAM", numLayers: 1, dmrsType: 1, dmrsAddPos: 0, dmrsCdmGroups: 2 },
    });
    const t = computeTbs(alloc);
    expect(t.dmrsPerPrb).toBe(12);
    expect(t.nreNominal).toBe(156); // 12*14 - 12 = 156, capped at 156
    expect(t.tbs).toBe(32);
  });

  it("subtracts xOverhead from the per-PRB RE count", () => {
    const base = { mcs: 16, mcsTable: "64QAM", numLayers: 1, dmrsType: 1, dmrsAddPos: 1, dmrsCdmGroups: 2 };
    const withOh = computeTbs(makeAlloc("PDSCH", { numSymbols: 12, numRb: 10, params: { ...base, xOverhead: 12 } }));
    const noOh = computeTbs(makeAlloc("PDSCH", { numSymbols: 12, numRb: 10, params: { ...base, xOverhead: 0 } }));
    expect(withOh.nreNominal).toBe(noOh.nreNominal - 120); // 12 RE/PRB * 10 PRB
    expect(withOh.tbs).toBeLessThan(noOh.tbs);
  });

  it("scales with layers", () => {
    const params = { mcs: 16, mcsTable: "64QAM", dmrsType: 1, dmrsAddPos: 1, dmrsCdmGroups: 2 };
    const l1 = computeTbs(makeAlloc("PDSCH", { numSymbols: 12, numRb: 50, params: { ...params, numLayers: 1 } }));
    const l2 = computeTbs(makeAlloc("PDSCH", { numSymbols: 12, numRb: 50, params: { ...params, numLayers: 2 } }));
    expect(l2.tbs).toBeGreaterThan(l1.tbs * 1.9);
  });
});

describe("DCI frequency-domain assignment is over the BWP", () => {
  const config = makeConfig({ nRB: 106 });
  const bwp: Bwp = {
    id: "bwp-dl", label: "DL", link: "DL",
    startRb: 20, numRb: 24, mu: 1, cyclicPrefix: "normal", isInitial: false,
  };
  const pdcch = makeAlloc("PDCCH", { id: "p", params: { dciFormat: "1_1" } });

  function rivField(bwps: Bwp[]) {
    const pdsch = makeAlloc("PDSCH", { id: "d", startRb: 4, numRb: 8, bwpId: "bwp-dl", params: { mcs: 16 } });
    return dciForGrant(config, pdcch, pdsch, bwps).fields.find((x) => x.field.startsWith("Freq-domain"))!;
  }

  it("uses N_BWP^size rather than the carrier N_RB", () => {
    // RIV over a 24-RB BWP: L-1 = 7 <= floor(24/2) -> 24*7 + 4 = 172
    expect(rivField([bwp]).value).toContain("172");
    // The field width follows the BWP too: ceil(log2(24*25/2)) = 9 bits
    expect(rivField([bwp]).bits).toBe(9);
  });

  it("falls back to the carrier when the allocation has no BWP", () => {
    // RIV over 106 RB: 106*7 + 4 = 746
    expect(rivField([]).value).toContain("746");
    expect(rivField([]).bits).toBe(Math.ceil(Math.log2((106 * 107) / 2)));
  });
});

describe("DCI payload assembly (TS 38.212 §7.3.1.2)", () => {
  const config = makeConfig({ nRB: 106 });
  const bwp: Bwp = {
    id: "bwp-dl", label: "DL", link: "DL",
    startRb: 0, numRb: 106, mu: 1, cyclicPrefix: "normal", isInitial: true,
  };
  const pdsch = (params: Record<string, string | number | boolean> = {}) =>
    makeAlloc("PDSCH", { id: "d", startSymbol: 2, numSymbols: 12, startRb: 4, numRb: 8, bwpId: "bwp-dl", params });

  it("sizes DCI 1_0 as 28 + FD-RA bits", () => {
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_0" } });
    const dci = dciForGrant(config, pdcch, pdsch(), [bwp]);
    // 1+4+1+5+1+2+4+2+2+3+3 = 28 fixed bits, plus ceil(log2(106*107/2)) = 13
    expect(fdRaBitsType1(106)).toBe(13);
    expect(dci.sizeBits).toBe(28 + 13);
    expect(dci.bits).toHaveLength(dci.sizeBits);
  });

  it("emits a payload whose length matches the summed field widths", () => {
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_1" } });
    const dci = dciForGrant(config, pdcch, pdsch(), [bwp]);
    const summed = dci.fields.reduce((n, f) => n + (f.bits ?? 0), 0);
    expect(dci.bits).toHaveLength(summed);
    expect(dci.sizeBits).toBe(summed);
  });

  it("widens the antenna-port field with DMRS type and maxLength", () => {
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_1" } });
    const ap = (params: Record<string, number>) =>
      dciForGrant(config, pdcch, pdsch(params), [bwp]).fields.find((f) => f.field === "Antenna port(s)")!.bits;
    expect(ap({ dmrsType: 1, dmrsMaxLength: 1 })).toBe(4);
    expect(ap({ dmrsType: 1, dmrsMaxLength: 2 })).toBe(5);
    expect(ap({ dmrsType: 2, dmrsMaxLength: 1 })).toBe(5);
    expect(ap({ dmrsType: 2, dmrsMaxLength: 2 })).toBe(6);
  });

  it("adds a second codeword's MCS/NDI/RV only when configured", () => {
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_1" } });
    const one = dciForGrant(config, pdcch, pdsch({ numCodewords: 1 }), [bwp]);
    const two = dciForGrant(config, pdcch, pdsch({ numCodewords: 2, numLayers: 8 }), [bwp]);
    expect(two.sizeBits - one.sizeBits).toBe(8); // 5 + 1 + 2
    expect(two.fields.some((f) => f.field.includes("CW1"))).toBe(true);
    expect(one.fields.some((f) => f.field.includes("CW1"))).toBe(false);
  });

  it("sizes the BWP indicator from the number of configured DL BWPs", () => {
    expect(bwpIndicatorBits(1)).toBe(0);
    expect(bwpIndicatorBits(2)).toBe(1);
    expect(bwpIndicatorBits(4)).toBe(2);
    // A fourth configured BWP takes the initial one's code point, not a third bit.
    expect(bwpIndicatorBits(5)).toBe(2);
  });

  it("encodes field values into the payload at the right offsets", () => {
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_0" } });
    const dci = dciForGrant(config, pdcch, pdsch({ mcs: 9, rv: 2, harqProcess: 5 }), [bwp]);
    let offset = 0;
    for (const f of dci.fields) {
      const w = f.bits ?? 0;
      if (w > 0 && f.raw != null) {
        expect(parseInt(dci.bits.slice(offset, offset + w), 2), f.field).toBe(f.raw);
      }
      offset += w;
    }
    expect(offset).toBe(dci.sizeBits);
  });

  it("names the common RNTIs", () => {
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_0" } });
    const crc = (rnti: number) =>
      dciForGrant(config, pdcch, pdsch({ rnti }), [bwp]).fields.find((f) => f.field === "CRC scrambled by")!.value;
    expect(crc(0xffff)).toContain("SI-RNTI");
    expect(crc(0xfffe)).toContain("P-RNTI");
    expect(crc(0x1234)).toContain("C-RNTI");
  });
});

describe("Time-domain row derivation (TS 38.214 Table 5.1.2.1.1-2)", () => {
  it("finds the default row matching a placement, per dmrs-TypeA-Position", () => {
    expect(defaultTimeDomainRow("A", 2, 12, 2)).toBe(0);
    expect(defaultTimeDomainRow("A", 3, 11, 3)).toBe(0);
    expect(defaultTimeDomainRow("A", 2, 5, 2)).toBe(4);
    expect(defaultTimeDomainRow("A", 1, 13, 2)).toBe(11);
    expect(defaultTimeDomainRow("B", 8, 4, 2)).toBe(15);
  });

  it("returns -1 for a placement no default row expresses", () => {
    // Mapping A starting at symbol 0 is not in the default table (it begins at 2 or 3).
    expect(defaultTimeDomainRow("A", 0, 14, 2)).toBe(-1);
    // A pos-3 lookup of a pos-2-only length also misses.
    expect(defaultTimeDomainRow("A", 2, 12, 3)).toBe(-1);
  });

  it("DCI derives its time-domain row from the PDSCH placement, not a hand-set index", () => {
    const config = makeConfig({ nRB: 106 });
    const bwp: Bwp = {
      id: "bwp-dl", label: "DL", link: "DL",
      startRb: 0, numRb: 106, mu: 1, cyclicPrefix: "normal", isInitial: true,
    };
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_1" } });
    // Placement is (A, S=2, L=5) = default row 4. A stale tdraIndex of 9 must be ignored.
    const pdsch = makeAlloc("PDSCH", {
      id: "d", startSymbol: 2, numSymbols: 5, startRb: 4, numRb: 8, bwpId: "bwp-dl",
      params: { mappingType: "A", dmrsTypeAPosition: 2 },
    });
    const td = dciForGrant(config, pdcch, pdsch, [bwp]).fields.find((f) => f.field.startsWith("Time-domain"))!;
    expect(td.raw).toBe(4);
  });

  it("signals the first row of a configured list when the placement is not a default row", () => {
    const config = makeConfig({ nRB: 106 });
    const bwp: Bwp = {
      id: "bwp-dl", label: "DL", link: "DL",
      startRb: 0, numRb: 106, mu: 1, cyclicPrefix: "normal", isInitial: true,
    };
    const pdcch = makeAlloc("PDCCH", { params: { dciFormat: "1_1" } });
    // (A, S=0, L=14) is not a default row, so RRC has to have given a list with it.
    const pdsch = makeAlloc("PDSCH", {
      id: "d", startSymbol: 0, numSymbols: 14, startRb: 4, numRb: 8, bwpId: "bwp-dl",
      params: { mappingType: "A", dmrsTypeAPosition: 2 },
    });
    const td = dciForGrant(config, pdcch, pdsch, [bwp]).fields.find((f) => f.field.startsWith("Time-domain"))!;
    // Only one, so nothing is left to tell: ⌈log2 1⌉ bits.
    expect([td.raw, td.bits]).toEqual([0, 0]);
  });
});

describe("pdschCapacity rate matching", () => {
  it("subtracts overlapping higher-priority allocations", () => {
    const config = makeConfig({ nRB: 51 });
    const pdcch = makeAlloc("PDCCH", { id: "p1", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 12 });
    const pdsch = makeAlloc("PDSCH", {
      id: "d1",
      startSymbol: 0,
      numSymbols: 14,
      startRb: 0,
      numRb: 51,
      params: { mcs: 16, mcsTable: "64QAM", numLayers: 1, dmrsType: 1, dmrsAddPos: 1, dmrsCdmGroups: 2 },
    });
    const slot = makeSlot(0, "D", [pdcch, pdsch]);
    const cap = pdschCapacity(config, slot, undefined, pdsch);
    expect(cap.totalRe).toBe(12 * 14 * 51);
    expect(cap.pdcchRe).toBe(2 * 12 * 12); // 2 symbols x 12 RB x 12 RE
    expect(cap.dmrsRe).toBe(24 * 51);
    expect(cap.availableRe).toBe(cap.totalRe - cap.pdcchRe - cap.dmrsRe);
    expect(cap.effectiveCodeRate).toBeGreaterThan(0);
  });

  it("ignores same- or lower-priority allocations", () => {
    const config = makeConfig({ nRB: 51 });
    const other = makeAlloc("PDSCH", { id: "d2", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 51 });
    const pdsch = makeAlloc("PDSCH", {
      id: "d1",
      params: { mcs: 16, mcsTable: "64QAM", numLayers: 1, dmrsType: 1, dmrsAddPos: 1, dmrsCdmGroups: 2 },
    });
    const cap = pdschCapacity(config, makeSlot(0, "D", [other, pdsch]), undefined, pdsch);
    expect(cap.otherRe).toBe(0);
  });

  it("loses nothing to the uplink, which is on another carrier with FDD", () => {
    const pdsch = makeAlloc("PDSCH", { id: "d1", params: { mcs: 16 } });
    const srs = makeAlloc("SRS", { id: "s1" });
    expect(pdschCapacity(makeConfig({ duplexMode: "FDD" }), makeSlot(0, "D", [srs, pdsch]), undefined, pdsch).otherRe).toBe(0);
  });
});
