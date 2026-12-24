// Expected positions are worked out from TS 38.211 §6.4.1.4.3 or come from the reference
// implementation (backend/src/geniq_reference), not from the code under test.

import { describe, expect, it } from "vitest";
import { defaultParams, type ParamValue } from "./channelParams";
import { resolveAllocation } from "./constraints";
import { fapiProjection, type FapiSrsPdu } from "./fapi";
import { alloc, makeBwps, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import { slotOccupancy } from "./occupancy";
import { allocationReCount } from "./power";
import { reGroupsForSlot } from "./reMap";
import { SRS_BANDWIDTHS, srsAreOrthogonal, srsFrequencyShift, srsHopCount, srsLines, srsRbs } from "./srs";
import type { ChannelAllocation } from "./types";
import { validateWaveform } from "./validate";

type Params = Record<string, ParamValue>;
const FDD = makeConfig({ duplexMode: "FDD" });
const srs = (params: Params, place: { startSymbol?: number; startRb?: number; id?: string } = {}): ChannelAllocation =>
  resolveAllocation(FDD, makeSlot(0), alloc("SRS", { startSymbol: 0, ...place, params: { ...defaultParams("SRS"), ...params } }), makeBwps(FDD));
const waveform = (slotIndex: number, ...allocations: ChannelAllocation[]) =>
  makeWaveform([makeSlot(slotIndex, "D", allocations.map((a, i) => ({ ...a, id: `${a.type}-${i}` })))], { config: FDD });
const findings = (...allocations: ChannelAllocation[]) => validateWaveform(waveform(0, ...allocations)).findings;
const errors = (...allocations: ChannelAllocation[]) => findings(...allocations).filter((f) => f.severity === "error").map((f) => f.field);
const pdu = (slotIndex: number, a: ChannelAllocation) => fapiProjection(waveform(slotIndex, a)).slots[0].ulTti.pdus[0] as FapiSrsPdu;
/** First subcarrier of each symbol on one port. */
const firsts = (a: ChannelAllocation, port = 0, slotIndex = 0) =>
  srsLines(FDD, a, a.startRb, slotIndex).filter((line) => line.port === port).map((line) => line.first);

describe("SRS extent", () => {
  it("takes its size from C-SRS and its symbols", () => {
    const a = srs({ cSrs: 13, numSymbols: 4 }, { startSymbol: 13, startRb: 40 });
    expect([a.startSymbol, a.numSymbols, a.startRb, a.numRb]).toEqual([10, 4, 3, 48]);
  });

  it("has a table where each bandwidth divides the one above", () => {
    expect(SRS_BANDWIDTHS).toHaveLength(64);
    for (const m of SRS_BANDWIDTHS) for (const b of [1, 2, 3]) expect(m[b - 1] % m[b]).toBe(0);
  });
});

describe("SRS hopping", () => {
  const WIDE = { cSrs: 13, bSrs: 3, repetitionFactor: 1, numSymbols: 12, resourceType: "aperiodic" };

  it("visits all of the bandwidth, neighbours far apart", () => {
    // m = 48, 24, 12, 4. For n = 0 and n_RRC = 3: n_1 = 0, n_2 = 1, n_3 = 0, so RB 12.
    expect(firsts(srs({ ...WIDE, freqDomainPosition: 3 }))).toEqual([12, 36, 0, 24, 16, 40, 4, 28, 20, 44, 8, 32].map((rb) => 12 * rb));
  });

  it("stays within the bandwidth of b-hop and repeats symbols", () => {
    const a = srs({ ...WIDE, bHop: 1, repetitionFactor: 2, combSize: 4, numPorts: 4, cyclicShift: 6 });
    expect(firsts(a)).toEqual([0, 0, 144, 144, 48, 48, 192, 192, 96, 96, 240, 240]);
    expect(firsts(a, 1)).toEqual([2, 2, 146, 146, 50, 50, 194, 194, 98, 98, 242, 242]);
  });

  it("goes on from one occasion to the next", () => {
    const a = srs({ cSrs: 13, bSrs: 2, periodSlots: 5 });
    expect([3, 8, 13, 18, 23].map((slot) => firsts(a, 0, slot)[0] / 12)).toEqual([0, 24, 12, 36, 0]);
  });

  it("covers every RB once per round, for each row of the table", () => {
    for (const cSrs of SRS_BANDWIDTHS.keys()) {
      for (const [bSrs, bHop] of [[1, 0], [2, 1], [3, 0], [3, 2], [2, 3]]) {
        const params = { cSrs, bSrs, bHop, freqDomainPosition: 17, periodSlots: 1, numSymbols: 1 };
        const rounds = Array.from({ length: srsHopCount(params) }, (_, slot) => srsRbs(params, slot, 0));
        const rbs = rounds.flatMap(({ first, count }) => Array.from({ length: count }, (_, i) => first + i));
        expect(new Set(rbs).size).toBe(SRS_BANDWIDTHS[cSrs][Math.min(bHop, bSrs)]);
        expect(rbs).toHaveLength(new Set(rbs).size);
      }
    }
  });

  it("moves the part that partial sounding uses", () => {
    const a = srs({ cSrs: 9, bSrs: 1, freqScalingFactor: 4, startRbIndex: 3, startRbHopping: true, repetitionFactor: 1, numSymbols: 8, resourceType: "aperiodic" });
    expect(firsts(a)).toEqual([144, 336, 48, 240, 0, 192, 96, 288]);
    expect(allocationReCount(a)).toBe(8 * 4 * 6);
  });
});

describe("SRS resource elements", () => {
  it("puts four ports on two combs when the cyclic shifts run out", () => {
    const combs = (params: Params) => [0, 1, 2, 3].map((port) => firsts(srs({ cSrs: 11, numPorts: 4, ...params }), port)[0]);
    expect(combs({ combSize: 4, cyclicShift: 5 })).toEqual([0, 0, 0, 0]);
    expect(combs({ combSize: 4, cyclicShift: 6 })).toEqual([0, 2, 0, 2]);
    expect(combs({ combSize: 8, combOffset: 2 })).toEqual([2, 6, 2, 6]);
  });

  it("staggers an SRS for positioning", () => {
    const at = (combSize: number, numSymbols: number, combOffset: number) => firsts(srs({ resource: "SRS-PosResource", cSrs: 13, combSize, numSymbols, combOffset }));
    expect(at(4, 4, 3)).toEqual([3, 1, 0, 2]);
    expect(at(8, 8, 5)).toEqual([5, 1, 7, 3, 6, 2, 0, 4]);
  });

  it("draws and counts what is sent, not the outline", () => {
    const a = srs({ cSrs: 13, bSrs: 1, repetitionFactor: 1, numSymbols: 2, resourceType: "aperiodic", numPorts: 2 });
    const wf = waveform(0, a);
    const { rbsOf, piecesOf } = slotOccupancy(FDD, wf.bwps, wf.slots[0], wf.si, wf.ssb);
    expect(piecesOf(a).map((piece) => [piece.startSymbol, piece.numSymbols, piece.rbs[0], piece.rbs.length])).toEqual([[0, 1, 0, 24], [1, 1, 24, 24]]);
    expect(rbsOf(a)).toHaveLength(48);
    const [group] = reGroupsForSlot(FDD, wf.bwps, wf.slots[0], undefined);
    expect(group.res).toHaveLength(2 * 24 * 6);
  });
});

describe("SRS in the projection", () => {
  it("takes the slot offset from the slot and the shift from the place", () => {
    const a = srs({ cSrs: 7, periodSlots: 8, numSymbols: 2, repetitionFactor: 0 }, { startRb: 6, startSymbol: 9 });
    expect(pdu(13, a)).toMatchObject({ Tsrs: 8, Toffset: 5, frequencyShift: 6, timeStartPosition: 9, numRepetitions: 2, configIndex: 7 });
    expect(pdu(13, srs({ resourceType: "aperiodic" }))).toMatchObject({ Tsrs: 0, Toffset: 0 });
  });

  it("leaves out what an SRS for positioning has no field for", () => {
    const a = srs({ resource: "SRS-PosResource", numPorts: 4, bSrs: 2, freqDomainPosition: 5, freqScalingFactor: 2, repetitionFactor: 1, numSymbols: 4 });
    expect(pdu(0, a)).toMatchObject({
      forPositioning: true, numAntPorts: 1, bandwidthIndex: 0, frequencyPosition: 0, freqScalingFactor: 1, numRepetitions: 4,
    });
  });

  it("counts the shift from the bandwidth part once common RB 0 is too far away", () => {
    expect(srsFrequencyShift(268, 0)).toBe(268);
    expect(srsFrequencyShift(270, 250)).toBe(20);
    // From the bandwidth part it would be 169, which reaches the part and so counts from common RB 0.
    expect(srsFrequencyShift(269, 100)).toBeNull();
  });
});

describe("SRS rules", () => {
  it("accepts the default", () => expect(errors(srs({}))).toEqual([]));

  it("keeps the parameters to what fits together", () => {
    expect(errors(srs({ cyclicShift: 6, combSize: 8 }))).toContain("cyclicShift");
    expect(errors(srs({ numSymbols: 8, repetitionFactor: 3 }))).toContain("repetitionFactor");
    // 4 RB / 4 on a comb of 4 is a sequence of 3.
    expect(errors(srs({ freqScalingFactor: 4, combSize: 4 }))).toContain("freqScalingFactor");
    expect(errors(srs({ sequenceId: 2000 }))).toContain("sequenceId");
    expect(errors(srs({ sequenceId: 2000, resource: "SRS-PosResource" }))).toEqual([]);
    expect(errors(srs({ resource: "SRS-PosResource", combSize: 8 }))).toContain("numSymbols");
  });

  it("wants the bandwidth to fit where it is sent", () => {
    expect(errors(srs({ cSrs: 17 }))).toContain("configIndex");
    // Half of 64 RBs does fit into 51.
    expect(errors(srs({ cSrs: 17, bSrs: 1, bHop: 1 }))).toEqual([]);
  });

  it("lets devices share symbols by comb or cyclic shift", () => {
    const base = { cSrs: 13, numPorts: 2, combSize: 4 };
    // Two ports are half of the twelve shifts apart.
    expect(errors(srs(base), srs({ ...base, cyclicShift: 3 }))).toEqual([]);
    expect(errors(srs(base), srs({ ...base, cyclicShift: 6 }))).toEqual(["rbStart/rbSize"]);
    expect(errors(srs(base), srs({ ...base, combOffset: 1 }))).toEqual([]);
    expect(errors(srs(base), srs({ ...base, cyclicShift: 3, sequenceId: 1 }))).toEqual(["rbStart/rbSize"]);
    // A comb of 2 covers every other element of one of 4.
    expect(errors(srs(base), srs({ cSrs: 13, combOffset: 1 }))).toEqual([]);
    expect(errors(srs({ ...base, combOffset: 3 }), srs({ cSrs: 13, combOffset: 1 }))).toEqual(["rbStart/rbSize"]);
  });

  it("knows that an SRS elsewhere is not in the way", () => {
    const [x, y] = [srs({ cSrs: 7 }), srs({ cSrs: 7 }, { startRb: 24 })];
    expect(srsAreOrthogonal(x, y, srsLines(FDD, x, 0, 0), srsLines(FDD, y, 24, 0))).toBe(true);
  });

  it("warns about what a device would not send together", () => {
    const pusch = alloc("PUSCH", { startSymbol: 0, numSymbols: 10, startRb: 0, numRb: 10 });
    const warned = (...allocations: ChannelAllocation[]) => findings(...allocations).filter((f) => f.pdu === "UL_TTI.request/SRS" && f.field === "RNTI").length;
    const apart = { startRb: 20 };
    expect(warned(pusch, srs({ cSrs: 0 }, { ...apart, startSymbol: 11 }))).toBe(0);
    expect(warned(pusch, srs({ cSrs: 0 }, { ...apart, startSymbol: 3 }))).toBe(1);
    expect(warned(pusch, srs({ cSrs: 0, rnti: 9 }, { ...apart, startSymbol: 3 }))).toBe(0);
  });

  it("warns when an aperiodic SRS cannot finish its round", () => {
    const hopping = { cSrs: 13, bSrs: 1, resourceType: "aperiodic", numSymbols: 2 };
    expect(findings(srs({ ...hopping, repetitionFactor: 1 }))).toEqual([]);
    expect(findings(srs({ ...hopping, repetitionFactor: 1, numSymbols: 4 }))).toEqual([]); // two rounds
    expect(findings(srs({ ...hopping, repetitionFactor: 2 })).map((f) => f.field)).toEqual(["frequencyHopping"]);
  });
});
