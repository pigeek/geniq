import { describe, expect, it } from "vitest";
import { fapiProjection, type FapiPdschPdu } from "./fapi";
import { alloc, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import type { Mu } from "./nr";
import {
  defaultSsbCase,
  kSsbRange,
  ssbCandidateFirstSymbols,
  ssbCaseMu,
  ssbCases,
  ssbCountPerBurst,
  ssbLMax,
  ssbLowestSubcarrierMHz,
  ssbOccurrencesForSlot,
  ssbOffsetToPointA,
  ssbBlockedRbs,
  ssbExtent,
  ssbIsOnCarrierGrid,
  ssbSpansForSlot,
  snapSsbStart,
  ssbForCarrier,
  ssbPlacesProblems,
  ssbSymbolsInSlot,
  transmittedSsbs,
  ssbToDataScale,
  type SsbConfig,
} from "./ssb";

describe("L_max by carrier frequency (TS 38.213 §4.1)", () => {
  const at = (carrierFreqMHz: number, duplexMode: "FDD" | "TDD", ssbCase: "A" | "B" | "C" | "D") =>
    ssbLMax({ carrierFreqMHz, duplexMode }, ssbCase);

  it("is 4 up to and including 3 GHz, 8 in the rest of FR1, 64 in FR2", () => {
    for (const ssbCase of ["A", "B"] as const) {
      for (const duplex of ["FDD", "TDD"] as const) {
        expect(at(700, duplex, ssbCase)).toBe(4);
        expect(at(3000, duplex, ssbCase)).toBe(4);
        expect(at(3001, duplex, ssbCase)).toBe(8);
      }
    }
    expect(at(28000, "TDD", "D")).toBe(64);
  });

  it("moves case C to 8 from 1.88 GHz on unpaired spectrum only", () => {
    expect(at(1879, "TDD", "C")).toBe(4);
    expect(at(1880, "TDD", "C")).toBe(8);
    expect(at(2600, "TDD", "C")).toBe(8);
    expect(at(2600, "FDD", "C")).toBe(4);
    expect(at(3000, "FDD", "C")).toBe(4);
    expect(at(3500, "FDD", "C")).toBe(8);
  });
});

describe("candidate SSB first symbols (TS 38.213 §4.1)", () => {
  it("Case A: {2,8} + 14n", () => {
    expect(ssbCandidateFirstSymbols("A", 4)).toEqual([2, 8, 16, 22]);
    expect(ssbCandidateFirstSymbols("A", 8)).toEqual([2, 8, 16, 22, 30, 36, 44, 50]);
  });

  it("Case B: {4,8,16,20} + 28n", () => {
    expect(ssbCandidateFirstSymbols("B", 4)).toEqual([4, 8, 16, 20]);
    expect(ssbCandidateFirstSymbols("B", 8)).toEqual([4, 8, 16, 20, 32, 36, 44, 48]);
  });

  it("Case C: {2,8} + 14n", () => {
    expect(ssbCandidateFirstSymbols("C", 8)).toEqual([2, 8, 16, 22, 30, 36, 44, 50]);
  });

  it("Case D: 64 candidates, {4,8,16,20} + 28n over the FR2 n-set", () => {
    const d = ssbCandidateFirstSymbols("D", 64);
    expect(d).toHaveLength(64);
    expect(d.slice(0, 8)).toEqual([4, 8, 16, 20, 32, 36, 44, 48]);
    expect([...d].sort((a, b) => a - b)).toEqual(d); // ascending
  });

  it("Case E: 64 candidates, {8,12,16,20,32,36,40,44} + 56n", () => {
    const e = ssbCandidateFirstSymbols("E", 64);
    expect(e).toHaveLength(64);
    expect(e.slice(0, 8)).toEqual([8, 12, 16, 20, 32, 36, 40, 44]);
  });

  it("Cases F and G: {2,9} + 14n, two in each of 32 slots", () => {
    for (const ssbCase of ["F", "G"] as const) {
      const symbols = ssbCandidateFirstSymbols(ssbCase, 64);
      expect(symbols.slice(0, 4)).toEqual([2, 9, 16, 23]);
      expect(symbols).toHaveLength(64);
      expect(symbols[63]).toBe(31 * 14 + 9);
    }
  });
});

describe("SSB case selection and numerology", () => {
  it("maps case to its SCS numerology", () => {
    expect(ssbCaseMu("A")).toBe(0);
    expect(ssbCaseMu("B")).toBe(1);
    expect(ssbCaseMu("C")).toBe(1);
    expect(ssbCaseMu("D")).toBe(3);
    expect(ssbCaseMu("E")).toBe(4);
  });

  it("defaults to an FR1 case below 24.25 GHz and an FR2 case above", () => {
    expect(defaultSsbCase(0, 700)).toBe("A");
    expect(defaultSsbCase(1, 3500)).toBe("C");
    expect(defaultSsbCase(3, 28000)).toBe("D");
    expect(([3, 5, 6] as const).map((mu) => defaultSsbCase(mu, 60000))).toEqual(["D", "F", "G"]);
  });

  it("has a spacing of its own in each frequency range", () => {
    const spacings = (carrierFreqMHz: number) => ssbCases({ carrierFreqMHz }).map((c) => 15 * 2 ** ssbCaseMu(c));
    expect(spacings(3500)).toEqual([15, 30, 30]);
    expect(spacings(28000)).toEqual([120, 240]);
    expect(spacings(60000)).toEqual([120, 480, 960]);
  });

  it("counts k_SSB in 15 kHz, the common spacing, or its own (TS 38.211 §7.4.3.1)", () => {
    expect(kSsbRange({ carrierFreqMHz: 3500, mu: 1 }, "C")).toEqual({ min: 0, max: 23, step: 1, unitKhz: 15 });
    expect(kSsbRange({ carrierFreqMHz: 28000, mu: 2 }, "D")).toEqual({ min: 0, max: 11, step: 1, unitKhz: 60 });
    expect(kSsbRange({ carrierFreqMHz: 60000, mu: 6 }, "F")).toEqual({ min: 0, max: 11, step: 1, unitKhz: 480 });
    // 12 subcarriers of 15 kHz are the whole of a block at that spacing, which the MIB says for 15 and 60 kHz in FR1.
    expect(kSsbRange({ carrierFreqMHz: 2000, mu: 0 }, "B")).toEqual({ min: 0, max: 11, step: 1, unitKhz: 15 });
    expect(kSsbRange({ carrierFreqMHz: 3500, mu: 2 }, "C")).toEqual({ min: 0, max: 11, step: 1, unitKhz: 15 });
  });
});

describe("SSB numerology vs data numerology", () => {
  const base: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 4, betaPssDb: 0, kSsb: 0 };

  it("is 1:1 when the SSB SCS matches the carrier SCS", () => {
    const config = makeConfig({ mu: 1, carrierFreqMHz: 3500 }); // 30 kHz, Case C = 30 kHz
    expect(ssbToDataScale(config, base)).toBe(1);
    expect(ssbExtent(config, base)).toEqual({ first: 48, count: 240 });
  });

  it("widens in frequency and shortens in time when SSB SCS > data SCS", () => {
    // 15 kHz carrier with a 30 kHz (Case C) SSB: RBs are twice as wide,
    // symbols half as long, so 20 SSB RB = 40 carrier RB and 4 SSB symbols = 2.
    const config = makeConfig({ mu: 0, carrierFreqMHz: 3500 });
    expect(ssbToDataScale(config, base)).toBe(2);
    expect(ssbExtent(config, base)).toEqual({ first: 48, count: 480 });
    const occ = ssbOccurrencesForSlot(config, base, 0);
    expect(occ.map((o) => o.numSymbols)).toEqual([2, 2, 2, 2]);
  });

  it("maps candidate symbols through the numerology, not straight to /14", () => {
    // Case C candidates {2,8,16,22,...} are 30 kHz symbol indices. On a 15 kHz
    // carrier they land at half those offsets: 1, 4, 8, 11, ...
    const config = makeConfig({ mu: 0, carrierFreqMHz: 3500 });
    // Case C candidates {2,8,16,22} halve to {1,4,8,11} — all four fit inside
    // the single 14-symbol 15 kHz slot 0. The naive `sym % 14` would instead
    // have scattered them across slots 0 and 1.
    const slot0 = ssbOccurrencesForSlot(config, base, 0);
    expect(slot0.map((o) => o.startSymbol)).toEqual([1, 4, 8, 11]);
    expect(slot0.map((o) => o.ssbIndex)).toEqual([0, 1, 2, 3]);

    // The next four candidates {30,36,44,50} halve to {15,18,22,25} -> slot 1.
    const slot1 = ssbOccurrencesForSlot(config, base, 1);
    expect(slot1.map((o) => o.startSymbol)).toEqual([1, 4, 8, 11]);
    expect(slot1.map((o) => o.ssbIndex)).toEqual([4, 5, 6, 7]);
  });

  it("keeps the naive mapping when scale is 1", () => {
    const config = makeConfig({ mu: 1, carrierFreqMHz: 3500 });
    // Case C candidate 16 -> slot 1, symbol 2 at 30 kHz.
    const occ = ssbOccurrencesForSlot(config, base, 1);
    expect(occ.map((o) => [o.ssbIndex, o.startSymbol])).toEqual([
      [2, 2],
      [3, 8],
    ]);
  });

  it("records the original half-frame symbol index for reference", () => {
    const config = makeConfig({ mu: 1, carrierFreqMHz: 3500 });
    expect(ssbOccurrencesForSlot(config, base, 0).map((o) => o.ssbSymbolInHalfFrame)).toEqual([2, 8]);
  });
});

