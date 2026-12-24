// Blocks that devices keep free. Expected values are worked out from TS 38.214 §5.1.4.1 and TS 38.331.

import { describe, expect, it } from "vitest";
import { fullCarrierBwp, type Bwp } from "./carrier";
import { CHANNEL_PARAMS, resolveSpec } from "./channelParams";
import { fapiProjection } from "./fapi";
import { alloc, makeConfig, makeSlot, makeWaveform, ssbOff } from "./fixtures";
import { isInForce, parseBlocks, patternAround, patternProblems, patternsKnownTo, patternsWithin, patternSymbols, type RateMatchPattern } from "./rateMatch";
import { pdschCapacity } from "./scheduling";
import { parseWaveformDocument, serializeWaveformJson } from "./serialize";
import { cellSsbs, type SsbConfig } from "./ssb";
import type { ChannelAllocation, Waveform, WaveformConfig } from "./types";
import { validateWaveform } from "./validate";

const config: WaveformConfig = makeConfig({ nRB: 106, bandwidthMHz: 40, mu: 1, duplexMode: "FDD", carrierFreqMHz: 3500 });
const part = (id: string, startRb: number, numRb: number, more: Partial<Bwp> = {}): Bwp => ({
  ...fullCarrierBwp(id, "DL", numRb, 1, "normal"), label: id, startRb, isInitial: false, ...more,
});
const PARTS: Bwp[] = [part("DL-0", 0, 106, { isInitial: true }), part("DL-1", 0, 80)];
const pattern = (more: Partial<RateMatchPattern> = {}): RateMatchPattern => ({ id: "p", blocks: "10-19", symbols: "00000111000000", occasions: "1", ...more });

const PDCCH = alloc("PDCCH", { id: "c", bwpId: "DL-0", startRb: 60, numRb: 24, startSymbol: 0, numSymbols: 2, params: { dciFormat: "1_1", aggregationLevel: 4, coresetDuration: 2, rnti: 1 } });
const pdsch = (more: Partial<ChannelAllocation> = {}): ChannelAllocation => {
  const { params, ...rest } = more;
  return alloc("PDSCH", {
    id: "d", bwpId: "DL-0", startRb: 0, numRb: 40, startSymbol: 2, numSymbols: 12, scheduledBy: "c",
    ...rest, params: { rnti: 1, mcs: 9, numLayers: 1, dmrsAddPos: 0, dmrsCdmGroups: 2, ...params },
  });
};
const build = (patterns: RateMatchPattern[], allocations: ChannelAllocation[], more: Partial<Waveform> = {}): Waveform =>
  makeWaveform([makeSlot(0, "D", allocations)], { config: { ...config, rateMatchPatterns: patterns }, bwps: PARTS, ...more });
const errors = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error");
const avoided = (wf: Waveform, id = 0) =>
  fapiProjection(wf).slots.flatMap((s) => s.dlTti.pdus).filter((p) => p.pduType === "PDSCH")[id].rateMatchPatterns.map((p) => [p.rbStart, p.rbSize, p.symbPos, p.reMask]);

