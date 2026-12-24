// Which device sends while it receives, or too soon before or after. Gaps are worked out from TS 38.211 §4.3.2.

import { describe, expect, it } from "vitest";
import { fullCarrierBwp, type Bwp } from "./carrier";
import { alloc, makeConfig, makeSlot, makeWaveform, ssbOff } from "./fixtures";
import { parseWaveformDocument, serializeWaveformJson } from "./serialize";
import type { SsbConfig } from "./ssb";
import { turnaroundProblems } from "./turnaround";
import type { ChannelAllocation, Slot, WaveformConfig } from "./types";
import { validateWaveform } from "./validate";

const HALF = 200;
const FULL = 201;
const config: WaveformConfig = makeConfig({ nRB: 51, bandwidthMHz: 20, mu: 1, duplexMode: "FDD", redCap: { rntis: [HALF, FULL], halfDuplex: [HALF] } });

const down = (rnti: number, startSymbol: number, numSymbols: number, more: Partial<ChannelAllocation> = {}) =>
  alloc("PDSCH", { id: `d${rnti}`, startSymbol, numSymbols, startRb: 0, numRb: 10, params: { rnti }, ...more });
const up = (rnti: number, startSymbol: number, numSymbols: number, type: "PUSCH" | "PUCCH" | "SRS" = "PUSCH") =>
  alloc(type, { id: `u${rnti}`, startSymbol, numSymbols, startRb: 0, numRb: 10, params: { rnti } });
const cell = (slots: ChannelAllocation[][], more: Partial<Parameters<typeof makeWaveform>[1]> = {}) =>
  makeWaveform(slots.map((allocations, i) => makeSlot(i, "D", allocations)), { config, ...more });
const problems = (slots: ChannelAllocation[][], more = {}) => {
  const wf = cell(slots, more);
  return wf.slots.flatMap((s) => turnaroundProblems(wf, s).map(({ up, what, gap, needs }) => [up.id, what, gap, needs]));
};
const severities = (slots: ChannelAllocation[][], more = {}) =>
  validateWaveform(cell(slots, more)).findings.filter((f) => /TS 38.21[13] §(4.3.2|17.2)/.test(f.message)).map((f) => f.severity);

