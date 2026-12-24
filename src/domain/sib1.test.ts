// What SIB1 says of a waveform. Expected values are worked out from TS 38.331 and the clauses named here.
// `backend/tests/test_sib1_contents.py` has ocudu read the encoded messages of many more cells.

import { describe, expect, it } from "vitest";
import type { Asn1Value } from "./asn1";
import { bwpLocationAndBandwidth, fullCarrierBwp, type Bwp } from "./carrier";
import type { ParamMap } from "./channelParams";
import { fapiProjection } from "./fapi";
import { alloc, makeConfig, makeSlot, makeWaveform } from "./fixtures";
import { defaultPrachConfig, prachSpansForSlot, withPreamble } from "./prach";
import { parseWaveformDocument, serializeWaveformJson } from "./serialize";
import { CORESET_0, DEFAULT_SIB1_SETTINGS, defaultSiConfig, defaultSiMessage, siInstancesForSlot, withCoreset0, type Sib1Settings } from "./si";
import { coreset0Rows } from "./coreset0";
import { builtSib1, defaultBand, draggedSi, sib1Needs, withBuiltSib1, withRoomForSib1 } from "./sib1";
import { defaultSsbCase, type SsbConfig } from "./ssb";
import type { ChannelAllocation, Waveform, WaveformConfig } from "./types";
import { siProblems, validateWaveform } from "./validate";

/** A field by its path. Undefined where any part of it is absent. */
function at(value: Asn1Value | undefined, path: string): unknown {
  return path.split(" ").reduce<unknown>((v, key) => (v === null || typeof v !== "object" ? undefined : (v as Record<string, unknown>)[key]), value);
}

interface Cell {
  config?: Partial<WaveformConfig>;
  bwps?: Bwp[];
  ssb?: Partial<SsbConfig>;
  settings?: Partial<Sib1Settings>;
  /** What is in some of the 40 slots. */
  slots?: Record<number, ChannelAllocation[]>;
  more?: Partial<Waveform>;
}

/** A cell that sends SIB1, 51 RB at 30 kHz unless it says otherwise. */
function cell({ config: patch, bwps, ssb, settings, slots = {}, more }: Cell = {}): Waveform {
  const config = makeConfig({ duplexMode: "FDD", carrierFreqMHz: 2140, ...patch });
  const si = defaultSiConfig(config);
  const { mu, nRB, cyclicPrefix } = config;
  return makeWaveform(Array.from({ length: 40 }, (_, i) => makeSlot(i, "D", slots[i])), {
    config,
    bwps: bwps ?? [{ ...fullCarrierBwp("dl", "DL", nRB, mu, cyclicPrefix), label: "DL-0" }, { ...fullCarrierBwp("ul", "UL", nRB, mu, cyclicPrefix), label: "UL-0" }],
    ssb: { enabled: true, periodicityMs: 20, ssbCase: defaultSsbCase(mu, config.carrierFreqMHz), startRb: 0, kSsb: 0, betaPssDb: 0, positionsInBurst: [true, false, false, false], ...ssb },
    si: { ...si, sib1: { ...si.sib1, enabled: true, settings: { ...DEFAULT_SIB1_SETTINGS, ...settings } } },
    ...more,
  });
}

function read(wf: Waveform) {
  const sib1 = builtSib1(wf)!;
  const body = at(sib1.value, "message c1 systemInformationBlockType1") as Asn1Value;
  const common = at(body, "servingCellConfigCommon") as Asn1Value;
  return {
    ...sib1,
    body,
    common,
    dl: at(common, "downlinkConfigCommon") as Asn1Value,
    control: at(common, "downlinkConfigCommon initialDownlinkBWP pdcch-ConfigCommon setup") as Asn1Value,
    rach: at(common, "uplinkConfigCommon initialUplinkBWP rach-ConfigCommon setup") as Asn1Value,
    says: (severity: string) => sib1.problems.filter((p) => p.severity === severity).map((p) => p.message),
  };
}

const pdcch = (type: string, params: ParamMap = {}, more: Partial<ChannelAllocation> = {}): ChannelAllocation =>
  alloc("PDCCH", {
    id: `${type}-${params.searchSpaceId ?? 7}`, bwpId: "dl", coresetId: CORESET_0, startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 24,
    params: { coreset0: true, dciFormat: "1_0", searchSpaceType: `common-${type}`, searchSpaceId: 7, ...params }, ...more,
  });

