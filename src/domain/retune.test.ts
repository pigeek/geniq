// The same waveform at another carrier frequency.

import { describe, expect, it } from "vitest";
import { coreset0Rows } from "./coreset0";
import { settled } from "./coresets";
import { fapiProjection } from "./fapi";
import { defaultUplinkMHz } from "./defaults";
import { alloc, makeWaveform, makeSlot, newWaveform, type NewCarrier } from "./fixtures";
import { carrierMus, frequencyRange, type Mu } from "./nr";
import { retuned, ssbsWithoutPlace, whyNotAt } from "./retune";
import { builtSib1 } from "./sib1";
import { transmittedSsbs } from "./ssb";
import type { Waveform } from "./types";
import { validateWaveform } from "./validate";

const everythingOn = (wf: Waveform): Waveform => ({
  ...wf,
  ssb: { ...wf.ssb, enabled: true },
  prach: { ...wf.prach, enabled: true },
  si: { ...wf.si, sib1: { ...wf.si.sib1, enabled: coreset0Rows(wf.config, wf.ssb).length > 0 && wf.config.nRB >= 24 } },
});
const errors = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error").map((f) => `${f.field}: ${f.message}`);
const sent = (wf: Waveform) => transmittedSsbs(wf.config, wf.ssb).flatMap((on, i) => (on ? [i] : []));

const FDD: NewCarrier = { carrierFreqMHz: 2140, mu: 0, bandwidthMHz: 20, duplexMode: "FDD" };
const TDD: NewCarrier = { carrierFreqMHz: 3500, mu: 1, bandwidthMHz: 100, duplexMode: "TDD" };