describe("which blocks and symbols", () => {
  it("reads numbers and ranges", () => {
    expect(parseBlocks("0-19, 40")).toEqual([[0, 20], [40, 1]]);
    expect(parseBlocks("5, 3-4,4 - 7")).toEqual([[3, 5]]);
    expect(parseBlocks("")).toEqual([]);
    for (const text of ["a", "7-3", "-4", "1;2"]) expect(parseBlocks(text)).toBeNull();
  });

  it("has the first bit of two slots in even ones, and the second in odd ones", () => {
    const two = pattern({ symbols: "10000000000000" + "00000000000011" });
    expect([0, 1, 2, 3].map((slot) => patternSymbols(config, two, slot))).toEqual([[0], [12, 13], [0], [12, 13]]);
  });

  it("counts the period from the first of four frames, in units of the symbol bitmap", () => {
    const some = pattern({ occasions: "01000" });
    expect([0, 1, 2, 5, 6, 81].map((slot) => patternSymbols(config, some, slot).length > 0)).toEqual([false, true, false, false, true, true]);
    // Two slots a time, so the second time is slots 2 and 3 of eight.
    const pairs = pattern({ symbols: "1".repeat(28), occasions: "0100" });
    expect(Array.from({ length: 10 }, (_, slot) => slot).filter((slot) => patternSymbols(config, pairs, slot).length)).toEqual([2, 3]);
  });

  it("has 12 symbols in a slot with the extended prefix", () => {
    const extended = { ...config, mu: 2, cyclicPrefix: "extended" } as const;
    expect(patternSymbols(extended, pattern({ symbols: "000000000001" + "100000000000" }), 1)).toEqual([0]);
  });
});

describe("what a pattern can be", () => {
  const problems = (more: Partial<RateMatchPattern>, own = config) => patternProblems(own, PARTS, [{ id: "one" }], pattern(more)).map((p) => p.field);

  it("fits its bandwidth part or the carrier", () => {
    expect(problems({})).toEqual([]);
    expect(problems({ blocks: "100-105" })).toEqual([]);
    expect(problems({ blocks: "100-106" })).toEqual(["resourceBlocks"]);
    expect(problems({ blocks: "79-80", bwpId: "DL-1" })).toEqual(["resourceBlocks"]);
    expect(problems({ blocks: "" })).toEqual(["resourceBlocks"]);
    expect(problems({ bwpId: "gone" })).toEqual(["bwp-Id"]);
  });

  it("counts from Point A for the whole cell, over 275 blocks", () => {
    expect(problems({ blocks: "74" }, { ...config, offsetToCarrier: 200 })).toEqual([]);
    expect(problems({ blocks: "75" }, { ...config, offsetToCarrier: 200 })).toEqual(["resourceBlocks"]);
    expect(problems({ blocks: "75", bwpId: "DL-1" }, { ...config, offsetToCarrier: 200 })).toEqual([]);
  });

  it("has a period that goes into 40 ms", () => {
    expect(problems({ occasions: "0".repeat(39) + "1" })).toEqual([]);
    expect(problems({ occasions: "001" })).toEqual(["periodicityAndPattern"]);
    expect(problems({ occasions: "00" })).toEqual(["periodicityAndPattern"]);
    // 40 pairs of slots at 30 kHz are 40 ms, and at 15 kHz they would be 80.
    expect(problems({ symbols: "1".repeat(28), occasions: "1".repeat(40) })).toEqual([]);
    expect(problems({ symbols: "1".repeat(28), occasions: "1".repeat(40) }, { ...config, mu: 0 })).toEqual(["periodicityAndPattern"]);
  });

  it("can be a CORESET, if that is there", () => {
    expect(problems({ coresetId: "one", blocks: "" })).toEqual([]);
    expect(problems({ coresetId: "two" })).toEqual(["controlResourceSet"]);
  });

  it("goes when its bandwidth part or CORESET goes", () => {
    const all = [pattern({ id: "cell" }), pattern({ id: "part", bwpId: "DL-1" }), pattern({ id: "coreset", coresetId: "one" })];
    expect(patternsWithin(all, [PARTS[0]], []).map((p) => p.id)).toEqual(["cell"]);
    expect(patternsWithin(all, PARTS, [{ id: "one" }])).toHaveLength(3);
  });

  it("is one of four at most for the cell, and of four for each part", () => {
    const some = (n: number, bwpId?: string) => Array.from({ length: n }, (_, i) => pattern({ id: `${bwpId}${i}`, bwpId, blocks: String(100 * Number(!bwpId) + i) }));
    const found = (patterns: RateMatchPattern[]) => errors(build(patterns, [])).map((f) => f.field);
    expect(found([...some(4), ...some(4, "DL-1")])).toEqual([]);
    expect(found(some(5))).toEqual(["rateMatchPatternToAddModList"]);
    // Two devices with three each are within it.
    expect(found([1, 2].flatMap((rnti) => some(3).map((p) => ({ ...p, id: `${rnti}${p.id}`, devices: [rnti] }))))).toEqual([]);
  });
});

