import { describe, expect, it } from "vitest";
import { fapiProjection } from "./fapi";
import { alloc, makeBwps, makeConfig, makeSlot, makeWaveform, ssbOff } from "./fixtures";
import type { Bwp } from "./carrier";
import type { Coreset0 } from "./coreset0";
import { defaultSiConfig, siForCell } from "./si";
import { defaultPrachConfig } from "./prach";
import type { Slot, Waveform } from "./types";
import { fillTddPeriod, type Mu, type TddPattern } from "./nr";
import type { SsbConfig } from "./ssb";
import { validateWaveform } from "./validate";

function fieldsOf(wf: Waveform) {
  return validateWaveform(wf).findings.map((f) => f.field);
}

describe("carrier validation (CONFIG.request)", () => {
  it("accepts a well-formed carrier", () => {
    expect(validateWaveform(makeWaveform()).errors).toBe(0);
  });

  it("rejects extended CP outside µ=2", () => {
    const wf = makeWaveform([], { config: makeConfig({ cyclicPrefix: "extended", mu: 1 }) });
    expect(fieldsOf(wf)).toContain("cyclicPrefix");
  });

  it("accepts extended CP at µ=2", () => {
    const config = makeConfig({ cyclicPrefix: "extended", mu: 2 });
    const wf = makeWaveform([], { config, bwps: makeBwps(config) });
    expect(fieldsOf(wf)).not.toContain("cyclicPrefix");
  });

  it("rejects a BWP that overruns the carrier", () => {
    const wf = makeWaveform();
    wf.bwps = wf.bwps.map((b) => (b.link === "DL" ? { ...b, startRb: 40, numRb: 20 } : b));
    expect(fieldsOf(wf)).toContain("locationAndBandwidth");
  });

  it("refuses channels in a bandwidth part of another numerology, and not the part itself", () => {
    const report = (slots: Slot[], change: Partial<Bwp>) => {
      const wf = makeWaveform(slots);
      return validateWaveform({ ...wf, bwps: wf.bwps.map((b) => (b.link === "DL" ? { ...b, ...change } : b)) });
    };
    const used = [makeSlot(0, "D", [alloc("PDCCH", { id: "c" })])];
    const said = (r: ReturnType<typeof report>) => r.findings.filter((f) => f.field === "subcarrierSpacing").map((f) => f.severity);
    expect(said(report([], { mu: 0 }))).toEqual([]);
    expect(said(report(used, {}))).toEqual([]);
    expect(said(report(used, { mu: 0 }))).toEqual(["error"]);
    expect(said(report(used, { cyclicPrefix: "extended" }))).toEqual(["error"]);
    expect(report(used, { mu: 0 }).generatable).toBe(false);
  });

  it("warns when a link has no bandwidth part", () => {
    const wf = makeWaveform();
    wf.bwps = wf.bwps.filter((b) => b.link === "DL");
    expect(fieldsOf(wf)).toContain("BWP");
  });
});

describe("slot direction and placement", () => {
  it("rejects a DL channel in an uplink slot", () => {
    const wf = makeWaveform([makeSlot(0, "U", [alloc("PDCCH")])]);
    expect(fieldsOf(wf)).toContain("slotDirection");
  });

  it("rejects an allocation outside the special-slot window", () => {
    const pdsch = alloc("PDSCH", { startSymbol: 0, numSymbols: 14, scheduledBy: "x" });
    const wf = makeWaveform([makeSlot(3, "S", [pdsch])]); // the last two symbols are uplink
    expect(fieldsOf(wf)).toContain("StartSymbolIndex");
    const flexible = { ...pdsch, numSymbols: 12 };
    expect(fieldsOf(makeWaveform([makeSlot(3, "S", [flexible])]))).not.toContain("StartSymbolIndex");
  });

  it("gives a device time to turn around (TS 38.211 §4.3.2)", () => {
    const found = (rnti: number, startSymbol: number) => {
      const down = alloc("PDSCH", { id: "d", startSymbol: 0, numSymbols: 11, numRb: 10, params: { rnti: 7 } });
      const up = alloc("PUCCH", { id: "u", startSymbol, numSymbols: 14 - startSymbol, startRb: 0, numRb: 1, params: { rnti } });
      return validateWaveform(makeWaveform([makeSlot(3, "S", [down, up])])).findings
        .filter((f) => f.allocationId === "u" && f.message.includes("change direction")).map((f) => f.severity);
    };
    expect(found(7, 12)).toEqual([]);
    expect(found(7, 11)).toEqual(["error"]);
    expect(found(8, 11)).toEqual(["warning"]);
    expect(found(8, 10)).toEqual(["warning"]);
  });

  it("rejects an allocation that overruns its BWP", () => {
    const wf = makeWaveform();
    wf.bwps = wf.bwps.map((b) => (b.link === "DL" ? { ...b, numRb: 24 } : b));
    const dl = wf.bwps.find((b) => b.link === "DL")!;
    wf.slots = [makeSlot(0, "D", [alloc("PDCCH", { startRb: 18, numRb: 12, bwpId: dl.id })])];
    expect(fieldsOf(wf)).toContain("rbStart/rbSize");
  });
});

