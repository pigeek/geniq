import { describe, expect, it } from "vitest";
import { makeConfig, ssbOff } from "./fixtures";
import { DEFAULT_TDD_PATTERN, symbolStartKappa, type TddPattern } from "./nr";
import {
  defaultPrachConfig, maxZeroCorrelationZone, prachInSlot, prachOccasionsForSlot, prachSlotCount, prachSpansForSlot, prachTable, preambleOf,
  preamblesSent, resolvePrach, shortSpacings, unusablePrachOccasions, withPreamble, type PrachConfig,
} from "./prach";
import type { SsbConfig } from "./ssb";
import type { WaveformConfig } from "./types";

const FDD = { duplexMode: "FDD" as const };

function cell(prach: Partial<PrachConfig>, config: Partial<WaveformConfig> = {}, ssb: SsbConfig = ssbOff) {
  return { config: makeConfig(config), ssb, prach: { ...defaultPrachConfig(), enabled: true, ...prach } };
}

const starts = (of: ReturnType<typeof cell>, slot: number) => prachOccasionsForSlot(of, slot).map((o) => o.startSymbol);
/** Slots of a frame with occasions, at 30 kHz. */
const slotsOf = (of: ReturnType<typeof cell>) => Array.from({ length: 20 }, (_, i) => i).filter((i) => prachOccasionsForSlot(of, i).length > 0);

describe("configuration tables (TS 38.211 §6.3.3.2)", () => {
  it("has a table for each frequency range and duplex mode", () => {
    const at = (config: Partial<WaveformConfig>) => prachTable(makeConfig(config)).length;
    expect([at(FDD), at({}), at({ carrierFreqMHz: 28_000 })]).toEqual([256, 263, 256]);
  });

  it("reads rows as they are printed", () => {
    // Rows picked from each part of the tables, compared with the printed page.
    const row = (config: Partial<WaveformConfig>, i: number) => prachTable(makeConfig(config))[i];
    expect(row(FDD, 16)).toEqual({ format: "0", x: 1, y: [0], slots: [1], startingSymbol: 0, prachSlots: 0, occasions: 0 });
    expect(row(FDD, 108)).toEqual({ format: "A1/B1", x: 2, y: [0], slots: [4, 9], startingSymbol: 0, prachSlots: 1, occasions: 7 });
    expect(row({}, 159)).toEqual({ format: "B4", x: 1, y: [0], slots: [9], startingSymbol: 0, prachSlots: 1, occasions: 1 });
    expect(row({}, 262)).toEqual({ format: "0", x: 2, y: [1], slots: [2], startingSymbol: 0, prachSlots: 0, occasions: 0 });
    expect(row({ carrierFreqMHz: 28_000 }, 112)).toMatchObject({ x: 16, y: [1, 2], slots: [4, 9, 14, 19, 24, 29, 34, 39], prachSlots: 2 });
  });

  it("resolves spacing, length and blocks", () => {
    // Table 6.3.3.2-1.
    const of = (prach: Partial<PrachConfig>, config: Partial<WaveformConfig> = {}) => {
      const r = resolvePrach(makeConfig(config), { ...defaultPrachConfig(), ...prach })!;
      return [r.spacing, r.sequenceLength, r.blocks];
    };
    expect(of({ configurationIndex: 16 }, FDD)).toEqual([1.25, 839, 3]);
    expect(of({ configurationIndex: 86 }, FDD)).toEqual([5, 839, 12]);
    expect(of({ configurationIndex: 86 }, { ...FDD, mu: 0 })).toEqual([5, 839, 24]);
    expect(of({ configurationIndex: 107, scsKhz: 15 }, FDD)).toEqual([15, 139, 6]);
    expect(of({ configurationIndex: 107, scsKhz: 30, sequenceLength: 571 }, FDD)).toEqual([30, 571, 48]);
    expect(of({ configurationIndex: 107, scsKhz: 15, sequenceLength: 1151 }, FDD)).toEqual([15, 1151, 48]);
    expect(resolvePrach(makeConfig(FDD), { ...defaultPrachConfig(), configurationIndex: 256 })).toBeUndefined();
  });

  it("knows which spacings and cyclic shift sets exist", () => {
    expect(shortSpacings({ carrierFreqMHz: 3500 }, 139)).toEqual([15, 30]);
    expect(shortSpacings({ carrierFreqMHz: 28_000 }, 139)).toEqual([60, 120]);
    expect(shortSpacings({ carrierFreqMHz: 28_000 }, 571)).toEqual([]);
    expect(shortSpacings({ carrierFreqMHz: 60_000 }, 571)).toEqual([120, 480]);
    const zone = (format: string, restrictedSetConfig: PrachConfig["restrictedSetConfig"]) =>
      maxZeroCorrelationZone({ ...defaultPrachConfig(), restrictedSetConfig }, format);
    expect([zone("0", "unrestricted"), zone("0", "typeA"), zone("0", "typeB")]).toEqual([15, 14, 12]);
    expect([zone("3", "unrestricted"), zone("3", "typeA"), zone("3", "typeB")]).toEqual([15, 15, 13]);
  });
});

