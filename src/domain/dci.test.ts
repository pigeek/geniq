// DCI payloads worked out field by field from TS 38.212 §7.3.1. What ocudu can
// pack is compared with it in backend/tests/test_dci_payloads.py; here are the
// formats it does not have, and the steps of the size alignment.

import { describe, expect, it } from "vitest";
import { alloc, makeConfig, makeSlot } from "./fixtures";
import { fullCarrierBwp, type Bwp } from "./carrier";
import { commonDciSize, confusedFormats, dciForGrant, dciFromBits, type Dci } from "./dci";
import type { ParamMap } from "./channelParams";
import type { ChannelAllocation, Slot, WaveformConfig } from "./types";

/** An initial bandwidth part of 24 RBs and an active one of 51 in each link, from common RB 5. */
const config = makeConfig({ nRB: 51, mu: 1, duplexMode: "FDD", offsetToCarrier: 5 });
const parts = (initialDl = 24, initialUl = 24, activeUl = 51): Bwp[] => [
  { ...fullCarrierBwp("DL-0", "DL", initialDl, 1, "normal"), isInitial: true },
  { ...fullCarrierBwp("DL-1", "DL", 51, 1, "normal"), isInitial: false },
  { ...fullCarrierBwp("UL-0", "UL", initialUl, 1, "normal"), isInitial: true },
  { ...fullCarrierBwp("UL-1", "UL", activeUl, 1, "normal"), isInitial: false },
];

interface Spec {
  format: string;
  at: [slot: number, k: number];
  symbols?: [number, number];
  rbs: [number, number];
  control?: ParamMap;
  params?: ParamMap;
}

/** The DCIs of one device that gets all these grants. */
function dcis(specs: Spec[], bwps = parts(), cfg: WaveformConfig = config): Dci[] {
  const slots = Array.from({ length: 12 }, (_, i): Slot => makeSlot(i, "F", []));
  const made = specs.map((s, i) => {
    const up = s.format.startsWith("0");
    const pdcch = alloc("PDCCH", {
      id: `c${i}`, numSymbols: 2, numRb: 48, bwpId: "DL-1", params: { dciFormat: s.format, searchSpaceType: "ue-Specific", ...s.control },
    });
    const [startSymbol, numSymbols] = s.symbols ?? (up ? [0, 14] : [2, 12]);
    const data: ChannelAllocation = alloc(up ? "PUSCH" : "PDSCH", {
      id: `d${i}`, scheduledBy: pdcch.id, bwpId: up ? "UL-1" : "DL-1", startSymbol, numSymbols, startRb: s.rbs[0], numRb: s.rbs[1],
      params: { rnti: 100, mcs: 5, dmrsAddPos: 2, dmrsCdmGroups: 2, ...s.params },
    });
    slots[s.at[0]].allocations.push(pdcch);
    slots[s.at[0] + s.at[1]].allocations.push(data);
    return { pdcch, data, k: s.at[1] };
  });
  return made.map(({ pdcch, data, k }) => dciForGrant(cfg, pdcch, data, bwps, { slots }, k));
}

const bits = (...fields: string[]) => fields.join("");

describe("what some devices are configured with", () => {
  const field = (dci: Dci, name: string) =>
    dci.fields.filter((f) => f.field.startsWith(name)).map((f) => (f.raw ?? 0).toString(2).padStart(f.bits ?? 0, "0"));

  it("is a priority indicator, once a PUSCH has priority 1", () => {
    const grants = (priorityIndex: number, format: string) => dcis([
      { format, at: [0, 2], rbs: [0, 30], params: { priorityIndex } },
      { format, at: [1, 2], rbs: [0, 30] },
    ]);
    for (const format of ["0_1", "0_2"]) {
      expect(grants(0, format).map((d) => field(d, "Priority"))).toEqual([[], []]);
      expect(grants(1, format).map((d) => field(d, "Priority"))).toEqual([["1"], ["0"]]);
    }
  });

  it("is a fifth bit of the HARQ process, but not in 0_0", () => {
    const process = (format: string, harqProcess: number) => dcis([{ format, at: [0, 2], rbs: [0, 30], params: { harqProcess } }])[0];
    expect(field(process("0_1", 9), "HARQ process")).toEqual(["1001"]);
    expect(field(process("0_1", 20), "HARQ process")).toEqual(["10100"]);
    expect(process("0_1", 20).problems).toEqual([]);
    expect(process("0_0", 20).problems.map((p) => p.field)).toEqual(["harqProcess"]);
  });
});

