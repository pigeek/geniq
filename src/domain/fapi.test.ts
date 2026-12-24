import { describe, expect, it } from "vitest";
import { codedWaveform } from "./fixtures";
import { buildPreset, PRESETS } from "./presets";
import { countPdus, fapiCellConfig, fapiProjection } from "./fapi";
import { slotsPerFrame } from "./nr";
import type { Waveform } from "./types";

function counterUid() {
  let n = 0;
  return (prefix: string) => `${prefix}-${n++}`;
}

function withOverlays(): Waveform {
  const wf = codedWaveform("full-band-64qam");
  // This one comes with SSB off — a full-bandwidth PDSCH from symbol 2 leaves no
  // room for it. These tests are about the projection expanding overlays, not
  // about whether the schedule is one a gNB would use, so it is turned on here.
  wf.ssb.enabled = true;
  wf.si.sib1.enabled = true;
  // B4 in the last slot of every frame.
  wf.prach = { ...wf.prach, enabled: true, configurationIndex: 159, msg1Fdm: 2, msg1FrequencyStart: 4, preambleIndex: 9 };
  return wf;
}

const dlOf = (p: ReturnType<typeof fapiProjection>, type: string) =>
  p.slots.flatMap((s) => s.dlTti.pdus).filter((x) => x.pduType === type);
const ulOf = (p: ReturnType<typeof fapiProjection>, type: string) =>
  p.slots.flatMap((s) => s.ulTti.pdus).filter((x) => x.pduType === type);

describe("cell configuration", () => {
  it("carries the carrier, grid origin and power reference", () => {
    const wf = withOverlays();
    const cc = fapiCellConfig(wf);
    expect(cc.physCellId).toBe(wf.config.pci);
    expect(cc.SubcarrierSpacing).toBe(30);
    expect(cc.mu).toBe(1);
    expect(cc.carrierBandwidthRb).toBe(273);
    expect(cc.absoluteFrequencyPointAMHz).toBe(wf.config.pointAMHz);
    expect(cc.ssPbchBlockPowerDbm).toBe(wf.config.ssbPowerDbm);
    expect(cc.carrierCentreFrequencyMHz).toBeCloseTo(wf.config.carrierFreqMHz, 6);
  });

  it("includes the TDD pattern only for TDD", () => {
    expect(fapiCellConfig(withOverlays()).tddPattern).toBeDefined();
    const fdd = codedWaveform("fdd-qpsk");
    expect(fapiCellConfig(fdd).tddPattern).toBeUndefined();
  });

  it("emits every bandwidth part with its locationAndBandwidth", () => {
    const cc = fapiCellConfig(withOverlays());
    expect(cc.bwps).toHaveLength(2);
    for (const b of cc.bwps) {
      expect(b.locationAndBandwidth).toBeGreaterThanOrEqual(0);
      expect(b.BWPSize).toBeGreaterThan(0);
    }
  });
});

describe("slot indexing", () => {
  it("splits the absolute slot into SFN and slot-in-frame", () => {
    const wf = withOverlays();
    const perFrame = slotsPerFrame(wf.config.mu);
    for (const s of fapiProjection(wf).slots) {
      expect(s.SFN).toBe(Math.floor(s.absoluteSlot / perFrame));
      expect(s.Slot).toBe(s.absoluteSlot % perFrame);
      expect(s.Slot).toBeLessThan(perFrame);
    }
  });

  it("emits one entry per authored slot, in order", () => {
    const wf = withOverlays();
    const p = fapiProjection(wf);
    expect(p.slots).toHaveLength(wf.slots.length);
    expect(p.slots.map((s) => s.absoluteSlot)).toEqual(wf.slots.map((s) => s.index));
  });
});