describe("PDCCH / CORESET rules", () => {
  const pdcchIn = (params: Record<string, string | number>, numRb = 12, numSymbols = 2) =>
    makeWaveform([
      makeSlot(0, "D", [alloc("PDCCH", { startSymbol: 0, numSymbols, startRb: 0, numRb, params })]),
    ]);

  it("rejects an aggregation level the CORESET cannot hold", () => {
    // 12 RB x 2 sym = 24 REG = 4 CCE; AL16 needs 16.
    expect(fieldsOf(pdcchIn({ aggregationLevel: 16, coresetDuration: 2 }))).toContain("CceIndex");
  });

  it("rejects a CCE index past the end of the CORESET", () => {
    expect(fieldsOf(pdcchIn({ aggregationLevel: 4, coresetDuration: 2, cceStart: 4 }))).toContain("CceIndex");
  });

  it("accepts a CORESET that exactly fits its aggregation level", () => {
    const report = validateWaveform(pdcchIn({ aggregationLevel: 4, coresetDuration: 2, cceStart: 0 }));
    expect(report.findings.filter((f) => f.field === "AggregationLevel")).toHaveLength(0);
    expect(report.findings.filter((f) => f.field === "CceIndex")).toHaveLength(0);
  });

  it("warns when the CCE index is not on an aggregation-level boundary", () => {
    // 24 RB x 2 sym = 8 CCE, so AL4 at CCE 2 fits but is misaligned.
    const wf = pdcchIn({ aggregationLevel: 4, coresetDuration: 2, cceStart: 2 }, 24);
    expect(validateWaveform(wf).findings.some((f) => f.field === "CceIndex" && f.severity === "warning")).toBe(true);
  });

  it("rejects an interleaver size that does not divide the bundle count", () => {
    // 12 RB x 2 sym = 24 REG / bundle 6 = 4 bundles; interleaver 3 does not divide 4.
    const wf = pdcchIn({ aggregationLevel: 4, coresetDuration: 2, regBundleSize: 6, interleaverSize: 3 });
    expect(fieldsOf(wf)).toContain("interleaverSize");
  });

  it("rejects a REG bundle size illegal for the CORESET duration", () => {
    // Duration 2 permits bundle size 2 or 6 only.
    const wf = pdcchIn({ aggregationLevel: 4, coresetDuration: 2, regBundleSize: 3, interleaverSize: 2 });
    expect(fieldsOf(wf)).toContain("regBundleSize");
  });
});

describe("PDCCHs sharing a slot", () => {
  /** A PDCCH with one DCI, and the PDSCH that makes it carry it. */
  const pair = (id: string, params: Record<string, string | number>, dataRb: number, startRb = 0) => [
    alloc("PDCCH", { id, startSymbol: 0, numSymbols: 2, startRb, numRb: 24, params: { coresetRb: 24, coresetDuration: 2, aggregationLevel: 2, ...params } }),
    alloc("PDSCH", { id: `${id}-data`, startSymbol: 2, numSymbols: 12, startRb: dataRb, numRb: 10, scheduledBy: id, params: { mcs: 5 } }),
  ];
  const collides = (first: Record<string, string | number>, second: Record<string, string | number>, startRb = 0) =>
    validateWaveform(makeWaveform([makeSlot(0, "D", [...pair("a", first, 0), ...pair("b", second, 20, startRb)])]))
      .findings.some((f) => f.severity === "error" && f.message.includes("PDCCH overlaps another PDCCH"));

  it("allows overlapping CORESETs while the PDCCHs keep apart", () => {
    expect(collides({ cceStart: 0 }, { cceStart: 2 })).toBe(false);
    expect(collides({ cceStart: 0 }, { cceStart: 0 })).toBe(true);
  });

  it("follows the interleaver to the blocks really used", () => {
    // 48 REGs in 8 bundles, R = 2: CCEs 0 and 1 are bundles 0 and 4, blocks 0-2 and 12-14.
    // Not interleaved, CCEs 4 and 5 are blocks 12-17.
    const plain = { cceRegMappingType: "nonInterleaved" };
    expect(collides({ cceStart: 0 }, { ...plain, cceStart: 4 })).toBe(true);
    expect(collides({ cceStart: 0 }, { ...plain, cceStart: 2 })).toBe(false);
  });

  it("counts the wide DMRS of allContiguousRBs (TS 38.211 §7.4.1.3.2)", () => {
    expect(collides({ cceStart: 0, precoderGranularity: "allContiguousRBs" }, { cceStart: 2 })).toBe(true);
  });
});