describe("who keeps off", () => {
  const known = (p: Partial<RateMatchPattern>, params: ChannelAllocation["params"], bwpId = "DL-0") =>
    patternsKnownTo({ rateMatchPatterns: [pattern(p)], redCap: { rntis: [300] } }, PARTS, pdsch({ bwpId, params })).length > 0;

  it("is a device it was given to, in the part it was given for", () => {
    expect(known({}, { rnti: 5 })).toBe(true);
    expect(known({ devices: [5] }, { rnti: 5 })).toBe(true);
    expect(known({ devices: [5] }, { rnti: 6 })).toBe(false);
    expect(known({ devices: "normal" }, { rnti: 5 })).toBe(true);
    expect(known({ devices: "normal" }, { rnti: 300 })).toBe(false);
    expect(known({ devices: "redcap" }, { rnti: 300 })).toBe(true);
    expect(known({ bwpId: "DL-1" }, { rnti: 5 })).toBe(false);
    expect(known({ bwpId: "DL-1" }, { rnti: 5 }, "DL-1")).toBe(true);
  });

  it("is nobody who has no connection yet", () => {
    for (const rntiType of ["P-RNTI", "RA-RNTI", "TC-RNTI", "SI-RNTI"]) expect(known({}, { rnti: 5, rntiType })).toBe(false);
  });

  it("follows the DCI for a pattern in a group, unless its format has no field for it", () => {
    const on = (groups: RateMatchPattern["groups"], rateMatchGroups: string | undefined, format: string | undefined) =>
      isInForce(pattern({ groups }), pdsch({ params: rateMatchGroups ? { rateMatchGroups } : {} }), format);
    expect(on([1], "1", "1_1")).toBe(true);
    expect(on([1], "2", "1_1")).toBe(false);
    expect(on([1, 2], "2", "1_2")).toBe(true);
    expect(on([2], "none", "4_2")).toBe(false);
    expect(on([2], undefined, "1_1")).toBe(true);
    expect(on(undefined, "none", "1_1")).toBe(true);
    for (const format of ["1_0", "4_0", "4_1"]) expect(on([1], "none", format)).toBe(true);
  });

  it("can choose only where there are groups", () => {
    const spec = CHANNEL_PARAMS.PDSCH.find((s) => s.key === "rateMatchGroups")!;
    expect(resolveSpec(spec, {}, config).visible).toBe(false);
    expect(resolveSpec(spec, {}, { ...config, rateMatchPatterns: [pattern()] }).visible).toBe(false);
    expect(resolveSpec(spec, {}, { ...config, rateMatchPatterns: [pattern({ groups: [2] })] }).visible).toBe(true);
  });
});

