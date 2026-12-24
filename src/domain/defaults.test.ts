// A new waveform works on every carrier: turning on the SSB, SIB1, random access and RedCap devices gives no errors.

import { describe, expect, it } from "vitest";
import { bandsOf } from "./bands";
import { bwpFitsCarrier } from "./carrier";
import { coreset0Rows } from "./coreset0";
import { broadcastSpan, defaultUplinkMHz, spacingsIn, usualFrequencyMHz } from "./defaults";
import { newWaveform, type NewCarrier } from "./fixtures";
import { carrierBandwidths, carrierMus, DUPLEX_MODES, frequencyRange, slotsPerFrame, type Mu } from "./nr";
import { prachOccasionsForSlot } from "./prach";
import { defaultRedCapBwps, defaultRedCapPrach } from "./redcap";
import { withRoomForSib1 } from "./sib1";
import { transmittedSsbs } from "./ssb";
import type { Waveform } from "./types";
import { validateWaveform } from "./validate";

const withSsb = (wf: Waveform): Waveform => ({ ...wf, ssb: { ...wf.ssb, enabled: true } });
const withSib1 = (wf: Waveform): Waveform => ({ ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, enabled: true } } });
const withPrach = (wf: Waveform): Waveform => ({ ...wf, prach: { ...wf.prach, enabled: true } });
const errors = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error").map((f) => `${f.field}: ${f.message}`);
const beams = (wf: Waveform) => transmittedSsbs(wf.config, wf.ssb).filter(Boolean).length;

const CARRIERS: NewCarrier[] = [2140, 3500, 28_000, 60_000].flatMap((carrierFreqMHz) =>
  carrierMus(carrierFreqMHz).flatMap((mu) => {
    const widths = carrierBandwidths(carrierFreqMHz, mu);
    return [...new Set([...widths.slice(0, mu < 5 ? 3 : 1), widths[widths.length - 1]])].flatMap((bandwidthMHz) =>
      (["TDD", "FDD"] as const).map((duplexMode) => ({ carrierFreqMHz, mu, bandwidthMHz, duplexMode })));
  }));
const nameOf = (c: NewCarrier) => `${c.carrierFreqMHz} MHz, µ=${c.mu}, ${c.bandwidthMHz} MHz, ${c.duplexMode}${c.periodicityMs ? `, ${c.periodicityMs} ms` : ""}`;

describe("where a new waveform starts", () => {
  it("has every spacing of its range", () => {
    // TS 38.104 Tables 5.3.2-1 to 5.3.2-3.
    expect(spacingsIn("FR1")).toEqual([0, 1, 2]);
    expect(spacingsIn("FR2")).toEqual([2, 3, 5, 6]);
    for (const range of ["FR1", "FR2"] as const) for (const mu of spacingsIn(range)) for (const duplexMode of DUPLEX_MODES) {
      const mhz = usualFrequencyMHz(range, duplexMode, mu);
      expect([range, frequencyRange(mhz).slice(0, 3), carrierMus(mhz).includes(mu)]).toEqual([range, range, true]);
    }
  });

  it("is in a band", () => {
    const at = (range: "FR1" | "FR2", duplexMode: "TDD" | "FDD", mu: Mu, bandwidthMHz: number) =>
      bandsOf({ duplexMode, bandwidthMHz, carrierFreqMHz: usualFrequencyMHz(range, duplexMode, mu) }).map((b) => b.band);
    expect(at("FR1", "TDD", 1, 100)).toContain(78);
    expect(at("FR1", "FDD", 0, 50)).toContain(1);
    expect(at("FR2", "TDD", 3, 400)).toContain(257);
    expect(at("FR2", "TDD", 6, 2000)).toContain(263);
  });
});