describe("derived overlays are expanded, not just referenced", () => {
  it("expands SSB occasions into concrete per-slot PDUs", () => {
    const ssb = dlOf(fapiProjection(withOverlays()), "SSB");
    expect(ssb.length).toBeGreaterThan(0);
    for (const s of ssb) {
      const pdu = s as Extract<typeof s, { pduType: "SSB" }>;
      expect(pdu.SsbBlockIndex).toBeGreaterThanOrEqual(0);
      expect(pdu.rbSize).toBeGreaterThan(0);
      expect(pdu.NrOfSymbols).toBeGreaterThan(0);
    }
  });

  it("expands SIB1 into a PDCCH+PDSCH pair carrying SI-RNTI", () => {
    const p = fapiProjection(withOverlays());
    const si = dlOf(p, "PDSCH").filter((x) => (x as { derivedFrom?: string }).derivedFrom);
    expect(si.length).toBeGreaterThan(0);
    for (const s of si) {
      expect((s as { RNTI: number }).RNTI).toBe(0xffff);
    }
  });

  it("expands PRACH into one PDU per preamble", () => {
    const slots = fapiProjection(withOverlays()).slots.filter((x) => x.ulTti.pdus.some((pdu) => pdu.pduType === "PRACH"));
    expect(slots.map((x) => x.Slot)).toEqual(slots.map(() => 19));
    expect(slots.length).toBeGreaterThan(0);
    const [one, other] = slots[0].ulTti.pdus;
    expect(one).toEqual({
      pduType: "PRACH", physCellId: 1, prachFormat: "B4", prachSubcarrierSpacing: 30, prachSequenceLength: 139,
      // The second slot of its subframe.
      prachStartSymbol: 14, timeOccasion: 0, numRa: 0, rbStart: 4, rbSize: 12, rootSequenceIndex: 0, numCs: 0,
      restrictedSetConfig: "unrestricted", preambleIndex: 9, powerControlOffsetSSDb: 0, epreDbm: withOverlays().config.ssbPowerDbm,
    });
    expect(other).toEqual({ ...one, numRa: 1, rbStart: 16 });
  });

  it("produces no overlay PDUs when the overlays are off", () => {
    const wf = withOverlays();
    wf.ssb = { ...wf.ssb, enabled: false };
    wf.si.sib1.enabled = false;
    wf.prach = { ...wf.prach, enabled: false };
    const p = fapiProjection(wf);
    expect(dlOf(p, "SSB")).toHaveLength(0);
    expect(ulOf(p, "PRACH")).toHaveLength(0);
    expect(dlOf(p, "PDSCH").filter((x) => (x as { derivedFrom?: string }).derivedFrom)).toHaveLength(0);
  });
});

describe("PDCCH and DCI", () => {
  it("attaches one DCI per scheduled PDSCH", () => {
    const p = fapiProjection(withOverlays());
    const pdcch = dlOf(p, "PDCCH");
    expect(pdcch.length).toBeGreaterThan(0);
    for (const c of pdcch) {
      const pdu = c as Extract<typeof c, { pduType: "PDCCH" }>;
      expect(pdu.dci.length).toBeGreaterThan(0);
      for (const d of pdu.dci) {
        // The payload string must match its declared length exactly.
        expect(d.Payload).toHaveLength(d.PayloadSizeBits);
        expect(/^[01]*$/.test(d.Payload)).toBe(true);
      }
    }
  });

  it("carries the scheduled PDSCH's RNTI on the DCI", () => {
    const p = fapiProjection(withOverlays());
    const pdcch = dlOf(p, "PDCCH") as Extract<ReturnType<typeof dlOf>[number], { pduType: "PDCCH" }>[];
    const si = pdcch.flatMap((c) => c.dci).filter((d) => d.RNTI === 0xffff);
    expect(si.length).toBeGreaterThan(0);
  });
});