describe("compact formats (§7.3.1.1.3, §7.3.1.2.3)", () => {
  const [uplink, first, second] = dcis([
    { format: "0_2", at: [0, 2], rbs: [7, 16], control: { dciGranularity: 4 }, params: { harqProcess: 1, rv: 3 } },
    { format: "1_2", at: [0, 0], rbs: [3, 20], control: { dciGranularity: 4 }, params: { mcs: 6, harqProcess: 2 } },
    { format: "1_2", at: [1, 1], rbs: [0, 51], symbols: [0, 14], control: { dciGranularity: 4 }, params: { mcs: 6, harqProcess: 3, rv: 3, numLayers: 2 } },
  ]);

  it("has in 0_2 only what the device's grants need", () => {
    // From common RB 5 on, groups of four are RBs 0-2, 3-6, 7-10, …: 13 of them, 7 bits. RBs 7-22 are groups 2 to 5.
    expect(uplink.bits).toBe(bits("0", "1", (13 * 3 + 2).toString(2).padStart(7, "0"), "0111", "00101", "1", "1", "1", "00", "010", "1"));
  });

  it("has in 1_2 a list of two times, one RV bit and two HARQ bits", () => {
    expect(first.bits).toBe(bits("1", "1", (13 * 4 + 1).toString(2).padStart(7, "0"), "0", "00110", "1", "0", "10", "00", "000", "000", "0011"));
    // All 13 groups: the other branch of the RIV, 13·(13−13+1)+12.
    expect(second.bits).toBe(bits("1", "1", (25).toString(2).padStart(7, "0"), "1", "00110", "1", "1", "11", "00", "000", "000", "0111"));
  });

  it("refuses blocks that are no whole groups", () => {
    const [dci] = dcis([{ format: "1_2", at: [0, 0], rbs: [4, 20], control: { dciGranularity: 4 } }]);
    expect(dci.problems.map((p) => p.message).join()).toContain("not whole groups");
  });

  it("refuses more than four layers in 1_2", () => {
    const [dci] = dcis([{ format: "1_2", at: [0, 0], rbs: [0, 51], params: { numLayers: 5, dmrsMaxLength: 2 } }]);
    expect(dci.problems.map((p) => p.field)).toContain("numLayers");
  });

  it("is at least 12 bits long", () => {
    const pdcch = alloc("PDCCH", { bwpId: "DL-1", params: { dciFormat: "2_6", searchSpaceType: "common-Type3", dciBits: "101" } });
    expect(dciFromBits(config, pdcch, parts()).bits).toBe("101000000000");
  });
});

describe("format 0_1 beyond ocudu (§7.3.1.1.2)", () => {
  it("names three SRS resources of three, and the PT-RS port", () => {
    const [dci] = dcis([{
      format: "0_1", at: [0, 2], rbs: [0, 30], params: { mcs: 9, numLayers: 3, dmrsType: 2, ptrsEnabled: true, ptrsAssociation: 1 },
    }]);
    // SRIs 0, 1 and 2 are row 6 of Table 7.3.1.1.2-30; DM-RS ports 0 to 2 row 0 of Table 7.3.1.1.2-18.
    expect(dci.bits).toBe(bits(
      "0", "1", (51 * 22 + 50).toString(2), "0111", "01001", "1", "00", "0000", "11", "00", "110", "0000", "00", "01", "0", "1",
    ));
  });
});

