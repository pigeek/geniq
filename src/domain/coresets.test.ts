import { describe, expect, it } from "vitest";
import { defaultParams, type ParamMap } from "./channelParams";
import {
  allCoresets, cceCount, coreset0In, coresetChoices, coresetNumber, coresetProblems, defaultCoreset, deviceCoresetProblems, fitCoreset, fitCoresets, freeNumbers, hasRoom, inCoreset,
  monitoringMoved, monitoringProblems, placeInCoreset, resolveCoresets, siPdcchs, usedCoresets, wholeCoreset, withBundleSize, withCoresets,
} from "./coresets";
import { fullCarrierBwp, type Bwp } from "./carrier";
import { fapiProjection } from "./fapi";
import { alloc, codedWaveform, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import { slotOccupancy } from "./occupancy";
import { searchSpaceCandidates, searchSpaceY } from "./searchSpace";
import { deserializeWaveform, serializeWaveform } from "./serialize";
import { CORESET_0, defaultSiConfig } from "./si";
import type { ChannelAllocation, Coreset, Slot, Waveform, WaveformConfig } from "./types";
import { validateWaveform } from "./validate";

/** A carrier of this many blocks, with a second bandwidth part from RB 25 on. */
function cell(nRB: number, patch: Partial<WaveformConfig> = {}) {
  const config = { ...makeConfig(), nRB, ...patch };
  const whole = fullCarrierBwp("whole", "DL", nRB, config.mu, config.cyclicPrefix);
  const bwps: Bwp[] = [whole, { ...whole, id: "part", isInitial: false, startRb: 25, numRb: 24 }, fullCarrierBwp("up", "UL", nRB, config.mu, config.cyclicPrefix)];
  return { config, bwps, whole, part: bwps[1] };
}

const { config, bwps, whole, part } = cell(273);
const coreset = (id: string, patch: Partial<Coreset> = {}, params: ParamMap = {}): Coreset => {
  const c = defaultCoreset(id, config, bwps, whole, []);
  return { ...c, ...patch, params: { ...c.params, ...params } };
};
const pdcch = (id: string, coresetId?: string, params: ParamMap = {}, patch: Partial<ChannelAllocation> = {}) =>
  alloc("PDCCH", { id, coresetId, numSymbols: 2, numRb: 12, bwpId: "whole", params, ...patch });
const pdsch = (id: string, scheduledBy: string, rnti = 1) => alloc("PDSCH", { id, scheduledBy, startSymbol: 2, numSymbols: 12, bwpId: "whole", params: { rnti } });

describe("a PDCCH and its CORESET", () => {
  it("has the CORESET's place and settings, whatever it said itself", () => {
    const c = coreset("c", { bwpId: "part", startRb: 5, numRb: 18 }, { coresetId: 3, coresetDuration: 1, shiftIndex: 7 });
    const a = inCoreset(pdcch("p", "c", { shiftIndex: 99, rateMatchCoreset: false, aggregationLevel: 2 }), [c]);
    expect(a).toMatchObject({ bwpId: "part", startRb: 5, numRb: 18, params: { coresetId: 3, coresetDuration: 1, shiftIndex: 7, aggregationLevel: 2 } });
    expect("rateMatchCoreset" in a.params).toBe(false);
  });

  it("follows a change in every slot, and leaves the others alone", () => {
    const slots = [makeSlot(0, "D", [pdcch("p", "c")]), makeSlot(1), makeSlot(2, "D", [pdcch("q", "c"), pdcch("r", "d")])];
    const d = coreset("d", { startRb: 120 });
    const before = resolveCoresets(config, slots, bwps, [coreset("c"), d]);
    const after = resolveCoresets(config, before, bwps, [coreset("c", { startRb: 48, numRb: 24 }, { coresetDuration: 1 }), d]);
    expect(after.flatMap((s) => s.allocations.map((a) => [a.id, a.startRb, a.numRb, a.numSymbols]))).toEqual([["p", 48, 24, 1], ["q", 48, 24, 1], ["r", 120, 96, 2]]);
    expect(after[1]).toBe(before[1]);
    expect(after[2].allocations[1]).toBe(before[2].allocations[1]);
  });

  it("does not widen it for more DCIs: that is an error, as the other PDCCHs would move", () => {
    const wf = makeWaveform([makeSlot(0, "D", [pdcch("p", "c"), pdsch("a", "p"), pdsch("b", "p", 2)])], { config, bwps, coresets: [coreset("c", { numRb: 12 })] });
    wf.slots = resolveCoresets(config, wf.slots, bwps, wf.coresets);
    expect(wf.slots[0].allocations[0].numRb).toBe(12);
    expect(validateWaveform(wf).findings.filter((f) => f.field === "CceIndex" && f.severity === "error").map((f) => f.message)).toEqual([expect.stringContaining("need 8 CCEs; this CORESET (12 RB × 2 sym) has 4")]);
  });

  it("sends on the blocks of its DCI only, and keeps others off all of the CORESET", () => {
    const [slot] = resolveCoresets(config, [makeSlot(0, "D", [pdcch("p", "c"), pdsch("a", "p")])], bwps, [coreset("c")]);
    const { rbsOf, sentRbsOf } = slotOccupancy(config, bwps, slot, undefined, undefined, [slot]);
    expect(rbsOf(slot.allocations[0])).toHaveLength(96);
    // 32 bundles of 6 REGs, on 3 blocks each, in 2 rows of 16: CCE 0 to 3 are bundles 0, 16, 1 and 17 (TS 38.211 §7.3.2.2).
    expect(sentRbsOf(slot.allocations[0])).toEqual([0, 1, 2, 3, 4, 5, 48, 49, 50, 51, 52, 53]);
  });
});

describe("a CORESET's place", () => {
  it("is on groups of six counted from common RB 0 (TS 38.213 §10.1)", () => {
    const shifted = cell(273, { offsetToCarrier: 9 });
    // The bandwidth part starts at CRB 34, and the first group in it at CRB 36.
    expect(fitCoreset(shifted.config, shifted.bwps, coreset("c", { bwpId: "part", startRb: 0, numRb: 24 }))).toMatchObject({ startRb: 2, numRb: 18 });
  });

  it("stays inside a bandwidth part that got smaller, and moves to the first if a PDCCH is in it and its own is gone", () => {
    const inPart = coreset("c", { bwpId: "part", startRb: 5, numRb: 18 });
    const narrow = [whole, { ...part, numRb: 15 }];
    expect(fitCoreset(config, narrow, inPart)).toMatchObject({ bwpId: "part", startRb: 5, numRb: 6 });
    expect(fitCoresets(config, [whole], [inPart], [])).toEqual([]);
    expect(fitCoresets(config, [whole], [inPart], [makeSlot(0, "D", [pdcch("p", "c")])])).toMatchObject([{ id: "c", bwpId: "whole" }]);
  });
});

describe("the default CORESET", () => {
  it("is one a device can have, in a bandwidth part of any size", () => {
    for (const nRB of [11, 24, 25, 51, 52, 78, 106, 133, 273]) {
      const at = cell(nRB);
      const c = defaultCoreset("c", at.config, at.bwps, at.whole, []);
      expect(coresetProblems(wholeCoreset(c), at.bwps, 0), `${nRB} RB`).toEqual([]);
      expect(c.numRb).toBe(Math.min(96, 6 * Math.floor(nRB / 6)));
    }
  });

  it("has a number of its own", () => {
    const list = [1, 2, 4].map((n) => coreset(`c${n}`, {}, { coresetId: n }));
    expect(coresetNumber(defaultCoreset("c", config, bwps, whole, list).params)).toBe(3);
    // 12 to 15 are for devices with two values of coresetPoolIndex, and come last.
    expect(freeNumbers(list)).toEqual([3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });

  it("has a candidate wherever a PDCCH is put, for any device and in any slot", () => {
    for (const nRB of [24, 51, 133, 273]) {
      const at = cell(nRB);
      const c = defaultCoreset("c", at.config, at.bwps, at.whole, []);
      const slot = makeSlot(0, "D");
      for (;;) {
        const [{ allocations: [a] }] = resolveCoresets(at.config, [makeSlot(0, "D", [pdcch(`p${slot.allocations.length}`, "c")])], at.bwps, [c]);
        a.params = { ...a.params, ...placeInCoreset(makeWaveform([slot], { config: at.config, bwps: at.bwps, coresets: [c] }), slot, a) };
        if (slot.allocations.length && a.params.cceStart === 0) break; // full
        slot.allocations.push(a);
        const cces = cceCount(at.config, at.bwps, a);
        for (const rnti of [1, 2, 300, 4660, 65519]) {
          for (const n of [0, 1, 7, 19]) {
            expect(searchSpaceCandidates(cces, 4, Number(a.params.nrofCandidatesAL4), searchSpaceY(rnti, n, 1, "ue-Specific"))).toContain(a.params.cceStart);
          }
        }
      }
      expect(slot.allocations.map((a) => a.params.cceStart)).toEqual(Array.from({ length: Math.floor(c.numRb / 12) }, (_, i) => 4 * i));
    }
  });
});

describe("placeInCoreset", () => {
  it("takes a level that fits, and leaves room for all DCIs of the others", () => {
    const small = coreset("c", { numRb: 6 });
    const place = (c: Coreset, others: ChannelAllocation[], a = pdcch("p", "c")) => {
      const [slot] = resolveCoresets(config, [makeSlot(0, "D", [...others, a])], bwps, [c]);
      return placeInCoreset(makeWaveform([slot], { config, bwps, coresets: [c] }), slot, slot.allocations.at(-1)!);
    };
    expect(place(small, [])).toMatchObject({ aggregationLevel: 2, cceStart: 0, nrofCandidatesAL2: 1, nrofCandidatesAL4: 0 });
    const two = [pdcch("q", "c"), pdsch("a", "q"), pdsch("b", "q", 2)];
    expect(place(coreset("c"), two).cceStart).toBe(8);
    expect(place(coreset("c"), two, pdcch("p", "c", {}, { startSymbol: 2 })).cceStart).toBe(0);
  });

  it("fills a CORESET with smaller PDCCHs at the end, and then it is full", () => {
    // 18 blocks and 2 symbols are 36 REGs, so 6 CCEs.
    const c = coreset("c", { numRb: 18 });
    const add = (slot: Slot, id: string): Slot => {
      const wf = makeWaveform([slot], { config, bwps, coresets: [c] });
      expect(hasRoom(wf, slot, c)).toBe(true);
      const a = inCoreset(pdcch(id, "c", { aggregationLevel: 4 }), [c]);
      return { ...slot, allocations: [...slot.allocations, { ...a, params: { ...a.params, ...placeInCoreset(wf, slot, a) } }] };
    };
    const full = add(add(makeSlot(0), "p"), "q");
    expect(full.allocations.map((a) => [a.params.aggregationLevel, a.params.cceStart])).toEqual([[4, 0], [2, 4]]);
    expect(hasRoom(makeWaveform([full], { config, bwps, coresets: [c] }), full, c)).toBe(false);
    // Later in the slot nothing is there yet, so moving one makes room.
    const moved = { ...full, allocations: full.allocations.map((a) => ({ ...a, startSymbol: a.startSymbol + 4 })) };
    expect(hasRoom(makeWaveform([moved], { config, bwps, coresets: [c] }), moved, c)).toBe(true);
  });
});

describe("a new PDCCH where CORESETs overlap", () => {
  it("goes around the PDCCHs of the other CORESET, and those of system information", () => {
    // Not interleaved, with one symbol, a CCE is one group of six blocks: CCE 4 to 7 of the wide one are blocks 24 to 47.
    const plain = { cceRegMappingType: "nonInterleaved", coresetDuration: 1 };
    const [wide, low] = [coreset("wide", { numRb: 96 }, plain), coreset("low", { numRb: 24 }, plain)];
    const list = [wide, low];
    const [slot] = resolveCoresets(config, [makeSlot(0, "D", [pdcch("q", "low", { aggregationLevel: 4, cceStart: 0 })])], bwps, list);
    const wf = makeWaveform([slot], { config, bwps, coresets: list });
    const added = (id: string) => placeInCoreset(wf, slot, resolveCoresets(config, [makeSlot(0, "D", [pdcch("p", id)])], bwps, list)[0].allocations[0]);
    expect(added("wide")).toMatchObject({ aggregationLevel: 4, cceStart: 4 });
    expect([hasRoom(wf, slot, low), hasRoom(wf, slot, wide)]).toEqual([false, true]);
  });

  it("is where its device looks for it, at a lower aggregation level too (TS 38.213 §10.1)", () => {
    // 32 CCEs, and the first of every four is taken. With 4 candidates for the 16 places at level 2, a device looks at
    // every fourth: they are all taken or all free, depending on the slot.
    const c = coreset("c", { numRb: 192 }, { cceRegMappingType: "nonInterleaved", coresetDuration: 1 });
    const taken = Array.from({ length: 8 }, (_, i) => pdcch(`q${i}`, "c", { aggregationLevel: 1, cceStart: 4 * i }));
    const levels = [0, 3, 7, 12].map((index) => {
      const [slot] = resolveCoresets(config, [makeSlot(index, "D", [...taken, pdcch("p", "c")])], bwps, [c]);
      const p = placeInCoreset(makeWaveform([slot], { config, bwps, coresets: [c] }), slot, slot.allocations.at(-1)!);
      const [level, cce] = [Number(p.aggregationLevel), Number(p.cceStart)];
      expect(searchSpaceCandidates(32, level, 4, searchSpaceY(1, index, 1, "ue-Specific"))).toContain(cce);
      expect(taken.some((q) => Number(q.params.cceStart) >= cce && Number(q.params.cceStart) < cce + level)).toBe(false);
      return level;
    });
    expect(new Set(levels)).toEqual(new Set([2, 1]));
  });
});

describe("the search space", () => {
  const at = (startSymbol: number, params: ParamMap = {}) => pdcch("p", "c", params, { startSymbol });
  const messages = (a: ChannelAllocation, slot = 7, symbols = 14) => monitoringProblems(a, slot, symbols).map((p) => p.message);
  const fields = (a: ChannelAllocation, slot: number) => monitoringProblems(a, slot, 14).map((p) => p.field);

  it("has to be monitored at the symbol and in the slot of the PDCCH (TS 38.213 §10.1)", () => {
    expect(fields(at(0), 7)).toEqual([]);
    expect(fields(at(2), 7)).toEqual(["monitoringSymbolsWithinSlot"]);
    expect(fields(at(2, { monitoringSymbolsInSlot: "2000" }), 7)).toEqual([]);
    const space = { monitoringPeriodicitySlots: 5, monitoringOffsetSlots: 3, searchSpaceDuration: 2 };
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].filter((slot) => fields(at(0, space), slot).length === 0)).toEqual([3, 4, 8, 9]);
  });

  it("can begin wherever its CORESET ends within the slot, and only when the one before is over", () => {
    expect(messages(at(12, { monitoringSymbolsInSlot: "0008" }))).toEqual([]);
    expect(messages(at(0, { monitoringSymbolsInSlot: "8004" }))).toEqual([expect.stringContaining("from symbol 13 on, but a CORESET of 2 symbols does not end within the slot")]);
    expect(messages(at(0, { monitoringSymbolsInSlot: "8010" }), 7, 12)).toEqual([expect.stringContaining("from symbol 11 on")]);
    expect(messages(at(0, { monitoringSymbolsInSlot: "a100" }))).toEqual([]);
    expect(messages(at(0, { monitoringSymbolsInSlot: "c100" }))).toEqual([expect.stringContaining("from symbol 1 on, before the CORESET of 2 symbols that begins earlier is over")]);
  });

  it("goes with a PDCCH that moves, unless its author says otherwise", () => {
    expect(monitoringMoved(at(2), at(0))).toEqual({ monitoringSymbolsInSlot: "2000" });
    expect(monitoringMoved(at(2, { monitoringSymbolsInSlot: "8100" }), at(0, { monitoringSymbolsInSlot: "8100" }))).toEqual({ monitoringSymbolsInSlot: "2100" });
    expect(monitoringMoved(at(2, { monitoringSymbolsInSlot: "a000" }), at(0))).toEqual({});
    expect(monitoringMoved(at(0), at(0))).toEqual({});
  });
});

describe("DMRS of all contiguous blocks (TS 38.211 §7.4.1.3.2)", () => {
  const two = (second: ParamMap = {}) => {
    const list = [coreset("c", { numRb: 48 }, { precoderGranularity: "allContiguousRBs" })];
    const slot = makeSlot(0, "D", [
      pdcch("p", "c", { searchSpaceId: 1 }), pdcch("q", "c", { cceStart: 4, searchSpaceId: 2, ...second }),
      { ...pdsch("a", "p"), numRb: 100 }, { ...pdsch("b", "q", 2), startRb: 100, numRb: 100 },
    ]);
    return makeWaveform(resolveCoresets(config, [slot], bwps, list), { config, bwps, coresets: list });
  };
  const collision = (wf: ReturnType<typeof two>) => validateWaveform(wf).findings.some((f) => f.message.startsWith("PDCCH overlaps another PDCCH"));
  const pdcchPdus = (wf: ReturnType<typeof two>) => fapiProjection(wf).slots[0].dlTti.pdus.filter((pdu) => pdu.pduType === "PDCCH");

  it("is shared by the PDCCHs of a CORESET, which are then one PDU", () => {
    const wf = two();
    expect(collision(wf)).toBe(false);
    expect(pdcchPdus(wf).map((pdu) => pdu.dci.map((dci) => [dci.RNTI, dci.CceIndex]))).toEqual([[[1, 0], [2, 4]]]);
  });

  it("needs one power, as a device takes all of it to be precoded alike", () => {
    expect(collision(two({ powerControlOffsetSsDb: 3 }))).toBe(true);
  });

  it("does not let them have the same CCEs", () => {
    expect(collision(two({ cceStart: 0 }))).toBe(true);
  });
});

describe("documents and recipes without a list", () => {
  it("have one CORESET for all PDCCHs that describe the same", () => {
    const slots = [
      makeSlot(0, "D", [pdcch("a", undefined), pdcch("b", undefined, {}, { startRb: 24 })]),
      makeSlot(1, "D", [pdcch("c", undefined, { cceStart: 4 }), pdcch("d", undefined, { rateMatchCoreset: true }), pdcch("e", undefined, { rateMatchCoreset: false })]),
    ];
    const wf = withCoresets(makeWaveform(slots, { config, bwps }));
    expect(wf.slots.flatMap((s) => s.allocations.map((a) => a.coresetId))).toEqual(["coreset-1", "coreset-2", "coreset-1", "coreset-1", "coreset-3"]);
    expect(wf.coresets.map((c) => [c.startRb, c.numRb, coresetNumber(c.params)])).toEqual([[0, 12, 1], [24, 12, 2], [0, 12, 3]]);
    expect(withCoresets(wf)).toBe(wf);
  });

  it("have numbers of their own, and the first one keeps its own", () => {
    const list = [2, 1, 2, 1, 5].map((n, i) => coreset(`c${i}`, { startRb: 6 * i, numRb: 6 }, { coresetId: n }));
    const slots = [makeSlot(0, "D", list.map((c, i) => pdcch(`p${i}`, c.id, { aggregationLevel: 1 })))];
    const wf = makeWaveform(resolveCoresets(config, slots, bwps, list), { config, bwps, coresets: list });
    const { waveform, warnings } = deserializeWaveform(JSON.parse(JSON.stringify(serializeWaveform(wf))));
    expect(waveform!.coresets.map((c) => coresetNumber(c.params))).toEqual([2, 1, 3, 4, 5]);
    expect(waveform!.slots[0].allocations.map((a) => coresetNumber(a.params))).toEqual([2, 1, 3, 4, 5]);
    expect(warnings).toEqual([
      "Two CORESETs had the number 2. The one from RB 12 on is CORESET 3 now.", "Two CORESETs had the number 1. The one from RB 18 on is CORESET 4 now.",
    ]);
  });

  it("send what they did", () => {
    const wf = codedWaveform("boosted-prb");
    const doc = JSON.parse(JSON.stringify(serializeWaveform(wf)));
    delete doc.waveform.coresets;
    doc.schemaVersion = "2.0.0";
    for (const a of doc.waveform.slots.flatMap((s: { allocations: ChannelAllocation[] }) => s.allocations)) {
      delete a.coresetId;
      if (a.type === "PDCCH") a.params.coresetRb = 0;
    }
    const { waveform, warnings } = deserializeWaveform(doc);
    expect(warnings).toEqual([]);
    expect(waveform!.coresets).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(fapiProjection(waveform!)))).toEqual(doc.fapi);
  });
});

