// RedCap devices beside normal ones. Expected widths are worked out from TS 38.212 §7.3.1 and TS 38.306 §4.2.21.1.

import { describe, expect, it } from "vitest";
import { fullCarrierBwp, type Bwp } from "./carrier";
import { resolveSpec, CHANNEL_PARAMS, type ParamMap } from "./channelParams";
import { resolveAllocation } from "./constraints";
import { dciForGrant } from "./dci";
import { fapiProjection } from "./fapi";
import { alloc, makeConfig, makeSlot, makeWaveform, ssbOff } from "./fixtures";
import {
  bwpsFor, bwpsOfDevice, bwpsWithoutRedCap, defaultNcdSsb, defaultRedCapBwps, defaultRedCapPrach, initialBwp, isForRedCap, redCapMaxRbs, redCapWithin, ssbsKnownTo,
} from "./redcap";
import { parseWaveformDocument, serializeWaveformJson } from "./serialize";
import { defaultPrachConfig, type PrachConfig } from "./prach";
import { pdschCapacity } from "./scheduling";
import { defaultSiConfig } from "./si";
import { ssbOccurrencesForSlot, ssbTimesInSubframe, type NcdSsb, type SsbConfig } from "./ssb";
import type { ChannelAllocation, Link, Slot, Waveform, WaveformConfig } from "./types";
import { validateWaveform } from "./validate";

const PHONE = 100;
const SENSOR = 200;

/** 100 MHz at 30 kHz: 273 RB. RedCap devices have 51 of them at most (TS 38.101-1 Table 5.3.2-1). */
const config: WaveformConfig = makeConfig({ nRB: 273, bandwidthMHz: 100, mu: 1, duplexMode: "FDD", redCap: { rntis: [SENSOR] } });
const part = (id: string, link: Link, startRb: number, numRb: number, more: Partial<Bwp> = {}): Bwp => ({
  ...fullCarrierBwp(id, link, numRb, 1, "normal"), label: id, startRb, isInitial: false, ...more,
});
const PARTS: Bwp[] = [
  part("DL-0", "DL", 0, 273, { isInitial: true }),
  part("UL-0", "UL", 0, 273, { isInitial: true }),
  part("DL-R0", "DL", 100, 48, { isRedCapInitial: true }),
  part("UL-R0", "UL", 100, 48, { isRedCapInitial: true }),
  part("DL-R1", "DL", 100, 51, { devices: "redcap" }),
];

const ids = (bwps: Bwp[]) => bwps.map((b) => b.id);

describe("the bandwidth parts of a device", () => {
  it("has 20 MHz in FR1 and 100 MHz in FR2 for a RedCap device", () => {
    expect(redCapMaxRbs({ carrierFreqMHz: 3500, mu: 1 })).toBe(51);
    expect(redCapMaxRbs({ carrierFreqMHz: 2100, mu: 0 })).toBe(106);
    expect(redCapMaxRbs({ carrierFreqMHz: 3500, mu: 2 })).toBe(24);
    expect(redCapMaxRbs({ carrierFreqMHz: 28000, mu: 3 })).toBe(66);
  });

  it("gives RedCap devices their initial part in place of the cell's", () => {
    expect(ids(bwpsOfDevice(config, PARTS, { redCap: true }))).toEqual(["DL-R0", "DL-R1", "UL-R0"]);
    expect(ids(bwpsOfDevice(config, PARTS, { redCap: false }))).toEqual(["DL-0", "UL-0"]);
    expect(initialBwp(PARTS, "DL", true)!.id).toBe("DL-R0");
    expect(initialBwp(PARTS, "DL")!.id).toBe("DL-0");
  });

  it("falls back to the cell's initial part, and never gives them a wider one", () => {
    const shared = [part("DL-0", "DL", 0, 48, { isInitial: true }), part("DL-1", "DL", 0, 273), part("DL-2", "DL", 0, 51)];
    expect(ids(bwpsOfDevice(config, shared, { redCap: true }))).toEqual(["DL-0", "DL-2"]);
    expect(ids(bwpsOfDevice(config, shared, { redCap: false }))).toEqual(["DL-0", "DL-1", "DL-2"]);
  });

  it("can give a part to single devices", () => {
    const parts = [PARTS[0], part("DL-1", "DL", 0, 100, { devices: [PHONE] })];
    expect(ids(bwpsOfDevice(config, parts, { redCap: false, rnti: PHONE }))).toEqual(["DL-0", "DL-1"]);
    expect(ids(bwpsOfDevice(config, parts, { redCap: false, rnti: 101 }))).toEqual(["DL-0"]);
  });

  it("leaves the list alone where every device has everything", () => {
    const plain = PARTS.slice(0, 2);
    expect(bwpsFor({ ...config, redCap: undefined }, plain, alloc("PDSCH", {}))).toBe(plain);
  });

  it("knows a RedCap device by its RNTI, and a common channel by its part", () => {
    expect(isForRedCap(config.redCap, PARTS, alloc("PDSCH", { bwpId: "DL-0", params: { rnti: SENSOR } }))).toBe(true);
    expect(isForRedCap(config.redCap, PARTS, alloc("PDSCH", { bwpId: "DL-0", params: { rnti: PHONE } }))).toBe(false);
    expect(isForRedCap(config.redCap, PARTS, alloc("PDSCH", { bwpId: "DL-R0", params: { rnti: 2, rntiType: "RA-RNTI" } }))).toBe(true);
    expect(isForRedCap(config.redCap, PARTS, alloc("PDSCH", { bwpId: "DL-0", params: { rnti: 2, rntiType: "RA-RNTI" } }))).toBe(false);
  });
});