describe("SIB1 of an ordinary cell", () => {
  it("is sent as bytes in the PDSCH, and the author's settings are in it", () => {
    const wf = cell({ settings: { mcc: "310", mnc: "410", trackingAreaCode: 0xabcdef, cellIdentity: 0x123456789, minLevelDbm: -120 } });
    const { hex, body, problems } = read(wf);
    expect(problems.filter((p) => p.severity === "error")).toEqual([]);
    expect(at(body, "cellSelectionInfo q-RxLevMin")).toBe(-60); // in steps of 2 dBm
    expect(at(body, "cellAccessRelatedInfo plmn-IdentityInfoList 0 plmn-IdentityList 0")).toEqual({ mcc: [3, 1, 0], mnc: [4, 1, 0] });
    expect(at(body, "cellAccessRelatedInfo plmn-IdentityInfoList 0 trackingAreaCode")).toBe("101010111100110111101111");
    expect(at(body, "cellAccessRelatedInfo plmn-IdentityInfoList 0 cellIdentity")).toBe("000100100011010001010110011110001001");
    const sent = fapiProjection(wf).slots.flatMap((s) => s.txData.pdus).filter((p) => p.RNTI === 0xffff);
    expect(sent.length).toBeGreaterThan(0);
    // Zeros fill the rest of the transport block.
    for (const pdu of sent) expect(pdu.payloadHex!.replace(/(00)+$/, "")).toBe(hex.replace(/(00)+$/, ""));
  });

  it("names the carrier, its band and the SSBs", () => {
    const { common, dl } = read(cell({ config: { offsetToCarrier: 6 }, ssb: { periodicityMs: 40, positionsInBurst: [true, false, false, true] } }));
    expect(at(dl, "frequencyInfoDL frequencyBandList 0 freqBandIndicatorNR")).toBe(1);
    expect(at(dl, "frequencyInfoDL scs-SpecificCarrierList 0")).toEqual({ offsetToCarrier: 6, subcarrierSpacing: "kHz30", carrierBandwidth: 51 });
    expect(at(dl, "frequencyInfoDL offsetToPointA")).toBe(12); // in 15 kHz blocks
    expect(at(common, "ssb-PositionsInBurst")).toEqual({ inOneGroup: "10010000" });
    expect(at(common, "ssb-PeriodicityServingCell")).toBe("ms40");
    expect(at(common, "tdd-UL-DL-ConfigurationCommon")).toBeUndefined();
    // n1 has its uplink 190 MHz below. Point A is (6 + 51 / 2) blocks below the centre, in steps of 5 kHz.
    expect(at(common, "uplinkConfigCommon frequencyInfoUL absoluteFrequencyPointA")).toBe((1950_000 - 31.5 * 360) / 5);
  });

  it("gives the TDD pattern, and 3 and 4 ms in the field that came later", () => {
    const pattern = { nrofDownlinkSlots: 3, nrofDownlinkSymbols: 6, nrofUplinkSlots: 1, nrofUplinkSymbols: 4 };
    const tdd = (periodicityMs: number) => at(read(cell({ config: { duplexMode: "TDD", carrierFreqMHz: 3500, tddPattern: { periodicityMs, ...pattern } } })).common, "tdd-UL-DL-ConfigurationCommon");
    expect(tdd(2.5)).toMatchObject({ referenceSubcarrierSpacing: "kHz30", pattern1: { "dl-UL-TransmissionPeriodicity": "ms2p5", ...pattern } });
    expect(at(tdd(2.5) as Asn1Value, "pattern1 dl-UL-TransmissionPeriodicity-v1530")).toBeUndefined();
    expect(at(tdd(3) as Asn1Value, "pattern1 dl-UL-TransmissionPeriodicity-v1530")).toBe("ms3");
    expect(at(tdd(4) as Asn1Value, "pattern1 dl-UL-TransmissionPeriodicity-v1530")).toBe("ms4");
  });

  it("announces the other system information", () => {
    const wf = cell();
    const message = { ...defaultSiMessage(wf.config, "si"), sibs: ["SIB2" as const, "SIB6" as const], siPeriodicityFrames: 32 as const, siWindowLengthSlots: 20 as const };
    const { body, control } = read({ ...wf, si: { ...wf.si, messages: [message] } });
    expect(at(body, "si-SchedulingInfo")).toMatchObject({
      schedulingInfoList: [{ "si-Periodicity": "rf32", "sib-MappingInfo": [{ type: "sibType2", valueTag: 0 }, { type: "sibType6" }] }],
      "si-WindowLength": "s20",
    });
    expect(at(control, "searchSpaceOtherSystemInformation")).toBe(1);
    const other = { ...message, id: "other", siWindowLengthSlots: 40 as const };
    expect(read({ ...wf, si: { ...wf.si, messages: [message, other] } }).says("error")).toHaveLength(1);
  });

  it("says in plain words which setting cannot be", () => {
    const errors = (settings: Partial<Sib1Settings>) => read(cell({ settings })).says("error");
    expect(errors({ mcc: "26" })).toEqual(["A mobile country code (MCC) has three digits, and this one is “26”."]);
    expect(errors({ mnc: "1" })).toEqual(["A mobile network code (MNC) has two or three digits, and this one is “1”."]);
    expect(errors({ minLevelDbm: -139 })).toEqual(["“Lowest level (dBm)” is an even number from -140 to -44, and this one is -139."]);
    expect(errors({ trackingAreaCode: 2 ** 24 })).toEqual(["“Tracking area code” is a whole number from 0 to 16777215, and this one is 16777216."]);
  });

  it("has random access as the waveform sends it", () => {
    const prach = { ...defaultPrachConfig(), enabled: true, msg1FrequencyStart: 7, msg1Fdm: 2 as const, rootSequenceIndex: 5, zeroCorrelationZoneConfig: 11 };
    const { rach } = read(cell({ more: { prach } }));
    expect(rach).toMatchObject({
      "rach-ConfigGeneric": { "prach-ConfigurationIndex": 159, "msg1-FDM": "two", "msg1-FrequencyStart": 7, zeroCorrelationZoneConfig: 11 },
      "ssb-perRACH-OccasionAndCB-PreamblesPerSSB": { one: "n64" }, "prach-RootSequenceIndex": { l139: 5 }, "msg1-SubcarrierSpacing": "kHz30",
    });
    expect(read(cell()).rach).toBeUndefined();
  });
});