describe("symbol times (TS 38.211 §5.3.1)", () => {
  it("counts in κ·T_c across subframes", () => {
    // 144 + 2048 per symbol, 16 more for symbols 0 and 7·2^µ of a subframe.
    expect([0, 1, 7, 8, 14, -1].map((l) => symbolStartKappa(0, l))).toEqual([0, 2208, 15360, 17568, 30720, -2192]);
    expect([1, 14, 15, 28].map((l) => symbolStartKappa(1, l))).toEqual([1112, 15360, 16472, 30720]);
    expect([1, 24, 48].map((l) => symbolStartKappa(2, l, "extended"))).toEqual([640, 15360, 30720]);
  });
});

describe("occasions", () => {
  it("produces nothing when disabled", () => {
    expect(slotsOf(cell({ enabled: false }))).toEqual([]);
  });

  it("uses the second slot of the subframe when it has one PRACH slot of 30 kHz", () => {
    // §5.3.2: n_slot is 1 if the table has one PRACH slot, and 0 and 1 if it has two.
    const one = cell({ configurationIndex: 159 });
    expect(slotsOf(one)).toEqual([19]);
    expect(prachOccasionsForSlot(one, 19)[0]).toMatchObject({
      format: "B4", symbol: 14, startSymbol: 0,
      // From 0.5 ms: (936 + 12·2048) / 2 and, because it covers 0.5 ms, 16 more.
      start: 15360, end: 15360 + 12756 + 16,
    });
    expect(slotsOf(cell({ configurationIndex: 209 }, FDD))).toEqual([2, 3]);
  });

  it("honours SFN mod x = y", () => {
    // Row 7 of paired spectrum is format 0 with x = 8, y = 1, subframe 9.
    const of = cell({ configurationIndex: 7 }, FDD);
    const slots = Array.from({ length: 200 }, (_, i) => i).filter((i) => prachOccasionsForSlot(of, i).length > 0);
    // SFN 1 and 9.
    expect(slots).toEqual([20 + 18, 180 + 18]);
  });

  it("ends a slot of A1/B1 with B1", () => {
    const occasions = prachOccasionsForSlot(cell({ configurationIndex: 112 }, FDD), 9);
    expect(occasions.map((o) => o.format)).toEqual(["A1", "A1", "A1", "A1", "A1", "A1", "B1"]);
    expect(occasions.map((o) => o.symbol)).toEqual([14, 16, 18, 20, 22, 24, 26]);
    // B1's prefix is shorter, which leaves a guard at the end of the slot.
    expect(occasions[5].end - occasions[5].start).toBe((288 + 4096) / 2);
    expect(occasions[6].end - occasions[6].start).toBe((216 + 4096) / 2);
  });

  it("counts symbols in the preamble's numerology", () => {
    // 15 kHz preambles on a 30 kHz carrier: symbols 0 to 10 in steps of 2 fall into both of its slots.
    const of = cell({ configurationIndex: 107, scsKhz: 15 }, FDD);
    expect([starts(of, 2), starts(of, 3)]).toEqual([[0, 4, 8, 12], [2, 6]]);
    const across = prachOccasionsForSlot(of, 2)[3];
    // Symbol 6 starts at 13168 and lasts 4384, plus 16 for passing 0.5 ms: into the next slot.
    expect([across.start, across.end, across.endSymbol]).toEqual([13168, 17568, 16]);
  });

  it("counts 60 kHz slots in FR2", () => {
    // Row 0: SFN mod 16 = 1, slots 4, 9, … of 60 kHz, two PRACH slots of 120 kHz in each.
    const of = cell({ configurationIndex: 0, scsKhz: 120 }, { ...FDD, carrierFreqMHz: 28_000, mu: 3 });
    const slots = Array.from({ length: 160 }, (_, i) => i).filter((i) => prachOccasionsForSlot(of, i).length > 0);
    expect(slots.slice(0, 4)).toEqual([88, 89, 98, 99]);
    expect(slots).toHaveLength(16);
    expect(starts(of, 98)).toEqual([0, 2, 4, 6, 8, 10]);
  });

  it("repeats in frequency", () => {
    expect(prachOccasionsForSlot(cell({ msg1Fdm: 4 }), 19).map((o) => o.fdmIndex)).toEqual([0, 1, 2, 3]);
  });
});