describe("the DCI of a device", () => {
  const bwpField = (rnti: number, bwpId: string, bwps: Bwp[], cfg = config) => {
    const pdcch = alloc("PDCCH", { id: "c", bwpId, numSymbols: 2, numRb: 48, params: { dciFormat: "1_1", searchSpaceType: "ue-Specific" } });
    const data = alloc("PDSCH", { id: "d", bwpId, scheduledBy: "c", startSymbol: 2, numSymbols: 12, startRb: 0, numRb: 20, params: { rnti, mcs: 5 } });
    const slots: Slot[] = [makeSlot(0, "D", [pdcch, data])];
    const { fields } = dciForGrant(cfg, pdcch, data, bwps, { slots });
    const f = fields.find((x) => /bandwidth part/i.test(x.field));
    return { bits: f?.bits ?? 0, raw: f?.raw };
  };

  it("counts only the parts of that device in the bandwidth part indicator", () => {
    // The phone has its initial part alone: ceil(log2(1)) = 0 bits. The sensor has one more: 1 bit, and it is number 1.
    expect(bwpField(PHONE, "DL-0", PARTS).bits).toBe(0);
    expect(bwpField(SENSOR, "DL-R1", PARTS)).toEqual({ bits: 1, raw: 1 });
    expect(bwpField(SENSOR, "DL-R0", PARTS)).toEqual({ bits: 1, raw: 0 });
  });

  it("numbers parts per device", () => {
    // Three parts in the cell. The phone has 0, 1 and 2 (2 bits); the sensor 0 and what the phone calls 2 (1 bit).
    const parts = [part("DL-0", "DL", 0, 48, { isInitial: true }), part("DL-1", "DL", 0, 273), part("DL-2", "DL", 0, 51), part("UL-0", "UL", 0, 48, { isInitial: true })];
    expect(bwpField(PHONE, "DL-2", parts)).toEqual({ bits: 2, raw: 2 });
    expect(bwpField(SENSOR, "DL-2", parts)).toEqual({ bits: 1, raw: 1 });
  });
});

describe("the antennas of a RedCap device", () => {
  const optionsOf = (type: "PDSCH" | "PUSCH" | "SRS", key: string, params: ParamMap) =>
    resolveSpec(CHANNEL_PARAMS[type]!.find((s) => s.key === key)!, params, config).options!.map((o) => o.value);

  it("are two to receive and one to transmit", () => {
    expect(optionsOf("PDSCH", "numLayers", { rnti: SENSOR })).toEqual([1, 2]);
    expect(optionsOf("PDSCH", "numLayers", { rnti: PHONE })).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(optionsOf("PUSCH", "numLayers", { rnti: SENSOR })).toEqual([1]);
    expect(optionsOf("SRS", "numPorts", { rnti: SENSOR })).toEqual([1]);
  });

  it("limit what it is configured for", () => {
    const a = alloc("PDSCH", { bwpId: "DL-R1", startSymbol: 2, numSymbols: 12, startRb: 0, numRb: 20, params: { rnti: SENSOR, numLayers: 1, maxMimoLayers: 4 } });
    const slot = makeSlot(0, "D", [a]);
    expect(resolveAllocation(config, slot, a, PARTS).params.maxMimoLayers).toBe(2);
    expect(resolveAllocation(config, slot, { ...a, params: { ...a.params, rnti: PHONE } }, PARTS).params.maxMimoLayers).toBe(4);
  });
});

