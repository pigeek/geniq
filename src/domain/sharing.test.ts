// Several devices on the same resource blocks: what TS 38.214 §5.1.6.2 lets them have.

import { describe, expect, it } from "vitest";
import { defaultParams, type ParamMap } from "./channelParams";
import { fapiProjection } from "./fapi";
import { makeAlloc, makeBwps, makeConfig, makeSlot } from "./fixtures";
import { defaultPrachConfig } from "./prach";
import { defaultSiConfig } from "./si";
import type { ChannelAllocation, Waveform } from "./types";
import { validateWaveform } from "./validate";

const config = makeConfig({ mu: 0, nRB: 52, duplexMode: "FDD" });

/** Two devices, the second on transmit port 1 unless told otherwise. */
function pair(type: "PDSCH" | "PUSCH", x: ParamMap, y: ParamMap, more: { y?: Partial<ChannelAllocation>; control?: ParamMap } = {}): Waveform {
  const downlink = type === "PDSCH";
  const channels = [x, y].map((params, i) =>
    makeAlloc(type, {
      id: `${type}-${i}`, startSymbol: downlink ? 2 : 0, numSymbols: downlink ? 12 : 14, numRb: 40, bwpId: downlink ? "bwp-dl" : "bwp-ul",
      ...(downlink ? { scheduledBy: `PDCCH-${i}` } : {}),
      params: { ...defaultParams(type), rnti: 10 + i, firstTxPort: i, ...params },
      ...(i ? more.y : {}),
    }));
  const controls = [0, 1].map((i) =>
    makeAlloc("PDCCH", {
      id: `PDCCH-${i}`, numSymbols: 2, numRb: 24, bwpId: "bwp-dl",
      params: { ...defaultParams("PDCCH"), aggregationLevel: 2, cceStart: 2 * i, ...(i ? more.control : {}) },
    }));
  return {
    config, bwps: makeBwps(config), slots: [makeSlot(0, downlink ? "D" : "U", downlink ? [...controls, ...channels] : channels)],
    ssb: { enabled: false, periodicityMs: 20, ssbCase: "A", startRb: 15, betaPssDb: 0, kSsb: 0 },
    si: defaultSiConfig(config), prach: defaultPrachConfig(), coresets: [],
  };
}
const findings = (wf: Waveform, severity = "error") =>
  validateWaveform(wf).findings.filter((f) => f.severity === severity).map((f) => `${f.field}: ${f.message}`);