describe("size alignment (§7.3.1.0)", () => {
  const own0 = { format: "0_0", at: [0, 2], rbs: [4, 16] } satisfies Spec;
  const own1 = { format: "1_0", at: [0, 0], rbs: [8, 30] } satisfies Spec;
  const ul = { format: "0_1", at: [1, 2], rbs: [0, 40] } satisfies Spec;
  const dl = { format: "1_1", at: [1, 0], rbs: [2, 40] } satisfies Spec;
  const ulCompact = { format: "0_2", at: [2, 2], rbs: [0, 51] } satisfies Spec;
  const dlCompact = { format: "1_2", at: [2, 0], rbs: [0, 51] } satisfies Spec;
  const sizes = (specs: Spec[], bwps?: Bwp[]) => dcis(specs, bwps).map((d) => d.sizeBits);

  it("makes 0_0 as long as 1_0, whichever needs more", () => {
    // 28 + 11 bits against 20 + 11; the common ones count over 24 RBs, 9 bits.
    expect(sizes([own0, own1])).toEqual([39, 39]);
    expect(commonDciSize(config, parts(), {})).toBe(37);
  });

  it("adds a bit to a 0_1 that is as long as the fallback formats, and takes it back in step 4A", () => {
    // DFT-s-OFDM with hopping: 1+1+11+4+1+5+1+2+4+2+2+0+2+2+1 bits.
    const same: Spec = { format: "0_1", at: [1, 2], rbs: [0, 25], params: { transformPrecoding: true, freqHopping: true, secondHopPrb: 26 } };
    expect(sizes([same])).toEqual([39]);
    expect(sizes([own1, same])).toEqual([39, 40]);
    // With 1_1 there is a fourth size, so the fallback formats take the common one and the bit goes.
    const [fallback, padded] = sizes([own1, same, dl]);
    expect([fallback, padded]).toEqual([37, 39]);
  });

  it("counts the fallback assignment in twos once it takes the size of the initial part", () => {
    const [, one] = dcis([own0, own1, ul, dl]);
    // 51 RBs hold the 24 of the initial part twice, so K = 2: RBs 8 to 37 are 15 units from the fourth one on.
    // 15 − 1 > ⌊24/2⌋, so RIV = 24·(24−15+1) + (24−1−4).
    expect(one.bits.slice(0, 10)).toBe(bits("1", (24 * 10 + 19).toString(2).padStart(9, "0")));
    const odd = dcis([{ ...own1, rbs: [7, 30] }, ul, dl]);
    expect(odd[0].problems.map((p) => p.message).join()).toContain("not whole groups");
  });

  it("makes 0_2 and 1_2 one size next, and 0_1 and 1_1 last", () => {
    const compact = sizes([ulCompact, dlCompact]);
    expect(compact[0]).not.toBe(compact[1]);
    // Common, 0_2, 1_2 and the two of the others are five sizes; aligning the compact ones leaves four.
    const all = sizes([ulCompact, dlCompact, ul, dl]);
    expect(all).toEqual([Math.max(...compact), Math.max(...compact), 49, 49]);
    // One of them fewer, and aligning 0_2 with 1_2 is enough.
    expect(sizes([ulCompact, dlCompact, dl])).toEqual([Math.max(...compact), Math.max(...compact), 49]);
  });

  it("cuts the first bits of a common 0_0 that would be longer than 1_0", () => {
    // 20 + 16 bits over 273 RBs, against 28 + 7 over 11.
    const bwps = parts(11, 273, 273);
    const wide = makeConfig({ nRB: 273, bandwidthMHz: 100, mu: 1, duplexMode: "FDD" });
    const common = { control: { searchSpaceType: "common-Type3" } };
    const [fits] = dcis([{ format: "0_0", at: [0, 2], rbs: [3, 100], ...common }], bwps, wide);
    expect(fits.sizeBits).toBe(35);
    expect(fits.bits.slice(1, 16)).toBe((273 * 99 + 3).toString(2).padStart(15, "0"));
    const [lost] = dcis([{ format: "0_0", at: [0, 2], rbs: [3, 130], ...common }], bwps, wide);
    expect(lost.problems.map((p) => p.message).join()).toContain("does not fit the 15 bits");
  });

  it("finds formats that nothing would tell apart", () => {
    // 1+1+11+4+5+1+2+4+2+3+1+1 bits, and one for hopping, two for SRIs and one for CSI: as many as 0_1 has without them.
    const wide: ParamMap = {
      rv: 1, harqProcess: 15, nSCID: 1, numLayers: 2, freqHopping: true, secondHopPrb: 26, uciOnPusch: true, csiPart1BitLen: 20,
    };
    const confused = (params: ParamMap) => {
      const slots = [makeSlot(0, "F", []), makeSlot(1, "F", []), makeSlot(2, "F", []), makeSlot(3, "F", [])];
      const [a, b] = [["0_1", {}], ["0_2", params]].map(([format, more], i) => {
        const pdcch = alloc("PDCCH", { id: `c${i}`, bwpId: "DL-1", params: { dciFormat: format as string } });
        const data = alloc("PUSCH", {
          id: `d${i}`, scheduledBy: pdcch.id, bwpId: "UL-1", numRb: 20, params: { rnti: 7, dmrsAddPos: 1, dmrsCdmGroups: 2, ...(more as ParamMap) },
        });
        slots[i].allocations.push(pdcch);
        slots[i + 2].allocations.push(data);
        return { pdcch, data, k: 2 };
      });
      return [a, b].map((g) => confusedFormats(config, parts(), { slots }, g));
    };
    expect(confused(wide)).toEqual([["0_2"], ["0_1"]]);
    expect(confused({ ...wide, harqProcess: 7 })).toEqual([[], []]);
  });
});