describe("which occasions devices may use (TS 38.213 §8.1)", () => {
  // Row 225 of unpaired spectrum: A1/B1 on symbols 8, 10 and 12 of the second slot of every subframe.
  const three = { configurationIndex: 225 };
  const pattern = (patch: Partial<TddPattern>) => ({ tddPattern: { ...DEFAULT_TDD_PATTERN, ...patch } });

  it("takes those within uplink symbols", () => {
    // D D D S U: slots 9 and 19 are uplink, 3 and 13 end in two uplink symbols.
    const of = cell(three);
    expect(slotsOf(of)).toEqual([3, 9, 13, 19]);
    expect([starts(of, 3), starts(of, 9)]).toEqual([[12], [8, 10, 12]]);
    expect([unusablePrachOccasions(of, 1), unusablePrachOccasions(of, 3), unusablePrachOccasions(of, 9)]).toEqual([3, 2, 0]);
  });

  it("wants N_gap symbols after the downlink where symbols are flexible", () => {
    expect(starts(cell(three, pattern({ nrofDownlinkSymbols: 10, nrofUplinkSymbols: 0 })), 3)).toEqual([12]);
    expect(starts(cell(three, pattern({ nrofDownlinkSymbols: 11, nrofUplinkSymbols: 0 })), 3)).toEqual([]);
    expect(starts(cell(three, pattern({ nrofDownlinkSymbols: 6, nrofUplinkSymbols: 0 })), 3)).toEqual([8, 10, 12]);
  });

  it("wants no gap before format B4", () => {
    // Row 168 is B4 from symbol 2, row 255 A3/B3 from symbols 2 and 8.
    const two = pattern({ nrofDownlinkSymbols: 2, nrofUplinkSymbols: 0 });
    expect(starts(cell({ configurationIndex: 168 }, two), 3)).toEqual([2]);
    expect(starts(cell({ configurationIndex: 255 }, two), 3)).toEqual([8]);
  });

  it("keeps clear of SSBs", () => {
    const flexible = pattern({ nrofDownlinkSlots: 0, nrofDownlinkSymbols: 0, nrofUplinkSlots: 0, nrofUplinkSymbols: 0 });
    const only = (index: number): SsbConfig => ({
      ...ssbOff, enabled: true, positionsInBurst: Array.from({ length: 8 }, (_, i) => i === index),
    });
    // Case C: SSB 2 is on symbols 2 to 5 of slot 1, SSB 3 on symbols 8 to 11.
    expect(starts(cell(three, flexible), 1)).toEqual([8, 10, 12]);
    expect(starts(cell(three, flexible, only(2)), 1)).toEqual([8, 10, 12]);
    expect(starts(cell(three, flexible, only(3)), 1)).toEqual([]);
    // Row 144 starts on symbol 2, and SSB 7 is on symbols 8 to 11 of slot 3: what precedes it is out as well.
    expect(starts(cell({ configurationIndex: 144 }, flexible), 3)).toEqual([2, 4, 6, 8, 10, 12]);
    expect(starts(cell({ configurationIndex: 144 }, flexible, only(7)), 3)).toEqual([]);
  });

  it("does not ask with FDD", () => {
    expect(slotsOf(cell({ configurationIndex: 27 }, FDD))).toHaveLength(10);
  });
});