describe("two PDSCHs on the same blocks", () => {
  it.each([
    ["one CDM group", { dmrsPorts: "1" }, { dmrsPorts: "2" }],
    ["two CDM groups", { dmrsPorts: "2" }, { dmrsPorts: "4" }],
    ["one port with two sequences", { dmrsCdmGroups: 1, nSCID: 0 }, { dmrsCdmGroups: 1, nSCID: 1 }],
    ["type 2", { dmrsType: 2, dmrsCdmGroups: 3, dmrsPorts: "10" }, { dmrsType: 2, dmrsCdmGroups: 3, dmrsPorts: "1" }],
  ])("are fine with %s", (_, x, y) => {
    const wf = pair("PDSCH", x, y);
    expect(findings(wf)).toEqual([]);
    expect(findings(wf, "warning").filter((m) => m.startsWith("dmrs"))).toEqual([]);
  });

  it("need transmit ports of their own", () => {
    const [found, ...rest] = findings(pair("PDSCH", { numLayers: 2, dmrsPorts: "3" }, { dmrsPorts: "4" }));
    expect(found).toMatch(/^firstTxPort: .*transmit port 1\. To serve two devices/);
    expect(rest).toEqual([]);
  });

  it("are for different devices", () => {
    expect(findings(pair("PDSCH", { dmrsPorts: "1" }, { dmrsPorts: "2", rnti: 10 })).join()).toMatch(/RNTI: .*§5\.1\)/);
  });

  it("leave out rows after which a device takes itself to be alone", () => {
    // One CDM group and both of its ports: row 2 of Table 7.3.1.2.2-1. With two groups it is row 7.
    const two = (dmrsCdmGroups: number) =>
      pair("PDSCH", { numLayers: 2, dmrsPorts: "3", dmrsCdmGroups }, { dmrsPorts: "4", firstTxPort: 2 });
    expect(findings(two(1)).join()).toMatch(/dmrsPorts: .*antenna port row 2/);
    expect(findings(two(2))).toEqual([]);
    const fallback = pair("PDSCH", { dmrsPorts: "2" }, { dmrsPorts: "1" }, { control: { dciFormat: "1_0" } });
    expect(findings(fallback).join()).toMatch(/dmrsPorts: The device with RNTI 11 .*format 1_0/);
  });

  it("keep data off each other's DMRS", () => {
    // Port 2 is in CDM group 1, where the first device still has data.
    expect(findings(pair("PDSCH", { dmrsCdmGroups: 1 }, { dmrsPorts: "4" }))).toEqual([
      "dmrsCdmGroups: The data for RNTI 10 is sent on the DMRS of the other device. It needs 2 CDM groups without data (TS 38.214 §5.1.6.2).",
    ]);
  });

  it("have their DMRS on the same symbols", () => {
    expect(findings(pair("PDSCH", { dmrsPorts: "1" }, { dmrsPorts: "2", dmrsAddPos: 0 })).join()).toMatch(/dmrsType: .*the same DMRS symbols/);
    expect(findings(pair("PDSCH", { dmrsPorts: "1" }, { dmrsPorts: "2", dmrsType: 2 })).join()).toMatch(/dmrsType: .*the same DMRS type/);
  });

  it("warns when only the direction tells them apart", () => {
    expect(findings(pair("PDSCH", {}, {}), "warning").join()).toMatch(/dmrsPorts: .*same DMRS on port 0/);
  });

  it("count the n_SCID that CDM group 1 really uses with low-PAPR DMRS", () => {
    const warned = (x: ParamMap, y: ParamMap) => findings(pair("PDSCH", { dmrsPorts: "4", ...x }, { dmrsPorts: "4", ...y }), "warning").filter((f) => f.includes("same DMRS on port"));
    expect(warned({ lowPaprDmrs: true }, { nSCID: 1 })).toHaveLength(1);
    expect(warned({ lowPaprDmrs: true }, {})).toHaveLength(0);
    expect(warned({ lowPaprDmrs: true }, { lowPaprDmrs: true })).toHaveLength(1);
  });

  it("share whole PRB bundles within a CDM group", () => {
    // Bundles of four count from common RB 0, which is where this carrier starts.
    const from = (startRb: number, y: ParamMap = { dmrsPorts: "2" }) =>
      findings(pair("PDSCH", { dmrsPorts: "1", prbBundlingSize: 4 }, { prbBundlingSize: 4, ...y }, { y: { startRb, numRb: 40 - startRb } }));
    expect(from(8)).toEqual([]);
    expect(from(10).join()).toMatch(/prbBundlingSize: .*of 4 blocks/);
    expect(from(10, { dmrsPorts: "4" })).toEqual([]);
  });

  it("have no PT-RS next to the ports of a second DMRS symbol", () => {
    const long = { dmrsMaxLength: 2, dmrsFrontLoad: 2 };
    const ptrs = { ptrsEnabled: true };
    expect(findings(pair("PDSCH", { ...long, ...ptrs, dmrsPorts: "1" }, { ...long, dmrsPorts: "10" })).join()).toMatch(/ptrsEnabled: .*1004/);
    expect(findings(pair("PDSCH", { ...long, ...ptrs, dmrsPorts: "1" }, { ...long, dmrsPorts: "2" }))).toEqual([]);
  });
});

describe("two PUSCHs on the same blocks", () => {
  it("are fine with ports of their own", () => {
    const wf = pair("PUSCH", { dmrsPorts: "1" }, { dmrsPorts: "4" });
    expect(findings(wf)).toEqual([]);
    const ports = fapiProjection(wf).slots[0].ulTti.pdus.map((p) => "firstTxPort" in p && p.firstTxPort);
    expect(ports).toEqual([0, 1]);
  });

  it("count the antenna ports a codebook uses", () => {
    const found = findings(pair("PUSCH", { txScheme: "codebook", numAntennaPorts: 2, dmrsPorts: "1" }, { dmrsPorts: "4" }));
    expect(found.join()).toMatch(/firstTxPort: PUSCH overlaps PUSCH .*transmit port 1\./);
  });

  it("may have different DMRS symbols, as the receiver is the base station's own matter", () => {
    const wf = pair("PUSCH", { dmrsPorts: "1" }, { dmrsPorts: "4", dmrsAddPos: 0 });
    expect(findings(wf)).toEqual([]);
    expect(findings(wf, "warning").join()).toMatch(/dmrsType: .*meets data of the other/);
  });
});