describe("times that no default table has (TS 38.214 §5.1.2.1.1, §6.1.2.1.1)", () => {
  it("needs a list from RRC, as long as the device's grants make it", () => {
    const at = (slot: number, k: number, symbols: [number, number]): Spec => ({ format: "1_1", at: [slot, k], symbols, rbs: [0, 51], params: { dmrsTypeAPosition: 2 } });
    const time = (d: Dci) => d.fields.find((f) => f.field.startsWith("Time-domain"))!;
    const three = dcis([at(0, 0, [2, 12]), at(1, 1, [0, 14]), at(3, 0, [2, 9]), at(4, 0, [2, 12])]).map(time);
    expect(three.map((f) => [f.raw, f.bits])).toEqual([[0, 2], [1, 2], [2, 2], [0, 2]]);
    // Without the PDSCH of the next slot, all of them are in default table A, which has 16 rows.
    const table = dcis([at(0, 0, [2, 12]), at(3, 0, [2, 9])]).map(time);
    expect(table.map((f) => [f.raw, f.bits])).toEqual([[0, 4], [2, 4]]);
  });
});

describe("formats for groups of devices (§7.3.1.3)", () => {
  const send = (dciFormat: string, dciBits: string, more: ParamMap = {}) =>
    dciFromBits(config, alloc("PDCCH", { bwpId: "DL-1", params: { dciFormat, searchSpaceType: "common-Type3", dciRnti: 0x1234, dciBits, ...more } }), parts());

  it("pads 2_2 and 2_3 to the size of 1_0 in a common search space", () => {
    expect(send("2_2", "01 10 11").bits).toBe("011011".padEnd(37, "0"));
    expect(send("2_3", "0110").sizeBits).toBe(37);
  });

  it("pads the others to the size that RRC gave", () => {
    const dci = send("2_0", "000000101 000011100", { dciSize: 32 });
    expect(dci.bits).toBe("000000101000011100".padEnd(32, "0"));
    expect([dci.rnti, dci.problems]).toEqual([0x1234, []]);
  });

  it("keeps blocks longer than a number holds", () => {
    const long = "10".repeat(64);
    expect(send("2_5", long, { dciSize: 128 }).bits).toBe(long);
  });

  it("says what a format does not have room for", () => {
    const fields = (d: Dci) => d.problems.map((p) => p.field);
    expect(fields(send("2_0", "1".repeat(129)))).toEqual(["dciBits"]);
    expect(fields(send("2_1", "1".repeat(13)))).toEqual(["dciBits"]);
    expect(fields(send("2_2", "0110"))).toEqual(["dciBits"]);
    expect(fields(send("2_0", "101", { dciSize: 2 }))).toEqual(["dciSize"]);
    expect(fields(send("2_6", ""))).toEqual(["dciBits"]);
    expect(fields(send("2_4", "10x"))).toContain("dciBits");
  });
});

describe("above 52.6 GHz (§7.3.1.2.1)", () => {
  it("has two more reserved bits in a common 1_0, and only there", () => {
    const high = makeConfig({ mu: 3, nRB: 66, bandwidthMHz: 100, carrierFreqMHz: 60000, duplexMode: "TDD" });
    const bwps = [fullCarrierBwp("DL-1", "DL", 66, 3, "normal"), fullCarrierBwp("UL-1", "UL", 66, 3, "normal")];
    const [own, common] = dcis([
      { format: "1_0", at: [0, 0], rbs: [0, 20] },
      { format: "1_0", at: [1, 0], rbs: [0, 20], control: { searchSpaceType: "common-Type3" } },
    ], bwps, high);
    expect(common.sizeBits - own.sizeBits).toBe(2);
  });
});
