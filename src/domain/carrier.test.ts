import { describe, expect, it } from "vitest";
import {
  bwpFitsCarrier,
  bwpFromLocationAndBandwidth,
  bwpInUse,
  bwpLocationAndBandwidth,
  bwpStartCrb,
  carrierFrequencyRangeMHz,
  crbToFrequencyMHz,
  fullCarrierBwp,
  MAX_N_RB,
  pointAForCentre,
  subcarrierToFrequencyMHz,
  type Bwp,
  type CarrierPlacement,
} from "./carrier";

describe("common RB grid (TS 38.211 §4.4.4.2)", () => {
  it("places CRB n at Point A + n * 12 * SCS", () => {
    // 30 kHz: one RB is 360 kHz = 0.36 MHz
    expect(crbToFrequencyMHz(3300, 0, 1)).toBe(3300);
    expect(crbToFrequencyMHz(3300, 10, 1)).toBeCloseTo(3303.6, 9);
    // 15 kHz: one RB is 180 kHz
    expect(crbToFrequencyMHz(3300, 10, 0)).toBeCloseTo(3301.8, 9);
  });

  it("addresses individual subcarriers", () => {
    expect(subcarrierToFrequencyMHz(3300, 0, 0, 1)).toBe(3300);
    expect(subcarrierToFrequencyMHz(3300, 0, 6, 1)).toBeCloseTo(3300.18, 9);
    // Subcarrier 12 of CRB 0 is subcarrier 0 of CRB 1.
    expect(subcarrierToFrequencyMHz(3300, 0, 12, 1)).toBeCloseTo(crbToFrequencyMHz(3300, 1, 1), 9);
  });
});

describe("carrier placement", () => {
  const placement: CarrierPlacement = { pointAMHz: 3300, offsetToCarrier: 0 };

  it("reports the carrier's frequency span", () => {
    const r = carrierFrequencyRangeMHz(placement, 51, 1);
    expect(r.lowMHz).toBe(3300);
    expect(r.highMHz).toBeCloseTo(3300 + (51 * 12 * 30) / 1000, 9);
    expect(r.centreMHz).toBeCloseTo((r.lowMHz + r.highMHz) / 2, 9);
  });

  it("shifts the carrier up by offsetToCarrier", () => {
    const offset = carrierFrequencyRangeMHz({ pointAMHz: 3300, offsetToCarrier: 10 }, 51, 1);
    expect(offset.lowMHz).toBeCloseTo(3303.6, 9);
  });

  it("round-trips a requested centre frequency through Point A", () => {
    const centre = 3500;
    const pointA = pointAForCentre(centre, 51, 1, 0);
    const r = carrierFrequencyRangeMHz({ pointAMHz: pointA, offsetToCarrier: 0 }, 51, 1);
    expect(r.centreMHz).toBeCloseTo(centre, 9);
  });

  it("round-trips a centre frequency with a non-zero carrier offset", () => {
    const pointA = pointAForCentre(3500, 106, 1, 12);
    const r = carrierFrequencyRangeMHz({ pointAMHz: pointA, offsetToCarrier: 12 }, 106, 1);
    expect(r.centreMHz).toBeCloseTo(3500, 9);
  });
});

describe("BWP locationAndBandwidth (TS 38.213 §12)", () => {
  const bwp = (startRb: number, numRb: number): Bwp =>
    ({ id: "b", label: "b", link: "DL", startRb, numRb, mu: 1, cyclicPrefix: "normal", isInitial: false });

  it("encodes (start, length) as a RIV over the 275-RB grid", () => {
    expect(bwpLocationAndBandwidth(bwp(0, 1))).toBe(0);
    expect(bwpLocationAndBandwidth(bwp(0, 51))).toBe(MAX_N_RB * 50);
    expect(bwpLocationAndBandwidth(bwp(4, 24))).toBe(MAX_N_RB * 23 + 4);
  });

  it("round-trips through the inverse for the low branch", () => {
    for (const [s, l] of [[0, 1], [4, 24], [10, 100], [0, 137]] as const) {
      expect(bwpFromLocationAndBandwidth(bwpLocationAndBandwidth(bwp(s, l)))).toEqual({ startRb: s, numRb: l });
    }
  });

  it("round-trips through the inverse for the high branch", () => {
    // L-1 > floor(275/2) = 137 switches to the complementary encoding.
    for (const [s, l] of [[0, 200], [10, 260], [0, 275]] as const) {
      expect(bwpFromLocationAndBandwidth(bwpLocationAndBandwidth(bwp(s, l)))).toEqual({ startRb: s, numRb: l });
    }
  });

  it("round-trips over the whole legal (start, length) space", () => {
    for (let s = 0; s < MAX_N_RB; s++) {
      for (let l = 1; l <= MAX_N_RB - s; l++) {
        const decoded = bwpFromLocationAndBandwidth(bwpLocationAndBandwidth(bwp(s, l)));
        expect(decoded, `start=${s} len=${l}`).toEqual({ startRb: s, numRb: l });
      }
    }
  });
});

describe("BWP helpers", () => {
  it("puts new channels in the part chosen for their link, or else in the first", () => {
    const part = (id: string, link: "DL" | "UL") => fullCarrierBwp(id, link, 273, 1, "normal");
    const parts = [part("d0", "DL"), part("u0", "UL"), part("d1", "DL"), part("u1", "UL")];
    const used = (active: Parameters<typeof bwpInUse>[1]) => (["DL", "UL"] as const).map((link) => bwpInUse(parts, active, link)?.id);
    expect(used({})).toEqual(["d0", "u0"]);
    expect(used({ UL: "u1" })).toEqual(["d0", "u1"]);
    expect(used({ DL: "d1", UL: "u1" })).toEqual(["d1", "u1"]);
    // The part is gone, or belongs to the other link now.
    expect(used({ DL: "u1", UL: "removed" })).toEqual(["d0", "u0"]);
  });

  it("converts a carrier-relative BWP start to a common RB index", () => {
    const placement: CarrierPlacement = { pointAMHz: 3300, offsetToCarrier: 10 };
    const b = fullCarrierBwp("b1", "DL", 51, 1, "normal");
    expect(bwpStartCrb(placement, b)).toBe(10);
    expect(bwpStartCrb(placement, { ...b, startRb: 6 })).toBe(16);
  });

  it("defaults to spanning the whole carrier", () => {
    const b = fullCarrierBwp("b1", "DL", 51, 1, "normal");
    expect(b).toMatchObject({ startRb: 0, numRb: 51, isInitial: true, link: "DL" });
  });

  it("detects a BWP that overruns the carrier", () => {
    const b = fullCarrierBwp("b1", "DL", 51, 1, "normal");
    expect(bwpFitsCarrier(b, 51)).toBe(true);
    expect(bwpFitsCarrier({ ...b, startRb: 40, numRb: 20 }, 51)).toBe(false);
    expect(bwpFitsCarrier({ ...b, startRb: -1 }, 51)).toBe(false);
    expect(bwpFitsCarrier({ ...b, numRb: 0 }, 51)).toBe(false);
  });
});