describe("the band", () => {
  it("is the narrowest that has the carrier, or the author's", () => {
    expect(defaultBand(makeConfig())).toBe(78);
    expect(at(read(cell({ settings: { band: 66 } })).dl, "frequencyInfoDL frequencyBandList 0 freqBandIndicatorNR")).toBe(66);
  });

  it("is doubtful where there is none for such a carrier", () => {
    const odd = { duplexMode: "FDD" as const, carrierFreqMHz: 3500 };
    expect(read(cell({ config: odd })).says("warning").join()).toContain("No NR band has an FDD carrier of 20 MHz at 3500 MHz");
    expect(read(cell({ config: odd, settings: { band: 78 } })).says("warning")).toEqual([]);
  });

  it("warns that devices send elsewhere than the waveform's uplink is", () => {
    const more = { prach: { ...defaultPrachConfig(), enabled: true } };
    expect(read(cell({ more })).says("warning").join()).toContain("send at 1950 MHz");
    expect(read(cell({ more, config: { uplinkFreqMHz: 1950 } })).says("warning")).toEqual([]);
  });
});

describe("search spaces", () => {
  it("has one for everything that no PDCCH in the waveform is for", () => {
    const { control } = read(cell());
    expect(control).toMatchObject({ searchSpaceSIB1: 0, pagingSearchSpace: 1, "ra-SearchSpace": 1 });
    expect(at(control, "commonSearchSpaceList")).toMatchObject([{
      searchSpaceId: 1, controlResourceSetId: 0, monitoringSlotPeriodicityAndOffset: { sl1: null }, monitoringSymbolsWithinSlot: "10000000000000",
      // CORESET 0 has 24 blocks and two symbols here: 8 CCEs.
      nrofCandidates: { aggregationLevel1: "n0", aggregationLevel2: "n0", aggregationLevel4: "n2", aggregationLevel8: "n1", aggregationLevel16: "n0" },
    }]);
  });

  it("describes the author's own, with their numbers", () => {
    const { control } = read(cell({ slots: { 6: [pdcch("Type2", { monitoringPeriodicitySlots: 10, monitoringOffsetSlots: 6, searchSpaceDuration: 2 })], 9: [pdcch("Type1", { searchSpaceId: 3 })] } }));
    expect(control).toMatchObject({ pagingSearchSpace: 7, "ra-SearchSpace": 3 });
    const list = at(control, "commonSearchSpaceList") as Asn1Value[];
    expect(list.find((s) => at(s, "searchSpaceId") === 7)).toMatchObject({ monitoringSlotPeriodicityAndOffset: { sl10: 6 }, duration: 2 });
    expect(at(list.find((s) => at(s, "searchSpaceId") === 3), "duration")).toBeUndefined();
  });

  it("refuses what devices cannot be told", () => {
    const twice = { 1: [pdcch("Type2")], 2: [pdcch("Type2", { monitoringPeriodicitySlots: 2 })] };
    expect(read(cell({ slots: twice })).says("error").join()).toContain("give search space 7 different settings");
    const two = { 1: [pdcch("Type2")], 2: [pdcch("Type2", { searchSpaceId: 8 })] };
    expect(read(cell({ slots: two })).says("error").join()).toContain("2 search spaces for paging (7, 8)");
    // Each error leaves SIB1 empty, and is one of the waveform's.
    expect(read(cell({ slots: two })).hex).toBe("");
    expect(validateWaveform(cell({ slots: two })).findings.some((f) => f.severity === "error" && f.message.includes("2 search spaces for paging"))).toBe(true);
  });

  it("needs a common CORESET inside CORESET 0, and all of that in the initial part", () => {
    const own = (startRb: number) => cell({
      config: { nRB: 106, bandwidthMHz: 40 },
      slots: { 3: [pdcch("Type1", { coreset0: false, coresetId: 2 }, { coresetId: undefined, startRb, numRb: 12 })] },
    });
    expect(at(read(own(6)).control, "commonControlResourceSet controlResourceSetId")).toBe(2);
    expect(at(read(own(6)).control, "commonControlResourceSet frequencyDomainResources")).toBe("011".padEnd(45, "0"));
    expect(read(own(60)).says("error").join()).toContain("has to be inside the resource blocks of CORESET 0");
    const narrow = cell().bwps.map((b) => ({ ...b, startRb: 10, numRb: 41 }));
    expect(read(cell({ bwps: narrow })).says("error").join()).toContain("needs to have all of CORESET 0");
  });

  it("groups slots at 480 kHz (TS 38.213 §10)", () => {
    const high = { mu: 5 as const, nRB: 66, bandwidthMHz: 400, carrierFreqMHz: 60_000, duplexMode: "TDD" as const, tddPattern: { periodicityMs: 10, nrofDownlinkSlots: 300, nrofDownlinkSymbols: 0, nrofUplinkSlots: 10, nrofUplinkSymbols: 0 } };
    const spaces = (params: ParamMap) => read(cell({ config: high, slots: { 4: [pdcch("Type2", params)] } }));
    const found = ({ control }: ReturnType<typeof read>) => {
      const i = (at(control, "commonSearchSpaceList") as Asn1Value[]).findIndex((s) => at(s, "searchSpaceId") === 7);
      return [at(control, `commonSearchSpaceList ${i}`), at(control, `commonSearchSpaceListExt2-r17 ${i}`)];
    };
    const [base, extension] = found(spaces({ monitoringPeriodicitySlots: 8, monitoringOffsetSlots: 5, searchSpaceDuration: 2 }));
    expect(base).toMatchObject({ monitoringSlotPeriodicityAndOffset: { sl8: 4 } });
    expect(extension).toMatchObject({ "monitoringSlotsWithinSlotGroup-r17": { "slotGroupLength4-r17": "0110" } });
    // 32 slots is a period of Release 17. Two whole groups follow each other.
    const [, longer] = found(spaces({ monitoringPeriodicitySlots: 32, monitoringOffsetSlots: 4, searchSpaceDuration: 8 }));
    expect(longer).toMatchObject({ "monitoringSlotPeriodicityAndOffset-v1710": { sl32: 4 }, "monitoringSlotsWithinSlotGroup-r17": { "slotGroupLength4-r17": "1111" }, "duration-r17": 8 });
    // Two groups that are not alike.
    expect(spaces({ monitoringPeriodicitySlots: 8, monitoringOffsetSlots: 3, searchSpaceDuration: 2 }).says("error").join()).toContain("whole groups of 4 slots");
  });
});

