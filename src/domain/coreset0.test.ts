import { describe, expect, it } from "vitest";
import { coreset0Index, coreset0Rows, coreset0Table, pdcchBesideSsb } from "./coreset0";
import { fapiProjection } from "./fapi";
import { makeConfig, makeSlot, makeWaveform } from "./fixtures";
import type { Mu } from "./nr";
import { coreset0StartCrb, defaultSiConfig, siForCell, siInstancesForSlot } from "./si";
import type { SsbCase, SsbConfig } from "./ssb";

const cell = (carrierFreqMHz: number, mu: Mu, ssbCase: SsbCase, kSsb = 0) =>
  [{ carrierFreqMHz, mu }, { ssbCase, kSsb }] as const;

describe("controlResourceSetZero (TS 38.213 Tables 13-1 to 13-10A)", () => {
  it("is read from the table for the two spacings and the frequency", () => {
    const table = (...args: Parameters<typeof cell>) => coreset0Table(...cell(...args));
    expect([table(2140, 0, "A"), table(2140, 1, "A"), table(3500, 0, "C"), table(3500, 1, "C")]).toEqual(["13-1", "13-2", "13-3", "13-4"]);
    expect([table(4700, 0, "C"), table(4700, 1, "C"), table(6700, 1, "C")]).toEqual(["13-5", "13-6", "13-6"]);
    expect([table(28_000, 2, "D"), table(28_000, 3, "D"), table(28_000, 2, "E"), table(28_000, 3, "E")]).toEqual(["13-7", "13-8", "13-9", "13-10"]);
    expect([table(60_000, 3, "D"), table(60_000, 5, "F"), table(60_000, 6, "G")]).toEqual(["13-10A", "13-10A", "13-10A"]);
    expect([table(3500, 2, "C"), table(60_000, 5, "D"), table(28_000, 5, "F")]).toEqual([undefined, undefined, undefined]);
  });

  it("has as many entries as each table", () => {
    const rows = (...args: Parameters<typeof cell>) => coreset0Rows(...cell(...args)).length;
    expect([rows(2140, 0, "A"), rows(2140, 1, "A"), rows(3500, 0, "C"), rows(3500, 1, "C"), rows(4700, 0, "C"), rows(4700, 1, "C")])
      .toEqual([15, 14, 9, 16, 9, 10]);
    expect([rows(28_000, 2, "D"), rows(28_000, 3, "D"), rows(28_000, 2, "E"), rows(28_000, 3, "E"), rows(60_000, 5, "F")])
      .toEqual([12, 8, 4, 8, 16]);
  });

  it("moves a CORESET above the SSB by one block when k_SSB is not 0", () => {
    expect(coreset0Rows(...cell(28_000, 3, "D"))[4]).toEqual({ muxPattern: 3, nRb: 24, nSymb: 2, rbOffset: -20 });
    expect(coreset0Rows(...cell(28_000, 3, "D", 4))[4].rbOffset).toBe(-21);
    expect(coreset0Rows(...cell(28_000, 3, "D", 4))[5].rbOffset).toBe(24);
    expect(coreset0Index(...cell(28_000, 2, "D", 4), { muxPattern: 2, nRb: 48, nSymb: 1, rbOffset: -41 })).toBe(-1);
  });
});

describe("a SIB1 cell whose SSB changes", () => {
  const ssb = (ssbCase: SsbCase, kSsb = 0): SsbConfig => ({ enabled: true, periodicityMs: 20, ssbCase, startRb: 30, betaPssDb: 0, kSsb });

  it("starts with a CORESET#0 the MIB can point to", () => {
    for (const [carrierFreqMHz, mu, ssbCase] of [[2140, 0, "A"], [3500, 1, "C"], [28_000, 2, "D"], [28_000, 3, "D"], [60_000, 5, "F"]] as const) {
      const config = makeConfig({ carrierFreqMHz, mu });
      expect(coreset0Index(config, ssb(ssbCase), defaultSiConfig(config).sib1.coreset0)).toBe(0);
    }
  });

  it("keeps controlResourceSetZero, or starts over in another table", () => {
    const config = makeConfig({ carrierFreqMHz: 28_000, mu: 3 });
    const si = defaultSiConfig(config);
    si.sib1.coreset0 = coreset0Rows(config, ssb("D"))[4];
    expect(siForCell(si, { config, ssb: ssb("D") }, { config, ssb: ssb("D", 6) }).sib1.coreset0.rbOffset).toBe(-21);
    expect(siForCell(si, { config, ssb: ssb("D") }, { config, ssb: ssb("E") }).sib1.coreset0).toEqual({ muxPattern: 1, nRb: 48, nSymb: 1, rbOffset: 0 });
  });
});