describe("a PDSCH around them", () => {
  it("has the blocks in its list, for a generator to avoid", () => {
    expect(avoided(build([pattern({ blocks: "10-19, 30" })], [PDCCH, pdsch()]))).toEqual([
      [10, 10, "00000111000000", "111111111111"],
      [30, 1, "00000111000000", "111111111111"],
    ]);
  });

  it("carries less, by the elements that are in it", () => {
    const capacity = (patterns: RateMatchPattern[], more: Partial<ChannelAllocation> = {}) => {
      const wf = build(patterns, [PDCCH, pdsch(more)]);
      return pdschCapacity(wf.config, wf.slots[0], wf.ssb, wf.slots[0].allocations[1], wf.bwps, { slots: wf.slots }).availableRe;
    };
    const all = capacity([]);
    // 40 blocks and 12 symbols, one of them with DM-RS and nothing else.
    expect(all).toBe(40 * 12 * 11);
    expect(capacity([pattern()])).toBe(all - 10 * 12 * 3);
    // Two that overlap in five blocks and a symbol, and one that is half outside of it.
    expect(capacity([pattern(), pattern({ id: "q", blocks: "15-24", symbols: "00000001100000" })])).toBe(all - 10 * 12 * 3 - 10 * 12 * 2 + 5 * 12);
    expect(capacity([pattern({ blocks: "35-44" })])).toBe(all - 5 * 12 * 3);
  });

  it("must not lose its DM-RS to them", () => {
    const found = errors(build([pattern({ symbols: "00110000000000" })], [PDCCH, pdsch()]));
    expect(found.map((f) => f.field)).toEqual(["RateMatchPattern"]);
    expect(found[0].message).toMatch(/symbol 2, in blocks/);
    expect(errors(build([pattern({ symbols: "00010000000000" })], [PDCCH, pdsch()]))).toEqual([]);
  });

  const hole = (over: Partial<ChannelAllocation> = {}) =>
    pdsch({ id: "e", scheduledBy: "c2", startRb: 10, numRb: 10, startSymbol: 5, numSymbols: 4, ...over, params: { rnti: 2, mappingType: "B", ...over.params } });
  const other = { ...PDCCH, id: "c2", startRb: 84, numRb: 18, params: { ...PDCCH.params, aggregationLevel: 2, coresetId: 2, rnti: 2 } };
  const four = pattern({ symbols: "00000111100000", devices: [1] });

  it("shares its rectangle with another device that is sent in them", () => {
    expect(errors(build([], [PDCCH, other, pdsch(), hole()])).length).toBeGreaterThan(0);
    expect(errors(build([four], [PDCCH, other, pdsch(), hole()]))).toEqual([]);
    // One block more than is free.
    expect(errors(build([four], [PDCCH, other, pdsch(), hole({ numRb: 11 })])).length).toBeGreaterThan(0);
    // The other way round: it is the first device that has to keep off.
    expect(errors(build([{ ...four, devices: [2] }], [PDCCH, other, pdsch(), hole()])).length).toBeGreaterThan(0);
  });

  it("keeps off a PRS that no device goes around by itself", () => {
    const prs = alloc("PRS", { id: "prs", bwpId: "DL-0", startRb: 0, numRb: 24, startSymbol: 5, numSymbols: 4 });
    const during = "00000111100000";
    expect(errors(build([], [PDCCH, pdsch(), prs])).map((f) => f.pdu)).toEqual(["DL_TTI.request/PRS"]);
    expect(errors(build([pattern({ blocks: "0-23", symbols: during })], [PDCCH, pdsch(), prs]))).toEqual([]);
    expect(errors(build([pattern({ blocks: "0-22", symbols: during })], [PDCCH, pdsch(), prs]))).toHaveLength(1);
  });

  it("goes around a CORESET when its group is on, and else around its own PDCCH only", () => {
    const coreset = { id: "one", bwpId: "DL-0", startRb: 0, numRb: 24, params: { coresetId: 1, coresetDuration: 2 } };
    const inIt = { ...PDCCH, startRb: 0, coresetId: "one" };
    const wf = (rateMatchGroups: string) =>
      build([pattern({ coresetId: "one", bwpId: "DL-0", groups: [1] })], [inIt, pdsch({ startSymbol: 0, numSymbols: 14, params: { rateMatchGroups } })], { coresets: [coreset] });
    expect(avoided(wf("1"))).toEqual([[0, 24, "11000000000000", "111111111111"]]);
    // Four CCEs of two symbols are twelve blocks.
    expect(avoided(wf("none")).reduce((sum, [, size]) => sum + Number(size), 0)).toBe(12);
    expect(errors(wf("none"))).toEqual([]);
  });
});