describe("long preambles", () => {
  it("go on into later slots", () => {
    // Format 2 in subframe 5: (4688 + 4·24576) / 30720 = 3.35 ms, slots 10 to 16.
    const of = cell({ configurationIndex: 59 }, FDD);
    const [preamble] = prachOccasionsForSlot(of, 10);
    expect(prachSlotCount(of.config, preamble)).toBe(7);
    const spans = Array.from({ length: 20 }, (_, i) => prachSpansForSlot(of, i));
    expect(spans.flatMap((s, i) => (s.length ? [i] : []))).toEqual([10, 11, 12, 13, 14, 15, 16]);
    expect(spans[10][0]).toMatchObject({ from: 0, to: 14, continued: false, continues: true });
    expect(spans[13][0]).toMatchObject({ from: 0, to: 14, continued: true, continues: true });
    // 10832 κ·T_c into slot 16: past its first symbol of 1112 and 8.87 more of 1096.
    expect(spans[16][0]).toMatchObject({ from: 0, continued: true, continues: false });
    expect(spans[16][0].to).toBeCloseTo(1 + (10832 - 1112) / 1096, 9);
  });

  it("start on symbol 7 of 15 kHz where the table says so", () => {
    // Row 39 of unpaired spectrum: format 2, subframe 6, symbol 7, which is 0.5 ms.
    const uplink = { tddPattern: { periodicityMs: 5, nrofDownlinkSlots: 0, nrofDownlinkSymbols: 0, nrofUplinkSlots: 10, nrofUplinkSymbols: 0 } };
    const [preamble] = prachOccasionsForSlot(cell({ configurationIndex: 39 }, uplink), 13);
    expect(preamble).toMatchObject({ symbol: 7, start: 15360, end: 15360 + 4688 + 4 * 24576, startSymbol: 0 });
  });
});

describe("the preamble of an occasion", () => {
  // Index 219: six occasions of two symbols in the uplink slots, here twice next to each other.
  const of = cell({ configurationIndex: 219, msg1Fdm: 2, preambleIndex: 20 });
  const wf = { ...of, bwps: [] };
  const sent = (prach: PrachConfig, slot: number) => prachOccasionsForSlot({ ...of, prach }, slot).map((o) => preambleOf(prach, slot, o));
  const spans = prachSpansForSlot(of, 19);

  it("is the usual one until it has another", () => {
    expect(spans).toHaveLength(12);
    expect(sent(of.prach, 19)).toEqual(Array(12).fill(20));
    const one = withPreamble(of.prach, [spans[3]], 7);
    expect(sent(one, 19)).toEqual([20, 20, 20, 7, ...Array(8).fill(20)]);
    expect(prachInSlot({ ...wf, prach: one }, 19)[0].spans.map((s) => s.preambleIndex)).toEqual(sent(one, 19));
    // The same occasion of the next frame is another one.
    expect(sent(one, 39)).toEqual(Array(12).fill(20));
    // Whatever is usual from now on, this one stays.
    expect(sent({ ...one, preambleIndex: 5 }, 19)[3]).toBe(7);
  });

  it("can be set for all at once, and back", () => {
    const all = withPreamble(of.prach, spans, 9);
    expect(sent(all, 19)).toEqual(Array(12).fill(9));
    expect(withPreamble(all, spans, 20)).toEqual(of.prach);
    expect("preambles" in withPreamble(all, spans, 20)).toBe(false);
  });

  it("counts for what is sent only where there is such an occasion", () => {
    const slots = [{ index: 0 }, { index: 19 }];
    expect(preamblesSent(of, slots)).toEqual([20]);
    expect(preamblesSent({ ...of, prach: withPreamble(of.prach, [spans[0]], 3) }, slots)).toEqual([3, 20]);
    expect(preamblesSent({ ...of, prach: withPreamble(of.prach, spans, 3) }, slots)).toEqual([3]);
    expect(preamblesSent({ ...of, prach: { ...of.prach, preambles: { "19.30.0": 3 } } }, slots)).toEqual([20]);
  });

  it("belongs to the slot it begins in, also where it is still on the air later", () => {
    const long = cell({ configurationIndex: 58 }, FDD); // Format 2 lasts 3.4 ms.
    const slot = Array.from({ length: 40 }, (_, i) => i).find((i) => prachOccasionsForSlot(long, i).length)!;
    const [later] = prachSpansForSlot(long, slot + 2);
    expect(later).toMatchObject({ slot, continued: true });
    const own = withPreamble(long.prach, [later], 33);
    expect([slot, slot + 1, slot + 2].map((i) => prachInSlot({ ...long, bwps: [], prach: own }, i)[0].spans[0].preambleIndex)).toEqual([33, 33, 33]);
  });

  it("tells occasions of one slot apart where two PRACH slots of a subframe are in it", () => {
    // 30 kHz preambles on a 15 kHz carrier.
    const both = cell({ configurationIndex: 209 }, { ...FDD, mu: 0 });
    const slot = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].find((i) => prachOccasionsForSlot(both, i).length === 2)!;
    const spans = prachSpansForSlot(both, slot);
    expect(spans.map((s) => s.occasion.nth)).toEqual([0, 1]);
    expect(prachOccasionsForSlot(both, slot).map((o) => preambleOf(withPreamble(both.prach, [spans[1]], 8), slot, o))).toEqual([0, 8]);
  });
});