describe("SIB1 beside its SSB (TS 38.213 Tables 13-13 to 13-15A)", () => {
  /** Rows of the time allocation table in the DCIs, from 0, in the order sent. */
  let rows: number[] = [];
  /** Slot, first symbol and length of the PDCCH and PDSCH of the first beams. */
  const sent = (carrierFreqMHz: number, mu: Mu, ssbCase: SsbCase, row: number, beams: number) => {
    const config = makeConfig({ carrierFreqMHz, mu, nRB: 132, bandwidthMHz: 200 });
    const ssb: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase, startRb: 40, betaPssDb: 0, kSsb: 0 };
    const si = defaultSiConfig(config);
    si.sib1.enabled = true;
    si.sib1.coreset0 = coreset0Rows(config, ssb)[row];
    const slots = Array.from({ length: 2 * beams }, (_, slot) => makeSlot(slot));
    const found: Record<number, { pdcch?: number[]; pdsch?: number[]; from: number }> = {};
    for (const { index } of slots) {
      for (const inst of siInstancesForSlot(config, si, ssb, index)) {
        const beam = (found[inst.ssbIndex!] ??= { from: coreset0StartCrb(si.sib1, ssb) });
        if (inst.inSlot.pdcch) beam.pdcch = [index, inst.pdcch.startSymbol, inst.pdcch.numSymbols];
        if (inst.inSlot.pdsch) beam.pdsch = [index, inst.pdsch.startSymbol, inst.pdsch.numSymbols];
      }
    }
    // The projection has each part in its own slot, and one DCI for each PDSCH.
    const pdus = fapiProjection(makeWaveform(slots, { config, ssb, si })).slots.flatMap(({ absoluteSlot, dlTti }) =>
      dlTti.pdus.map((pdu) => ({ pdu, slot: absoluteSlot })));
    const starts = (type: string) => pdus.flatMap(({ pdu, slot }) =>
      pdu.pduType === type && "StartSymbolIndex" in pdu ? [`${slot}:${pdu.StartSymbolIndex}`] : []);
    const wanted = (part: "pdcch" | "pdsch") => Object.values(found).map((b) => `${b[part]![0]}:${b[part]![1]}`);
    expect(starts("PDCCH").sort()).toEqual(wanted("pdcch").sort());
    expect(starts("PDSCH").sort()).toEqual(wanted("pdsch").sort());
    rows = pdus.flatMap(({ pdu }) =>
      pdu.pduType === "PDCCH" ? pdu.dci.map((dci) => dci.fields.find((f) => f.field.startsWith("Time-domain"))!.value.split(" ")[1]) : []).map(Number);
    return Array.from({ length: beams }, (_, i) => found[i]);
  };

  it("has the PDCCH first and the PDSCH with the SSB in pattern 2 at 60 kHz", () => {
    // SSBs of 120 kHz on symbols 4, 8, 16 and 20 are on 2, 4, 8 and 10 of the carrier's.
    const beams = sent(28_000, 2, "D", 8, 5);
    expect(beams.map((b) => b.pdcch)).toEqual([[0, 0, 1], [0, 1, 1], [0, 6, 1], [0, 7, 1], [1, 0, 1]]);
    expect(beams.map((b) => b.pdsch)).toEqual([[0, 2, 2], [0, 4, 2], [0, 8, 2], [0, 10, 2], [1, 2, 2]]);
    expect(beams[0].from).toBe(81);
    expect(rows.slice(0, 4)).toEqual([0, 1, 3, 4]); // Table 5.1.2.1.1-4, K0 = 0
  });

  it("has the PDCCH of two beams in the slot before in pattern 2 at 120 kHz", () => {
    const beams = sent(28_000, 3, "E", 5, 8);
    expect(beams.map((b) => b.pdcch)).toEqual([[0, 0, 1], [0, 1, 1], [0, 2, 1], [0, 3, 1], [0, 12, 1], [0, 13, 1], [1, 0, 1], [1, 1, 1]]);
    expect(beams.map((b) => b.pdsch)).toEqual([[0, 4, 2], [0, 6, 2], [0, 8, 2], [0, 10, 2], [1, 2, 2], [1, 4, 2], [1, 6, 2], [1, 8, 2]]);
    expect(beams[0].from).toBe(15);
    expect(rows.slice(0, 8)).toEqual([1, 2, 3, 4, 5, 6, 2, 3]); // rows 6 and 7 have K0 = 1
  });

  it("shares the four symbols of the SSB in pattern 3", () => {
    const beams = sent(28_000, 3, "D", 4, 4);
    expect(beams.map((b) => b.pdcch)).toEqual([[0, 4, 2], [0, 8, 2], [1, 2, 2], [1, 6, 2]]);
    expect(beams.map((b) => b.pdsch)).toEqual([[0, 6, 2], [0, 10, 2], [1, 4, 2], [1, 8, 2]]);
    expect(beams[0].from).toBe(60);
    const high = sent(60_000, 5, "F", 13, 2);
    expect(high.map((b) => b.pdcch)).toEqual([[0, 2, 2], [0, 9, 2]]);
    expect(high.map((b) => b.pdsch)).toEqual([[0, 4, 2], [0, 11, 2]]);
    expect(rows.slice(0, 2)).toEqual([1, 5]); // Table 5.1.2.1.1-5
  });

  it("does not exist for other spacings", () => {
    expect(pdcchBesideSsb({ mu: 3 }, { ssbCase: "D" }, 2, 0)).toBeNull();
    expect(pdcchBesideSsb({ mu: 1 }, { ssbCase: "C" }, 3, 0)).toBeNull();
  });
});