describe("a new waveform", () => {
  it.each(CARRIERS.map((c) => [nameOf(c), c] as const))("is valid with everything on: %s", (_, carrier) => {
    const wf = newWaveform(carrier);
    expect(errors(withSsb(wf))).toEqual([]);
    expect(beams(wf)).toBeGreaterThan(0);
    const cell = withPrach(withSsb(wf));
    expect(errors(cell)).toEqual([]);
    // In the first frame already, which is all that a short waveform has.
    expect(wf.slots.slice(0, slotsPerFrame(carrier.mu)).some((s) => prachOccasionsForSlot(cell, s.index).length > 0)).toBe(true);
    // Some carriers have no SIB1: at 60 kHz in FR1 there is no table for its CORESET, and the smallest one has 24 blocks.
    const rows = coreset0Rows(wf.config, wf.ssb);
    const possible = rows.length > 0 && wf.config.nRB >= 24;
    if (possible) expect(errors(withSib1(cell))).toEqual([]);
    else expect(errors(withSib1(cell)).join()).toContain("controlResourceSetZero");

    let id = 0;
    const own = defaultRedCapBwps(wf.config, broadcastSpan(cell), () => `r${id++}`);
    // At 960 kHz they would have 8 blocks, and the SSB alone has 20.
    if (!possible || !own.every((b) => b.numRb >= 24 && bwpFitsCarrier(b, wf.config.nRB))) return;
    const redCap = { rntis: [2], prach: defaultRedCapPrach(wf.config, cell.prach, own[1]) };
    const mixed = { ...cell, config: { ...wf.config, redCap }, bwps: [...wf.bwps, ...own] };
    expect(errors(withRoomForSib1(withSib1(mixed)))).toEqual([]);
  });

  it.each([0.5, 1, 2, 2.5, 5, 10])("is so with a TDD period of %f ms", (periodicityMs) => {
    for (const carrier of [{ carrierFreqMHz: 3500, mu: 1 as Mu, bandwidthMHz: 100 }, { carrierFreqMHz: 28_000, mu: 3 as Mu, bandwidthMHz: 100 }]) {
      expect(errors(withSib1(withPrach(withSsb(newWaveform({ ...carrier, duplexMode: "TDD", periodicityMs })))))).toEqual([]);
    }
  });

  it("has no warnings either on the usual carriers", () => {
    const usual: NewCarrier[] = [
      { carrierFreqMHz: 2140, mu: 0, bandwidthMHz: 20, duplexMode: "FDD" }, { carrierFreqMHz: 3500, mu: 1, bandwidthMHz: 100, duplexMode: "TDD" },
      { carrierFreqMHz: 28_000, mu: 3, bandwidthMHz: 100, duplexMode: "TDD" }, { carrierFreqMHz: 60_000, mu: 5, bandwidthMHz: 400, duplexMode: "TDD" },
    ];
    for (const carrier of usual) {
      const wf = withSib1(withPrach(withSsb(newWaveform(carrier))));
      for (const frames of [1, 2]) {
        const slots = wf.slots.slice(0, frames * slotsPerFrame(carrier.mu));
        expect(validateWaveform({ ...wf, slots }).findings.map((f) => f.message)).toEqual([]);
      }
    }
  });

  it("has its FDD uplink where the band has it", () => {
    // TS 38.101-1 Table 5.2-1 and 5.4.4-1: n1 is 190 MHz apart, n3 95, n28 55. 3.5 GHz has no band with two links.
    const uplink = (carrierFreqMHz: number, duplexMode: "FDD" | "TDD" = "FDD") => defaultUplinkMHz({ duplexMode, carrierFreqMHz, bandwidthMHz: 10 });
    expect([2150, 1842.5, 780].map((f) => uplink(f))).toEqual([1960, 1747.5, 725]);
    expect(uplink(3500)).toBeUndefined();
    expect(uplink(2150, "TDD")).toBeUndefined();
  });

  it("sends every SSB where the uplink leaves room for all", () => {
    const fdd = newWaveform({ carrierFreqMHz: 2140, mu: 0, bandwidthMHz: 20, duplexMode: "FDD" });
    expect(fdd.ssb.positionsInBurst).toBeUndefined();
    expect(fdd.ssb.startRb).toBe(43); // the middle of 106
  });

  it("takes a search space in which SIB1 of every SSB is clear of the uplink, if there is one", () => {
    // Slots 4, 9, 14 and 19 of twenty are the uplink's, and the ones before have two uplink symbols. SIB1 of eight SSBs in slots
    // that follow each other meets them, and with two in a slot it does not.
    const wf = newWaveform({ carrierFreqMHz: 3500, mu: 1, bandwidthMHz: 100, duplexMode: "TDD" });
    expect(wf.ssb.positionsInBurst).toBeUndefined();
    expect(wf.si.sib1.searchSpace0.nSlots).toBe(2);
  });

  it("leaves out the SSBs that have no place, and the first ones win", () => {
    const wf = newWaveform({ carrierFreqMHz: 28_000, mu: 3, bandwidthMHz: 100, duplexMode: "TDD" });
    expect(wf.ssb.positionsInBurst).toHaveLength(64);
    expect(wf.ssb.positionsInBurst![0]).toBe(true);
    expect(beams(wf)).toBeGreaterThan(32);
    // SIB1 can name exactly these: every group of eight that is sent has the same ones.
    const groups = Array.from({ length: 8 }, (_, g) => wf.ssb.positionsInBurst!.slice(8 * g, 8 * g + 8).map(Number).join(""));
    expect(new Set(groups.filter((g) => g.includes("1"))).size).toBe(1);
  });
});