describe("a half-duplex RedCap device in FDD", () => {
  it("does not send while it receives", () => {
    expect(problems([[down(HALF, 2, 6), up(HALF, 6, 8)]])).toEqual([["u200", "PDSCH", -1, 1]]);
    expect(severities([[down(HALF, 2, 6), up(HALF, 6, 8)]])).toEqual(["error"]);
    for (const type of ["PUCCH", "SRS"] as const) expect(problems([[down(HALF, 2, 12), up(HALF, 13, 1, type)]])).toHaveLength(1);
  });

  it("needs a symbol before it sends at 30 kHz, and none before it receives", () => {
    expect(problems([[down(HALF, 0, 6), up(HALF, 6, 8)]])).toEqual([["u200", "PDSCH", 0, 1]]);
    expect(problems([[down(HALF, 0, 6), up(HALF, 7, 7)]])).toEqual([]);
    expect(problems([[up(HALF, 0, 6), down(HALF, 6, 8)]])).toEqual([]);
  });

  it("is looked at across slots", () => {
    expect(problems([[down(HALF, 2, 12)], [up(HALF, 0, 4)]])).toEqual([["u200", "PDSCH", 0, 1]]);
    expect(problems([[down(HALF, 2, 11)], [up(HALF, 0, 4)]])).toEqual([]);
  });

  it("is the only one that cannot do both", () => {
    expect(problems([[down(FULL, 0, 14), up(FULL, 0, 14)]])).toEqual([]);
    expect(problems([[down(HALF, 0, 14), up(FULL, 0, 14)]])).toEqual([]);
    expect(problems([[down(1, 0, 14), up(1, 0, 14)]])).toEqual([]);
  });

  it("misses a PDCCH that comes while it sends", () => {
    const pdcch = alloc("PDCCH", { id: "c", startSymbol: 0, numSymbols: 2, numRb: 48, params: { dciFormat: "0_1" } });
    const later = { ...up(HALF, 0, 14), id: "granted", scheduledBy: "c" };
    expect(problems([[pdcch, up(HALF, 0, 14)], [], [later]])).toEqual([["u200", "PDCCH", -1, 1]]);
    // The same PDCCH for another device.
    expect(problems([[pdcch, up(HALF, 0, 14)], [], [{ ...later, params: { rnti: FULL } }]])).toEqual([]);
  });

  it("listens to the SSBs of the bandwidth part it is in", () => {
    // Case C: the first SSB is in symbols 2 to 5 of slot 0.
    const ssb: SsbConfig = { ...ssbOff, enabled: true, startRb: 0, positionsInBurst: [true, ...Array(7).fill(false)] };
    expect(problems([[up(HALF, 5, 9)]], { ssb })).toEqual([["u200", "SSB", -1, 1]]);
    expect(severities([[up(HALF, 5, 9)]], { ssb })).toEqual(["error"]);
    // Right after it, only what a DCI asks for is sent.
    expect(problems([[up(HALF, 6, 8)]], { ssb })).toEqual([["u200", "SSB", 0, 1]]);
    expect(severities([[up(HALF, 6, 8)]], { ssb })).toEqual(["warning"]);
    expect(problems([[up(HALF, 7, 7)]], { ssb })).toEqual([]);
    expect(problems([[up(FULL, 5, 9)]], { ssb })).toEqual([]);

    const part = (id: string, startRb: number, more: Partial<Bwp> = {}): Bwp => ({ ...fullCarrierBwp(id, "DL", 24, 1, "normal"), startRb, isInitial: false, ...more });
    const bwps = [part("a", 0, { isInitial: true }), part("b", 26), fullCarrierBwp("ul", "UL", 51, 1, "normal")];
    const inPart = (bwpId: string): ChannelAllocation[][] => [[{ ...up(HALF, 5, 9), bwpId: "ul" }], [], [down(HALF, 0, 4, { bwpId })]];
    expect(problems(inPart("a"), { ssb, bwps })).toHaveLength(1);
    expect(problems(inPart("b"), { ssb, bwps })).toHaveLength(0);
    const own = { ...config, redCap: { ...config.redCap!, ssbs: [{ bwpId: "b", startRb: 28, kSsb: 0 }] } };
    expect(problems(inPart("b"), { ssb, bwps, config: own })).toHaveLength(1);
  });

  it("is one of the RedCap devices, and stays with the document", () => {
    const wf = cell([[]], { config: { ...config, redCap: { rntis: [HALF], halfDuplex: [7] } } });
    expect(validateWaveform(wf).findings.some((f) => f.field === "halfDuplexFDD-TypeA-RedCap" && f.severity === "error")).toBe(true);
    const back = parseWaveformDocument(serializeWaveformJson(cell([[]])));
    expect(back.waveform?.config.redCap).toEqual({ rntis: [HALF, FULL], halfDuplex: [HALF] });
  });
});

describe("a device in TDD", () => {
  const tdd = (carrierFreqMHz = 3500, mu: 0 | 1 | 2 | 3 = 1) => ({ config: makeConfig({ duplexMode: "TDD", carrierFreqMHz, mu, redCap: undefined }) });
  const slots = (kinds: Slot["direction"][], channels: ChannelAllocation[][], more: ReturnType<typeof tdd>) => {
    const wf = makeWaveform(channels.map((c, i) => makeSlot(i, kinds[i], c)), more);
    return wf.slots.flatMap((s) => turnaroundProblems(wf, s).map(({ up, sameDevice, gap, needs }) => [up.id, sameDevice, gap, needs]));
  };

  it("is looked at from a downlink slot to the uplink slot after it", () => {
    expect(slots(["D", "U"], [[down(1, 0, 14)], [up(1, 0, 14)]], tdd())).toEqual([["u1", true, 0, 1]]);
    expect(slots(["D", "U"], [[down(1, 0, 14)], [up(2, 0, 14)]], tdd())).toEqual([]);
    expect(slots(["D", "U"], [[down(1, 0, 13)], [up(1, 0, 14)]], tdd())).toEqual([]);
    expect(slots(["U", "D"], [[up(1, 0, 14)], [down(1, 0, 14)]], tdd())).toEqual([]);
  });

  it("needs two symbols at 120 kHz", () => {
    expect(slots(["S"], [[down(1, 0, 10), up(1, 11, 3)]], tdd(28000, 3))).toEqual([["u1", true, 1, 2]]);
    expect(slots(["S"], [[down(1, 0, 10), up(1, 12, 2)]], tdd(28000, 3))).toEqual([]);
  });
});
