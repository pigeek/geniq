// Channel access in shared spectrum. Lengths are worked out from TS 38.211 §5.3.1: at 30 kHz a symbol has
// (2048 + 144) · 64 / 2 = 70144 T_c, or 71168 as the first of half a subframe; 16 and 25 µs are 31457.28 and 49152 T_c.

import { describe, expect, it } from "vitest";
import { accessMode, configuredGrantExtension, dynamicExtension } from "./channelAccess";
import { defaultParams, type ParamMap } from "./channelParams";
import { dciForGrant } from "./dci";
import { fapiProjection } from "./fapi";
import { alloc, makeBwps, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import type { SharedSpectrum } from "./rbSets";
import { ssbCases, ssbForCarrier, ssbLMax, ssbPlacesProblems, ssbPositionQcl, ssbSpansForSlot, type SsbConfig } from "./ssb";
import type { ChannelAllocation, WaveformConfig } from "./types";
import { validateWaveform } from "./validate";

const shared = (sharedSpectrum: SharedSpectrum | undefined = {}, patch: Partial<WaveformConfig> = {}): WaveformConfig =>
  makeConfig({ mu: 1, nRB: 106, bandwidthMHz: 40, duplexMode: "TDD", carrierFreqMHz: 5500, sharedSpectrum, ...patch });
const above52 = (sharedSpectrum: SharedSpectrum | undefined, patch: Partial<WaveformConfig> = {}) =>
  shared(sharedSpectrum, { mu: 3, nRB: 66, bandwidthMHz: 100, carrierFreqMHz: 60480, ...patch });

describe("the extended cyclic prefix (TS 38.211 §5.3.1)", () => {
  it("leaves 25 µs of one symbol, or of two at 60 kHz", () => {
    expect(dynamicExtension(shared(), 5, 1)).toBe(70144 - 49152);
    // The symbol before is the first of the half subframe.
    expect(dynamicExtension(shared(), 15, 1)).toBe(71168 - 49152);
    expect(dynamicExtension(shared(), 14, 1)).toBe(70144 - 49152);
    expect(dynamicExtension(shared({}, { mu: 2 }), 5, 1)).toBe(2 * 35072 - 49152);
    expect(dynamicExtension(shared(), 5, 0)).toBe(0);
  });

  it("goes by the timing advance and as many symbols as it can without RRC", () => {
    // Index 2: 70144 - 31457.28 - 25600 = 13086.72, and with a second symbol it would be longer than one.
    expect(dynamicExtension(shared(), 5, 2)).toBe(13086);
    // Index 3: one symbol is too short, and two leave 65536.
    expect(dynamicExtension(shared(), 5, 3)).toBe(2 * 70144 - 49152 - 25600);
    expect(dynamicExtension(shared({ timingAdvanceTc: 0 }), 5, 3)).toBe(70144 - 49152);
  });

  it("is never longer than a symbol, nor negative, with the numbers of RRC", () => {
    expect(dynamicExtension(shared({ cpExtensionC2: 2 }), 5, 2)).toBe(70144);
    expect(dynamicExtension(shared({ cpExtensionC3: 28 }), 15, 3)).toBe(71168);
    expect(dynamicExtension(shared({ cpExtensionC2: 1, timingAdvanceTc: 60000 }), 5, 2)).toBe(0);
  });

  it("counts the offset of a configured grant from 2^µ symbols before", () => {
    // One, two or four symbols.
    expect(configuredGrantExtension(shared({}, { mu: 0 }), 5, 1)).toBe(140288 - 49152);
    expect(configuredGrantExtension(shared(), 5, 0)).toBe(Math.floor(2 * 70144 - 31457.28));
    expect(configuredGrantExtension(shared({}, { mu: 2 }), 5, 5)).toBe(Math.floor(4 * 35072 - 61 * 1966.08));
    expect(configuredGrantExtension(shared(), 5, 6)).toBe(0);
  });
});

const pdcch = (dciFormat: string, patch: Partial<ChannelAllocation> = {}): ChannelAllocation =>
  ({ ...alloc("PDCCH", { startRb: 0, numRb: 48, startSymbol: 0, numSymbols: 2 }), id: `pdcch-${dciFormat}`, bwpId: "bwp-dl", ...patch, params: { ...defaultParams("PDCCH"), dciFormat, coresetRb: 48, ...patch.params } });
const data = (type: "PUSCH" | "PDSCH", params: ParamMap, patch: Partial<ChannelAllocation> = {}): ChannelAllocation =>
  ({ ...alloc(type, { startRb: 0, numRb: 50, startSymbol: 0, numSymbols: 14 }), id: type, bwpId: type === "PUSCH" ? "bwp-ul" : "bwp-dl", ...patch, params: { ...defaultParams(type), ...params } });

/** The field for the channel access in the DCI of the last of several grants to one device. */
function field(config: WaveformConfig, format: string, ...each: ParamMap[]) {
  const type = format.startsWith("0") ? "PUSCH" : "PDSCH";
  const grants = each.map((params, i) => ({ control: pdcch(format, { id: `c${i}` }), channel: data(type, params, { id: `d${i}`, scheduledBy: `c${i}` }), at: 5 * i }));
  const slots = grants.flatMap(({ control, channel, at }) =>
    type === "PUSCH" ? [makeSlot(at, "D", [control]), makeSlot(at + 4, "U", [channel])] : [makeSlot(at, "D", [control, channel])]);
  const { control, channel } = grants.at(-1)!;
  const dci = dciForGrant(config, control, channel, makeBwps(config), { slots }, type === "PUSCH" ? 4 : 0);
  return { ...dci.fields.find((f) => f.field.startsWith("ChannelAccess")), problems: dci.problems.filter((p) => p.field === "channelAccess").length, size: dci.sizeBits };
}

describe("the DCI field for channel access (TS 38.212 §7.3.1)", () => {
  it("has two bits in the fallback formats, for four of the combinations", () => {
    for (const format of ["0_0", "1_0"]) {
      expect(["2C/2", "2A/3", "2A/1", "1/0"].map((channelAccess) => field(shared(), format, { channelAccess }).raw)).toEqual([0, 1, 2, 3]);
      expect(field(shared(), format, {})).toMatchObject({ field: "ChannelAccess-CPext", bits: 2, raw: 3, problems: 0 });
      expect(field(shared(), format, { channelAccess: "2B/0" }).problems).toBe(1);
    }
  });

  it("is a row of the list that RRC gave the device in the others", () => {
    // One entry needs no bits; Table 7.3.1.1.2-35 has 2C/2 with class 3 in row 6, 1/0 with class 1 in row 28, 1/3 with class 4 in row 43.
    expect(field(shared(), "0_1", {})).toMatchObject({ field: "ChannelAccess-CPext-CAPC", bits: 0 });
    const [low, middle, high] = [{ channelAccess: "2C/2", accessPriority: 3 }, { channelAccess: "1/0" }, { channelAccess: "1/3", accessPriority: 4 }];
    expect(field(shared(), "0_1", low, high, middle)).toMatchObject({ bits: 2, raw: 1 });
    expect(String(field(shared(), "0_1", low, high, middle).value)).toContain("entry 28");
    expect(String(field(shared(), "0_2", middle, high).value)).toContain("entry 43");
    // Table 7.3.1.2.2-6 has no priority classes: rows 1 and 7.
    expect(field(shared(), "1_1", low, middle)).toMatchObject({ field: "ChannelAccess-CPext", bits: 1, raw: 1 });
    expect(String(field(shared(), "1_1", low, middle).value)).toContain("entry 7");
  });

  it("is a row of one table for everybody with semi-static channel access", () => {
    for (const format of ["0_0", "0_1", "1_0", "1_1"]) {
      expect(field(shared({ semiStatic: true }), format, { semiStaticAccess: "2" })).toMatchObject({ bits: 2, raw: 2 });
    }
  });

  it("is there above 52.6 GHz with channelAccessMode2", () => {
    expect([shared(undefined), above52({}), above52({ accessMode2: true }), above52(undefined)].map(accessMode)).toEqual(["dynamic", "none", "mode2", "none"]);
    expect(field(above52({ accessMode2: true }), "0_0", { channelAccess2: "3" })).toMatchObject({ bits: 2, raw: 2 });
    expect(field(above52({}), "0_0", {}).field).toBeUndefined();
    expect(field(above52({ accessMode2: true }), "1_1", { channelAccess2: "2" }, { channelAccess2: "3" })).toMatchObject({ bits: 1, raw: 1 });
    expect(field(above52({ accessMode2: true }), "1_0", {}).size - field(above52({}), "1_0", {}).size).toBe(2);
  });
});

describe("which channels are extended", () => {
  const extensions = (config: WaveformConfig, slots: ReturnType<typeof makeSlot>[]) =>
    fapiProjection(makeWaveform(slots, { config, bwps: makeBwps(config) })).slots.flatMap((s) => s.ulTti.pdus.map((p) => ("cpExtensionTc" in p ? p.cpExtensionTc : undefined)));
  const problems = (config: WaveformConfig, slots: ReturnType<typeof makeSlot>[]) =>
    validateWaveform(makeWaveform(slots, { config, bwps: makeBwps(config) })).findings.filter((f) => f.field === "cpExtension").map((f) => f.message);

  it("only the first transmission of a transport block", () => {
    const params = { rnti: 9, harqProcess: 1, cgStartingOffset: 1 };
    const sent = [0, 1].map((occasion) => data("PUSCH", { ...params, occasion, rv: [0, 2][occasion] }, { id: `p${occasion}`, startSymbol: 2, numSymbols: 10 }));
    expect(extensions(shared(), sent.map((a, i) => makeSlot(4 + i, "U", [a])))).toEqual([2 * 70144 + 1024 - 49152, undefined]);
  });

  it("goes by the DCI where there is one, and by the configured grant elsewhere", () => {
    const both = { channelAccess: "2A/1", cgStartingOffset: 0 };
    const granted = [makeSlot(0, "D", [pdcch("0_1", { id: "c" })]), makeSlot(4, "U", [data("PUSCH", both, { startSymbol: 5, numSymbols: 9, scheduledBy: "c" })])];
    expect(extensions(shared(), granted)).toEqual([70144 - 49152]);
    expect(extensions(shared(), [makeSlot(4, "U", [data("PUSCH", both, { startSymbol: 5, numSymbols: 9 })])])).toEqual([Math.floor(2 * 70144 - 31457.28)]);
    expect(extensions(shared(), [makeSlot(4, "U", [data("PUSCH", {}, { startSymbol: 5, numSymbols: 9 })])])).toEqual([undefined]);
  });

  it("none outside shared spectrum, nor above 52.6 GHz", () => {
    const pucch = { ...alloc("PUCCH", { startRb: 0, numRb: 1, startSymbol: 12, numSymbols: 2 }), bwpId: "bwp-ul", params: { ...defaultParams("PUCCH"), format: 0, cpExtension: 1 } };
    expect(extensions(shared(), [makeSlot(4, "U", [pucch])])).toEqual([70144 - 49152]);
    expect(extensions({ ...shared(), sharedSpectrum: undefined }, [makeSlot(4, "U", [pucch])])).toEqual([undefined]);
    expect(extensions(above52({ accessMode2: true }), [makeSlot(8, "U", [pucch])])).toEqual([undefined]);
  });

  it("says when the extension is in the way of something, or has no room", () => {
    const pucch = (startSymbol: number, cpExtension: number, id = "a") => ({ ...alloc("PUCCH", { startRb: 0, numRb: 1, startSymbol, numSymbols: 2 }), id, bwpId: "bwp-ul", params: { ...defaultParams("PUCCH"), format: 0, cpExtension } });
    expect(problems(shared(), [makeSlot(4, "U", [pucch(12, 1), pucch(9, 0, "b")])])).toEqual([]);
    expect(problems(shared(), [makeSlot(4, "U", [pucch(12, 1), pucch(10, 0, "b")])])[0]).toContain("begins in symbol 11");
    expect(problems(shared(), [makeSlot(3, "U", [pucch(12, 0, "b")]), makeSlot(4, "U", [pucch(0, 1)])])[0]).toContain("in slot #3");
    expect(problems(shared(), [makeSlot(3, "U", []), makeSlot(4, "U", [pucch(0, 1)])])).toEqual([]);
    expect(problems(shared(), [makeSlot(4, "U", [pucch(0, 1)])])[0]).toContain("before the waveform does");
    expect(problems(shared({ cpExtensionC2: 1, timingAdvanceTc: 60000 }), [makeSlot(4, "U", [pucch(12, 2)])])[0]).toContain("Nothing is left");
  });

  it("says when a PUSCH has the setting that does not count", () => {
    const sent = (params: ParamMap, scheduledBy?: string) => [makeSlot(0, "D", [pdcch("0_1", { id: "c" })]), makeSlot(4, "U", [data("PUSCH", params, { startSymbol: 5, numSymbols: 9, scheduledBy })])];
    expect(problems(shared(), sent({ cgStartingOffset: 2 }, "c"))[0]).toContain("starting offset is not used");
    expect(problems(shared(), sent({ channelAccess: "2A/1" }))[0]).toContain("no DCI schedules this PUSCH");
    expect([...problems(shared(), sent({ cgStartingOffset: 2 })), ...problems(shared(), sent({ channelAccess: "2A/1" }, "c")), ...problems(shared(), sent({}))]).toEqual([]);
  });

  it("checks the numbers of RRC", () => {
    const fields = (config: WaveformConfig) => validateWaveform(makeWaveform([makeSlot(0, "D", [])], { config, bwps: makeBwps(config) })).findings.filter((f) => f.severity === "error").map((f) => f.field);
    expect(fields(shared({ cpExtensionC2: 1, cpExtensionC3: 2, timingAdvanceTc: 0 }))).toEqual([]);
    expect(fields(shared({ cpExtensionC2: 29, cpExtensionC3: 1, timingAdvanceTc: -1 }))).toEqual(["cp-ExtensionC2", "cp-ExtensionC3", "T_TA"]);
    expect(fields(shared({}, { carrierFreqMHz: 28000, mu: 3, nRB: 66 }))).toContain("sharedSpectrum");
    expect(fields(above52({}))).toEqual([]);
  });
});

describe("SSBs of shared spectrum above 52.6 GHz (TS 38.213 §4.1)", () => {
  const ssb = (more: Partial<SsbConfig> = {}): SsbConfig => ({ enabled: true, periodicityMs: 20, ssbCase: "D", startRb: 4, betaPssDb: 0, kSsb: 0, ...more });
  const only = (...places: number[]) => Array.from({ length: 64 }, (_, i) => places.includes(i));

  it("has the candidates of any other cell, two of them for each of 32 SSBs", () => {
    const config = above52({});
    expect(ssbCases(config)).toEqual(["D", "F", "G"]);
    expect([ssbLMax(config, "D"), ssbPositionQcl(config, ssb()), ssbPositionQcl(config, ssb({ positionQcl: 32 }))]).toEqual([64, 64, 32]);
    expect(ssbPlacesProblems(config, ssb({ positionQcl: 32, positionsInBurst: only(1, 34) }))).toEqual([]);
    expect(ssbPlacesProblems(config, ssb({ positionQcl: 32, positionsInBurst: only(1, 33) }))[0].message).toContain("same SSB #1");
    expect(ssbPlacesProblems(config, ssb({ positionQcl: 8 }))[0].message).toContain("32 or 64");
    expect(ssbPlacesProblems(config, ssb({ discoveryWindowMs: 5 }))[0].message).toContain("1.25 ms here, not 5");
  });

  it("keeps devices clear of the other place of an SSB", () => {
    const one = ssb({ positionQcl: 32, positionsInBurst: only(33) });
    const places = (which: "sent" | "assumed") => Array.from({ length: 40 }, (_, slot) => ssbSpansForSlot(above52({}), one, slot, which).map((s) => s.ssbIndex)).flat();
    expect([places("sent"), places("assumed")]).toEqual([[33], [1, 33]]);
  });

  it("drops what a carrier does not know when it moves", () => {
    const moved = ssbForCarrier(above52({}), ssb({ positionQcl: 4, discoveryWindowMs: 5 }));
    expect([moved.positionQcl, moved.discoveryWindowMs]).toEqual([undefined, undefined]);
    expect(ssbForCarrier(shared(), ssb({ ssbCase: "C", positionQcl: 4 })).positionQcl).toBe(4);
  });
});
