import { describe, expect, it } from "vitest";
import { arfcnOf, bandNear, bandsOf, pairedUplinkMHz } from "./bands";

const cell = (duplexMode: "FDD" | "TDD", carrierFreqMHz: number, bandwidthMHz: number, more = {}) => ({ duplexMode, carrierFreqMHz, bandwidthMHz, ...more });
const numbers = (c: Parameters<typeof bandsOf>[0]) => bandsOf(c).map((b) => b.band);

describe("NR bands (TS 38.101-1 and -2 Table 5.2-1)", () => {
  it("finds the bands that have all of a carrier, the narrowest first", () => {
    expect(numbers(cell("TDD", 3500, 100))).toEqual([78, 77]);
    expect(numbers(cell("TDD", 3790, 40))).toEqual([77]); // n78 ends at 3800
    expect(numbers(cell("FDD", 2140, 20))).toEqual([1, 65, 66]);
    expect(numbers(cell("TDD", 28000, 100))).toEqual([261, 257]);
  });

  it("goes by the uplink too, and by what the spectrum is", () => {
    expect(numbers(cell("FDD", 2140, 20, { uplinkFreqMHz: 1740 }))).toEqual([66]);
    expect(numbers(cell("TDD", 5500, 40, { sharedSpectrum: {} }))).toEqual([46]);
    expect(numbers(cell("TDD", 5500, 40))).toEqual([]);
    expect(numbers(cell("FDD", 3500, 40))).toEqual([]);
    expect(bandNear(cell("FDD", 3500, 40))?.band).toBe(78);
  });

  it("knows how far a band's uplink is from its downlink (Table 5.4.4-1)", () => {
    expect(pairedUplinkMHz(1, 2140)).toBeCloseTo(1950);
    expect(pairedUplinkMHz(20, 800)).toBeCloseTo(841); // above the downlink there
    expect(pairedUplinkMHz(28, 780)).toBeCloseTo(725);
    expect(pairedUplinkMHz(66, 2150)).toBeCloseTo(1750);
    expect(pairedUplinkMHz(78, 3500)).toBeUndefined();
    expect(pairedUplinkMHz(92, 1500)).toBeUndefined();
  });
});

describe("NR-ARFCN (TS 38.104 Table 5.4.2.1-1)", () => {
  it("counts in steps of 5, 15 and 60 kHz", () => {
    expect(arfcnOf(2140).arfcn).toBe(428000);
    expect(arfcnOf(3000).arfcn).toBe(600000);
    expect(arfcnOf(3600).arfcn).toBe(640000);
    expect(arfcnOf(24250.08).arfcn).toBe(2016667);
    expect(arfcnOf(28000.08).arfcn).toBe(2079167);
  });

  it("tells how far off a frequency is", () => {
    expect(arfcnOf(2140.002).offKhz).toBeCloseTo(2);
    expect(arfcnOf(3500).offKhz).toBeCloseTo(5);
  });
});