describe("where devices expect paging", () => {
  const first = "pcch-Config firstPDCCH-MonitoringOccasionOfPO sCS30KHZoneT-SCS15KHZhalfT";

  it("is at the first places of a paging frame, unless SIB1 says otherwise (TS 38.304 §7.1)", () => {
    expect(at(read(cell({ slots: { 0: [pdcch("Type2")] } })).dl, "pcch-Config firstPDCCH-MonitoringOccasionOfPO")).toBeUndefined();
    // Every slot has one place, so slot 13 has the 13th after the first. Slot 33 is slot 13 of the next frame.
    expect(at(read(cell({ slots: { 13: [pdcch("Type2")] } })).dl, first)).toEqual([13]);
    expect(at(read(cell({ slots: { 13: [pdcch("Type2")], 33: [pdcch("Type2")] } })).dl, first)).toEqual([13]);
    // Slots 3 and 13 of 20 are places 0 and 1.
    const seldom = { monitoringPeriodicitySlots: 10, monitoringOffsetSlots: 3 };
    expect(at(read(cell({ slots: { 13: [pdcch("Type2", seldom)] } })).dl, first)).toEqual([1]);
    expect(at(read(cell({ slots: { 13: [pdcch("Type2", seldom)] }, settings: { pagingOccasions: 2 } })).dl, first)).toBeUndefined();
    // Each of four SSBs has a place in an occasion, so slots 0 to 3 are all of the first one.
    const four = { positionsInBurst: [true, true, true, true] };
    expect(at(read(cell({ ssb: four, slots: { 3: [pdcch("Type2")] } })).dl, first)).toBeUndefined();
    expect(at(read(cell({ ssb: four, slots: { 6: [pdcch("Type2")], 8: [pdcch("Type2")] } })).dl, first)).toEqual([6]);
  });

  it("does not count places in the uplink", () => {
    const tddPattern = { periodicityMs: 5, nrofDownlinkSlots: 6, nrofDownlinkSymbols: 0, nrofUplinkSlots: 4, nrofUplinkSymbols: 0 };
    const config = { duplexMode: "TDD" as const, carrierFreqMHz: 3500, tddPattern };
    // Slots 6 to 9 are the uplink's: 0 to 5 and 10 to 12 are nine places.
    expect(at(read(cell({ config, slots: { 13: [pdcch("Type2")] } })).dl, first)).toEqual([9]);
  });

  it("warns about paging that no occasion has", () => {
    const slots = { 5: [pdcch("Type2")], 15: [pdcch("Type2")] };
    expect(read(cell({ slots })).says("warning").join()).toContain("2 places in a paging frame, and SIB1 tells of 1");
    const both = read(cell({ slots, settings: { pagingOccasions: 2 } }));
    expect([both.says("warning"), at(both.dl, first)]).toEqual([[], [5, 15]]);
  });

  it("has one occasion a frame, every other frame, in search space 0", () => {
    const slots = { 1: [pdcch("Type2", { searchSpaceId: 0 })] };
    expect(read(cell({ slots, settings: { pagingFrames: "halfT" } })).says("error")).toEqual([]);
    expect(read(cell({ slots })).says("error").join()).toContain("every 2 frames");
    expect(read(cell({ slots, settings: { pagingFrames: "halfT", pagingOccasions: 2 } })).says("error").join()).toContain("one occasion");
  });
});

