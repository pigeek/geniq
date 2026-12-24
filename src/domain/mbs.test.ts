// Multicast and broadcast services. Expected values are worked out from TS 38.211 §4.4.6 and
// §7.3.1.6, TS 38.212 §5.4.2.1 and §7.3.1.5, and TS 38.214 §5.1.2.2.3, not taken from the code.

import { describe, expect, it } from "vitest";
import { alloc, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import { fullCarrierBwp, type Bwp } from "./carrier";
import type { ParamMap } from "./channelParams";
import { commonDciSize, dciForGrant, dciFromBits } from "./dci";
import { fapiProjection, type FapiPdschPdu } from "./fapi";
import { BROADCAST_G_RNTI, cfrOf } from "./mbs";
import { allocatedPrbs, type GrantContext } from "./scheduling";
import { dciScrambling } from "./scrambling";
import type { ChannelAllocation, Waveform } from "./types";
import { validateWaveform } from "./validate";

/** An initial bandwidth part of 24 blocks and an active one of all of them, from common RB 5. */
const cell = (nRB = 51) => makeConfig({ nRB, mu: 1, bandwidthMHz: nRB > 51 ? 100 : 20, duplexMode: "FDD", offsetToCarrier: 5, pci: 321 });
const parts = (nRB = 51): Bwp[] => [
  { ...fullCarrierBwp("DL-0", "DL", 24, 1, "normal"), isInitial: true },
  { ...fullCarrierBwp("DL-1", "DL", nRB, 1, "normal"), isInitial: false },
  { ...fullCarrierBwp("UL-0", "UL", nRB, 1, "normal"), isInitial: true },
];

interface Spec {
  format: string;
  rbs: [number, number];
  params?: ParamMap;
  control?: ParamMap;
  coreset?: [number, number];
}

const MULTICAST = { rnti: 0x2002, rntiType: "G-RNTI", cfrStartRb: 4, cfrNumRb: 45 };
const BROADCAST = { rnti: 0x2001, rntiType: BROADCAST_G_RNTI, cfrStartRb: 0, cfrNumRb: 50 };
const MCCH = { ...BROADCAST, rnti: 0xfffd };
const FALLBACK = { dmrsAddPos: 2, dmrsCdmGroups: 2 };

function pair({ format, rbs, params, control, coreset = [7, 36] }: Spec, i = 0): [ChannelAllocation, ChannelAllocation] {
  const pdcch = alloc("PDCCH", {
    id: `c${i}`, numSymbols: 2, startRb: coreset[0], numRb: coreset[1], bwpId: "DL-1",
    params: { coresetRb: coreset[1], coresetDuration: 2, dciFormat: format, searchSpaceType: format === "4_0" ? "common-Type0B" : "common-Type3", ...control },
  });
  const pdsch = alloc("PDSCH", {
    id: `d${i}`, bwpId: "DL-1", scheduledBy: pdcch.id, startSymbol: 2, numSymbols: 12, startRb: rbs[0], numRb: rbs[1],
    params: { mcs: 5, ...(format === "4_2" ? {} : FALLBACK), ...params },
  });
  return [pdcch, pdsch];
}

/** One grant per slot. */
function wave(specs: Spec[], nRB = 51): Waveform {
  return makeWaveform(specs.map((s, i) => makeSlot(i, "D", pair(s, i))), { config: cell(nRB), bwps: parts(nRB) });
}

function dcis(specs: Spec[], nRB = 51, context: GrantContext = {}) {
  const { config, bwps, slots } = wave(specs, nRB);
  return slots.map(({ allocations: [pdcch, pdsch] }) => dciForGrant(config, pdcch, pdsch, bwps, { slots, ...context }, 0));
}

const errors = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error").map((f) => `${f.field}: ${f.message}`);
const problems = (...specs: Spec[]) => errors(wave(specs)).join("\n");

describe("DCI formats 4_0 and 4_1 (TS 38.212 §7.3.1.5.1, §7.3.1.5.2)", () => {
  it("are as long as format 1_0 in a common search space", () => {
    const common = commonDciSize(cell(), parts(), {});
    expect(common).toBe(9 + 28); // 24 · 25 / 2 = 300 assignments
    const sent = dcis([
      { format: "4_0", rbs: [2, 40], params: MCCH },
      { format: "4_0", rbs: [2, 40], params: BROADCAST },
      { format: "4_1", rbs: [7, 20], params: MULTICAST },
    ]);
    expect(sent.map((d) => d.sizeBits)).toEqual([common, common, common]);
  });

  it("say when the MCCH changes, only with its own RNTI", () => {
    const [mcch, mtch] = dcis([
      { format: "4_0", rbs: [2, 40], params: { ...MCCH, mcs: 4, rv: 3, mcchChange: 2, vrbToPrbMapping: "interleaved" } },
      { format: "4_0", rbs: [2, 40], params: { ...BROADCAST, mcs: 4, rv: 3, mcchChange: 2 } },
    ]);
    // Groups 1 to 20 of 24: 24 · (24 − 20 + 1) + (24 − 1 − 1) = 142.
    expect(mcch.bits).toBe(["010001110", "0000", "1", "00100", "11", "10", "0".repeat(14)].join(""));
    expect(mtch.bits).toBe(["010001110", "0000", "0", "00100", "11", "00", "0".repeat(14)].join(""));
    expect(mcch.problems).toEqual([]);
  });

  it("has in 4_1 what a device needs to answer", () => {
    const [dci] = dcis([{ format: "4_1", rbs: [7, 20], params: { ...MULTICAST, mcs: 9, rv: 2, harqProcess: 6, ndi: true } }]);
    // Three blocks into the resource: 24 · (24 − 20 + 1) + (24 − 1 − 3) = 140.
    expect(dci.bits).toBe(["010001100", "0000", "0", "01001", "1", "10", "0110", "00", "000", "000", "000"].join(""));
  });

  it("count in steps that reach across the resource (TS 38.214 §5.1.2.2.3)", () => {
    for (const [size, step] of [[47, 1], [48, 2], [95, 2], [96, 4], [144, 6], [200, 8], [240, 10], [273, 10]]) {
      const place = { cfrStartRb: 0, cfrNumRb: size };
      const spec = (rbs: [number, number]): Spec => ({ format: "4_1", rbs, params: { ...MULTICAST, ...place } });
      const [dci] = dcis([spec([step, 10 * step])], 273);
      expect(dci.problems, `${size}`).toEqual([]);
      expect(parseInt(dci.bits.slice(0, 9), 2), `${size}`).toBe(24 * 9 + 1);
      if (step > 1) expect(dcis([spec([1, 10 * step])], 273)[0].problems[0].message).toContain(`groups of ${step}`);
    }
    // One block for each: the first 24 are all that it reaches.
    const [far] = dcis([{ format: "4_1", rbs: [10, 20], params: MULTICAST }]);
    expect(far.problems[0].message).toContain("can only assign RBs 0 to 23");
  });
});

describe("DCI format 4_2 (TS 38.212 §7.3.1.5.3)", () => {
  it("has the resource's groups or blocks, and every other field a device was told of", () => {
    const two = { dmrsMaxLength: 2, dmrsFrontLoad: 2, zpCsiRsSets: 2 };
    const [groups, blocks] = dcis([
      { format: "4_2", rbs: [4, 45], params: { ...MULTICAST, ...two, resourceAllocation: 0, rbgBitmap: "B5200000", mcs: 11 } },
      {
        format: "4_2", rbs: [6, 31],
        params: { ...MULTICAST, ...two, zpCsiRsTrigger: 1, mcs: 14, numLayers: 5, maxMimoLayers: 8, mcsCw1: 3, rvCw1: 2, ndiCw1: false, harqProcess: 9, nSCID: 1, tciState: 3, vrbToPrbMapping: "interleaved" },
      },
    ]);
    // From common RB 9 on, 45 blocks touch twelve groups of four; 45 · 46 / 2 = 1035 runs of blocks need 11 bits.
    expect(groups.bits.slice(0, 13)).toBe("0" + "101101010010");
    const row = (blocks.fields.find((f) => f.field.startsWith("Antenna"))!.raw ?? 0).toString(2).padStart(5, "0");
    const riv = 45 * (45 - 31 + 1) + (45 - 1 - 2);
    expect(blocks.bits).toBe([
      "1" + riv.toString(2).padStart(12, "0"), "0000", "1", "01", // assignment, time, interleaved, ZP CSI-RS
      "01110", "1", "00", "00011", "0", "10", // two transport blocks
      "1001", "00", "000", "000", row, "011", "1", // HARQ process, DAI, PUCCH, timing, ports, TCI, n_SCID
    ].join(""));
    expect(groups.sizeBits).toBe(blocks.sizeBits);
    expect(blocks.problems).toEqual([]);
  });

  it("is filled up to sizeDCI-4-2, which has to be enough", () => {
    const sized = (dciSize: number) => dcis([{ format: "4_2", rbs: [6, 31], params: MULTICAST, control: { dciSize } }])[0];
    const natural = sized(0);
    expect(sized(60).bits).toBe(natural.bits.padEnd(60, "0"));
    expect(sized(natural.sizeBits - 1).problems.map((p) => p.field)).toEqual(["sizeDCI-4-2"]);
  });

  it("goes to HARQ process 15 at most", () => {
    const process = (harqProcess: number) => dcis([{ format: "4_2", rbs: [6, 31], params: { ...MULTICAST, harqProcess } }])[0].problems.length;
    expect([process(15), process(16)]).toEqual([0, 1]);
  });
});

describe("the common frequency resource (TS 38.211 §4.4.6)", () => {
  const pdschOf = (spec: Spec) => pair(spec)[1];

  it("is the bandwidth part for multicast and CORESET#0 for broadcast, unless configured", () => {
    const blank = { cfrStartRb: "", cfrNumRb: "" };
    const place = { coreset0Start: 11, coreset0Size: 24 };
    const where = (params: ParamMap) => {
      const { startRb, numRb } = cfrOf(parts(), pdschOf({ format: "4_1", rbs: [12, 10], params }), place)!;
      return [startRb, numRb];
    };
    expect(where({ ...MULTICAST, ...blank })).toEqual([0, 51]);
    expect(where({ ...BROADCAST, ...blank })).toEqual([11, 24]);
    expect(where(MULTICAST)).toEqual([4, 45]);
    // Not a service: the settings mean nothing.
    expect(where({ ...MULTICAST, rntiType: "C-RNTI" })).toEqual([0, 51]);
  });

  it("is what VRB bundles count from (TS 38.211 §7.3.1.6)", () => {
    // It starts at common RB 9, so its first bundle is one block. Bundle 1 of 23 goes to 11, and 2 to 1.
    const [pdcch, pdsch] = pair({ format: "4_2", rbs: [5, 4], params: { ...MULTICAST, vrbToPrbMapping: "interleaved" } });
    expect(allocatedPrbs(pdsch, pdcch, parts(), { offsetToCarrier: 5 }).sort((a, b) => a - b)).toEqual([5, 6, 25, 26]);
  });

  it("is the bandwidth part of the PDU, and sizes the soft buffer (TS 38.212 §5.4.2.1)", () => {
    const pdu = (spec: Spec) => fapiProjection(wave([spec])).slots[0].dlTti.pdus.find((p): p is FapiPdschPdu => p.pduType === "PDSCH")!;
    const multicast = pdu({ format: "4_1", rbs: [7, 20], params: { ...MULTICAST, maxMimoLayers: 1 } });
    expect(multicast).toMatchObject({ BWPStart: 4, BWPSize: 45, rbStart: 3, rbSize: 20 });
    // 45 and 50 blocks are both taken as 66: 156 · 66 · 948/1024 · 6, quantised.
    expect(multicast.tbsLbrm).toBe(57376);
    // Broadcast has one layer, whatever else is set.
    expect(pdu({ format: "4_0", rbs: [2, 40], params: { ...BROADCAST, maxMimoLayers: 4 } }).tbsLbrm).toBe(57376);
    expect(pdu({ format: "4_1", rbs: [7, 20], params: { ...MULTICAST, maxMimoLayers: 2 } }).tbsLbrm).toBeGreaterThan(2 * 57376 - 5000);
  });

  it("has the PDSCH and its PDCCH in it, and is in the bandwidth part", () => {
    expect(problems({ format: "4_1", rbs: [7, 20], params: MULTICAST })).toBe("");
    expect(problems({ format: "4_2", rbs: [3, 20], params: MULTICAST })).toContain("PDSCH is not within its common frequency resource, RB 4 to 48");
    expect(problems({ format: "4_1", rbs: [7, 20], params: MULTICAST, coreset: [1, 36] })).toContain("CORESET of this PDSCH's PDCCH is not within");
    expect(problems({ format: "4_1", rbs: [7, 20], params: { ...MULTICAST, cfrNumRb: 48 } })).toContain("not within the bandwidth part");
  });

  it("is one for each service, and has the initial bandwidth part in it for broadcast (TS 38.331)", () => {
    const broadcast = (cfrStartRb: number, cfrNumRb: number): Spec => ({ format: "4_0", rbs: [8, 12], params: { ...BROADCAST, cfrStartRb, cfrNumRb } });
    expect(problems(broadcast(0, 50))).toBe("");
    expect(problems(broadcast(4, 45))).toContain("CFR-ConfigMCCH-MTCH");
    expect(problems(broadcast(0, 50), broadcast(0, 49))).toContain("Another broadcast PDSCH");
    expect(problems(broadcast(0, 50), { format: "4_1", rbs: [7, 20], params: MULTICAST })).toBe("");
  });
});

describe("what goes for the devices of a service", () => {
  it("is scrambled with an identity of the resource, in a common search space too (TS 38.211 §7.3.2.3)", () => {
    const own = { pdcchDmrsScramblingId: 4660, searchSpaceType: "common-Type3" };
    expect(dciScrambling(321, { ...own, dciFormat: "4_1" }, 0x2002)).toEqual({ id: 4660, rnti: 0 });
    expect(dciScrambling(321, { ...own, dciFormat: "1_0" }, 0x2002)).toEqual({ id: 321, rnti: 0 });
    expect(dciScrambling(321, { dciFormat: "4_1", searchSpaceType: "common-Type3" }, 0x2002)).toEqual({ id: 321, rnti: 0 });
  });

  it("goes around CSI-RS in multicast only (TS 38.211 §7.3.1.5)", () => {
    const beside = (spec: Spec) => {
      const wf = wave([spec]);
      wf.slots[0].allocations.push(alloc("CSI-RS", { id: "s", bwpId: "DL-1", startSymbol: 6, numSymbols: 1, startRb: 0, numRb: 51, params: { rowNumber: 2, density: 1, freqDomainAllocation: "200" } }));
      return errors(wf).join("\n");
    };
    expect(beside({ format: "4_1", rbs: [7, 20], params: MULTICAST })).toBe("");
    expect(beside({ format: "4_0", rbs: [2, 40], params: BROADCAST })).toContain("unknown to a UE without a dedicated configuration");
  });

  it("goes around CORESETs, like the PDSCH of a device (TS 38.214 §5.1.4)", () => {
    for (const spec of [{ format: "4_1", rbs: [7, 20], params: MULTICAST }, { format: "4_0", rbs: [2, 40], params: BROADCAST }] satisfies Spec[]) {
      const wf = wave([spec]);
      wf.slots[0].allocations.push(alloc("PDCCH", { id: "other", bwpId: "DL-1", startSymbol: 5, numSymbols: 1, startRb: 1, numRb: 24, params: { coresetRb: 24, coresetDuration: 1 } }));
      expect(errors(wf).join("\n"), spec.format).not.toContain("does not rate match around");
    }
  });

  it("has a format, search space and MCS table of its own", () => {
    const at = (format: string, params: ParamMap, control?: ParamMap) => problems({ format, rbs: [8, 12], params, control });
    expect(at("1_0", MULTICAST, { searchSpaceType: "common-Type3" })).toContain("G-RNTI is only used with DCI format 4_1 or 4_2");
    expect(at("4_0", MULTICAST)).toContain("G-RNTI is only used with DCI format 4_1 or 4_2");
    expect(at("4_1", BROADCAST)).toContain("only used with DCI format 4_0");
    expect(at("4_1", { rnti: 5 })).toContain("not for a C-RNTI");
    expect(at("4_0", MCCH)).toBe("");
    expect(at("4_0", MCCH, { searchSpaceType: "common-Type1" })).toContain("Type0 or Type0B or Type3 common search space");
    expect(at("4_2", MULTICAST, { searchSpaceType: "ue-Specific" })).toContain("Type3 common search space");
    expect(at("4_0", { ...BROADCAST, ptrsEnabled: true })).toContain("no PT-RS");
    expect(at("4_2", { ...MULTICAST, mcsTable: "1024QAM" })).toContain("1024QAM");
    expect(at("4_1", { ...MULTICAST, dmrsAddPos: 1 })).toContain("DCI format 4_1 cannot signal this");
  });
});

describe("DCI formats 3_0 and 3_1 (TS 38.212 §7.3.1.4)", () => {
  const sidelink = (dciFormat: string, params: ParamMap = {}) =>
    alloc("PDCCH", { id: "c", numSymbols: 2, numRb: 36, startRb: 7, bwpId: "DL-1", params: { dciFormat, dciRnti: 0x100a, dciBits: "01 0011 1 00001011", searchSpaceType: "ue-Specific", ...params } });

  it("are written out, for one device", () => {
    const dci = dciFromBits(cell(), sidelink("3_0", { dciSize: 20 }), parts(), {});
    expect(dci.bits).toBe("010011100001011".padEnd(20, "0"));
    expect(dci.fields.some((f) => f.value.includes("SL-RNTI"))).toBe(true);
    expect(dciFromBits(cell(), sidelink("3_1", { dciBits: "1".repeat(141) }), parts(), {}).problems.map((p) => p.field)).toEqual(["dciBits"]);
  });

  it("are looked for in a UE-specific search space (TS 38.213 §10.1)", () => {
    const found = (params: ParamMap) => errors(makeWaveform([makeSlot(0, "D", [sidelink("3_0", params)])], { config: cell(), bwps: parts() })).join();
    expect(found({})).toBe("");
    expect(found({ searchSpaceType: "common-Type3" })).toContain("UE-specific search space");
  });
});