describe("the document", () => {
  it("keeps the list, which counts more than what PDCCHs say", () => {
    const wf = codedWaveform("fdd-qpsk");
    expect(deserializeWaveform(serializeWaveform(wf)).waveform).toEqual(wf);
    const doc = serializeWaveform(wf);
    doc.waveform.coresets[0].startRb = 24;
    expect(deserializeWaveform(doc).waveform!.slots[0].allocations[0].startRb).toBe(24);
  });

  it("is refused with a list that is none", () => {
    const doc = JSON.parse(JSON.stringify(serializeWaveform(codedWaveform("fdd-qpsk"))));
    doc.waveform.coresets = [{ id: "c" }];
    expect(deserializeWaveform(doc)).toMatchObject({ waveform: null, errors: [expect.stringContaining("waveform.coresets")] });
  });

  it("brings back a CORESET that a PDCCH is in and the list has not", () => {
    const wf = codedWaveform("fdd-qpsk");
    const { waveform } = deserializeWaveform(serializeWaveform({ ...wf, coresets: [] }));
    expect(fapiProjection(waveform!)).toEqual(fapiProjection(wf));
    expect(waveform!.coresets).toHaveLength(1);
  });
});

describe("what a device can have", () => {
  const waveform = (coresets: Coreset[], rntis: number[]) => {
    const slots = coresets.map((c, i) => makeSlot(i, "D", [pdcch(`p${i}`, c.id), pdsch(`d${i}`, `p${i}`, rntis[i])]));
    return makeWaveform(resolveCoresets(config, slots, bwps, coresets), { config, bwps, coresets });
  };
  const numbered = (...numbers: number[]) => numbers.map((n, i) => coreset(`c${i}`, { startRb: 12 * i, numRb: 12 }, { coresetId: n }));
  const messages = (...args: Parameters<typeof waveform>) => deviceCoresetProblems(waveform(...args)).map((p) => p.message);

  it("is one CORESET of a number, where different devices can have the same", () => {
    expect(messages(numbered(1, 1), [7, 7])).toEqual([expect.stringContaining("RNTI 7 has two different CORESETs with the number 1")]);
    expect(messages(numbered(1, 1), [7, 8])).toEqual([]);
  });

  it("is three of them in a bandwidth part (TS 38.213 §10.1)", () => {
    expect(messages(numbered(1, 2, 3), [7, 7, 7])).toEqual([]);
    expect(messages(numbered(1, 2, 3, 4, 5), [7, 7, 7, 7, 7])).toEqual([expect.stringContaining("more than three")]);
    expect(messages(numbered(1, 2, 3, 4), [7, 7, 7, 8])).toEqual([]);
  });

  it("is a CORESET at the same symbols or again after them (TS 38.213 §10.1)", () => {
    const at = (starts: number[], rntis = [7, 7]) => {
      const c = coreset("c");
      const pdcchs = starts.map((startSymbol, i) => pdcch(`p${i}`, "c", { cceStart: 4 * i }, { startSymbol }));
      const slot = makeSlot(0, "D", [...pdcchs, ...rntis.map((rnti, i) => pdsch(`d${i}`, `p${i}`, rnti))]);
      return deviceCoresetProblems(makeWaveform(resolveCoresets(config, [slot], bwps, [c]), { config, bwps, coresets: [c] })).map((p) => p.message);
    };
    expect([at([0, 0]), at([0, 2]), at([0, 7]), at([0, 1], [7, 8])]).toEqual([[], [], [], []]);
    expect(at([4, 5])).toEqual([expect.stringContaining("overlap in part")]);
  });

  it("is a REG bundle of the duration or six", () => {
    const params = { ...defaultParams("PDCCH"), regBundleSize: 2 };
    expect(withBundleSize({ ...params, coresetDuration: 3 }).regBundleSize).toBe(6);
    expect(withBundleSize({ ...params, coresetDuration: 1 }).regBundleSize).toBe(2);
  });
});

