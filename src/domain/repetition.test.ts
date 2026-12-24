// Transport blocks sent several times or over several slots. Expected values are
// worked out from TS 38.214 §6.1.2.1, §6.1.4.2 and §6.3, and TS 38.212 §6.3.2.4.

import { describe, expect, it } from "vitest";
import type { ParamMap } from "./channelParams";
import { fullCarrierBwp } from "./carrier";
import { dciForGrant } from "./dci";
import { alloc, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import { fapiProjection, type FapiPuschPdu } from "./fapi";
import { hopsBetween, repetitionCount, rvAfter, transmissionsOf } from "./repetition";
import { computeTbs } from "./scheduling";
import type { ChannelAllocation, Slot } from "./types";
import { validateWaveform } from "./validate";

const config = makeConfig({ nRB: 51, mu: 1, duplexMode: "FDD" });

/** One PUSCH per entry, all of one device: [slot, first symbol, symbols, first RB, settings]. */
type Piece = [slot: number, startSymbol: number, numSymbols: number, startRb: number, params: ParamMap];
function slotsWith(pieces: Piece[], shared: ParamMap = {}): Slot[] {
  const slots = Array.from({ length: 1 + Math.max(...pieces.map(([slot]) => slot)) }, (_, i) => makeSlot(i, "F", []));
  pieces.forEach(([slot, startSymbol, numSymbols, startRb, params], i) =>
    slots[slot].allocations.push(alloc("PUSCH", { id: `p${i}`, startSymbol, numSymbols, startRb, numRb: 6, params: { rnti: 7, ...shared, ...params } })),
  );
  return slots;
}
const sentIn = (slots: Slot[]) => transmissionsOf(slots, slots.flatMap((s) => s.allocations)[0]);
const errorsIn = (slots: Slot[]) =>
  validateWaveform(makeWaveform(slots, { config })).findings.filter((f) => f.severity === "error").map((f) => f.message).join("\n");

/** Four repetitions of ten symbols from symbol 4, which cross two slot borders. */
const TYPE_B: ParamMap = { repetitionType: "B", nominalSymbols: 10, mappingType: "B", mcs: 5, dmrsAddPos: 1 };
const CUT: Piece[] = [
  [0, 4, 10, 10, {}],
  [1, 0, 10, 40, { occasion: 1, rv: 2 }],
  [1, 10, 4, 10, { occasion: 2, rv: 3 }],
  [2, 0, 6, 10, { occasion: 3, rv: 1 }],
  [2, 6, 8, 40, { occasion: 4, rv: 0 }],
  [3, 0, 2, 40, { occasion: 5, rv: 2 }],
];

describe("redundancy versions (Table 6.1.2.1-2)", () => {
  it.each([[0, [0, 2, 3, 1]], [2, [2, 3, 1, 0]], [3, [3, 1, 0, 2]], [1, [1, 0, 2, 3]]])("goes on from rv %i", (rv, row) => {
    expect([0, 1, 2, 3, 4].map((n) => rvAfter(rv, n))).toEqual([...row, rv]);
  });
});

describe("transport block size (§6.1.4.2)", () => {
  it("is that of the repetition before it was cut", () => {
    // 10 symbols less two with DMRS leave 96 elements per block: 6 · 96 · 2 · 379/1024 = 426, so 432 bits.
    for (const slot of slotsWith(CUT, TYPE_B)) for (const a of slot.allocations) expect(computeTbs(a).tbs).toBe(432);
  });

  it("counts every slot of a block over several", () => {
    // 4 · 144 · 6 elements at 2 · 251/1024: N_info is 1694, in steps of 16 1680.
    const [slot] = slotsWith([[0, 0, 14, 0, { mcs: 3, slotsPerBlock: 4 }]]);
    expect(computeTbs(slot.allocations[0]).nreNominal).toBe(4 * 144 * 6);
    expect(computeTbs(slot.allocations[0]).tbs).toBe(1736);
  });
});

describe("transmissions of one transport block", () => {
  it("go together by device, HARQ process and rising n", () => {
    const slots = slotsWith([
      [0, 0, 14, 0, {}],
      [1, 0, 14, 0, { occasion: 1 }],
      [1, 0, 14, 20, { harqProcess: 1 }],
      [2, 0, 14, 0, { occasion: 2 }],
      [3, 0, 14, 0, {}],
      [4, 0, 14, 0, { occasion: 3 }],
    ]);
    const names = (i: number) => transmissionsOf(slots, slots.flatMap((s) => s.allocations)[i]).map((t) => t.data.id);
    expect(names(0)).toEqual(["p0", "p1", "p3"]);
    expect(names(2)).toEqual(["p2"]);
    expect(names(5)).toEqual(["p4", "p5"]);
  });

  it("hop by repetition or by slot", () => {
    expect(hopsBetween(sentIn(slotsWith(CUT, TYPE_B)), 14)).toEqual([10, 40]);
    const typeA = (starts: number[], from: number) => sentIn(slotsWith(starts.map((rb, n): Piece => [from + n, 0, 14, rb, { occasion: n }])));
    // RB_start is where the even slots are, even if an odd one comes first.
    expect(hopsBetween(typeA([30, 5, 30], 1), 14)).toEqual([5, 30]);
    expect(hopsBetween(typeA([5, 5, 5], 0), 14)).toBeNull();
    expect(hopsBetween(typeA([5, 5, 30], 0), 14)).toBe("neither");
  });

  it("are as many as RRC can say", () => {
    expect(repetitionCount(sentIn(slotsWith(CUT, TYPE_B)), 14)).toBe(4);
    const last = (occasion: number, shared: ParamMap = {}) => repetitionCount(sentIn(slotsWith([[0, 0, 14, 0, {}], [40, 0, 14, 0, { occasion }]], shared)), 14);
    expect(last(4)).toBe(7);
    expect(last(4, { slotsPerBlock: 4 })).toBe(2);
    expect(last(32)).toBeNull();
  });
});

describe("projection", () => {
  const pdus = (slots: Slot[]) => fapiProjection(makeWaveform(slots, { config })).slots.flatMap((s) => s.ulTti.pdus as FapiPuschPdu[]);

  it("names the first transmission, with its content", () => {
    const slots = slotsWith([[0, 0, 14, 0, { data: "ABC" }], [1, 0, 14, 0, { occasion: 1, rv: 2 }]], { mcs: 1 });
    slots[0].allocations.unshift(alloc("PUCCH", { id: "before", startSymbol: 12, numSymbols: 2, startRb: 40, numRb: 1 }));
    const tx = fapiProjection(makeWaveform(slots, { config })).slots.map((s) => s.txData.pdus[0]);
    expect(tx[0].payloadHex).toBe("ABC".padEnd(tx[0].TBSize / 4, "0"));
    expect(tx[0].repeats).toBeUndefined();
    expect(tx[1]).toMatchObject({ payloadHex: tx[0].payloadHex, repeats: { SFN: 0, Slot: 0, pduIndex: 1 } });
  });

  it("says which slot of the block it is", () => {
    const slots = slotsWith([0, 1, 2, 3].map((n): Piece => [n, 0, 14, 0, { occasion: n, rv: n < 2 ? 0 : 2 }]), { slotsPerBlock: 2, mcs: 1 });
    expect(pdus(slots).map((p) => [p.numSlotsTBoMS, p.slotOfTBoMS])).toEqual([[2, 0], [2, 1], [2, 0], [2, 1]]);
  });

  it("counts UCI from the whole repetition, with the PT-RS it would have", () => {
    // Symbols 0 and 8 have DMRS and symbol 4 has PT-RS on 3 of 6 blocks: 8 · 72 − 3.
    const params = { ...TYPE_B, ptrsEnabled: true, ptrsTimeDensity: 4, uciOnPusch: true, harqAckBitLen: 3 };
    for (const pdu of pdus(slotsWith(CUT, params))) expect(pdu.uci?.nominalElements).toBe(573);
    expect(pdus(slotsWith([[0, 0, 14, 0, { uciOnPusch: true, harqAckBitLen: 3 }]]))[0].uci?.nominalElements).toBe(0);
  });
});

describe("the DCI of the first transmission", () => {
  const bwps = [fullCarrierBwp("DL-1", "DL", 51, 1, "normal"), fullCarrierBwp("UL-1", "UL", 51, 1, "normal")];
  const field = (slots: Slot[], name: string, control: ParamMap = {}) => {
    const pdcch = alloc("PDCCH", { id: "c", numSymbols: 2, numRb: 48, params: { dciFormat: "0_1", searchSpaceType: "ue-Specific", ...control } });
    const first = slots.flatMap((s) => s.allocations).find((a) => a.type === "PUSCH") as ChannelAllocation;
    first.scheduledBy = "c";
    slots[0].allocations.unshift(pdcch);
    return dciForGrant(config, pdcch, first, bwps, { slots }, 0).fields.find((f) => f.field.startsWith(name))!;
  };

  it("gives both hops", () => {
    const slots = () => slotsWith([[0, 0, 14, 5, {}], [1, 0, 14, 30, { occasion: 1, rv: 2 }]]);
    expect(field(slots(), "Frequency hopping flag").raw).toBe(1);
    // Row 0 of the offsets in the first two bits, then the RIV of RBs 5 to 10: 51 · 5 + 5.
    expect(field(slots(), "Freq-domain")).toMatchObject({ raw: 260, bits: 11 });
  });

  it("gives S and L of type B and how many", () => {
    expect(field(slotsWith(CUT, TYPE_B), "Time-domain").value).toContain("S 4, L 10 (sym 4+10, 4 times)");
  });

  it("repeats Msg3 with the first bits of the MCS", () => {
    const slots = slotsWith([[0, 0, 14, 5, { mcs: 3 }], [1, 0, 14, 5, { mcs: 3, occasion: 1, rv: 2 }]]);
    expect(field(slots, "Modulation", { dciFormat: "0_0", searchSpaceType: "common-Type1" }).raw).toBe(0b01011);
  });
});

describe("validation", () => {
  it("accepts repetitions that follow the rules", () => {
    expect(errorsIn(slotsWith(CUT, TYPE_B))).toBe("");
    // Power control can step in between, and UCI is each transmission's own.
    const own = { occasion: 1, rv: 2, powerControlOffsetSsDb: -2, uciOnPusch: true, harqAckBitLen: 2 };
    expect(errorsIn(slotsWith([[0, 0, 14, 0, {}], [1, 0, 14, 0, own]]))).toBe("");
  });

  it.each<[string, Piece[], ParamMap, string]>([
    ["a wrong redundancy version", [[0, 0, 14, 0, {}], [1, 0, 14, 0, { occasion: 1 }]], {}, "has redundancy version 2"],
    ["another MCS", [[0, 0, 14, 0, { mcs: 3 }], [1, 0, 14, 0, { occasion: 1, rv: 2, mcs: 4 }]], {}, "differs in: MCS"],
    ["another scrambling identity", [[0, 0, 14, 0, {}], [1, 0, 14, 0, { occasion: 1, rv: 2, nIdPusch: 5 }]], {}, "differs in: Scrambling ID"],
    ["other DMRS sequences", [[0, 0, 14, 0, {}], [1, 0, 14, 0, { occasion: 1, rv: 2, lowPaprDmrs: true }]], {}, "differs in: Low-PAPR sequences"],
    ["other symbols", [[0, 0, 14, 0, {}], [1, 0, 12, 0, { occasion: 1, rv: 2 }]], {}, "number of symbols"],
    ["a gap in FDD", [[0, 0, 14, 0, {}], [2, 0, 14, 0, { occasion: 1, rv: 2 }]], {}, "consecutive slots"],
    ["several layers", [[0, 0, 14, 0, {}], [1, 0, 14, 0, { occasion: 1, rv: 2 }]], { numLayers: 2, dmrsPorts: "3" }, "has one layer"],
    ["three places", [[0, 0, 14, 0, {}], [1, 0, 14, 10, { occasion: 1, rv: 2 }], [2, 0, 14, 20, { occasion: 2, rv: 3 }]], {}, "hop between two places"],
    ["type B with mapping type A", [[0, 0, 14, 0, {}]], { repetitionType: "B" }, "has mapping type B"],
    ["a piece longer than its repetition", [[0, 0, 12, 0, {}]], TYPE_B, "is not cut from a repetition of 10"],
    ["a piece of one symbol", [[0, 13, 1, 0, {}]], TYPE_B, "leaves out a piece of one symbol"],
    ["CSI on a later piece", [CUT[0], [1, 0, 10, 40, { occasion: 1, rv: 2, uciOnPusch: true, csiPart1BitLen: 4 }]], TYPE_B, "Only the first repetition carries CSI"],
    ["a transport block of two code blocks", [[0, 0, 14, 0, {}]], { slotsPerBlock: 8, mcs: 16 }, "one code block"],
  ])("refuses %s", (_, pieces, shared, message) => {
    expect(errorsIn(slotsWith(pieces, shared))).toContain(message);
  });

  it("warns when the first transmission is missing", () => {
    const found = validateWaveform(makeWaveform(slotsWith([[0, 0, 14, 0, { occasion: 1 }]]), { config })).findings;
    expect(found.filter((f) => f.field === "occasion").map((f) => f.severity)).toEqual(["warning"]);
  });
});