describe("SIB1 for RedCap devices", () => {
  const [dl, ul] = cell().bwps;
  const own = (link: "DL" | "UL", startRb: number): Bwp => ({ ...(link === "DL" ? dl : ul), id: `${link}-r`, label: `${link}-R0`, isInitial: false, isRedCapInitial: true, startRb, numRb: 48 });
  const wide = { nRB: 106, bandwidthMHz: 40, uplinkFreqMHz: 1950 };
  const parts = (startRb: number) => [{ ...dl, numRb: 106 }, { ...ul, numRb: 106 }, own("DL", startRb), own("UL", startRb)];
  const prach = { ...defaultPrachConfig(), enabled: true, msg1FrequencyStart: 10, preambleIndex: 3 };
  const mixed = (startRb: number, redCap: object = {}, more: Cell = {}) =>
    cell({ ...more, config: { ...wide, redCap: { rntis: [200], ...redCap } }, bwps: parts(startRb), more: { prach } });

  it("lets them in only where the cell has RedCap devices", () => {
    const field = "nonCriticalExtension nonCriticalExtension nonCriticalExtension";
    expect(at(read(cell()).body, "nonCriticalExtension")).toBeUndefined();
    const { body } = read(mixed(0, { halfDuplex: [200] }, { settings: { bars1Rx: true, barsFrequency: true } }));
    expect(at(body, field)).toEqual({
      "redCap-ConfigCommon-r17": { "halfDuplexRedCapAllowed-r17": "true", "cellBarredRedCap-r17": { "cellBarredRedCap1Rx-r17": "barred", "cellBarredRedCap2Rx-r17": "notBarred" } },
      "intraFreqReselectionRedCap-r17": "notAllowed",
    });
    expect(at(read(mixed(0)).body, `${field} redCap-ConfigCommon-r17 halfDuplexRedCapAllowed-r17`)).toBeUndefined();
  });

  it("gives them their initial parts and random access", () => {
    const { common, says } = read(mixed(0, { prach: { ...prach, msg1FrequencyStart: 24, rootSequenceIndex: 9 } }));
    expect(says("error")).toEqual([]);
    const uplink = at(common, "uplinkConfigCommon-v1700 initialUplinkBWP-RedCap-r17") as Asn1Value;
    expect(at(common, "downlinkConfigCommon initialDownlinkBWP-RedCap-r17 genericParameters locationAndBandwidth")).toBe(bwpLocationAndBandwidth(own("DL", 0)));
    expect(at(uplink, "genericParameters locationAndBandwidth")).toBe(bwpLocationAndBandwidth(own("UL", 0)));
    expect(at(uplink, "rach-ConfigCommon setup prach-RootSequenceIndex")).toEqual({ l139: 9 });
    expect(at(uplink, "rach-ConfigCommon setup rach-ConfigGeneric msg1-FrequencyStart")).toBe(24);
    expect(at(uplink, "pucch-ConfigCommon setup pucch-ResourceCommonRedCap-r17")).toBe(0);
    expect(at(uplink, "rach-ConfigCommon setup featureCombinationPreamblesList-r17")).toBeUndefined();
  });

  it("splits the preambles where both kinds share occasions", () => {
    const { common, rach, says } = read(mixed(0, { prach: { ...prach, preambleIndex: 46 } }));
    expect(says("error")).toEqual([]);
    expect(at(rach, "ssb-perRACH-OccasionAndCB-PreamblesPerSSB")).toEqual({ one: "n44" });
    expect(at(common, "uplinkConfigCommon-v1700 initialUplinkBWP-RedCap-r17 rach-ConfigCommon setup featureCombinationPreamblesList-r17")).toEqual([
      { "featureCombination-r17": { "redCap-r17": "true" }, "startPreambleForThisPartition-r17": 44, "numberOfPreamblesPerSSB-ForThisPartition-r17": 20 },
    ]);
    expect(read(mixed(0, { prach: { ...prach, preambleIndex: 2 } })).says("error").join()).toContain("They send 2, and normal devices 3");
    // Every preamble that is sent counts, and not only the usual ones.
    const occasion = prachSpansForSlot({ ...mixed(0), prach }, 19)[0];
    expect(at(read(mixed(0, { prach: withPreamble({ ...prach, preambleIndex: 46 }, [occasion], 21) })).rach, "ssb-perRACH-OccasionAndCB-PreamblesPerSSB")).toEqual({ one: "n20" });
    expect(read(mixed(0, { prach: withPreamble({ ...prach, preambleIndex: 46 }, [occasion], 2) })).says("error").join()).toContain("They send 2, 46, and normal devices 3");
  });

  it("gives their part all common search spaces if it has CORESET 0, with numbers of their own", () => {
    const { control, dl: downlink } = read(mixed(0, {}, { slots: { 13: [pdcch("Type2")] } }));
    const theirs = at(downlink, "initialDownlinkBWP-RedCap-r17 pdcch-ConfigCommon setup") as Asn1Value;
    const numbers = (config: Asn1Value) => (at(config, "commonSearchSpaceList") as Asn1Value[]).map((s) => at(s, "searchSpaceId"));
    expect(numbers(control)).toContain(7);
    expect(numbers(theirs)).toHaveLength(2);
    expect(numbers(theirs).filter((n) => numbers(control).includes(n))).toEqual([]);
    expect(numbers(theirs)).toContain(at(theirs, "pagingSearchSpace"));
    expect(at(theirs, "searchSpaceSIB1")).toBe(0);
    // The same place as in PCCH-Config.
    expect(at(theirs, "firstPDCCH-MonitoringOccasionOfPO sCS30KHZoneT-SCS15KHZhalfT")).toEqual([13]);
  });

  it("has only random access in a part without CORESET 0, and needs a CORESET there", () => {
    const { dl: downlink, says } = read(mixed(58));
    expect(says("warning").join()).toContain("neither CORESET 0 nor another CORESET");
    const theirs = at(downlink, "initialDownlinkBWP-RedCap-r17 pdcch-ConfigCommon setup") as Asn1Value;
    expect([at(theirs, "searchSpaceSIB1"), at(theirs, "pagingSearchSpace"), at(theirs, "ra-SearchSpace")]).toEqual([undefined, undefined, undefined]);
    const response = pdcch("Type1", { coreset0: false, coresetId: 4, searchSpaceId: 9 }, { bwpId: "DL-r", coresetId: undefined, startRb: 2, numRb: 24 });
    const with4 = at(read(mixed(58, {}, { slots: { 3: [response] } })).dl, "initialDownlinkBWP-RedCap-r17 pdcch-ConfigCommon setup") as Asn1Value;
    expect([at(with4, "commonControlResourceSet controlResourceSetId"), at(with4, "ra-SearchSpace")]).toEqual([4, 9]);
  });
});