describe("what goes with the carrier's frequency", () => {
  const TDD = { periodicityMs: 5, nrofDownlinkSlots: 3, nrofDownlinkSymbols: 10, nrofUplinkSlots: 1, nrofUplinkSymbols: 2 };
  const at = (carrierFreqMHz: number, mu: Mu, more: Partial<Waveform["config"]> = {}, ssb: Partial<SsbConfig> = {}) => {
    const config = makeConfig({ carrierFreqMHz, mu, tddPattern: TDD, ...more });
    return fieldsOf(makeWaveform([], { config, bwps: makeBwps(config), ssb: { ...ssbOff, startRb: 10, ...ssb } }));
  };

  it("is the subcarrier spacing (TS 38.104 §5.3.2)", () => {
    expect(at(60_000, 5)).not.toContain("subcarrierSpacing");
    expect(at(60_000, 6)).not.toContain("subcarrierSpacing");
    expect(at(28_000, 5)).toContain("subcarrierSpacing");
    expect(at(3500, 3)).toContain("subcarrierSpacing");
    expect(at(28_000, 4)).toContain("subcarrierSpacing"); // 240 kHz is for an SSB only
  });

  it("is the SSB case", () => {
    expect(at(60_000, 5, {}, { enabled: true, ssbCase: "F" })).toEqual(at(60_000, 5));
    expect(at(28_000, 3, {}, { enabled: true, ssbCase: "F" })).toContain("ssbSubcarrierSpacing");
    expect(at(60_000, 3, {}, { enabled: true, ssbCase: "E" })).toContain("ssbSubcarrierSpacing");
  });

  it("is the TDD period", () => {
    const field = "dl-UL-TransmissionPeriodicity";
    expect(at(3500, 0, { tddPattern: { ...TDD, periodicityMs: 2.5 } })).toContain(field);
    expect(at(60_000, 6, { tddPattern: { ...TDD, periodicityMs: 10 } })).toContain(field);
    expect(at(60_000, 6, { tddPattern: { ...TDD, periodicityMs: 0.625 } })).not.toContain(field);
    expect(at(3500, 0, { duplexMode: "FDD", tddPattern: { ...TDD, periodicityMs: 2.5 } })).not.toContain(field);
  });

  it("starts the TDD pattern with an even frame", () => {
    const field = "dl-UL-TransmissionPeriodicity";
    const pattern = (periodicityMs: number) => fillTddPeriod(periodicityMs, 1);
    expect(at(3500, 1, { tddPattern: pattern(3) })).toContain(field);
    expect(at(3500, 1, { tddPattern: pattern(3), tddPattern2: pattern(2) })).not.toContain(field);
    expect(at(3500, 1, { tddPattern: pattern(4), tddPattern2: pattern(2) })).toContain(field);
  });

  it("fits the slots and symbols of a TDD pattern in its period", () => {
    const fields = (patch: Partial<TddPattern>) => at(3500, 1, { tddPattern: { ...fillTddPeriod(5, 1), ...patch } });
    expect(fields({})).not.toContain("nrofDownlinkSlots/nrofUplinkSlots");
    expect(fields({ nrofDownlinkSlots: 9, nrofUplinkSlots: 2 })).toContain("nrofDownlinkSlots/nrofUplinkSlots");
    expect(fields({ nrofDownlinkSlots: 8, nrofUplinkSlots: 2 })).toContain("nrofDownlinkSymbols/nrofUplinkSymbols");
    expect(fields({ nrofDownlinkSymbols: 10, nrofUplinkSymbols: 5 })).toContain("nrofDownlinkSymbols/nrofUplinkSymbols");
    expect(fields({ nrofDownlinkSlots: 6, nrofDownlinkSymbols: 10, nrofUplinkSymbols: 5 })).not.toContain("nrofDownlinkSymbols/nrofUplinkSymbols");
  });

  it("allows a device one PDSCH and one PUSCH per slot at 480 and 960 kHz", () => {
    const fields = (carrierFreqMHz: number, mu: Mu, direction: "D" | "U", rntis: number[]) => {
      const config = makeConfig({ carrierFreqMHz, mu, tddPattern: TDD });
      const type = direction === "D" ? "PDSCH" : "PUSCH";
      const channels = rntis.map((rnti, i) => alloc(type, { id: `${type}${i}`, startRb: 12 * i, numRb: 10, params: { rnti } }));
      return fieldsOf(makeWaveform([makeSlot(0, direction, channels)], { config, bwps: makeBwps(config) }));
    };
    for (const direction of ["D", "U"] as const) {
      expect(fields(60_000, 5, direction, [7, 7])).toContain("rnti");
      expect(fields(60_000, 5, direction, [7, 8])).not.toContain("rnti");
      expect(fields(60_000, 3, direction, [7, 7])).not.toContain("rnti");
    }
  });

  it("leaves no PRS at 480 kHz (TS 38.214 §5.1.6.5)", () => {
    const withPrs = (carrierFreqMHz: number, mu: Mu) => {
      const config = makeConfig({ carrierFreqMHz, mu, tddPattern: TDD });
      const slots = [makeSlot(0, "D", [alloc("PRS", { numSymbols: 4, numRb: 24 })])];
      return validateWaveform(makeWaveform(slots, { config, bwps: makeBwps(config) }));
    };
    expect(withPrs(28_000, 3).errors).toBe(0);
    expect(withPrs(60_000, 5).findings.map((f) => f.message)).toContain("There is no PRS at 480 kHz (TS 38.214 §5.1.6.5).");
  });
});

describe("where the MIB says SIB1 is", () => {
  const problem = (space: Partial<Waveform["si"]["sib1"]["searchSpace0"]>) => {
    const wf = makeWaveform([], { ssb: { ...ssbOff, enabled: true, startRb: 10 } });
    const sib1 = { ...wf.si.sib1, enabled: true, searchSpace0: { ...wf.si.sib1.searchSpace0, ...space } };
    return fieldsOf({ ...wf, si: { ...wf.si, sib1 } }).includes("searchSpaceZero");
  };

  it("has to be a row of the table", () => {
    expect(problem({})).toBe(false);
    expect(problem({ M: 0.5, nSlots: 2, firstSymbol: 2 })).toBe(false);
    expect(problem({ M: 0.5, nSlots: 2, firstSymbol: 0 })).toBe(true);
    expect(problem({ O: 3 })).toBe(true);
  });

  it("has to be a CORESET#0 of the table, inside the carrier", () => {
    const field = (patch: Partial<Coreset0>) => {
      const wf = makeWaveform([], { ssb: { ...ssbOff, enabled: true, startRb: 10 } });
      const sib1 = { ...wf.si.sib1, enabled: true, coreset0: { ...wf.si.sib1.coreset0, ...patch } };
      return fieldsOf({ ...wf, si: { ...wf.si, sib1 } }).includes("controlResourceSetZero");
    };
    expect(field({ rbOffset: 4 })).toBe(false);
    expect(field({ rbOffset: 5 })).toBe(true);
    expect(field({ nRb: 48, rbOffset: 0 })).toBe(true);
    expect(field({ nRb: 48, rbOffset: 12 })).toBe(true); // 2 blocks below the carrier
  });
});

describe("where an SSB may be (TS 38.211 §7.4.3.1)", () => {
  const findings = (patch: Partial<SsbConfig>, config: Partial<Waveform["config"]> = {}, sib1 = false) => {
    const wf = makeWaveform();
    const cell = { ...wf.config, ...config };
    const ssb = { ...ssbOff, enabled: true, startRb: 10, ...patch };
    const si = siForCell({ ...wf.si, sib1: { ...wf.si.sib1, enabled: sib1 } }, { config: cell, ssb: wf.ssb }, { config: cell, ssb });
    return validateWaveform({ ...wf, config: cell, si, ssb })
      .findings.filter((f) => f.severity === "error").map((f) => f.field);
  };

  it("takes another spacing than the carrier's, and any k_SSB", () => {
    expect(findings({})).toEqual([]);
    expect(findings({ kSsb: 3 })).toEqual([]);
    expect(findings({ ssbCase: "A", kSsb: 23 })).toEqual([]);
  });

  it("begins in the common resource block it is counted from", () => {
    expect(findings({ kSsb: 24 })).toEqual(["ssb-SubcarrierOffset"]);
    expect(findings({ ssbCase: "A", kSsb: 12 }, { mu: 0, duplexMode: "FDD" })).toEqual(["ssb-SubcarrierOffset"]);
  });

  it("is counted from a whole common resource block", () => {
    expect(findings({ startRb: 10.5 })).toEqual(["ssbOffsetPointA"]);
    expect(findings({ startRb: 10.25 }, { mu: 2 })).toEqual([]);
  });

  it("fits in the carrier with its offset", () => {
    const { nRB } = makeWaveform().config;
    expect(findings({ startRb: nRB - 20 })).toEqual([]);
    expect(findings({ startRb: nRB - 20, kSsb: 1 })).toEqual(["ssbOffsetPointA"]);
    expect(findings({ startRb: nRB - 10, ssbCase: "A" })).toEqual([]);
  });

  it("points to SIB1 at the spacings TS 38.213 §13 has tables for", () => {
    expect(findings({ ssbCase: "A" }, {}, true)).not.toContain("controlResourceSetZero");
    expect(findings({ ssbCase: "A" }, { mu: 2 }, true)).toContain("controlResourceSetZero");
  });
});

