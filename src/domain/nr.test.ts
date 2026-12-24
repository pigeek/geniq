import { describe, expect, it } from "vitest";
import {
  DEFAULT_TDD_PATTERN,
  TDD_PERIODICITIES,
  carrierBandwidths,
  carrierMus,
  fillTddPeriod,
  frequencyRange,
  scsKhz,
  slotDirection,
  slotFormat,
  slotsInPeriod,
  switchingSymbols,
  tddDirections,
  slotsPerFrame,
  slotsPerSubframe,
  suggestNrb,
  symbolsPerSlot,
  tddPeriodIsValid,
  type Mu,
  type TddConfig,
  type TddPattern,
} from "./nr";

describe("numerology", () => {
  it("SCS = 15 * 2^mu", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((m) => scsKhz(m as Mu))).toEqual([15, 30, 60, 120, 240, 480, 960]);
  });

  it("slots per subframe = 2^mu, per frame = 10x that", () => {
    expect([0, 1, 2, 3, 4].map((m) => slotsPerSubframe(m as Mu))).toEqual([1, 2, 4, 8, 16]);
    expect([0, 1, 2, 3, 4].map((m) => slotsPerFrame(m as Mu))).toEqual([10, 20, 40, 80, 160]);
  });

  it("symbols per slot: 14 normal CP, 12 extended CP", () => {
    expect(symbolsPerSlot("normal")).toBe(14);
    expect(symbolsPerSlot("extended")).toBe(12);
  });
});

describe("what a carrier can be (TS 38.104 §5.3.2)", () => {
  it("splits the spectrum where Table 5.1-1 does", () => {
    expect([3500, 7125, 24250, 52599, 52600, 71000].map(frequencyRange)).toEqual(["FR1", "FR1", "FR2-1", "FR2-1", "FR2-2", "FR2-2"]);
  });

  it("has other spacings and bandwidths in each part", () => {
    expect(carrierMus(3500).map(scsKhz)).toEqual([15, 30, 60]);
    expect(carrierMus(28000).map(scsKhz)).toEqual([60, 120]);
    expect(carrierMus(60000).map(scsKhz)).toEqual([120, 480, 960]);
    expect(carrierBandwidths(3500, 2)).not.toContain(5);
    expect(carrierBandwidths(28000, 3)).toEqual([50, 100, 200, 400]);
    expect(carrierBandwidths(60000, 5)).toEqual([400, 800, 1600]);
    expect(carrierBandwidths(60000, 6)).toEqual([400, 800, 1600, 2000]);
  });

  it("has the resource blocks of the tables", () => {
    expect(suggestNrb(5, 0, 700)).toBe(25);
    expect(suggestNrb(20, 1, 3500)).toBe(51);
    expect(suggestNrb(100, 1, 3500)).toBe(273);
    // The same bandwidth and spacing hold fewer blocks in FR1 than in FR2.
    expect(suggestNrb(100, 2, 3500)).toBe(135);
    expect(suggestNrb(100, 2, 28000)).toBe(132);
    expect(suggestNrb(1600, 5, 60000)).toBe(248);
    expect(suggestNrb(2000, 6, 60000)).toBe(148);
  });

  it("falls back to an estimate where the tables have none", () => {
    expect(suggestNrb(5, 2, 3500)).toBe(6); // 4.75 MHz in blocks of 720 kHz
  });

  it("leaves no carrier wider than its channel", () => {
    for (const frequency of [3500, 28000, 60000]) {
      for (const mu of carrierMus(frequency)) {
        for (const bandwidth of carrierBandwidths(frequency, mu)) {
          const occupied = (suggestNrb(bandwidth, mu, frequency) * 12 * scsKhz(mu)) / 1000;
          expect(occupied).toBeLessThan(bandwidth);
          expect(occupied).toBeGreaterThan(0.75 * bandwidth);
        }
      }
    }
  });
});

describe("TDD periods (TS 38.213 §11.1)", () => {
  it("are those the clause has for each spacing", () => {
    const valid = (mu: Mu) => TDD_PERIODICITIES.filter((p) => tddPeriodIsValid(p, mu));
    expect(valid(0)).toEqual([1, 2, 3, 4, 5, 10]);
    expect(valid(1)).toEqual([0.5, 1, 2, 2.5, 3, 4, 5, 10]);
    expect(valid(2)).toEqual([0.5, 1, 1.25, 2, 2.5, 3, 4, 5, 10]);
    expect(valid(3)).toEqual(TDD_PERIODICITIES);
    expect(valid(5)).toEqual(TDD_PERIODICITIES);
    expect(valid(6)).toEqual(TDD_PERIODICITIES.filter((p) => p !== 10));
  });
});