describe("a waveform at another frequency", () => {
  it("is the same signal within a band, but for its frequencies", () => {
    const channels = [alloc("PDCCH", { id: "c", numSymbols: 2, numRb: 48 }), alloc("PDSCH", { id: "d", scheduledBy: "c", startSymbol: 2, numSymbols: 12 })];
    const plain = makeWaveform([makeSlot(0, "D", channels)]);
    const wf = settled({ ...plain, ssb: { ...plain.ssb, enabled: true, startRb: 15 } });
    const [before, after] = [fapiProjection(wf), fapiProjection(retuned(wf, { carrierFreqMHz: 3600 }))];
    expect(after.slots).toEqual(before.slots);
    // 51 blocks of 360 kHz have their lowest one 9.18 MHz below the centre.
    const { cellConfig } = after;
    expect(cellConfig.carrierCentreFrequencyMHz).toBeCloseTo(3600, 9);
    expect(cellConfig.absoluteFrequencyPointAMHz).toBeCloseTo(3590.82, 9);
    const { carrierCentreFrequencyMHz: _, absoluteFrequencyPointAMHz: __, ...rest } = cellConfig;
    expect(before.cellConfig).toMatchObject(rest);
  });

  it("is itself at its own frequency", () => {
    for (const carrier of [FDD, TDD]) {
      const wf = retuned(everythingOn(newWaveform(carrier)), newWaveform(carrier).config);
      expect(retuned(wf, wf.config)).toEqual(wf);
    }
  });

  it("tells devices about the new band in SIB1", () => {
    const wf = everythingOn(newWaveform(TDD));
    const at = retuned(wf, { carrierFreqMHz: 2600 });
    expect(builtSib1(wf)!.text).toMatch(/freqBandIndicatorNR 78\b/);
    // 100 MHz is more than n38 has.
    expect(builtSib1(at)!.text).toMatch(/freqBandIndicatorNR 41\b/);
    const chosen = { ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, settings: { ...wf.si.sib1.settings!, band: 77 } } } };
    // n77 is 3300 to 4200 MHz (TS 38.101-1 Table 5.2-1).
    expect(retuned(chosen, { carrierFreqMHz: 3900 }).si.sib1.settings?.band).toBe(77);
    expect(retuned(chosen, { carrierFreqMHz: 2600 }).si.sib1.settings?.band).toBeUndefined();
  });

  it("sends the same SSBs where there are places for more, and has them all again on the way back", () => {
    const low = everythingOn(newWaveform(FDD));
    expect(sent(low)).toEqual([0, 1, 2, 3]);
    const high = retuned(low, { carrierFreqMHz: 3500 });
    expect(transmittedSsbs(high.config, high.ssb)).toHaveLength(8);
    expect(sent(high)).toEqual([0, 1, 2, 3]);
    expect(ssbsWithoutPlace(low, high)).toEqual([]);

    const eight = everythingOn(newWaveform({ ...FDD, carrierFreqMHz: 3500 }));
    const four = retuned(eight, { carrierFreqMHz: 2140 });
    expect(sent(eight)).toHaveLength(8);
    expect(sent(four)).toEqual([0, 1, 2, 3]);
    expect(ssbsWithoutPlace(eight, four)).toEqual([4, 5, 6, 7]);
    expect(sent(retuned(four, { carrierFreqMHz: 3500 }))).toEqual(sent(eight));
  });

  it("has a new usual uplink, whatever the old one was", () => {
    const { config } = newWaveform(FDD);
    expect(config.uplinkFreqMHz).toBe(1950);
    // n3 has its uplink 95 MHz below (TS 38.101-1 Table 5.4.4-1).
    expect(defaultUplinkMHz({ ...config, carrierFreqMHz: 1842.5 })).toBe(1747.5);
  });

  it("keeps the FDD uplink it is given, and a TDD carrier has none", () => {
    expect(retuned(newWaveform(FDD), { carrierFreqMHz: 2150, uplinkFreqMHz: 1960 }).config.uplinkFreqMHz).toBe(1960);
    expect(retuned(newWaveform(FDD), { carrierFreqMHz: 2150 }).config).not.toHaveProperty("uplinkFreqMHz");
    expect(retuned(newWaveform(TDD), { carrierFreqMHz: 3600, uplinkFreqMHz: 1960 }).config).not.toHaveProperty("uplinkFreqMHz");
  });

  // 780 MHz is in n28. In none of these is a carrier without any band, for which SIB1 has to be told one.
  const FREQUENCIES = [780, 1842.5, 2140, 2600, 3500, 4700, 5500, 28_000, 39_000, 60_000];
  const PAIRS = [2140, 3500, 28_000, 60_000].flatMap((from) =>
    carrierMus(from).flatMap((mu) => (["TDD", "FDD"] as const).map((duplexMode): NewCarrier => ({ carrierFreqMHz: from, mu, duplexMode, bandwidthMHz: mu < 2 ? 20 : mu < 4 ? 50 : 400 }))));
  it.each(PAIRS.map((c) => [`${c.carrierFreqMHz} MHz, µ=${c.mu}, ${c.duplexMode}`, c] as const))("has no errors wherever the carrier can be: from %s", (_, carrier) => {
    if (carrier.carrierFreqMHz === 60_000 && carrier.mu === 3) carrier = { ...carrier, bandwidthMHz: 100 };
    const wf = everythingOn(newWaveform(carrier));
    expect(errors(wf)).toEqual([]);
    for (const carrierFreqMHz of FREQUENCIES.filter((f) => whyNotAt(wf.config, f) === null)) {
      const at = retuned(wf, { carrierFreqMHz });
      // No table for CORESET#0 at 60 kHz in FR1, so no SIB1 either.
      if (at.si.sib1.enabled && coreset0Rows(at.config, at.ssb).length === 0) continue;
      expect([carrierFreqMHz, errors(at)]).toEqual([carrierFreqMHz, []]);
    }
  });
});

describe("where a carrier can be", () => {
  it("follows from its grid (TS 38.104 §5.3.2)", () => {
    const { config } = newWaveform(TDD);
    expect(whyNotAt(config, 2600)).toBeNull();
    expect(whyNotAt(config, 28_000)).toContain("can have 60 or 120 kHz");
    expect(whyNotAt(config, 0)).toContain("above 0");
    expect(whyNotAt(config, Number.NaN)).toContain("above 0");
    // At 60 kHz, 50 MHz has 65 blocks in FR1 and 66 in FR2, and 20 MHz does not exist in FR2.
    const wide = (carrierFreqMHz: number, bandwidthMHz: number) => newWaveform({ carrierFreqMHz, mu: 2 as Mu, bandwidthMHz, duplexMode: "TDD" }).config;
    expect(whyNotAt(wide(3500, 50), 28_000)).toBeNull();
    expect(whyNotAt(wide(28_000, 50), 3500)).toContain("66 resource blocks");
    expect(whyNotAt(wide(3500, 20), 28_000)).toContain("20 MHz wide");
  });

  it("lets it cross between frequency ranges with the settings of the other one", () => {
    const wf = everythingOn(newWaveform({ carrierFreqMHz: 3500, mu: 2, bandwidthMHz: 50, duplexMode: "TDD" }));
    const at = retuned(wf, { carrierFreqMHz: 28_000 });
    expect([frequencyRange(at.config.carrierFreqMHz), at.ssb.ssbCase, at.ssb.enabled, at.prach.enabled]).toEqual(["FR2-1", "D", true, true]);
  });
});