describe("PDSCH rules", () => {
  function withPdsch(params: Record<string, string | number | boolean>, numRb = 40, numSymbols = 12) {
    const pdcch = alloc("PDCCH", { id: "pdcch1", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 12 });
    const pdsch = alloc("PDSCH", {
      id: "pdsch1", startSymbol: 2, numSymbols, startRb: 0, numRb, scheduledBy: "pdcch1", params,
    });
    return makeWaveform([makeSlot(0, "D", [pdcch, pdsch])]);
  }

  it("accepts an ordinary PDSCH", () => {
    expect(validateWaveform(withPdsch({ mcs: 16 })).errors).toBe(0);
  });

  it("accepts both mapping types and both DM-RS lengths", () => {
    for (const mappingType of ["A", "B"]) {
      for (const dmrsMaxLength of [1, 2]) {
        expect(validateWaveform(withPdsch({ mcs: 16, mappingType, dmrsMaxLength })).errors).toBe(0);
      }
    }
  });

  it("allows one additional position at most with maxLength len2 (TS 38.214 §5.1.6.2)", () => {
    expect(fieldsOf(withPdsch({ mcs: 16, dmrsMaxLength: 2, dmrsAddPos: 2 }))).toContain("dmrsAddPos");
    expect(fieldsOf(withPdsch({ mcs: 16, dmrsMaxLength: 1, dmrsAddPos: 2 }))).not.toContain("dmrsAddPos");
  });

  it("rejects an unscheduled PDSCH", () => {
    const pdsch = alloc("PDSCH", { id: "p", startSymbol: 2, numSymbols: 12, numRb: 40 });
    expect(fieldsOf(makeWaveform([makeSlot(0, "D", [pdsch])]))).toContain("PDCCH");
  });

  it("rejects an effective code rate above 0.95", () => {
    // TBS is computed on the *nominal* RE count, but the PDSCH is rate-matched
    // around the CORESET. A large CORESET plus MCS 28 (R=0.926) pushes the
    // effective rate past the 0.95 limit while the TBS itself stays valid.
    const pdcch = alloc("PDCCH", {
      id: "pdcch1", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 48,
      params: { aggregationLevel: 16, coresetDuration: 2, cceStart: 0, regBundleSize: 6, interleaverSize: 2 },
    });
    const pdsch = alloc("PDSCH", {
      id: "pdsch1", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 51, scheduledBy: "pdcch1",
      params: { mcs: 28, mcsTable: "64QAM", dmrsAddPos: 1 },
    });
    const wf = makeWaveform([makeSlot(0, "D", [pdcch, pdsch])]);
    const report = validateWaveform(wf);
    expect(report.findings.map((f) => f.field)).toContain("targetCodeRate");
    // The transport block itself is fine — only the rate-matched capacity is not.
    expect(report.findings.map((f) => f.field)).not.toContain("TBSize");
  });

  it("rejects a payload larger than the transport block", () => {
    const wf = withPdsch({ mcs: 0, data: "ab".repeat(4000) }, 4, 2);
    expect(validateWaveform(wf).findings.some((f) => f.pdu === "TX_Data.request")).toBe(true);
  });

  it("rejects non-hex payload", () => {
    const wf = withPdsch({ mcs: 16, data: "zzzz" });
    expect(validateWaveform(wf).findings.some((f) => f.pdu === "TX_Data.request")).toBe(true);
  });

  it("rejects five layers of type 1 DMRS without a second DMRS symbol", () => {
    // TS 38.212 Table 7.3.1.2.2-1 has no two-codeword column: type 1 has four ports per symbol.
    expect(fieldsOf(withPdsch({ mcs: 16, numLayers: 5 }))).toContain("dmrsPorts");
  });

  it("rejects more layers than the CDM groups without data can carry DMRS for", () => {
    // Ports 2-3 are in CDM group 1; with one group reserved, data lands on them.
    const bad = validateWaveform(withPdsch({ mcs: 16, numLayers: 4, dmrsCdmGroups: 1 }));
    expect(bad.findings.some((f) => f.field === "dmrsCdmGroups" && f.severity === "error")).toBe(true);
    expect(bad.generatable).toBe(false);

    const fieldsAt = (numLayers: number, dmrsCdmGroups: number) =>
      fieldsOf(withPdsch({ mcs: 16, numLayers, dmrsCdmGroups }));
    expect(fieldsAt(4, 2)).not.toContain("dmrsCdmGroups");
    expect(fieldsAt(2, 1)).not.toContain("dmrsCdmGroups");
  });
});