describe("what the validator says about devices", () => {
  const pdcch = (bwpId: string, startRb = 0) => alloc("PDCCH", { id: `c-${bwpId}-${startRb}`, bwpId, numSymbols: 2, startRb, numRb: 24, params: { dciFormat: "1_1", searchSpaceType: "ue-Specific", aggregationLevel: 4 } });
  const pdsch = (rnti: number, bwpId: string, params: ParamMap = {}, startRb = 0) =>
    alloc("PDSCH", { id: `d-${rnti}`, bwpId, scheduledBy: `c-${bwpId}-0`, startSymbol: 2, numSymbols: 12, startRb, numRb: 20, params: { rnti, mcs: 5, ...params } });
  const cell = (bwps: Bwp[], allocations: ChannelAllocation[] = [], patch: Partial<Waveform> = {}, cfg = config): Waveform =>
    makeWaveform([makeSlot(0, "D", allocations)], { config: cfg, bwps, ...patch });
  const said = (wf: Waveform, about: RegExp) => validateWaveform(wf).findings.filter((f) => about.test(f.message)).map((f) => f.severity);

  it("lets a sensor and a phone share a slot, each in its own part", () => {
    const wf = cell(PARTS, [{ ...pdcch("DL-R1", 2), id: "c-DL-R1-0" }, pdsch(SENSOR, "DL-R1", { maxMimoLayers: 2 }), pdcch("DL-0"), pdsch(PHONE, "DL-0", {}, 200)]);
    expect(validateWaveform(wf).findings.filter((f) => f.severity === "error")).toEqual([]);
  });

  it("wants an initial part of their own where the cell's is too wide", () => {
    expect(said(cell(PARTS.slice(0, 2)), /They need an initial one of their own/)).toEqual(["error", "error"]);
    expect(said(cell(PARTS), /They need an initial one/)).toEqual([]);
    expect(said(cell([...PARTS, part("DL-R2", "DL", 0, 52, { devices: "redcap" })]), /and BWP "DL-R2" has 52|has 52/)).toEqual(["error"]);
  });

  it("refuses a device in a part it was not given", () => {
    expect(said(cell(PARTS, [pdcch("DL-0"), pdsch(SENSOR, "DL-0", { maxMimoLayers: 2 })]), /does not have BWP .* It is a RedCap device, with 20 MHz/)).toEqual(["error"]);
    expect(said(cell(PARTS, [pdcch("DL-R1"), pdsch(PHONE, "DL-R1")]), /does not have BWP .* for RedCap devices/)).toEqual(["error"]);
    const listed = [...PARTS, part("DL-1", "DL", 0, 100, { devices: [PHONE] })];
    expect(said(cell(listed, [pdcch("DL-1"), pdsch(101, "DL-1")]), /was given to other devices/)).toEqual(["error"]);
    expect(said(cell(listed, [pdcch("DL-1"), pdsch(PHONE, "DL-1")]), /does not have BWP/)).toEqual([]);
  });

  it("refuses more layers than a RedCap device has", () => {
    expect(said(cell(PARTS, [pdcch("DL-R1"), pdsch(SENSOR, "DL-R1", { numLayers: 3, maxMimoLayers: 4 })]), /RNTI 200 is a RedCap device/)).toContain("error");
    expect(said(cell(PARTS, [pdcch("DL-R1"), pdsch(SENSOR, "DL-R1", { numLayers: 2, maxMimoLayers: 2 })]), /is a RedCap device/)).toEqual([]);
  });

  it("wants the same centre in both links in TDD", () => {
    const tdd = { ...config, duplexMode: "TDD" as const };
    const shifted = [...PARTS.filter((b) => b.id !== "UL-R0"), part("UL-R0", "UL", 90, 48, { isRedCapInitial: true })];
    expect(said(cell(shifted, [], {}, tdd), /same centre frequency \(TS 38.213 §17.1\)/)).toEqual(["error"]);
    expect(said(cell(PARTS, [], {}, tdd), /same centre frequency/)).toEqual([]);
    expect(said(cell(shifted), /same centre frequency/)).toEqual([]);
  });

  it("wants an SSB where RedCap devices are, and CORESET#0 with it", () => {
    const served = [pdcch("DL-R1"), pdsch(SENSOR, "DL-R1", { maxMimoLayers: 2 })];
    const ssb = (startRb: number) => ({ ...ssbOff, enabled: true, startRb });
    expect(said(cell(PARTS, served, { ssb: ssb(200) }), /has no SSB/)).toEqual(["warning"]);
    expect(said(cell(PARTS, served, { ssb: ssb(110) }), /has no SSB/)).toEqual([]);
    const si = defaultSiConfig(config);
    // CORESET#0 of 48 RB, 14 below the SSB: RB 96 to 143, and the part begins at 100.
    const sib1 = { ...si.sib1, enabled: true, coreset0: { muxPattern: 1 as const, nRb: 48 as const, nSymb: 1 as const, rbOffset: 14 } };
    expect(said(cell(PARTS, served, { ssb: ssb(110), si: { ...si, sib1 } }), /not all of CORESET#0/)).toEqual(["error"]);
    expect(said(cell(PARTS, served, { ssb: ssb(114), si: { ...si, sib1 } }), /not all of CORESET#0/)).toEqual([]);
  });

  it("knows no RedCap parts without RedCap devices", () => {
    const plain = { ...config, redCap: undefined };
    expect(said(cell(PARTS, [], {}, plain), /no device here is one/)).toEqual(["error", "error", "error"]);
  });
});

describe("an SSB of RedCap devices' own", () => {
  // The cell's is far from the part of the sensor, RB 100 to 150. One SSB is sent, in symbols 2 to 5.
  const ssb: SsbConfig = { ...ssbOff, enabled: true, startRb: 200, periodicityMs: 10, positionsInBurst: [true, ...Array(7).fill(false)] };
  const OWN: NcdSsb = { bwpId: "DL-R1", startRb: 115, kSsb: 2, periodicityMs: 20, timeOffsetMs: 5 };
  const withOwn = (own: Partial<NcdSsb> = {}, cfg: Partial<WaveformConfig> = {}) => ({ ...config, ...cfg, redCap: { rntis: [SENSOR], ssbs: [{ ...OWN, ...own }] } });
  const pdcch = (bwpId: string, startRb: number) => alloc("PDCCH", { id: `c-${bwpId}`, bwpId, numSymbols: 2, startRb, numRb: 24, params: { dciFormat: "1_1", searchSpaceType: "ue-Specific" } });
  const pdsch = (rnti: number, bwpId: string, startRb: number) =>
    alloc("PDSCH", { id: `d-${rnti}`, bwpId, scheduledBy: `c-${bwpId}`, startSymbol: 3, numSymbols: 7, startRb, numRb: 40, params: { rnti, mcs: 5, maxMimoLayers: 2, mappingType: "B", dmrsAddPos: 0 } });
  /** 20 ms at 30 kHz, with channels in one slot. */
  const cell = (cfg: WaveformConfig, at = 0, allocations: ChannelAllocation[] = []): Waveform =>
    makeWaveform(Array.from({ length: 40 }, (_, i) => makeSlot(i, "D", i === at ? allocations : [])), { config: cfg, bwps: PARTS, ssb });
  const errors = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error").map((f) => f.message);
  const ssbPdus = (wf: Waveform) =>
    fapiProjection(wf).slots.flatMap((s) => s.dlTti.pdus.flatMap((p) => (p.pduType === "SSB" ? [[s.absoluteSlot, p.rbStart, p.rbSize, p.SsbSubcarrierOffset, p.MibSubcarrierOffset]] : [])));

  it("comes later and less often than the cell's, and says there is no SIB1", () => {
    // Every 10 ms is every 20 slots, and 5 ms are 10. k_SSB = 2 is one subcarrier of 30 kHz, into a 21st block.
    expect(ssbPdus(cell(withOwn()))).toEqual([[0, 200, 20, 0, undefined], [10, 115, 21, 2, 31], [20, 200, 20, 0, undefined]]);
    const fr2 = withOwn({ kSsb: 0 }, { carrierFreqMHz: 28000 });
    expect(new Set(ssbPdus(cell(fr2)).map((p) => p[4]))).toEqual(new Set([undefined, 15]));
  });

  it("has the period and the time of the cell's if it says nothing", () => {
    const pdus = ssbPdus(cell(withOwn({ periodicityMs: undefined, timeOffsetMs: undefined })));
    expect(pdus.map(([slot, start]) => [slot, start])).toEqual([[0, 200], [0, 115], [20, 200], [20, 115]]);
  });

  it("is at the same time however that is asked for", () => {
    for (const timeOffsetMs of [0, 5, 15, 80]) {
      const own = { ...ssb, periodicityMs: 40, timeOffsetMs };
      const slots = Array.from({ length: 200 }, (_, i) => i).filter((i) => ssbOccurrencesForSlot(config, own, i).length);
      const subframes = Array.from({ length: 100 }, (_, i) => i).filter((i) => ssbTimesInSubframe(config, own, i).length);
      expect(slots).toEqual(subframes.map((i) => 2 * i));
      expect(subframes[0]).toBe(timeOffsetMs % 40);
    }
  });

  it("is known to RedCap devices in its part alone", () => {
    const cfg = withOwn();
    const knownTo = (a: ChannelAllocation) => ssbsKnownTo(cfg, PARTS, ssb, a).map((s) => s.startRb);
    expect(knownTo(pdsch(SENSOR, "DL-R1", 0))).toEqual([200, 115]);
    expect(knownTo(pdsch(SENSOR, "DL-R0", 0))).toEqual([200]);
    expect(knownTo(pdsch(PHONE, "DL-0", 100))).toEqual([200]);
    expect(knownTo(pdsch(PHONE, "DL-R1", 0))).toEqual([200]);
    // Everybody in that part is connected. In an initial part there can be devices that are not.
    const paging = (bwpId: string) => alloc("PDSCH", { bwpId, params: { rntiType: "P-RNTI" } });
    expect(knownTo(paging("DL-R1"))).toEqual([200, 115]);
    expect(ssbsKnownTo(withOwn({ bwpId: "DL-R0" }), PARTS, ssb, paging("DL-R0")).map((s) => s.startRb)).toEqual([200]);
  });

  it("is what the data of the sensor goes around, and the phone's cannot", () => {
    // It is in symbols 2 to 5, which would hit the DM-RS in symbol 3: the PDSCHs begin at 6 here.
    const later = (a: ChannelAllocation) => ({ ...a, startSymbol: 6 });
    const own = withOwn({}, {});
    const second = { ...ssb, positionsInBurst: [false, true, ...Array(6).fill(false)] }; // symbols 8 to 11
    const sensor = { ...cell(own, 10, [pdcch("DL-R1", 2), later(pdsch(SENSOR, "DL-R1", 0))]), ssb: second };
    expect(errors(sensor)).toEqual([]);
    const pdu = fapiProjection(sensor).slots[10].dlTti.pdus.find((p) => p.pduType === "PDSCH")!;
    expect(pdu).toMatchObject({ rateMatchPatterns: [{ rbStart: 115, rbSize: 21, symbPos: "00000000111100" }] });
    // 21 blocks of 12 subcarriers on the four symbols 8 to 11 are gone.
    const a = sensor.slots[10].allocations[1];
    expect(pdschCapacity(own, sensor.slots[10], second, a, PARTS).ssbRe).toBe(21 * 12 * 4);

    const phone = { ...cell(own, 10, [pdcch("DL-0", 0), later(pdsch(PHONE, "DL-0", 110))]), ssb: second };
    expect(errors(phone)).toEqual([expect.stringMatching(/overlaps SSB #1 of BWP "DL-R1"\. Only RedCap devices/)]);
    expect(errors({ ...phone, config })).toEqual([]);
  });

  it("is the SSB that the part needs", () => {
    const served = [pdcch("DL-R1", 2), { ...pdsch(SENSOR, "DL-R1", 0), startSymbol: 6 }];
    const warned = (cfg: WaveformConfig) => validateWaveform(cell(cfg, 0, served)).findings.filter((f) => /has no SSB/.test(f.message)).length;
    expect(warned(config)).toBe(1);
    expect(warned(withOwn())).toBe(0);
  });

  it("follows the rules of TS 38.331", () => {
    const about = (own: Partial<NcdSsb>, cfg: Partial<WaveformConfig> = {}) => errors(cell(withOwn(own, cfg)));
    expect(about({})).toEqual([]);
    expect(about({ startRb: 131 })).toEqual([expect.stringMatching(/takes RB 131–151, and has to be inside RB 100–150/)]);
    expect(about({ startRb: 130 })).toEqual([]);
    expect(about({ periodicityMs: 5 })).toEqual([expect.stringMatching(/a longer one of up to 160 ms/)]);
    expect(about({ periodicityMs: 10 })).toEqual([expect.stringMatching(/a longer one/)]);
    expect(about({ timeOffsetMs: 25 })).toEqual([expect.stringMatching(/can be 5, 10, 15, 20, 40, 80 ms later/)]);
    expect(about({ kSsb: 24 })).toEqual([expect.stringMatching(/k_SSB 24 is outside/)]);
    expect(about({ bwpId: "DL-0" })).toEqual([expect.stringMatching(/BWP "DL-0", which none of them has/)]);
    // In TDD it is only sent together with the cell's, every 10 ms here.
    const tdd = { duplexMode: "TDD" as const };
    expect(about({ timeOffsetMs: 5 }, tdd)).toContainEqual(expect.stringMatching(/In TDD that is a multiple of the period of the cell's, 10 ms/));
    expect(about({ timeOffsetMs: 10 }, tdd).filter((m) => /multiple of the period/.test(m))).toEqual([]);
    expect(errors({ ...cell(withOwn()), ssb: ssbOff })).toEqual([expect.stringMatching(/and the cell has none/)]);
  });

  it("has the places of the cell's in shared spectrum, and its devices expect it in every one of them", () => {
    // N_SSB^QCL = 4: blocks 2 and 3 are sent at once, 0 and 1 at their second place. The window of 2 ms has eight places,
    // on symbols 2 and 8 of four slots (TS 38.213 §4.1).
    const cfg = withOwn({ kSsb: 2, timeOffsetMs: 10 }, { duplexMode: "TDD", carrierFreqMHz: 5500, sharedSpectrum: {} });
    const shared = { ...ssb, positionQcl: 4 as const, discoveryWindowMs: 2, positionsInBurst: Array.from({ length: 20 }, (_, i) => i >= 2 && i <= 5) };
    const wf = (at: number) => ({ ...cell(cfg, at, [pdcch("DL-R1", 2), { ...pdsch(SENSOR, "DL-R1", 0), startSymbol: 6 }]), ssb: shared });
    const own = ssbPdus(wf(20)).filter((p) => p[4] !== undefined);
    expect(own).toEqual([[21, 115, 21, 2, 31], [21, 115, 21, 2, 31], [22, 115, 21, 2, 31], [22, 115, 21, 2, 31]]);
    const around = (at: number) => {
      const pdu = fapiProjection(wf(at)).slots[at].dlTti.pdus.find((p) => p.pduType === "PDSCH")!;
      return pdu.pduType === "PDSCH" ? pdu.rateMatchPatterns.filter((p) => p.rbStart === 115).map((p) => p.symbPos) : [];
    };
    expect([20, 21, 23, 24].map((at) => around(at).length)).toEqual([1, 1, 1, 0]);
    expect(errors(wf(20)).filter((m) => /SSB/.test(m))).toEqual([]);
  });

  it("cannot be where another SSB is", () => {
    const cfg = { ...config, redCap: { rntis: [SENSOR], ssbs: [{ bwpId: "DL-R1", startRb: 115, kSsb: 0 }, { bwpId: "DL-R0", startRb: 120, kSsb: 0 }] } };
    expect(errors(cell(cfg))).toContainEqual(expect.stringMatching(/SSB #0 of BWP "DL-R0" is on the same resource blocks and symbols as SSB #0 of BWP "DL-R1"/));
  });

  it("begins in the middle of its part, and goes when that does", () => {
    expect(defaultNcdSsb(config, ssb, PARTS[4])).toEqual({ bwpId: "DL-R1", startRb: 115, kSsb: 0 });
    const { redCap } = withOwn();
    expect(redCapWithin(redCap, PARTS)).toEqual(redCap);
    expect(redCapWithin(redCap, PARTS.slice(0, 4))).toEqual({ rntis: [SENSOR] });
  });

  it("comes back from a file as it was", () => {
    expect(parseWaveformDocument(serializeWaveformJson(cell(withOwn()))).waveform?.config.redCap).toEqual(withOwn().redCap);
  });
});

describe("random access settings of RedCap devices' own", () => {
  // Format B4 in subframe 1 of each frame, once in each of its two slots of 30 kHz (TS 38.211 Table 6.3.3.2-2).
  const B4: PrachConfig = { ...defaultPrachConfig(), enabled: true, configurationIndex: 209 };
  const cell = (prach: Partial<PrachConfig>, own?: Partial<PrachConfig>, more: Partial<Waveform> = {}): Waveform =>
    makeWaveform(Array.from({ length: 4 }, (_, i) => makeSlot(i, "D")), {
      config: { ...config, redCap: { rntis: [SENSOR], ...(own ? { prach: { ...B4, ...own } } : {}) } }, bwps: PARTS, prach: { ...B4, ...prach }, ...more,
    });
  const sent = (wf: Waveform) =>
    fapiProjection(wf).slots.flatMap((s) => s.ulTti.pdus.flatMap((p) => (p.pduType === "PRACH" ? [[s.absoluteSlot, p.prachResConfigIndex, p.prachFormat, p.rbStart, p.preambleIndex]] : [])));
  const said = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.pdu === "UL_TTI.request/PRACH").map((f) => `${f.severity}: ${f.message}`);

  it("count their frequencies from the devices' initial part", () => {
    // Blocks 100 to 147 are theirs.
    const wf = cell({ msg1FrequencyStart: 5 }, { msg1FrequencyStart: 7, preambleIndex: 12 });
    expect(sent(wf)).toEqual([[2, undefined, "B4", 5, 0], [2, 1, "B4", 107, 12], [3, undefined, "B4", 5, 0], [3, 1, "B4", 107, 12]]);
    expect(said(wf)).toEqual([]);
    // Without settings of their own there is only the cell's.
    expect(sent(cell({ msg1FrequencyStart: 5 })).map(([slot, setting]) => [slot, setting])).toEqual([[2, undefined], [3, undefined]]);
  });

  it("can be of another format, and are sent without the cell's too", () => {
    const own = { configurationIndex: 128 }; // A2, three times in the second slot
    expect(sent(cell({}, own)).filter(([, setting]) => setting === 1).map(([slot, , format]) => [slot, format])).toEqual([[3, "A2"], [3, "A2"], [3, "A2"]]);
    expect(sent(cell({ enabled: false }, own)).map(([, setting]) => setting)).toEqual([1, 1, 1]);
  });

  it("have to fit into that part, which has to be there", () => {
    expect(said(cell({}, { msg1FrequencyStart: 40 }))).toEqual([
      "error: RedCap devices' random access: 1 × 12 RB from RB 40 need 52 RB, but the uplink bandwidth part has 48.",
    ]);
    expect(said(cell({}, { configurationIndex: 256 }))).toEqual([expect.stringMatching(/^error: RedCap devices' random access: There is no configuration 256/)]);
    const without = PARTS.filter((b) => b.id !== "UL-R0");
    expect(said(cell({}, {}, { bwps: without }))).toEqual([expect.stringMatching(/they have none \(TS 38.213 §17.1\)/)]);
  });

  it("can have the cell's occasions, with other preambles", () => {
    const shared = { msg1FrequencyStart: 100 };
    expect(said(cell(shared, { preambleIndex: 40 }))).toEqual([]);
    expect(said(cell(shared, {}))).toEqual([expect.stringMatching(/^warning: .* same preamble 0 in the same occasion/)]);
    // It is the occasion that counts, and not what is usual.
    expect(said(cell(shared, { preambleIndex: 40, preambles: { "3.0.0": 0 } }))).toEqual([expect.stringMatching(/^warning: .* same preamble 0 in the same occasion/)]);
    expect(said(cell({ ...shared, preambles: { "2.0.0": 1, "3.0.0": 1 } }, {}))).toEqual([]);
    expect(said(cell({ preambles: { "2.0.0": 64 } }))).toEqual(["error: A cell has preambles 0 to 63, not 64."]);
    // Preamble 0 of another root is another preamble.
    expect(said(cell(shared, { rootSequenceIndex: 7 }))).toEqual([]);
    // Half a block of 12 further, or in another format, they are not the same occasion.
    expect(said(cell(shared, { msg1FrequencyStart: 6, preambleIndex: 40 }))).toEqual([expect.stringMatching(/^warning: .* in another occasion/)]);
    expect(said(cell(shared, { configurationIndex: 128, preambleIndex: 40 }))).toEqual([expect.stringMatching(/^warning: .* in another occasion/)]);
  });

  it("keep a PUSCH away as the cell's do", () => {
    const pusch = alloc("PUSCH", { id: "p", bwpId: "UL-0", startSymbol: 0, numSymbols: 14, startRb: 100, numRb: 10, params: { rnti: PHONE } });
    const slots = [0, 1, 2, 3].map((i) => makeSlot(i, "D", i === 2 ? [pusch] : []));
    const disturbed = (wf: Waveform) => validateWaveform({ ...wf, slots }).findings.filter((f) => /with a preamble/.test(f.message)).length;
    expect(disturbed(cell({}, {}))).toBe(1);
    expect(disturbed(cell({}))).toBe(0);
  });

  it("begin as the cell's but for the preamble, where the part starts, and go when it does", () => {
    // Four times 12 blocks fit into 48, and eight do not.
    const own = defaultRedCapPrach(config, { ...B4, enabled: false, msg1FrequencyStart: 30, msg1Fdm: 8, preambles: { "2.0.0": 1 } }, PARTS[3]);
    // The preamble is a later one, by which the cell knows them in occasions they share (TS 38.331, FeatureCombinationPreambles).
    expect(own).toEqual({ ...B4, msg1FrequencyStart: 0, msg1Fdm: 4, preambleIndex: 32 });
    expect(defaultRedCapPrach(config, { ...B4, preambleIndex: 41 }, PARTS[3]).preambleIndex).toBe(44);
    const redCap = { rntis: [SENSOR], prach: own };
    expect(redCapWithin(redCap, PARTS)).toEqual(redCap);
    expect(redCapWithin(redCap, PARTS.slice(0, 3))).toEqual({ rntis: [SENSOR] });
  });

  it("come back from a file as they were", () => {
    const wf = cell({ preambles: { "3.0.0": 2 } }, { preambleIndex: 9, preambles: { "2.0.0": 10 } });
    const { waveform } = parseWaveformDocument(serializeWaveformJson(wf));
    expect(waveform?.config.redCap).toEqual(wf.config.redCap);
    expect(waveform?.prach).toEqual(wf.prach);
    expect(sent(waveform!).map(([slot, setting, , , preamble]) => [slot, setting, preamble])).toEqual([[2, undefined, 0], [2, 1, 10], [3, undefined, 2], [3, 1, 9]]);
  });
});

describe("the receive buffer a device is taken to have", () => {
  // TS 38.212 §5.4.2.1 with n_PRB,LBRM 66 and two layers, against 273 and four; worked out apart from this code.
  it("follows from its own bandwidth parts", () => {
    const slot = makeSlot(0, "D", [
      alloc("PDCCH", { id: "c1", bwpId: "DL-R1", numSymbols: 2, numRb: 24, params: { dciFormat: "1_1", searchSpaceType: "ue-Specific" } }),
      alloc("PDSCH", { id: "d1", bwpId: "DL-R1", scheduledBy: "c1", startSymbol: 2, numSymbols: 12, startRb: 0, numRb: 20, params: { rnti: SENSOR, maxMimoLayers: 2 } }),
      alloc("PDCCH", { id: "c2", bwpId: "DL-0", numSymbols: 2, startRb: 180, numRb: 24, params: { dciFormat: "1_1", searchSpaceType: "ue-Specific" } }),
      alloc("PDSCH", { id: "d2", bwpId: "DL-0", scheduledBy: "c2", startSymbol: 2, numSymbols: 12, startRb: 200, numRb: 20, params: { rnti: PHONE, maxMimoLayers: 4 } }),
    ]);
    const { slots } = fapiProjection(makeWaveform([slot], { config, bwps: PARTS }));
    const sizes = slots[0].dlTti.pdus.flatMap((p) => (p.pduType === "PDSCH" ? [[p.RNTI, p.tbsLbrm]] : []));
    expect(sizes).toEqual([[SENSOR, 114776], [PHONE, 950984]]);
  });
});

describe("turning RedCap off", () => {
  it("drops the parts nobody is in, and keeps the others for the devices in them", () => {
    const slots = [makeSlot(0, "D", [alloc("PDSCH", { bwpId: "DL-R1", params: { rnti: SENSOR } })])];
    const left = bwpsWithoutRedCap(PARTS, slots);
    expect(ids(left)).toEqual(["DL-0", "UL-0", "DL-R1"]);
    expect(left[2].devices).toEqual([SENSOR]);
  });

  it("begins with parts around the SSB, as wide as they can have", () => {
    let n = 0;
    const made = defaultRedCapBwps(config, { startRb: 126, numRb: 20 }, () => `new-${n++}`);
    // 126 + (20 - 51) / 2 = 110.5
    expect(made.map((b) => [b.link, b.startRb, b.numRb])).toEqual([["DL", 110, 51], ["UL", 110, 51]]);
    expect(defaultRedCapBwps(config, { startRb: 250, numRb: 20 }, () => "x")[0].startRb).toBe(222);
  });
});

describe("a document with RedCap devices", () => {
  it("comes back from a file as it was", () => {
    const listed = [...PARTS, part("DL-1", "DL", 0, 100, { devices: [PHONE] })];
    const wf = makeWaveform([makeSlot(0, "D", [])], { config, bwps: listed });
    const back = parseWaveformDocument(serializeWaveformJson(wf));
    expect(back.waveform?.config.redCap).toEqual({ rntis: [SENSOR] });
    expect(back.waveform?.bwps).toEqual(listed);
  });
});