describe("TDD pattern -> slot directions (TS 38.213 §11.1)", () => {
  const pattern: TddPattern = {
    periodicityMs: 2.5,
    nrofDownlinkSlots: 3,
    nrofDownlinkSymbols: 10,
    nrofUplinkSlots: 1,
    nrofUplinkSymbols: 2,
  };

  const cell = (tddPattern: TddPattern, tddPattern2?: TddPattern): TddConfig => ({
    duplexMode: "TDD", mu: 1, cyclicPrefix: "normal", tddPattern, tddPattern2,
  });

  it("lays out D...S U... within one period", () => {
    expect(slotsInPeriod(pattern, 1)).toBe(5);
    expect(tddDirections(cell(pattern))).toEqual(["D", "D", "D", "S", "U"]);
  });

  it("omits the special slot when it has no DL/UL symbols", () => {
    const noSpecial: TddPattern = { ...pattern, nrofDownlinkSymbols: 0, nrofUplinkSymbols: 0, nrofUplinkSlots: 2 };
    expect(tddDirections(cell(noSpecial))).toEqual(["D", "D", "D", "U", "U"]);
  });

  it("ends with the uplink slots, and what the pattern leaves open comes before them (TS 38.213 §11.1)", () => {
    const short = cell({ ...pattern, nrofDownlinkSlots: 1, nrofUplinkSlots: 1 });
    expect(tddDirections(short)).toEqual(["D", "S", "F", "S", "U"]);
    // The downlink symbols follow the downlink slots, the uplink symbols precede the uplink slots.
    expect([1, 2, 3].map((slot) => slotFormat(short, slot))).toEqual([
      { downlink: 10, uplink: 0 }, { downlink: 0, uplink: 0 }, { downlink: 0, uplink: 2 },
    ]);
    expect(slotDirection(short, 9)).toBe("U");
  });

  it("takes turns with a second pattern", () => {
    // 3 ms of DDDSUU and 2 ms of DDDS, as in many 30 kHz networks.
    const two = cell(
      { periodicityMs: 3, nrofDownlinkSlots: 3, nrofDownlinkSymbols: 6, nrofUplinkSlots: 2, nrofUplinkSymbols: 4 },
      { periodicityMs: 2, nrofDownlinkSlots: 4, nrofDownlinkSymbols: 0, nrofUplinkSlots: 0, nrofUplinkSymbols: 0 },
    );
    expect(tddDirections(two).join("")).toBe("DDDSUUDDDD");
    expect(slotDirection(two, 13)).toBe("S");
    expect(slotFormat(two, 13)).toEqual({ downlink: 6, uplink: 4 });
  });

  it("is not a matter of direction with FDD", () => {
    expect(slotDirection({ ...cell(pattern), duplexMode: "FDD" }, 4)).toBe("D");
  });

  it("truncates when the pattern overfills the period", () => {
    const long: TddPattern = { ...pattern, nrofDownlinkSlots: 9 };
    expect(tddDirections(cell(long))).toHaveLength(5);
  });
});

describe("switchingSymbols", () => {
  const cell = (carrierFreqMHz: number, mu: Mu, more = {}) => ({ carrierFreqMHz, mu, cyclicPrefix: "normal" as const, duplexMode: "TDD" as const, ...more });

  it("is the change of direction and the head start of the uplink, in whole symbols", () => {
    // 25600 T_c twice are 26.04 µs. Symbols take 71.4, 35.7 and 17.8 µs.
    expect(([0, 1, 2] as const).map((mu) => switchingSymbols(cell(3500, mu)).toSend)).toEqual([1, 1, 2]);
    // 13792 T_c twice are 14.03 µs, against 17.8, 8.92, 2.23 and 1.115 µs.
    expect(([2, 3, 5, 6] as const).map((mu) => switchingSymbols(cell(60000, mu)).toSend)).toEqual([1, 2, 7, 13]);
  });

  it("is nothing after the uplink, which ends that much earlier at the device", () => {
    expect(switchingSymbols(cell(3500, 1)).toReceive).toBe(0);
    expect(switchingSymbols(cell(60000, 6)).toReceive).toBe(0);
  });

  it("knows a cell beside LTE, where the uplink of FDD has no head start (TS 38.133 Table 7.1.2-2)", () => {
    const lteCrs = [{}];
    expect(switchingSymbols(cell(2100, 0, { lteCrs, duplexMode: "FDD" }))).toEqual({ toSend: 1, toReceive: 1 });
    expect(switchingSymbols(cell(2100, 0, { lteCrs }))).toEqual({ toSend: 1, toReceive: 0 });
  });
});

describe("fillTddPeriod", () => {
  it("is the default pattern over the default period", () => {
    expect(fillTddPeriod(DEFAULT_TDD_PATTERN.periodicityMs, 1)).toEqual(DEFAULT_TDD_PATTERN);
  });

  it("leaves no slot of the period without a direction", () => {
    for (const mu of [0, 1, 2, 3, 5, 6] as const) {
      for (const periodMs of TDD_PERIODICITIES.filter((p) => tddPeriodIsValid(p, mu))) {
        const slots = tddDirections({ duplexMode: "TDD", mu, cyclicPrefix: "normal", tddPattern: fillTddPeriod(periodMs, mu) });
        expect(slots, `${periodMs} ms at mu ${mu}`).toHaveLength(periodMs * 2 ** mu);
        expect(slots).not.toContain("F");
      }
    }
  });
});