describe("PDSCH PDU", () => {
  it("reports DMRS symbol positions as a slot-length bitmap", () => {
    const p = fapiProjection(withOverlays());
    for (const s of dlOf(p, "PDSCH")) {
      const pdu = s as Extract<typeof s, { pduType: "PDSCH" }>;
      expect(pdu.dlDmrsSymbPos).toHaveLength(14);
      expect(/^[01]+$/.test(pdu.dlDmrsSymbPos)).toBe(true);
      expect(pdu.dlDmrsSymbPos).toContain("1"); // every PDSCH has DMRS
    }
  });

  it("resolves absolute EPRE from the carrier reference", () => {
    const wf = codedWaveform("boosted-prb");
    const pdsch = dlOf(fapiProjection(wf), "PDSCH") as Extract<
      ReturnType<typeof dlOf>[number],
      { pduType: "PDSCH" }
    >[];
    const boosted = pdsch.find((x) => x.powerControlOffsetSSDb > 0)!;
    const background = pdsch.find((x) => x.powerControlOffsetSSDb < 0)!;
    expect(boosted.epreDbm).toBe(wf.config.ssbPowerDbm + boosted.powerControlOffsetSSDb);
    expect(background.epreDbm).toBeLessThan(boosted.epreDbm);
  });

  it("only emits a ptrs block when PT-RS is enabled", () => {
    const wf = withOverlays();
    const pdsch = wf.slots.flatMap((s) => s.allocations).find((a) => a.type === "PDSCH")!;
    expect(
      (dlOf(fapiProjection(wf), "PDSCH")[0] as { ptrs?: unknown }).ptrs,
    ).toBeUndefined();
    pdsch.params = { ...pdsch.params, ptrsEnabled: true };
    const on = dlOf(fapiProjection(wf), "PDSCH").find(
      (x) => (x as { ptrs?: unknown }).ptrs !== undefined,
    );
    expect(on).toBeDefined();
  });
});

describe("TX_Data", () => {
  it("emits one transport block per data PDU, keyed by pduIndex", () => {
    const p = fapiProjection(withOverlays());
    for (const s of p.slots) {
      const dataPdus = [
        ...s.dlTti.pdus.filter((x) => x.pduType === "PDSCH"),
        ...s.ulTti.pdus.filter((x) => x.pduType === "PUSCH"),
      ];
      expect(s.txData.nPDUs).toBe(dataPdus.length);
      const indices = s.txData.pdus.map((t) => t.pduIndex);
      expect(new Set(indices).size).toBe(indices.length); // unique within the slot
    }
  });

  it("uses null rather than an empty string when there is no explicit payload", () => {
    const p = fapiProjection(withOverlays());
    const blocks = p.slots.flatMap((s) => s.txData.pdus);
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      expect(b.payloadHex === null || /^[0-9a-fA-F]+$/.test(b.payloadHex)).toBe(true);
    }
  });

  it("carries an explicit payload, with zeros after it", () => {
    const wf = withOverlays();
    wf.si = { ...wf.si, sib1: { ...wf.si.sib1, settings: undefined } };
    const pdsch = wf.slots.flatMap((s) => s.allocations).find((a) => a.type === "PDSCH")!;
    pdsch.params = { ...pdsch.params, data: "DEADBEEF" };
    const blocks = fapiProjection(wf).slots.flatMap((s) => s.txData.pdus);
    const authored = blocks.filter((b) => b.payloadHex !== null);
    expect(authored.map((b) => b.payloadHex)).toEqual(["DEADBEEF".padEnd(authored[0].TBSize / 4, "0")]);
  });

  it("matches the TBSize on its PDU", () => {
    const p = fapiProjection(withOverlays());
    for (const s of p.slots) {
      const byIndex = new Map(
        [...s.dlTti.pdus, ...s.ulTti.pdus]
          .filter((x): x is Extract<typeof x, { pduIndex: number; TBSize: number }> => "pduIndex" in x)
          .map((x) => [x.pduIndex, x.TBSize]),
      );
      for (const t of s.txData.pdus) expect(t.TBSize).toBe(byIndex.get(t.pduIndex));
    }
  });
});

describe("every preset projects", () => {
  it("produces PDUs and is JSON-serializable", () => {
    for (const p of PRESETS) {
      const proj = fapiProjection(buildPreset(p, { duplexMode: "TDD", mu: 1, bandwidthMHz: 20 }, counterUid()));
      const counts = countPdus(proj);
      expect(counts.dl, p.name).toBeGreaterThan(0);
      expect(() => JSON.stringify(proj), p.name).not.toThrow();
      // No undefined leaking into required fields.
      expect(JSON.stringify(proj), p.name).not.toContain("undefined");
    }
  });
});