describe("an SSB that is not on the carrier's grid", () => {
  const make = (mu: number, carrierFreqMHz: number, ssbCase: SsbConfig["ssbCase"], more: Partial<SsbConfig> = {}, extended = false) => {
    const config = makeConfig({ mu: mu as Mu, carrierFreqMHz, cyclicPrefix: extended ? "extended" : "normal" });
    return [config, { enabled: true, periodicityMs: 20, ssbCase, startRb: 4, betaPssDb: 0, kSsb: 0, ...more }] as const;
  };
  const symbols = (of: ReturnType<typeof make>, slot: number) =>
    ssbSpansForSlot(...of, slot).map((s) => [s.ssbIndex, s.continued, s.symbols[0], s.symbols[s.symbols.length - 1]]);

  it("is on it only with the carrier's spacing and whole subcarriers", () => {
    expect(ssbIsOnCarrierGrid(...make(1, 3500, "C"))).toBe(true);
    expect(ssbIsOnCarrierGrid(...make(1, 3500, "C", { kSsb: 6 }))).toBe(true);
    expect(ssbIsOnCarrierGrid(...make(1, 3500, "C", { kSsb: 7 }))).toBe(false);
    expect(ssbIsOnCarrierGrid(...make(1, 3500, "A"))).toBe(false);
  });

  it("takes every block of the carrier it touches", () => {
    // 15 kHz carrier: 480 subcarriers from 51 on end within block 44.
    expect(ssbBlockedRbs(...make(0, 2000, "B", { kSsb: 3 }))).toEqual({ startRb: 4, numRb: 41 });
    // 30 kHz carrier: 120 subcarriers from 59.5 on, so blocks 4 to 14.
    expect(ssbBlockedRbs(...make(1, 2000, "A", { kSsb: 23 }))).toEqual({ startRb: 4, numRb: 11 });
    expect(ssbBlockedRbs(...make(1, 2000, "A"))).toEqual({ startRb: 4, numRb: 10 });
  });

  it("lasts longer than a symbol of the carrier for each of its own at a lower spacing", () => {
    const of = make(1, 2000, "A"); // symbols 2 to 5 and 8 to 11 of 15 kHz
    expect(symbols(of, 0)).toEqual([[0, false, 4, 11]]);
    expect(symbols(of, 1)).toEqual([[1, false, 2, 9]]);
  });

  it("can go on in the next slot", () => {
    const of = make(2, 2000, "A"); // four symbols of 60 kHz for each
    expect([0, 1, 2, 3, 4].map((slot) => symbols(of, slot))).toEqual([
      [[0, false, 8, 13]], [[0, true, 0, 9]], [[1, false, 4, 13]], [[1, true, 0, 5]], [[2, false, 8, 13]],
    ]);
  });

  it("takes the symbols it only partly covers", () => {
    // Symbols 2 to 5 and 9 to 12 of 480 kHz, four of which are one of 120 kHz.
    expect(symbols(make(3, 60000, "F"), 0).slice(0, 2)).toEqual([[0, false, 0, 1], [1, false, 2, 3]]);
  });

  it("has a normal prefix where the carrier's is extended", () => {
    // Symbols 4 to 7 of 120 kHz: κ·T_c 1112 to 2208. An extended symbol of 60 kHz has 640.
    expect(symbols(make(2, 28000, "D", {}, true), 0)[0]).toEqual([0, false, 1, 3]);
    expect(symbols(make(2, 28000, "D"), 0)[0]).toEqual([0, false, 2, 3]);
  });

  it("is counted from a common block of 60 to 960 kHz in FR2-2, and of 15 kHz on a 60 kHz carrier in FR1", () => {
    const at = (of: ReturnType<typeof make>, offsetToCarrier: number, startRb: number) =>
      snapSsbStart({ ...of[0], offsetToCarrier }, of[1].ssbCase, startRb);
    expect([0, 3, 4, 7].map((rb) => at(make(3, 60000, "F"), 0, rb))).toEqual([0, 0, 4, 4]);
    expect([0, 3, 6].map((rb) => at(make(3, 60000, "F"), 9, rb))).toEqual([3, 3, 3]);
    expect(at(make(2, 2000, "A"), 0, 3.6)).toBe(3.5);
  });
});