describe("SSBs in groups of eight (above 24.25 GHz)", () => {
  const fr2 = { mu: 3 as const, nRB: 66, bandwidthMHz: 100, carrierFreqMHz: 28_000.08, duplexMode: "TDD" as const, tddPattern: { periodicityMs: 5, nrofDownlinkSlots: 38, nrofDownlinkSymbols: 0, nrofUplinkSlots: 2, nrofUplinkSymbols: 0 } };
  const burst = (...sent: number[]) => read(cell({ config: fr2, ssb: { positionsInBurst: Array.from({ length: 64 }, (_, i) => sent.includes(i)) } }));

  it("names the groups and what each has", () => {
    expect(at(burst(0, 3, 16, 19).common, "ssb-PositionsInBurst")).toEqual({ inOneGroup: "10010000", groupPresence: "10100000" });
    expect(burst(0, 3, 16, 19).says("warning")).toEqual([]);
  });

  it("warns where groups differ, which SIB1 cannot say", () => {
    expect(at(burst(0, 9).common, "ssb-PositionsInBurst")).toEqual({ inOneGroup: "11000000", groupPresence: "11000000" });
    expect(burst(0, 9).says("warning").join()).toContain("names more SSBs than are sent");
  });
});

describe("room for SIB1 in its PDSCH", () => {
  /** SIB1 beside its SSB, with two symbols for its PDSCH: 18 resource elements a block, one DM-RS symbol being half free. */
  const beside = (nRb: number, more: Cell = {}): Waveform => {
    const wf = cell({
      config: { mu: 3, nRB: 132, bandwidthMHz: 200, carrierFreqMHz: 28_000.08, duplexMode: "TDD", tddPattern: { periodicityMs: 5, nrofDownlinkSlots: 38, nrofDownlinkSymbols: 0, nrofUplinkSlots: 2, nrofUplinkSymbols: 0 } },
      ssb: { startRb: 60, positionsInBurst: Array.from({ length: 64 }, (_, i) => i < 2) }, ...more,
    });
    const row = coreset0Rows(wf.config, wf.ssb).find((r) => r.muxPattern === 3 && r.nRb === nRb)!;
    return { ...wf, si: { ...wf.si, sib1: withCoreset0(wf.config, wf.si.sib1, row) } };
  };
  const tooLong = (wf: Waveform) => validateWaveform(wf).findings.filter((f) => f.severity === "error" && f.message.includes("transport block holds"));

  it("raises the MCS where that is enough, and no further than needed", () => {
    const wf = beside(24);
    const bits = builtSib1(wf)!.hex.length * 4;
    expect(tooLong(wf).length).toBeGreaterThan(0);
    const { template } = withRoomForSib1(wf).si.sib1;
    // 24 blocks of 18 elements with QPSK. TS 38.214 Table 5.1.3.1-1 has 449, 526 and 602 / 1024 for MCS 6 to 8.
    const enough = [[6, 449], [7, 526], [8, 602], [9, 679]].find(([, rate]) => (24 * 18 * 2 * rate) / 1024 >= bits)![0];
    expect(template.pdsch).toEqual({ ...wf.si.sib1.template.pdsch, mcs: enough });
    expect(tooLong(withRoomForSib1(wf))).toEqual([]);
  });

  it("takes more blocks after that, and says so where there are none", () => {
    const [dl, ul] = beside(48).bwps;
    const own = (b: Bwp): Bwp => ({ ...b, id: `${b.id}-r`, label: "R0", isInitial: false, isRedCapInitial: true, startRb: 40, numRb: 66 });
    const long: Cell = { bwps: [dl, ul, own(dl), own(ul)] };
    const withRedCap = (wf: Waveform): Waveform => ({ ...wf, config: { ...wf.config, redCap: { rntis: [5] } }, prach: { ...defaultPrachConfig(), enabled: true, configurationIndex: 0, scsKhz: 120 } });
    const wf = withRedCap(beside(48, long));
    const { pdsch } = withRoomForSib1(wf).si.sib1.template;
    expect(pdsch.mcs).toBe(9);
    expect(pdsch.numRb).toBeGreaterThan(24);
    expect(siProblems(wf)).toEqual([]);
    const small = withRedCap(beside(24, long));
    expect(withRoomForSib1(small)).toBe(small);
    expect(siProblems(small).join()).toContain("choose a larger one");
  });

  it("leaves alone what is large enough, and bytes of the author's own", () => {
    const wf = cell();
    expect(withRoomForSib1(wf)).toBe(wf);
    const given: Waveform = { ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, settings: undefined, content: { sib: "SIB1", dataHex: "ab".repeat(300) } } } };
    expect(withRoomForSib1(given)).toBe(given);
    expect(siProblems(given)).toEqual(["SIB1: Payload is 300 bytes but the transport block holds 241. Give it a higher MCS (up to 9) or more resource blocks."]);
  });

  describe("dragging it", () => {
    const wf = cell();
    const inst = wf.slots.flatMap(({ index }) => siInstancesForSlot(wf.config, wf.si, wf.ssb, index)).find((i) => i.kind === "sib1")!;
    const { template } = wf.si.sib1;
    const box = { startSymbol: inst.pdsch.startSymbol, numSymbols: inst.pdsch.numSymbols, startRb: 0, numRb: 24 };
    const after = (wanted: Partial<typeof box>, held = {}) => withRoomForSib1({ ...wf, si: draggedSi(wf, inst, template, { ...box, ...wanted }, held) }).si.sib1.template.pdsch;
    const least = sib1Needs(wf, inst)!.numRb!;

    it("moves an edge, and stops where SIB1 no longer fits", () => {
      expect(after({ numRb: 20 })).toMatchObject({ startRb: 0, numRb: 20 });
      expect(least).toBeGreaterThan(1);
      expect(after({ numRb: 1 })).toMatchObject({ startRb: 0, numRb: least });
      // Pulled at from below, its other end stays.
      expect(after({ startRb: 23, numRb: 1 }, { endRb: true })).toMatchObject({ startRb: 24 - least, numRb: least });
    });

    it("stays in CORESET 0", () => {
      expect(after({ startRb: 9, numRb: 20 })).toMatchObject({ startRb: 4, numRb: 20 });
      expect(after({ startRb: -3, numRb: 20 })).toMatchObject({ startRb: 0, numRb: 20 });
    });

    it("goes to the nearest symbols that a grant can say", () => {
      const at = (startSymbol: number, end: number, held = {}) => after({ startSymbol, numSymbols: end - startSymbol }, held).symbols?.[0];
      expect([box.startSymbol, box.numSymbols]).toEqual([2, 12]);
      expect(at(2, 14)).toBeUndefined();
      expect(at(2, 11, { startSymbol: true })).toEqual([2, 9]);
      expect(at(5, 14, { endSymbol: true })).toEqual([5, 7]);
      // As far from 2+12 as from 2+10: the one it is pulled to.
      expect(at(2, 13, { startSymbol: true })).toEqual([2, 10]);
    });

    it("stays as long as it is when all of it moves", () => {
      const short = draggedSi(wf, inst, template, { ...box, numSymbols: 4 }, { startSymbol: true });
      const move = (startSymbol: number) => draggedSi({ ...wf, si: short }, inst, short.sib1.template, { ...box, startSymbol, numSymbols: 4 }, {}).sib1.template.pdsch.symbols?.[0];
      expect([2, 3, 5, 7, 9, 10].map(move)).toEqual([[2, 4], [4, 4], [4, 4], [8, 4], [9, 4], [9, 4]]);
    });

    it("begins from the settings at the start of the drag, and not from what it was made on the way", () => {
      const narrow = { ...wf, si: draggedSi(wf, inst, template, { ...box, numRb: 1 }, {}) };
      expect(draggedSi(withRoomForSib1(narrow), inst, template, box, {})).toEqual(wf.si);
    });
  });

  it("does the same for a transmission with settings of its own", () => {
    const wf = cell();
    const { template } = wf.si.sib1;
    const low = { ...template, pdsch: { ...template.pdsch, numRb: 4, mcs: 0 } };
    const changed = withRoomForSib1({ ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, overrides: { 0: low } } } }).si.sib1;
    expect(changed.template).toBe(template);
    expect(changed.overrides[0].pdsch.mcs).toBeGreaterThan(0);
  });

  it("only has QPSK, as everything for all devices (TS 38.214 §5.1.3.1)", () => {
    const wf = cell();
    const { sib1 } = wf.si;
    const fast: Waveform = { ...wf, si: { ...wf.si, sib1: { ...sib1, template: { ...sib1.template, pdsch: { ...sib1.template.pdsch, mcs: 12, numRb: 10 } } } } };
    expect(siProblems(fast).join()).toContain("above QPSK");
  });
});