describe("the DCI", () => {
  const field = (patterns: RateMatchPattern[], rateMatchGroups: string, dciFormat = "1_1") => {
    const wf = build(patterns, [{ ...PDCCH, params: { ...PDCCH.params, dciFormat } }, pdsch({ params: { rateMatchGroups } })]);
    const [pdu] = fapiProjection(wf).slots[0].dlTti.pdus.filter((p) => p.pduType === "PDCCH");
    const found = pdu.dci[0].fields.find((f) => f.field === "Rate matching indicator");
    return found && [found.bits, Number.parseInt(String(found.value), 10)];
  };
  const [first, second] = [pattern({ id: "a", groups: [1] }), pattern({ id: "b", groups: [2] })];

  it("has a bit for each group, the first one's in front", () => {
    expect(field([pattern()], "1 2")).toEqual([0, 0]);
    expect(field([first], "1 2")).toEqual([1, 1]);
    expect(field([second], "1")).toEqual([1, 0]);
    expect(field([first, second], "1")).toEqual([2, 2]);
    expect(field([first, second], "2")).toEqual([2, 1]);
    expect(field([pattern({ groups: [1, 2] })], "1 2")).toEqual([2, 3]);
    expect(field([first, second], "2", "1_2")).toEqual([2, 1]);
  });

  it("has none in the fallback format", () => {
    expect(field([first, second], "2", "1_0")).toBeUndefined();
  });
});

describe("a pattern around an SSB of RedCap devices' own", () => {
  const ssb: SsbConfig = { ...ssbOff, enabled: true, ssbCase: "C", startRb: 80, kSsb: 0, periodicityMs: 20, positionsInBurst: Array.from({ length: 64 }, (_, i) => i < 4) };
  const redCap = { rntis: [300], ssbs: [{ bwpId: "DL-R1", startRb: 30, kSsb: 0, timeOffsetMs: 5 }] };
  const own = cellSsbs({ redCap }, ssb)[1];
  const parts = [...PARTS, part("DL-R0", 28, 48, { isRedCapInitial: true }), part("DL-R1", 28, 48, { devices: "redcap" })];

  it("covers it and nothing more", () => {
    // Case C: symbols 2 to 5 and 8 to 11 of the first two slots, 5 ms later, every 20 ms (TS 38.213 §4.1).
    expect(patternAround(config, own, "x")).toEqual({
      id: "x", devices: "normal", blocks: "30-49", symbols: "00111100111100",
      occasions: Array.from({ length: 40 }, (_, slot) => (slot === 10 || slot === 11 ? "1" : "0")).join(""),
    });
  });

  it("lets a phone's data go around an SSB that it is not told of", () => {
    const data = pdsch({ numRb: 70, startSymbol: 6, numSymbols: 7, params: { mappingType: "B" } });
    const wf = (rateMatchPatterns: RateMatchPattern[]) =>
      makeWaveform(
        Array.from({ length: 12 }, (_, i) => makeSlot(i, "D", i === 10 ? [{ ...PDCCH, startRb: 0 }, data] : [])),
        { config: { ...config, redCap, rateMatchPatterns }, bwps: parts, ssb },
      );
    expect(errors(wf([])).some((f) => /Reserved blocks/.test(f.message))).toBe(true);
    expect(errors(wf([patternAround(config, own, "x")!])).map((f) => f.message)).toEqual([]);
    expect(avoided(wf([patternAround(config, own, "x")!]))).toEqual([[30, 20, "00111100111100", "111111111111"]]);
  });
});

it("survives an export and an import, and is not there without one", () => {
  const patterns = [pattern({ devices: [1], groups: [1, 2], bwpId: "DL-1" })];
  expect(parseWaveformDocument(serializeWaveformJson(build(patterns, []))).waveform?.config.rateMatchPatterns).toEqual(patterns);
  expect(serializeWaveformJson(makeWaveform([], { config, bwps: PARTS }))).not.toContain("rateMatchPatterns");
});