describe("grants", () => {
  const FALLBACK = { dmrsAddPos: 2, dmrsCdmGroups: 2 };
  /** A PDCCH in slot 0 and what it schedules `k` slots later, in FDD so that both links are open. */
  const wf = (format: string, k: number, params: Record<string, string | number | boolean> = {}, control: Record<string, string | number> = {}) => {
    const up = format.startsWith("0");
    const config = makeConfig({ duplexMode: "FDD" });
    const slots = Array.from({ length: k + 1 }, (_, i) => makeSlot(i, "F", []));
    slots[0].allocations.push(alloc("PDCCH", { id: "c", numSymbols: 2, numRb: 48, params: { coresetRb: 48, coresetDuration: 2, dciFormat: format, ...control } }));
    slots[k].allocations.push(alloc(up ? "PUSCH" : "PDSCH", {
      id: "d", scheduledBy: "c", startSymbol: up ? 0 : 2, numSymbols: up ? 14 : 12, numRb: 8, params: { rnti: 9, mcs: 5, ...FALLBACK, ...params },
    }));
    return makeWaveform(slots, { config });
  };
  const found = (w: Waveform, severity: "error" | "warning") =>
    validateWaveform(w).findings.filter((f) => f.severity === severity).map((f) => f.field);

  it("lets a PDCCH schedule its own slot and later ones", () => {
    for (const [format, k] of [["1_1", 0], ["1_1", 3], ["1_2", 1], ["0_0", 2], ["0_1", 2], ["0_2", 2]] as const) {
      expect([format, k, found(wf(format, k), "error")]).toEqual([format, k, []]);
    }
    expect(found(wf("1_1", 33), "error")).toContain("K0");
    const reversed = wf("1_1", 1);
    reversed.slots = [{ ...reversed.slots[0], allocations: reversed.slots[1].allocations }, { ...reversed.slots[1], allocations: reversed.slots[0].allocations }];
    expect(found(reversed, "error")).toContain("PDCCH");
  });

  it("takes a PDSCH without a PDCCH for semi-persistent scheduling", () => {
    const alone = makeWaveform([makeSlot(0, "D", [alloc("PDSCH", { startSymbol: 2, numSymbols: 12 })])]);
    expect(found(alone, "error")).toEqual([]);
    expect(found(alone, "warning")).toContain("PDCCH");
  });

  it("warns when a device has no time to prepare its PUSCH", () => {
    // N2 = 12 symbols at 30 kHz: 14 − 2 after the PDCCH are enough only if the first PUSCH symbol has DM-RS alone.
    expect(found(wf("0_1", 1), "warning")).toContain("K2");
    expect(found(wf("0_1", 1, { mappingType: "B", dmrsAddPos: 1 }), "warning")).not.toContain("K2");
    expect(found(wf("0_1", 2), "warning")).not.toContain("K2");
  });

  it("holds a 0_0 to what it cannot say", () => {
    expect(found(wf("0_0", 2, { numLayers: 2 }), "error")).toContain("numLayers");
    expect(found(wf("0_0", 2, { nSCID: 1 }), "error")).toContain("nSCID");
    expect(found(wf("0_0", 2, { dmrsAddPos: 1 }), "error")).toContain("dmrsAddPos");
    // With hopping the device assumes one more symbol per hop, not two.
    expect(found(wf("0_0", 2, { dmrsAddPos: 1, freqHopping: true, secondHopPrb: 25 }), "error")).toEqual([]);
    // Two of its eleven bits say where the second hop is: 51·19 needs ten.
    const wide = wf("0_0", 2, { dmrsAddPos: 1, freqHopping: true, secondHopPrb: 25 });
    wide.slots[2].allocations[0].numRb = 20;
    expect(found(wide, "error")).toEqual(["rbStart/rbSize"]);
    expect(found(wf("0_1", 2, { numLayers: 2 }), "error")).toEqual([]);
  });

  it("keeps formats to the search spaces they are monitored in", () => {
    expect(found(wf("1_1", 0, {}, { searchSpaceType: "common-Type3" }), "error")).toContain("searchSpaceType");
    expect(found(wf("1_2", 0, {}, { searchSpaceType: "common-Type3" }), "error")).toContain("searchSpaceType");
    const group = (dciFormat: string, searchSpaceType: string) =>
      makeWaveform([makeSlot(0, "D", [alloc("PDCCH", { numSymbols: 2, numRb: 48, params: { coresetRb: 48, coresetDuration: 2, dciFormat, searchSpaceType, dciBits: "1010" } })])]);
    expect(found(group("2_0", "ue-Specific"), "error")).toContain("searchSpaceType");
    expect(found(group("2_0", "common-Type3"), "error")).toEqual([]);
    expect(found(group("2_7", "common-Type2A"), "error")).toEqual([]);
  });

  it("does not take a PDCCH with written-out bits for the grant of a channel", () => {
    expect(found(wf("1_0", 0, {}, { dciContent: "bits", dciBits: "1".repeat(37) }), "error")).toContain("PDCCH");
  });
});

describe("PUCCH rules", () => {
  const pucchWf = (params: Record<string, string | number>, numSymbols = 4, numRb = 1) =>
    makeWaveform([
      makeSlot(0, "U", [alloc("PUCCH", { startSymbol: 0, numSymbols, startRb: 0, numRb, params })]),
    ]);

  it("rejects a PUCCH carrying no UCI", () => {
    expect(fieldsOf(pucchWf({ format: 1, harqAckBitLen: 0, srBitLen: 0 }))).toContain("UCI");
  });

  it("rejects more than 2 UCI bits on format 0/1", () => {
    expect(fieldsOf(pucchWf({ format: 1, harqAckBitLen: 8 }))).toContain("FormatType");
  });

  it("rejects a symbol count illegal for the format", () => {
    // Format 1 spans 4..14 symbols.
    expect(fieldsOf(pucchWf({ format: 1, harqAckBitLen: 1 }, 2))).toContain("NrOfSymbols");
  });

  it("rejects a multi-PRB format 0/1", () => {
    expect(fieldsOf(pucchWf({ format: 1, harqAckBitLen: 1 }, 4, 4))).toContain("prbSize");
  });

  it("accepts a well-formed format 1", () => {
    expect(validateWaveform(pucchWf({ format: 1, harqAckBitLen: 1 })).errors).toBe(0);
  });
});

