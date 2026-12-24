import { describe, expect, it } from "vitest";
import { makeAlloc, makeConfig } from "./fixtures";
import {
  allocationEpreDbm,
  allocationPowerDbm,
  allocationReCount,
  dmrsEpreDbm,
  slotPowerDbm,
  sumDbm,
} from "./power";

const config = makeConfig({ ssbPowerDbm: 20 });

describe("EPRE resolution", () => {
  it("anchors everything on ss-PBCH-BlockPower", () => {
    const a = makeAlloc("PDSCH", { params: {} });
    expect(allocationEpreDbm(config, a)).toBe(20);
  });

  it("shifts a channel by its SSB-relative offset", () => {
    const boosted = makeAlloc("PDSCH", { params: { powerControlOffsetSsDb: 3 } });
    const cut = makeAlloc("PDSCH", { params: { powerControlOffsetSsDb: -3 } });
    expect(allocationEpreDbm(config, boosted)).toBe(23);
    expect(allocationEpreDbm(config, cut)).toBe(17);
  });

  it("moves with the carrier reference", () => {
    const a = makeAlloc("PDSCH", { params: { powerControlOffsetSsDb: 3 } });
    expect(allocationEpreDbm(makeConfig({ ssbPowerDbm: 0 }), a)).toBe(3);
    expect(allocationEpreDbm(makeConfig({ ssbPowerDbm: -10 }), a)).toBe(-7);
  });

  it("gives DMRS the power of the CDM groups that carry no data (TS 38.214 Table 4.1-1)", () => {
    const dmrs = (dmrsCdmGroups: number) =>
      dmrsEpreDbm(config, makeAlloc("PDSCH", { params: { powerControlOffsetSsDb: 0, dmrsCdmGroups } }));
    expect(dmrs(1)).toBe(20);
    expect(dmrs(2)).toBe(23);
    expect(dmrs(3)).toBeCloseTo(24.77);
  });
});

describe("total power over an allocation", () => {
  it("counts 12 RE per RB per symbol", () => {
    expect(allocationReCount(makeAlloc("PDSCH", { numSymbols: 14, numRb: 10 }))).toBe(1680);
  });

  it("is EPRE + 10log10(N_RE)", () => {
    const a = makeAlloc("PDSCH", { numSymbols: 1, numRb: 1, params: {} }); // 12 RE
    expect(allocationPowerDbm(config, a)).toBeCloseTo(20 + 10 * Math.log10(12), 9);
  });

  it("doubling the resource count adds ~3 dB", () => {
    const small = makeAlloc("PDSCH", { numSymbols: 1, numRb: 10, params: {} });
    const big = makeAlloc("PDSCH", { numSymbols: 1, numRb: 20, params: {} });
    expect(allocationPowerDbm(config, big) - allocationPowerDbm(config, small)).toBeCloseTo(3.0103, 3);
  });

  it("reports negative infinity for an empty allocation", () => {
    expect(allocationPowerDbm(config, makeAlloc("PDSCH", { numRb: 0 }))).toBe(-Infinity);
  });
});

describe("dBm summation", () => {
  it("adds in the linear domain", () => {
    // Two equal powers sum to +3 dB, not +double the dB value.
    expect(sumDbm([10, 10])).toBeCloseTo(13.0103, 4);
    expect(sumDbm([0, 0, 0, 0])).toBeCloseTo(6.0206, 4);
  });

  it("ignores non-finite contributions", () => {
    expect(sumDbm([10, -Infinity])).toBeCloseTo(10, 9);
    expect(sumDbm([])).toBe(-Infinity);
  });

  it("is dominated by the strongest term", () => {
    // 30 dB down contributes almost nothing.
    expect(sumDbm([20, -10])).toBeCloseTo(20, 2);
  });
});

describe("slot power", () => {
  it("sums every allocation in the slot", () => {
    const a = makeAlloc("PDSCH", { id: "a", numSymbols: 1, numRb: 1, params: {} });
    const b = makeAlloc("PDSCH", { id: "b", numSymbols: 1, numRb: 1, params: {} });
    const one = slotPowerDbm(config, [a]);
    expect(slotPowerDbm(config, [a, b])).toBeCloseTo(one + 3.0103, 3);
  });

  it("is empty for an empty slot", () => {
    expect(slotPowerDbm(config, [])).toBe(-Infinity);
  });

  it("keeps a uniform-power full-band model flat regardless of split", () => {
    // One 100-RB allocation and two 50-RB allocations at the same EPRE must
    // radiate the same total — the property a uniform test model relies on.
    const whole = makeAlloc("PDSCH", { id: "w", numSymbols: 12, numRb: 100, params: {} });
    const half1 = makeAlloc("PDSCH", { id: "h1", numSymbols: 12, numRb: 50, startRb: 0, params: {} });
    const half2 = makeAlloc("PDSCH", { id: "h2", numSymbols: 12, numRb: 50, startRb: 50, params: {} });
    expect(slotPowerDbm(config, [half1, half2])).toBeCloseTo(slotPowerDbm(config, [whole]), 9);
  });
});