describe("ssb-PositionsInBurst", () => {
  const config = makeConfig({ carrierFreqMHz: 3500 }); // L_max = 8
  const base: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0 };

  it("counts all candidates when no bitmap is set", () => {
    expect(ssbCountPerBurst(config, base)).toBe(8);
  });

  it("honours the transmitted-position bitmap", () => {
    const bitmap = [true, false, true, false, true, false, true, false];
    expect(ssbCountPerBurst(config, { ...base, positionsInBurst: bitmap })).toBe(4);
  });
});

describe("ssb-OffsetPointA units (TS 38.211 §7.4.3.1)", () => {
  const ssb = (startRb: number): SsbConfig => ({
    enabled: true,
    periodicityMs: 20,
    ssbCase: "C",
    startRb,
    betaPssDb: 0,
    kSsb: 0,
  });

  it("counts 15 kHz resource blocks in FR1, not the carrier's", () => {
    // A 30 kHz carrier reports twice its CRB index: the field is defined in
    // 15 kHz blocks whatever the carrier numerology. Reporting the CRB index
    // directly would place the SSB at half the intended offset.
    const config = makeConfig({ mu: 1, carrierFreqMHz: 3500, nRB: 273 });
    expect(ssbOffsetToPointA(config, ssb(126), 0)).toBe(252);
  });

  it("is the CRB index unchanged on a 15 kHz carrier", () => {
    const config = makeConfig({ mu: 0, carrierFreqMHz: 2140, nRB: 52 });
    expect(ssbOffsetToPointA(config, ssb(15), 0)).toBe(15);
  });

  it("stays a whole number of 15 kHz blocks for an odd CRB index", () => {
    // The value an odd CRB produces at 30 kHz must still be representable —
    // 15 CRBs is 30 blocks of 15 kHz, which is even and therefore expressible
    // back in the carrier's own numerology.
    const config = makeConfig({ mu: 1, carrierFreqMHz: 3500, nRB: 273 });
    const offset = ssbOffsetToPointA(config, ssb(15), 0);
    expect(offset).toBe(30);
    expect(offset % 2).toBe(0);
  });

  it("includes offsetToCarrier", () => {
    const config = makeConfig({ mu: 1, carrierFreqMHz: 3500, nRB: 273 });
    expect(ssbOffsetToPointA(config, ssb(10), 4)).toBe(28);
  });

  it("counts 60 kHz blocks in FR2", () => {
    const config = makeConfig({ mu: 3, carrierFreqMHz: 28000, nRB: 66 });
    expect(ssbOffsetToPointA(config, ssb(10), 0)).toBe(20);
  });

  it("counts k_SSB in the common subcarrier spacing in FR2", () => {
    // RB 10 of 120 kHz starts at 14.4 MHz; five more 120 kHz subcarriers are 0.6 MHz.
    const config = makeConfig({ mu: 3, carrierFreqMHz: 28000, nRB: 66 });
    expect(ssbLowestSubcarrierMHz(config, { ...ssb(10), kSsb: 5 }, 0, 0)).toBeCloseTo(15, 9);
  });
});