describe("SIB1 as bytes of the author's own", () => {
  const given = (wf: Waveform): Waveform => ({ ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, settings: undefined, content: { sib: "SIB1", dataHex: "c0ffee" } } } });

  it("is sent as it is", () => {
    const wf = given(cell());
    expect(builtSib1(wf)).toBeNull();
    expect(withBuiltSib1(wf)).toBe(wf);
    expect(fapiProjection(wf).slots.flatMap((s) => s.txData.pdus).find((p) => p.RNTI === 0xffff)!.payloadHex).toMatch(/^c0ffee(00)*$/);
  });

  it("is what documents from before have, and stays that", () => {
    const { waveform } = parseWaveformDocument(serializeWaveformJson(given(cell())));
    expect(waveform!.si.sib1.settings).toBeUndefined();
    expect(waveform!.si.sib1.content.dataHex).toBe("c0ffee");
    expect(parseWaveformDocument(serializeWaveformJson(cell({ settings: { mcc: "310" } }))).waveform!.si.sib1.settings!.mcc).toBe("310");
  });

  it("is nothing to build where SIB1 is off or has no CORESET 0", () => {
    const wf = cell();
    expect(builtSib1({ ...wf, si: { ...wf.si, sib1: { ...wf.si.sib1, enabled: false } } })).toBeNull();
    expect(builtSib1({ ...wf, ssb: { ...wf.ssb, enabled: false } })).toBeNull();
  });
});