describe("uplink channel rules", () => {
  it("rejects multi-layer DFT-s-OFDM PUSCH", () => {
    const wf = makeWaveform([
      makeSlot(0, "U", [alloc("PUSCH", { params: { transformPrecoding: true, numLayers: 2 } })]),
    ]);
    expect(fieldsOf(wf)).toContain("transformPrecoding");
  });

  it("rejects an SRS comb offset at or above the comb size", () => {
    const wf = makeWaveform([
      makeSlot(0, "U", [alloc("SRS", { startSymbol: 13, numSymbols: 1, params: { combSize: 2, combOffset: 3 } })]),
    ]);
    expect(fieldsOf(wf)).toContain("combOffset");
  });

});

describe("PRACH rules", () => {
  type Prach = Partial<ReturnType<typeof defaultPrachConfig>>;
  const withPrach = (patch: Prach, slots: Slot[] = [], more: Partial<Waveform> = {}) =>
    makeWaveform(slots, { prach: { ...defaultPrachConfig(), enabled: true, ...patch }, ...more });
  const fdd = { config: makeConfig({ duplexMode: "FDD" }) };
  const slots = (n: number) => Array.from({ length: n }, (_, i) => makeSlot(i));

  it("accepts the default configuration", () => {
    expect(validateWaveform(withPrach({})).findings).toEqual([]);
  });

  it("knows how many configurations there are", () => {
    expect(fieldsOf(withPrach({ configurationIndex: 262 }))).toEqual([]);
    expect(fieldsOf(withPrach({ configurationIndex: 263 }))).toContain("prach-ConfigurationIndex");
    expect(fieldsOf(withPrach({ configurationIndex: 256 }, [], fdd))).toContain("prach-ConfigurationIndex");
  });

  it("rejects a root index beyond the sequence length", () => {
    // Row 27 is a long preamble of 839 elements, row 159 a short one of 139.
    expect(fieldsOf(withPrach({ rootSequenceIndex: 138 }))).toContain("prach-RootSequenceIndex");
    expect(fieldsOf(withPrach({ configurationIndex: 27, rootSequenceIndex: 837 }))).toEqual([]);
    expect(fieldsOf(withPrach({ configurationIndex: 27, rootSequenceIndex: 838 }))).toContain("prach-RootSequenceIndex");
    expect(fieldsOf(withPrach({ sequenceLength: 571, rootSequenceIndex: 569 }))).toEqual([]);
  });

  it("rejects spacings that do not exist", () => {
    expect(fieldsOf(withPrach({ scsKhz: 60 }))).toContain("msg1-SubcarrierSpacing");
    expect(fieldsOf(withPrach({ sequenceLength: 1151 }))).toContain("msg1-SubcarrierSpacing");
    // A long preamble has its own.
    expect(fieldsOf(withPrach({ configurationIndex: 27, scsKhz: 60 }))).toEqual([]);
  });

  it("rejects cyclic shifts that do not exist", () => {
    expect(fieldsOf(withPrach({ restrictedSetConfig: "typeA" }))).toContain("restrictedSetConfig");
    const long = { configurationIndex: 27, restrictedSetConfig: "typeB" as const };
    expect(fieldsOf(withPrach({ ...long, zeroCorrelationZoneConfig: 12 }))).toEqual([]);
    expect(fieldsOf(withPrach({ ...long, zeroCorrelationZoneConfig: 13 }))).toContain("zeroCorrelationZoneConfig");
  });

  it("rejects preambles that overrun the uplink BWP", () => {
    // Eight of 12 RB need 96; the carrier has 51.
    expect(fieldsOf(withPrach({ msg1Fdm: 8 }))).toContain("msg1-FrequencyStart");
    expect(fieldsOf(withPrach({ msg1Fdm: 4, msg1FrequencyStart: 3 }))).toEqual([]);
    expect(fieldsOf(withPrach({ msg1Fdm: 4, msg1FrequencyStart: 4 }))).toContain("msg1-FrequencyStart");
  });

  it("needs an RB set for each preamble of 571 elements", () => {
    const config = makeConfig({ nRB: 273, bandwidthMHz: 100 });
    const on = (patch: object) => validateWaveform(withPrach({ sequenceLength: 571, ...patch }, [], { config, bwps: makeBwps(config) })).findings;
    expect(on({ msg1Fdm: 2 })).toEqual([]);
    expect(on({ msg1Fdm: 8 })).toMatchObject([{ field: "msg1-FrequencyStart" }]);
  });

  it("warns when no preamble is sent, and says why", () => {
    const [never] = validateWaveform(withPrach({}, slots(10))).findings;
    expect(never).toMatchObject({ severity: "warning", field: "prach-ConfigurationIndex" });
    expect(never.message).toContain("no occasion in slots 0 to 9");
    // Row 155 is subframe 1, whose second slot is the pattern's special one: B4 from symbol 0 meets its downlink.
    const [lost] = validateWaveform(withPrach({ configurationIndex: 155 }, slots(5))).findings;
    expect(lost.message).toContain("all 1 occasions");
  });

  it("warns when the waveform ends before a preamble does", () => {
    // Format 2 in subframe 5 lasts from slot 10 to slot 16.
    const at = (n: number) => fieldsOf(withPrach({ configurationIndex: 59 }, slots(n), fdd));
    expect(at(16)).toEqual(["prach-ConfigurationIndex"]);
    expect(at(17)).toEqual([]);
  });

  it("warns about a channel on the blocks of a preamble", () => {
    const pusch = (startRb: number) => alloc("PUSCH", { startRb, numRb: 6, startSymbol: 0, numSymbols: 14 });
    const at = (startRb: number, index: number) => {
      const all = slots(20).map((s) => (s.index === index ? { ...s, allocations: [pusch(startRb)] } : s));
      return validateWaveform(withPrach({ configurationIndex: 59, msg1FrequencyStart: 10 }, all, fdd)).findings.map((f) => f.message);
    };
    // Three blocks from 10, up to slot 16.
    expect(at(12, 15)).toEqual([expect.stringContaining("shares resource blocks with a preamble")]);
    expect(at(13, 15)).toEqual([]);
    expect(at(12, 17)).toEqual([]);
  });
});

