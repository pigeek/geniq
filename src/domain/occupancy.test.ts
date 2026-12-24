// The blocks drawn in the grid. Expected values are worked by hand from the clauses.

import { describe, expect, it } from "vitest";
import { defaultParams } from "./channelParams";
import { makeAlloc, makeBwps, makeConfig, makeSlot } from "./fixtures";
import { slotOccupancy, withDmrsPlaced } from "./occupancy";
import { defaultSiConfig } from "./si";
import type { SsbConfig } from "./ssb";
import type { ChannelAllocation } from "./types";
import { rbRuns } from "./vrb";

const config = makeConfig({ nRB: 51 });
const bwps = makeBwps(config);
const place = (type: "PDSCH" | "PDCCH", params = {}, patch = {}) =>
  makeAlloc(type, { startSymbol: 2, numSymbols: 12, bwpId: "bwp-dl", params: { ...defaultParams(type), ...params }, ...patch });
const runs = (a: ReturnType<typeof place>) =>
  rbRuns(slotOccupancy(config, bwps, makeSlot(0, "D", [a]), undefined, undefined).rbsOf(a));

describe("blocks a channel occupies", () => {
  it("is the rectangle for a contiguous grant", () => {
    expect(runs(place("PDSCH", {}, { startRb: 7, numRb: 10 }))).toEqual([[7, 10]]);
  });

  it("is the selected groups for allocation type 0 (TS 38.214 §5.1.2.2.1)", () => {
    // 51 blocks, configuration 1: groups of 4. 1011 0011 1 is groups 0, 2, 3, 6, 7, 8.
    const a = place("PDSCH", { resourceAllocation: 0, rbgConfig: 1, rbgBitmap: "b38" }, { startRb: 0, numRb: 36 });
    expect(runs(a)).toEqual([[0, 4], [8, 8], [24, 12]]);
  });

  it("follows the interleaver (TS 38.211 §7.3.1.6)", () => {
    // 26 bundles of 2, 13 columns: bundles 0 to 3 go to 0, 13, 1 and 14.
    const a = place("PDSCH", { vrbToPrbMapping: "interleaved", vrbToPrbInterleaverSize: 2 }, { startRb: 0, numRb: 8 });
    expect(runs(a)).toEqual([[0, 4], [26, 4]]);
  });

  it("is a CORESET's groups of six", () => {
    // 1010 0…: groups 0 and 2.
    const a = place("PDCCH", { freqDomainResources: "a00000000000" }, { startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 18 });
    expect(runs(a)).toEqual([[0, 6], [12, 6]]);
  });

  it("puts SIB1 inside CORESET#0", () => {
    const ssb: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 15, betaPssDb: 0, kSsb: 0 };
    const si = defaultSiConfig(config);
    si.sib1.enabled = true;
    si.sib1.coreset0 = { ...si.sib1.coreset0, rbOffset: 0, nRb: 24 };
    let seen = 0;
    for (let index = 0; index < 20; index++) {
      const { allocations, rbsOf, rectOf } = slotOccupancy(config, bwps, makeSlot(index), si, ssb);
      for (const a of allocations) {
        const rbs = rbsOf(a);
        expect(Math.min(...rbs)).toBeGreaterThanOrEqual(15);
        expect(Math.max(...rbs)).toBeLessThan(39);
        expect(rectOf(a).startRb).toBeGreaterThanOrEqual(15);
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});

describe("where a type B DM-RS goes", () => {
  const params = { mappingType: "B", dmrsAddPos: 0, mcs: 5 };
  const coreset = (startSymbol: number, numSymbols: number, startRb = 0) =>
    makeAlloc("PDCCH", { id: `c${startSymbol}-${startRb}`, startSymbol, numSymbols, startRb, numRb: 24, params: { coresetRb: 24 } });
  const shift = (pdsch: Partial<ChannelAllocation>, ...coresets: ChannelAllocation[]) => {
    const config = makeConfig();
    const a = makeAlloc("PDSCH", { startRb: 0, numRb: 20, params, ...pdsch });
    const placed = withDmrsPlaced(config, makeBwps(config), makeSlot(0, "D", [...coresets, a]), undefined, undefined);
    return placed.allocations.at(-1)!.params.dmrsShift;
  };

  it("waits for the CORESET it meets, and for the next one right behind it", () => {
    expect(shift({ startSymbol: 0, numSymbols: 9 }, coreset(0, 2))).toBe(2);
    expect(shift({ startSymbol: 1, numSymbols: 9 }, coreset(0, 2))).toBe(1);
    expect(shift({ startSymbol: 0, numSymbols: 9 }, coreset(2, 1), coreset(0, 2))).toBe(3);
  });

  it("does not wait for one that is over, or on other blocks", () => {
    expect(shift({ startSymbol: 2, numSymbols: 9 }, coreset(0, 2))).toBe(0);
    expect(shift({ startSymbol: 0, numSymbols: 9, startRb: 30 }, coreset(0, 2))).toBe(0);
  });

  it("leaves type A alone", () => {
    expect(shift({ startSymbol: 0, numSymbols: 14, params: { mcs: 5 } }, coreset(0, 2))).toBeUndefined();
  });
});
