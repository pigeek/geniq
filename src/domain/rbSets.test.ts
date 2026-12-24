// The uplink in shared spectrum. Expected values are worked out from TS 38.211
// §4.4.4.6, §5.3.2 and §6.3.2, TS 38.212 §7.3.1, TS 38.213 §9.2.1, TS 38.214 §6.1.2.2.3
// and §7, and TS 38.101-1 Table 5.3.3-2.

import { describe, expect, it } from "vitest";
import type { ParamMap } from "./channelParams";
import { resolveAllocation } from "./constraints";
import { dciForGrant } from "./dci";
import { fapiProjection, type FapiPrachPdu, type FapiPucchPdu, type FapiPuschPdu } from "./fapi";
import { alloc, makeBwps, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import { defaultPrachConfig, prachFirstRb } from "./prach";
import { pucchsAreOrthogonal, pucchSizes } from "./pucch";
import { interlacedRbs, interlaceField, nominalRbSets, rbSetProblems, rbSetsInBwp, uplinkRbSets } from "./rbSets";
import type { ChannelAllocation, WaveformConfig } from "./types";
import { validateWaveform } from "./validate";

const shared = (patch: Partial<WaveformConfig> = {}): WaveformConfig =>
  makeConfig({ mu: 1, nRB: 106, bandwidthMHz: 40, duplexMode: "TDD", carrierFreqMHz: 5500, sharedSpectrum: {}, ...patch });
const uplink = (type: "PUSCH" | "PUCCH", patch: Partial<ChannelAllocation>, params: ParamMap) =>
  alloc(type, { id: type, startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 50, ...patch, params: { ...(type === "PUSCH" ? { resourceAllocation: 2 } : { interlaced: true }), ...params } });
const withUplink = (allocations: ChannelAllocation[], config = shared()) => {
  const slot = makeSlot(0, "U", []);
  const bwps = makeBwps(config);
  slot.allocations = allocations.map((a) => resolveAllocation(config, slot, a, bwps));
  return makeWaveform([slot], { config, bwps });
};
const pdu = <T,>(allocations: ChannelAllocation[], config?: WaveformConfig) => fapiProjection(withUplink(allocations, config)).slots[0].ulTti.pdus[0] as T;
const taken = (bitmap: string | undefined) => [...(bitmap ?? "")].flatMap((bit, i) => (bit === "1" ? [i] : []));
const step = (first: number, by: number, count: number) => Array.from({ length: count }, (_, i) => first + i * by);
const errorsOf = (wf: ReturnType<typeof withUplink>) => validateWaveform(wf).findings.filter((f) => f.severity === "error" && !f.pdu.startsWith("DL"));

describe("RB sets", () => {
  it("are the nominal ones when no guard bands are configured", () => {
    expect(nominalRbSets(shared({ nRB: 273 })).map((s) => [s.start, s.size])).toEqual([[0, 50], [56, 50], [112, 49], [167, 50], [223, 50]]);
    expect(nominalRbSets(shared({ mu: 0, nRB: 216 })).map((s) => [s.start, s.size])).toEqual([[0, 105], [111, 105]]);
    expect(nominalRbSets(shared({ nRB: 51 }))).toEqual([{ start: 0, size: 51 }]);
  });

  it("lie between the configured guard bands", () => {
    const config = shared({ sharedSpectrum: { guardBandsUl: [[49, 7]] } });
    expect(uplinkRbSets(config)).toEqual([{ start: 0, size: 49 }, { start: 56, size: 50 }]);
    expect(rbSetProblems(config)).toEqual([]);
  });

  it("have no guard bands at all, or ones as wide as the nominal", () => {
    expect(rbSetProblems(shared({ sharedSpectrum: { guardBandsUl: [[51, 0]] } }))).toEqual([]);
    expect(rbSetProblems(shared({ sharedSpectrum: { guardBandsUl: [[50, 4]] } }))[0]).toContain("at least 6");
    expect(rbSetProblems(shared({ sharedSpectrum: { guardBandsUl: [[40, 0]] } }))[0]).toContain("50 to 55");
    expect(rbSetProblems(shared({ sharedSpectrum: { guardBandsUl: [[50, 60]] } }))[0]).toContain("follow each other");
  });

  it("are counted from the start of the bandwidth part", () => {
    expect(rbSetsInBwp(shared({ nRB: 273 }), { startRb: 56, numRb: 105 })).toEqual([{ start: 0, size: 50 }, { start: 56, size: 49 }]);
  });
});

describe("interlaces", () => {
  it("are counted from common RB 0", () => {
    // The bandwidth part starts on common RB 7, so its first block of interlace 0 is common RB 10.
    const a = uplink("PUSCH", { numRb: 50 }, { interlaces: "10000" });
    expect(interlacedRbs(a, 7, 1)).toEqual(step(3, 5, 10));
    expect(interlacedRbs({ ...a, numRb: 105 }, 7, 0)).toEqual(step(3, 10, 11));
  });

  it("lose blocks until a transform fits", () => {
    // Every fifth of 106 blocks from 0 is 22 of them, and 20 is the largest 2^a·3^b·5^c up to that.
    const a = uplink("PUSCH", { numRb: 106 }, { interlaces: "1", transformPrecoding: true });
    expect(interlacedRbs(a, 0, 1)).toEqual(step(0, 5, 20));
    expect(interlacedRbs({ ...a, params: { ...a.params, transformPrecoding: false } }, 0, 1)).toHaveLength(22);
  });

  it.each([
    [[3], 3], [[2, 3, 4], 22], [step(0, 1, 10), 19], [[0, 5], 55], [[0, 1, 5, 6], 56], [[1, 6], 57],
    [[1, 2, 3, 4, 6, 7, 8, 9], 58], [[2, 7], 59], [[2, 3, 4, 7, 8, 9], 60], [[3, 8], 61], [[4, 9], 62], [[0, 2], null],
  ])("%j are %s in a DCI at 15 kHz", (interlaces, value) => {
    expect(interlaceField(interlaces, 0)).toEqual({ value, bits: 6 });
  });

  it("are a bitmap in a DCI at 30 kHz", () => {
    expect(interlaceField([0, 3], 1)).toEqual({ value: 0b10010, bits: 5 });
  });
});

describe("interlaced PUSCH", () => {
  it("snaps to whole RB sets and the guard band between them", () => {
    const config = shared();
    const slot = makeSlot(0, "U", []);
    const at = (startRb: number, numRb: number) => {
      const a = resolveAllocation(config, slot, uplink("PUSCH", { startRb, numRb }, {}), makeBwps(config));
      return [a.startRb, a.numRb];
    };
    expect(at(3, 10)).toEqual([0, 50]);
    expect(at(60, 20)).toEqual([56, 50]);
    expect(at(10, 80)).toEqual([0, 106]);
  });

  it("is a bitmap of blocks in the projection", () => {
    const p = pdu<FapiPuschPdu>([uplink("PUSCH", { startRb: 56 }, { interlaces: "01010" })]);
    expect(p).toMatchObject({ resourceAlloc: 2, rbgSize: 1, rbSize: 20 });
    expect(taken(p.rbBitmap)).toEqual([...step(56, 5, 10), ...step(58, 5, 10)].sort((a, b) => a - b));
  });

  it("needs shared spectrum, and all of the cell's uplink with it", () => {
    const a = uplink("PUSCH", {}, {});
    expect(errorsOf(withUplink([a]))).toEqual([]);
    expect(errorsOf(withUplink([a], shared({ sharedSpectrum: undefined })))[0].message).toContain("shared spectrum");
    expect(errorsOf(withUplink([a], shared({ mu: 2, nRB: 51 })))[0].message).toContain("15 and 30 kHz");
    const plain = alloc("PUCCH", { id: "c", startSymbol: 0, numSymbols: 14, startRb: 60, numRb: 1, params: { rnti: 3 } });
    expect(errorsOf(withUplink([a, plain])).map((f) => f.field)).toEqual(["useInterlacePUCCH-PUSCH"]);
  });
});

describe("DCIs in shared spectrum", () => {
  const config = shared();
  const bwps = makeBwps(config);
  const dci = (format: string, params: ParamMap, patch: Partial<ChannelAllocation> = {}, space = "ue-Specific") =>
    dciForGrant(config, alloc("PDCCH", { params: { dciFormat: format, searchSpaceType: space } }), uplink("PUSCH", patch, params), bwps, { offsetToCarrier: 0 }, 4);
  const assignment = (d: ReturnType<typeof dci>) => d.fields.find((f) => f.field === "Freq-domain resource assignment")!;

  it("have the interlaces and then the RB sets", () => {
    // Two RB sets have three combinations: 2 bits. RB set 1 alone is RIV 1, both are RIV 2.
    expect(assignment(dci("0_1", { interlaces: "00100" }, { startRb: 56 }))).toMatchObject({ bits: 7, raw: 0b0010001 });
    expect(assignment(dci("0_1", { interlaces: "11111" }, { numRb: 106 }))).toMatchObject({ bits: 7, raw: 0b1111110 });
    expect(assignment(dci("0_0", { interlaces: "00100" }, { startRb: 56 }))).toMatchObject({ bits: 7 });
    expect(assignment(dci("0_0", { interlaces: "00100" }, {}, "common-Type3"))).toMatchObject({ bits: 5, raw: 0b00100 });
  });

  it("say how to access the channel in the fallback formats", () => {
    // 106 blocks have RIVs of 13 bits: 28 + 13 bits of format 1_0, and 2 more here.
    const d = dci("0_0", { interlaces: "1" });
    expect(d.fields.find((f) => f.field === "ChannelAccess-CPext")).toMatchObject({ bits: 2, raw: 3 });
    expect(d.sizeBits).toBe(43);
    expect(dci("0_1", {}).fields.some((f) => f.field === "ChannelAccess-CPext")).toBe(false);
  });
});

describe("interlaced PUCCH", () => {
  const pucch = (params: ParamMap, patch: Partial<ChannelAllocation> = {}) => uplink("PUCCH", { numSymbols: Number(params.format) % 2 ? 14 : 2, ...patch }, params);

  it("has ten or eleven blocks per interlace, and format 3 always ten", () => {
    const config = shared({ sharedSpectrum: { guardBandsUl: [[51, 0]] } });
    const blocks = (params: ParamMap) => pdu<FapiPucchPdu>([pucch(params)], config);
    expect(taken(blocks({ format: 2, interlaces: "1", harqAckBitLen: 8 }).rbBitmap)).toEqual(step(0, 5, 11));
    expect(taken(blocks({ format: 3, interlaces: "1", harqAckBitLen: 8 }).rbBitmap)).toEqual(step(0, 5, 10));
    // Blocks 0 to 46 of interlaces 0 and 1, without the eleventh of interlace 0 at 50.
    expect(taken(blocks({ format: 3, interlaces: "11", harqAckBitLen: 40 }).rbBitmap)).toEqual(step(0, 5, 10).flatMap((q) => [q, q + 1]));
    expect(blocks({ format: 0, interlaces: "00001" })).toMatchObject({ prbSize: 10, PreDftOccLen: 0 });
  });

  it("shares the coded bits of an interlace with an orthogonal cover code", () => {
    // Format 2: 16 bits per block and symbol, on 10 blocks and 2 symbols; format 3 has 24 on the 12 symbols without DM-RS.
    const coded = (params: ParamMap) => pucchSizes({ ...pucch(params), numRb: 10 }).coded[0];
    expect(coded({ format: 2, harqAckBitLen: 8, interlaces: "1", interlaceOcc: 4 })).toBe((16 * 2 * 10) / 4);
    expect(coded({ format: 3, harqAckBitLen: 8, interlaces: "1", interlaceOcc: 2 })).toBe((24 * 12 * 10) / 2);
    expect(coded({ format: 3, harqAckBitLen: 8, interlaces: "11", interlaceOcc: 2 })).toBe(24 * 12 * 10);
    const pair = (occIndex: number) => pucch({ format: 2, harqAckBitLen: 8, interlaces: "1", interlaceOcc: 2, occIndex });
    expect(pucchsAreOrthogonal(pair(0), pair(1), 0)).toBe(true);
    expect(pucchsAreOrthogonal(pair(0), pair(0), 0)).toBe(false);
  });

  it("does not take more interlaces than its format has", () => {
    expect(errorsOf(withUplink([pucch({ format: 0, interlaces: "11" })]))[0].message).toContain("one interlace");
    expect(errorsOf(withUplink([pucch({ format: 2, interlaces: "111", harqAckBitLen: 8 })]))[0].message).toContain("one or two");
    expect(errorsOf(withUplink([pucch({ format: 2, interlaces: "11", harqAckBitLen: 80 })]))).toEqual([]);
  });
});

describe("preambles of 571 elements", () => {
  const prach = { ...defaultPrachConfig(), enabled: true, configurationIndex: 159, sequenceLength: 571 as const, scsKhz: 30, msg1FrequencyStart: 2 };

  it("go into RB sets of their own", () => {
    const config = shared({ nRB: 273, bandwidthMHz: 100 });
    const bwps = makeBwps(config);
    expect([0, 1, 2, 3].map((n) => prachFirstRb(config, { prach, bwp: bwps.find((b) => b.link === "UL") }, n))).toEqual([2, 58, 114, 169]);
    // From the second RB set on there are only four, and 48 blocks do not fit from block 5 of the third, which has 49.
    expect(prachFirstRb(config, { prach: { ...prach, msg1FrequencyStart: 58 }, bwp: bwps.find((b) => b.link === "UL") }, 4)).toBeUndefined();
    const wf = (patch: object) => makeWaveform([0, 1, 18, 19].map((i) => makeSlot(i, "U", [])), { config, bwps, prach: { ...prach, ...patch } });
    const rb = fapiProjection(wf({ msg1Fdm: 4 })).slots.flatMap((s) => s.ulTti.pdus as FapiPrachPdu[]).filter((p) => p.timeOccasion === 0).map((p) => p.rbStart);
    expect(rb.slice(0, 4)).toEqual([2, 58, 114, 169]);
    const fields = (patch: object) => validateWaveform(wf(patch)).findings.filter((f) => f.severity === "error").map((f) => f.message);
    expect(fields({ msg1Fdm: 4, msg1FrequencyStart: 0 })).toEqual([]);
    expect(fields({ msg1Fdm: 4 })[0]).toContain("occasion 2");
    expect(fields({ msg1Fdm: 8, msg1FrequencyStart: 0 })[0]).toContain("this carrier has 5");
  });
});