describe("collisions", () => {

  it("does not flag PDSCH against its own CORESET — that is rate matching", () => {
    const pdcch = alloc("PDCCH", { id: "c", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 12 });
    const pdsch = alloc("PDSCH", {
      id: "d", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 51, scheduledBy: "c", params: { mcs: 16 },
    });
    const wf = makeWaveform([makeSlot(0, "D", [pdcch, pdsch])]);
    expect(validateWaveform(wf).findings.filter((f) => f.message.includes("overlaps"))).toHaveLength(0);
  });

  it("lets only a C-RNTI grant share blocks with a CORESET (TS 38.214 §5.1.4)", () => {
    const pdcch = alloc("PDCCH", { id: "c", startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 12 });
    const overlaps = (rntiType: string) => {
      const pdsch = alloc("PDSCH", {
        id: "d", startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 51, scheduledBy: "c", params: { mcs: 4, rntiType },
      });
      const { findings } = validateWaveform(makeWaveform([makeSlot(0, "D", [pdcch, pdsch])]));
      return findings.some((f) => f.message.includes("does not rate match around"));
    };
    expect(overlaps("C-RNTI")).toBe(false);
    for (const other of ["TC-RNTI", "RA-RNTI", "MsgB-RNTI"]) expect(overlaps(other), other).toBe(true);
  });

  it("flags a control channel colliding with SSB", () => {
    const ssb: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0 };
    // Case C at µ=1 puts SSB #0 at slot 0 symbol 2, RB 0..19.
    const pdcch = alloc("PDCCH", { startSymbol: 0, numSymbols: 3, startRb: 0, numRb: 12 });
    const wf = makeWaveform([makeSlot(0, "D", [pdcch])], { ssb });
    expect(validateWaveform(wf).findings.some((f) => f.message.includes("collides with SSB"))).toBe(true);
  });
});

describe("report rollup", () => {
  it("separates errors from warnings and gates generatability on errors only", () => {
    const wf = makeWaveform([makeSlot(0, "U", [alloc("PDCCH")])]);
    const report = validateWaveform(wf);
    expect(report.errors).toBeGreaterThan(0);
    expect(report.generatable).toBe(false);
    expect(report.errors + report.warnings).toBe(report.findings.length);
  });

  it("labels every finding with the FAPI PDU it maps to", () => {
    const wf = makeWaveform([makeSlot(0, "U", [alloc("PDCCH")])]);
    for (const f of validateWaveform(wf).findings) {
      expect(f.pdu).toBeTruthy();
      expect(f.message.length).toBeGreaterThan(0);
    }
  });
});

describe("broadcast on uplink symbols (TS 38.213 §11.1)", () => {
  // DDDSU at 30 kHz: slot 3 ends in two uplink symbols and slot 4 is uplink.
  const config = makeConfig({ nRB: 51, carrierFreqMHz: 3500 });
  const slots = ["D", "D", "D", "S", "U", "D", "D", "D", "S", "U"].map((d, i) => makeSlot(i, d as Slot["direction"]));
  const messages = (sent: number) => {
    const si = defaultSiConfig(config);
    si.sib1.enabled = true;
    const ssb: SsbConfig = { ...ssbOff, enabled: true, startRb: 15, positionsInBurst: Array.from({ length: 8 }, (_, i) => i < sent) };
    return validateWaveform({ ...makeWaveform(slots), config, ssb, si })
      .findings.filter((f) => f.message.includes("uplink symbols"))
      .map((f) => [f.slotIndex, f.message.split(" falls")[0]]);
  };

  it("accepts SIB1 that stays inside the downlink slots", () => {
    expect(messages(3)).toEqual([]);
  });

  it("flags SIB1 in the tail of a special slot and in an uplink slot", () => {
    expect(messages(5)).toEqual([[8, "SIB1 (SSB#3)"], [9, "SIB1 (SSB#4)"]]);
  });
});

describe("time-domain allocation and DM-RS placement", () => {
  /** The fields reported for one PDSCH or PUSCH at symbols S to S + L - 1. */
  function at(type: "PDSCH" | "PUSCH", S: number, L: number, params: Record<string, string | number> = {}, extended = false) {
    const config = makeConfig({ nRB: 51, ...(extended ? { mu: 2 as const, cyclicPrefix: "extended" as const } : {}) });
    const pdcch = alloc("PDCCH", { id: "pdcch1", numSymbols: 1, startRb: 0, numRb: 12 });
    const data = alloc(type, { startSymbol: S, numSymbols: L, startRb: 20, numRb: 20, scheduledBy: "pdcch1", params });
    const slot = type === "PDSCH" ? makeSlot(0, "D", [pdcch, data]) : makeSlot(8, "U", [data]);
    const found = fieldsOf(makeWaveform([slot], { config, bwps: makeBwps(config) }));
    return found.filter((f) => f === "startSymbol/numSymbols" || f === "dlDmrsSymbPos");
  }
  // The missing default-table row is a warning under the same name, so only errors are counted.
  function refused(...args: Parameters<typeof at>) {
    const [type, S, L, params, extended] = args;
    const config = makeConfig({ nRB: 51, ...(extended ? { mu: 2 as const, cyclicPrefix: "extended" as const } : {}) });
    const data = alloc(type, { startSymbol: S, numSymbols: L, startRb: 20, numRb: 20, params });
    const slot = makeSlot(type === "PDSCH" ? 0 : 8, type === "PDSCH" ? "D" : "U", [data]);
    return validateWaveform(makeWaveform([slot], { config, bwps: makeBwps(config) })).findings.some(
      (f) => f.severity === "error" && (f.field === "startSymbol/numSymbols" || f.field === "dlDmrsSymbPos"),
    );
  }

  it("holds a PDSCH to TS 38.214 Table 5.1.2.1-1", () => {
    expect(refused("PDSCH", 2, 12)).toBe(false);
    expect(refused("PDSCH", 3, 11)).toBe(true); // S = 3 needs pos3
    expect(refused("PDSCH", 1, 2)).toBe(true); // L >= 3
    expect(refused("PDSCH", 5, 7)).toBe(true);
    expect(refused("PDSCH", 5, 7, { mappingType: "B" })).toBe(false);
    expect(refused("PDSCH", 12, 2, { mappingType: "B", dmrsAddPos: 0 })).toBe(false);
    expect(refused("PDSCH", 0, 14, { mappingType: "B" })).toBe(true); // L <= 13
    expect(refused("PDSCH", 4, 4, { mappingType: "B" }, true)).toBe(false);
    expect(refused("PDSCH", 4, 5, { mappingType: "B" }, true)).toBe(true); // {2, 4, 6} with extended CP
  });

  it("holds a PUSCH to TS 38.214 Table 6.1.2.1-1", () => {
    expect(refused("PUSCH", 0, 14)).toBe(false);
    expect(refused("PUSCH", 1, 10)).toBe(true);
    expect(refused("PUSCH", 0, 3)).toBe(true);
    expect(refused("PUSCH", 13, 1, { mappingType: "B" })).toBe(false);
  });

  it("knows what the text around the position tables rules out (TS 38.211 §7.4.1.1.2)", () => {
    expect(refused("PDSCH", 0, 3)).toBe(false);
    expect(refused("PDSCH", 0, 3, { dmrsTypeAPosition: 3 })).toBe(true); // l_d = 3 needs pos2
    expect(refused("PDSCH", 0, 4, { dmrsMaxLength: 2 })).toBe(false);
    expect(refused("PDSCH", 0, 4, { dmrsMaxLength: 2, dmrsTypeAPosition: 3 })).toBe(true); // so does l_d = 4
    expect(refused("PDSCH", 2, 12, { dmrsAddPos: 3 })).toBe(false);
    expect(refused("PDSCH", 3, 11, { dmrsAddPos: 3, dmrsTypeAPosition: 3 })).toBe(true);
    expect(refused("PDSCH", 4, 4, { mappingType: "B", dmrsMaxLength: 2 })).toBe(true); // single-symbol only
    expect(refused("PDSCH", 2, 12, { mappingType: "B" })).toBe(false); // last on symbol 11
    expect(refused("PDSCH", 1, 13, { mappingType: "B" })).toBe(false); // last on symbol 10
  });

  it("reports nothing for a plain grant", () => {
    expect(at("PDSCH", 2, 12)).toEqual([]);
  });
});