describe("CORESET 0", () => {
  /** SIB1 on a carrier of 52 blocks whose first one is common RB 9, and what is put in `slots`. */
  const cell0 = (slots: Waveform["slots"] = [], patch: Partial<Waveform> = {}) => {
    const wf = makeWaveform(slots, { config: { ...makeConfig(), offsetToCarrier: 9, pci: 5 } });
    const si = defaultSiConfig(wf.config);
    return { ...wf, ssb: { ...wf.ssb, enabled: true, startRb: 16 }, si: { ...si, sib1: { ...si.sib1, enabled: true } }, ...patch };
  };
  const settle = (wf: Waveform): Waveform => ({ ...wf, slots: resolveCoresets(wf.config, wf.slots, wf.bwps, allCoresets(wf)) });
  const dl = cell0().bwps[0].id;
  const inIt = (id: string, params: ParamMap = {}) => pdcch(id, CORESET_0, params, { bwpId: dl });
  const fields = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error").map((f) => f.field);

  it("is what the MIB says, always interleaved and shifted by the cell ID (TS 38.211 §7.3.2.2)", () => {
    expect(coreset0In(cell0())).toEqual([{
      id: CORESET_0, bwpId: dl, startRb: 16, numRb: 24,
      params: { coreset0: true, coresetId: 0, coresetDuration: 2, cceRegMappingType: "interleaved", regBundleSize: 6, interleaverSize: 2, shiftIndex: 5 },
    }]);
  });

  it("is in each bandwidth part that has all of it, counted from there, and in no other (TS 38.213 §10)", () => {
    const wf = cell0();
    const part = (id: string, startRb: number, numRb: number): Bwp => ({ ...wf.bwps[0], id, isInitial: false, startRb, numRb });
    const bwps = [...wf.bwps, part("holds", 10, 30), part("cuts", 17, 30), { ...part("other", 0, 52), mu: 0 as const }];
    expect(coreset0In({ ...wf, bwps }).map((c) => [c.bwpId, c.startRb])).toEqual([[dl, 16], ["holds", 6]]);
    expect(coresetChoices({ ...wf, bwps }, "holds").map((c) => c.bwpId)).toEqual(["holds"]);
  });

  it("is not there without the SSB or SIB1, and a PDCCH left in it is an error", () => {
    const wf = settle(cell0([makeSlot(1, "D", [inIt("p"), pdsch("d", "p")])]));
    expect(fields(wf)).not.toContain("controlResourceSetId");
    for (const off of [{ ...wf, ssb: { ...wf.ssb, enabled: false } }, { ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, enabled: false } } }]) {
      expect(coreset0In(off)).toEqual([]);
      expect(fields(off)).toContain("controlResourceSetId");
    }
  });

  it("takes its PDCCHs along when the SSB moves, off the groups of six of other CORESETs", () => {
    const wf = settle(cell0([makeSlot(1, "D", [inIt("p"), pdsch("d", "p")])]));
    expect(wf.slots[0].allocations[0]).toMatchObject({ startRb: 16, numRb: 24, numSymbols: 2 });
    const moved = settle({ ...wf, ssb: { ...wf.ssb, startRb: 20 } });
    expect(moved.slots[0].allocations[0]).toMatchObject({ startRb: 20, numRb: 24 });
    expect(validateWaveform(moved).findings.filter((f) => f.pdu === "DL_TTI.request/PDCCH" && f.severity === "error")).toEqual([]);
  });

  it("leaves nothing behind in a PDCCH that goes to another CORESET", () => {
    const wf = cell0();
    const c = defaultCoreset("c", wf.config, wf.bwps, wf.bwps[0], []);
    const a = inCoreset({ ...inCoreset(inIt("p"), allCoresets(wf)), coresetId: "c" }, [c]);
    expect(a.params).not.toHaveProperty("coreset0");
    expect(a.params.coresetId).toBe(1);
  });

  it("shares its CCEs with system information", () => {
    const wf = cell0();
    // SIB1 of the first SSB is in slot 5 here (TS 38.213 §13: n_0 = 2·2, and one later), and nothing of it is in slot 1.
    const place = (index: number) => placeInCoreset({ ...wf, slots: [makeSlot(index)] }, makeSlot(index), inCoreset(inIt("p", { aggregationLevel: 4 }), allCoresets(wf))).cceStart;
    expect(siPdcchs(wf, makeSlot(5))).toMatchObject([{ coresetId: CORESET_0, params: { cceStart: 0, aggregationLevel: 4 } }]);
    expect(siPdcchs(wf, makeSlot(1))).toEqual([]);
    expect([place(5), place(1)]).toEqual([4, 0]);
    // 24 blocks and 2 symbols are 8 CCEs: room for one next to SIB1's, and for two without it.
    const room = (index: number, taken: number[]) => {
      const slot = makeSlot(index, "D", taken.map((cceStart) => inCoreset(inIt(`q${cceStart}`, { aggregationLevel: 4, cceStart }), allCoresets(wf))));
      return hasRoom({ ...wf, slots: [slot] }, slot, coreset0In(wf)[0]);
    };
    expect([room(5, []), room(5, [4]), room(1, [0]), room(1, [0, 4])]).toEqual([true, false, true, false]);
    // Another CORESET on the same blocks has to go around SIB1's PDCCH as well. That is on blocks 19 to 24 and 31 to
    // 36: bundles 5, 1, 6 and 2, of three blocks from 16 on (TS 38.211 §7.3.2.2). Here a CCE is three blocks from 15 on.
    const made = defaultCoreset("c", wf.config, wf.bwps, wf.bwps[0], []);
    const c = { ...made, startRb: 15, numRb: 36, params: { ...made.params, cceRegMappingType: "nonInterleaved" } };
    const both = { ...wf, coresets: [c] };
    const p = inCoreset(pdcch("p", "c", { aggregationLevel: 4 }, { bwpId: dl }), [c]);
    const put = { ...p, params: { ...p.params, ...placeInCoreset(both, makeSlot(5), p) } };
    const at = (cceStart: number) => fields(settle({ ...both, slots: [makeSlot(5, "D", [{ ...put, params: { ...put.params, cceStart } }, alloc("PDSCH", { id: "d", scheduledBy: "p", startRb: 3, numRb: 6, startSymbol: 2, numSymbols: 12, bwpId: dl, params: { rnti: 1 } })])] }));
    expect(put.params).toMatchObject({ aggregationLevel: 4, cceStart: 8 });
    expect(at(0)).toContain("CceIndex");
    expect(at(Number(put.params.cceStart))).not.toContain("CceIndex");
  });

  it("is listed in a slot with system information's PDCCHs and those added to it, before the CORESETs of the list", () => {
    const wf = cell0();
    const c = { ...defaultCoreset("c", wf.config, wf.bwps, wf.bwps[0], []), startRb: 3, numRb: 48 };
    const used = (index: number, allocations: ChannelAllocation[]) => {
      const slot = makeSlot(index, "D", allocations);
      return usedCoresets({ ...wf, coresets: [c], slots: [slot] }, slot).map(({ name, startRb, numRb, si, pdcchs }) => [name, startRb, numRb, si.map((i) => i.label), pdcchs.map((a) => a.id)]);
    };
    const mine = pdcch("p", "c", {}, { bwpId: dl });
    expect(used(5, [mine, pdsch("d", "p"), inIt("q")])).toEqual([["CORESET 0", 16, 24, ["SIB1"], ["q"]], ["CORESET 1", 3, 48, [], ["p"]]]);
    // Only what the slot has.
    expect(used(1, [mine])).toEqual([["CORESET 1", 3, 48, [], ["p"]]]);
    expect(used(1, [])).toEqual([]);
  });

  it("does not count as one of the three that a device can have", () => {
    const wf = cell0();
    const coresets = [1, 2, 3].map((n) => ({ ...defaultCoreset(`c${n}`, wf.config, wf.bwps, wf.bwps[0], []), startRb: 3 + 12 * n, numRb: 12 }))
      .map((c, i) => ({ ...c, params: { ...c.params, coresetId: i + 1 } }));
    const slots = [...coresets.map((c) => c.id), CORESET_0].map((id, i) => makeSlot(i, "D", [pdcch(`p${i}`, id, {}, { bwpId: dl }), pdsch(`d${i}`, `p${i}`)]));
    expect(deviceCoresetProblems(settle(cell0(slots, { coresets })))).toEqual([]);
  });

  it("is a bandwidth part of its own in the projection, whichever part the device is in", () => {
    const wf = settle(cell0([makeSlot(1, "D", [inIt("p", { searchSpaceType: "common-Type2", dciFormat: "1_0" }), pdsch("d", "p", 0xfffe)])]));
    const pdus = fapiProjection(wf).slots[0].dlTti.pdus;
    expect(pdus.find((p) => p.pduType === "PDCCH")).toMatchObject({ CoreSetType: "coreset0", BWPStart: 16, BWPSize: 24, ShiftIndex: 5, precoderGranularity: "sameAsREG-bundle" });
    // Only SIB1's pilots begin with CORESET#0 (TS 38.211 §7.4.1.1.2). All common grants count their blocks from it.
    expect(pdus.find((p) => p.pduType === "PDSCH")).toMatchObject({ refPoint: 0, coresetStartPoint: 16, initialDlBwpSize: 24 });
  });

  it("survives a round trip, and is never in the list", () => {
    const wf = settle(cell0([makeSlot(1, "D", [inIt("p"), pdsch("d", "p")])]));
    const { waveform } = deserializeWaveform(serializeWaveform(wf));
    expect(waveform).toEqual(wf);
    expect(withCoresets(wf).coresets).toEqual([]);
  });
});
