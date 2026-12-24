import { describe, expect, it } from "vitest";
import { alloc, makeConfig, makeSlot } from "./fixtures";
import { canSchedule, dciCount, grantLinks, pdcchInSlot, possibleSchedulers, schedulerOf } from "./grants";
import { defaultPuschRow } from "./scheduling";

const pdcch = (id: string, dciFormat: string, more = {}) => alloc("PDCCH", { id, numSymbols: 2, params: { dciFormat, ...more } });
const pdsch = (id: string, scheduledBy: string) => alloc("PDSCH", { id, scheduledBy });
const pusch = (id: string, scheduledBy: string) => alloc("PUSCH", { id, scheduledBy });

describe("which PDCCH schedules what", () => {
  it("goes by the format's link", () => {
    expect(canSchedule(pdcch("c", "1_2"), "PDSCH")).toBe(true);
    expect(canSchedule(pdcch("c", "1_2"), "PUSCH")).toBe(false);
    expect(canSchedule(pdcch("c", "0_0"), "PUSCH")).toBe(true);
    expect(canSchedule(pdcch("c", "2_0"), "PDSCH")).toBe(false);
    // Its bits are written out, so they say what they say.
    expect(canSchedule(pdcch("c", "1_0", { dciContent: "bits" }), "PDSCH")).toBe(false);
  });

  it("finds the nearest PDCCH of that name, in this slot or before", () => {
    // Copied slots repeat the names of their allocations.
    const slots = [
      makeSlot(0, "D", [pdcch("c", "1_1"), pdsch("a", "c")]),
      makeSlot(1, "D", [pdcch("c", "1_1"), pdcch("u", "0_1")]),
      makeSlot(2, "D", [pdsch("b", "c")]),
      makeSlot(3, "U", [pusch("p", "u")]),
    ];
    const links = grantLinks(slots);
    expect(links.all.map((g) => [g.data.id, g.pdcchSlot.index, g.k])).toEqual([["a", 0, 0], ["b", 1, 1], ["p", 1, 2]]);
    expect(links.by(slots[1], slots[1].allocations[0]).map((g) => g.data.id)).toEqual(["b"]);
    expect(schedulerOf(slots, slots[3], slots[3].allocations[0])).toBe(slots[1].allocations[1]);
    expect(dciCount(slots, slots[0], slots[0].allocations[0])).toBe(1);
  });

  it("puts a channel under the PDCCH of its slot, repetitions and test bits included", () => {
    const again = (id: string, occasion: number, startSymbol: number) => alloc("PUSCH", { id, startSymbol, numSymbols: 4, params: { rnti: 7, occasion } });
    const test = { dataContent: "PN23" };
    const slots = [
      makeSlot(0, "D", [pdcch("c", "1_1"), pdsch("a", "c"), alloc("PDSCH", { id: "alone" })]),
      makeSlot(1, "D", [pdsch("b", "c")]),
      makeSlot(2, "S", [pdcch("u", "0_1"), { ...again("p", 0, 4), scheduledBy: "u" }, again("q", 1, 8)]),
      makeSlot(3, "U", [again("r", 2, 0)]),
      makeSlot(4, "D", [pdcch("t", "1_1", { dciContent: "PN23" }), alloc("PDSCH", { id: "x", params: test }), alloc("PDSCH", { id: "y", params: test })]),
      makeSlot(5, "D", [pdcch("c", "1_1"), alloc("PDSCH", { id: "z", params: test })]),
    ];
    const under = slots.flatMap((slot) => slot.allocations.filter((d) => d.type !== "PDCCH").map((d) => [d.id, pdcchInSlot(slots, slot, d)?.id]));
    expect(under).toEqual([["a", "c"], ["alone", undefined], ["b", undefined], ["p", "u"], ["q", "u"], ["r", undefined], ["x", "t"], ["y", "t"], ["z", undefined]]);
  });

  it("leaves out a PDCCH that is not there, comes later or is too far back", () => {
    const later = [makeSlot(0, "D", [pdsch("a", "c")]), makeSlot(1, "D", [pdcch("c", "1_1")])];
    expect(grantLinks(later).all).toEqual([]);
    // K0 is 32 at most.
    const far = (k: number) => [makeSlot(0, "D", [pdcch("c", "1_1")]), makeSlot(k, "D", [pdsch("a", "c")])];
    expect(possibleSchedulers(far(32), far(32)[1], "PDSCH", 1).length).toBe(1);
    expect(possibleSchedulers(far(33), far(33)[1], "PDSCH", 1).length).toBe(0);
  });
});

describe("default PUSCH times (TS 38.214 Tables 6.1.2.1.1-2 and -4)", () => {
  const row = (mu: 0 | 1 | 2 | 3 | 5 | 6, k2: number, mappingType: string, startSymbol: number, numSymbols: number) =>
    defaultPuschRow(makeConfig({ mu }), alloc("PUSCH", { startSymbol, numSymbols, params: { mappingType } }), k2);

  it("counts K2 from the j of the spacing", () => {
    expect(row(1, 1, "A", 0, 14)).toBe(0);
    expect(row(1, 2, "A", 0, 14)).toBe(7);
    expect(row(2, 2, "A", 0, 14)).toBe(0);
    expect(row(3, 6, "A", 0, 14)).toBe(14);
    expect(row(5, 11, "A", 0, 12)).toBe(1);
    expect(row(6, 23, "A", 0, 10)).toBe(12);
  });

  it("has type B only at some places", () => {
    expect(row(1, 1, "B", 2, 10)).toBe(3);
    expect(row(1, 1, "B", 8, 6)).toBe(13);
    expect(row(1, 2, "B", 2, 10)).toBe(-1);
    expect(row(1, 1, "A", 0, 13)).toBe(-1);
  });
});