describe("a CORESET that nothing reserves (TS 38.214 §5.1.4.1)", () => {
  // CCE 0 to 3 of 24 blocks over two symbols are blocks 0 to 11.
  const pdcch = (id: string, rnti: number, params = {}) =>
    alloc("PDCCH", { id, numSymbols: 2, startRb: 0, numRb: 24, params: { coresetRb: 24, cceRegMappingType: "nonInterleaved", aggregationLevel: 4, cceStart: 0, rnti, ...params } });
  const pdsch = (startRb: number, numRb: number, scheduledBy = "own") =>
    alloc("PDSCH", { id: "data", startSymbol: 0, numSymbols: 14, startRb, numRb, scheduledBy, params: { rnti: 1, mcs: 4, dmrsAddPos: 1 } });
  const check = (allocations: ReturnType<typeof alloc>[]) => {
    const wf = makeWaveform([makeSlot(0, "D", allocations)]);
    const patterns = fapiProjection(wf).slots[0].dlTti.pdus.flatMap((p) => (p.pduType === "PDSCH" ? p.rateMatchPatterns : []));
    return {
      collisions: validateWaveform(wf).findings.filter((f) => f.severity === "error" && /PDCCH/.test(f.message)).length,
      around: patterns.map((r) => [r.rbStart, r.rbSize]),
    };
  };

  it("leaves a PDSCH all but the blocks of the PDCCH that schedules it", () => {
    expect(check([pdcch("own", 1), pdsch(0, 40)])).toEqual({ collisions: 0, around: [[0, 24]] });
    expect(check([pdcch("own", 1, { rateMatchCoreset: false }), pdsch(0, 40)])).toEqual({ collisions: 0, around: [[0, 12]] });
    expect(check([pdcch("own", 1, { rateMatchCoreset: false }), pdsch(12, 28)])).toEqual({ collisions: 0, around: [] });
  });

  it("refuses one across the PDCCH of another device, which it knows nothing of", () => {
    const own = pdcch("own", 1, { rateMatchCoreset: false });
    const other = pdcch("other", 2, { rateMatchCoreset: false, cceStart: 4 });
    const its = { ...pdsch(40, 10, "other"), id: "its", params: { rnti: 2, mcs: 4, dmrsAddPos: 1 } };
    expect(check([own, other, its, pdsch(0, 40)]).collisions).toBe(1);
    expect(check([own, other, its, pdsch(24, 16)]).collisions).toBe(0);
  });
});

describe("test bits (TS 38.141-1 §4.9.2.3)", () => {
  it("need neither a grant nor a code rate that fits", () => {
    // MCS 28 on 13 symbols without DM-RS beside data would be beyond a code rate of 0.95.
    const pdsch = (params: object) => alloc("PDSCH", { id: "data", startSymbol: 2, numSymbols: 12, numRb: 20, params: { rnti: 0, mcs: 28, dmrsAddPos: 3, ...params } });
    const found = (params: object) => validateWaveform(makeWaveform([makeSlot(0, "D", [pdsch(params)])])).findings.map((f) => f.message);
    expect(found({}).length).toBeGreaterThan(0);
    expect(found({ dataContent: "PN23" })).toEqual([]);
  });

  it("schedule nothing", () => {
    const pdcch = alloc("PDCCH", { id: "p", numSymbols: 2, numRb: 24, params: { coresetRb: 24, aggregationLevel: 1, dciContent: "PN23" } });
    const wf = makeWaveform([makeSlot(0, "D", [pdcch])]);
    expect(validateWaveform(wf).findings).toEqual([]);
    const [pdu] = fapiProjection(wf).slots[0].dlTti.pdus;
    expect(pdu).toMatchObject({ pduType: "PDCCH", dci: [{ Payload: "", PayloadSizeBits: 0, pn23Start: 0 }] });
  });
});