describe("SSBs in shared spectrum (TS 38.213 §4.1)", () => {
  const make = (mu: 0 | 1, more: Partial<SsbConfig> = {}) =>
    [
      makeConfig({ mu, nRB: 106, bandwidthMHz: mu ? 40 : 20, duplexMode: "TDD", carrierFreqMHz: 5500, sharedSpectrum: {} }),
      { enabled: true, periodicityMs: 20, ssbCase: mu ? "C" : "A", startRb: 4, betaPssDb: 0, kSsb: 0, ...more } as SsbConfig,
    ] as const;
  const sent = (of: ReturnType<typeof make>) => transmittedSsbs(...of).flatMap((on, i) => (on ? [i] : []));

  it("has 10 candidates in case A and 20 in case C, and no case B", () => {
    const [a] = make(0);
    const [c] = make(1);
    expect(ssbCases(a)).toEqual(["A", "C"]);
    expect([ssbLMax(a, "A"), ssbLMax(c, "C")]).toEqual([10, 20]);
    expect(ssbCandidateFirstSymbols("A", 10)).toEqual([2, 8, 16, 22, 30, 36, 44, 50, 58, 64]);
    expect(ssbCandidateFirstSymbols("C", 20).slice(-2)).toEqual([128, 134]);
  });

  it("sends each SSB once, in its first place unless told otherwise", () => {
    expect(sent(make(1))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(sent(make(1, { positionQcl: 2 }))).toEqual([0, 1]);
    const late = Array.from({ length: 20 }, (_, i) => i === 5 || i === 18);
    expect(sent(make(1, { positionQcl: 4, positionsInBurst: late }))).toEqual([5, 18]);
    expect(ssbPlacesProblems(...make(1, { positionQcl: 4, positionsInBurst: late }))).toEqual([]);
  });

  it("refuses two places for one SSB, and places after the window", () => {
    const at = (...places: number[]) => Array.from({ length: 20 }, (_, i) => places.includes(i));
    expect(ssbPlacesProblems(...make(1, { positionQcl: 4, positionsInBurst: at(1, 5) }))[0].message).toContain("same SSB #1");
    // One millisecond has two slots of 30 kHz, so candidates 0 to 3.
    expect(ssbPlacesProblems(...make(1, { discoveryWindowMs: 1, positionsInBurst: at(3) }))).toEqual([]);
    expect(ssbPlacesProblems(...make(1, { discoveryWindowMs: 1, positionsInBurst: at(4) }))[0].message).toContain("after the discovery burst");
  });

  it("keeps a device clear of every place an SSB may be in (TS 38.214 §5.1.4)", () => {
    const [config, ssb] = make(1, { positionQcl: 4, positionsInBurst: Array.from({ length: 20 }, (_, i) => i === 1) });
    const places = (which: "sent" | "assumed") =>
      Array.from({ length: 10 }, (_, slot) => ssbSpansForSlot(config, ssb, slot, which).map(({ ssbIndex }) => ssbIndex)).flat();
    expect(places("sent")).toEqual([1]);
    expect(places("assumed")).toEqual([1, 5, 9, 13, 17]);
    expect([...ssbSymbolsInSlot(config, ssb, 2)]).toEqual([8, 9, 10, 11]);
  });

  it("tells generators how many SSBs there are, and what data goes around", () => {
    const [config, ssb] = make(1, { positionQcl: 4, positionsInBurst: Array.from({ length: 20 }, (_, i) => i === 1) });
    const slot = makeSlot(2, "D", [
      alloc("PDSCH", { startRb: 0, numRb: 40, startSymbol: 0, numSymbols: 14 }),
    ]);
    const { cellConfig, slots } = fapiProjection({ ...makeWaveform([slot], { config }), ssb });
    expect(cellConfig.ssbConfig).toMatchObject({ Lmax: 20, ssbPositionQcl: 4 });
    expect(cellConfig.ssbConfig?.ssbPositionsInBurst?.flatMap((on, i) => (on ? [i] : []))).toEqual([1]);
    // Slot 2 has candidates 4 and 5. Only the second could be SSB #1, and it is not sent.
    expect(slots[0].dlTti.pdus.map((pdu) => pdu.pduType)).toEqual(["PDSCH"]);
    const [pdsch] = slots[0].dlTti.pdus as FapiPdschPdu[];
    expect(pdsch.rateMatchPatterns).toEqual([{ rbStart: 4, rbSize: 20, rbStep: 1, reMask: "1".repeat(12), symbPos: "00000000111100" }]);
    const elsewhere = fapiProjection({ ...makeWaveform([slot], { config: { ...config, sharedSpectrum: undefined } }), ssb });
    expect(elsewhere.cellConfig.ssbConfig).not.toHaveProperty("ssbPositionQcl");
  });

  it("counts from a block of its own spacing, by an even k_SSB", () => {
    const [config, ssb] = make(1);
    expect(kSsbRange(config, "C")).toEqual({ min: 0, max: 22, step: 2, unitKhz: 15 });
    // Case A on a carrier of 30 kHz: the common blocks have 15 kHz.
    expect(kSsbRange(config, "A")).toEqual({ min: 0, max: 10, step: 2, unitKhz: 15 });
    expect(ssbForCarrier(config, { ...ssb, ssbCase: "B", kSsb: 7 })).toMatchObject({ ssbCase: "C", kSsb: 6 });
  });
});
