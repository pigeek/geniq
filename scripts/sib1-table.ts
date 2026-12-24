// What SIB1 is for many cells, as bytes and as what they mean, for ocudu to read: tests/fixtures/tables/sib1.json.

import type { Asn1Value } from "../src/domain/asn1";
import { TDD_PERIODICITIES } from "../src/domain/nr";
import { defaultParams, type ParamMap } from "../src/domain/channelParams";
import { initialBwp } from "../src/domain/redcap";
import { CORESET_0, DEFAULT_SIB1_SETTINGS, defaultSiConfig, defaultSiMessage, siWindowSlots, type Sib1Settings } from "../src/domain/si";
import { builtSib1 } from "../src/domain/sib1";
import type { ChannelAllocation, Waveform } from "../src/domain/types";

interface Row {
  name: string;
  hex: string;
  value: Asn1Value;
}

/** The same cell with SIB1 on. */
function sending(wf: Waveform, settings: Partial<Sib1Settings> = {}): Waveform {
  const si = wf.si.sib1.enabled ? wf.si : defaultSiConfig(wf.config);
  const dl = initialBwp(wf.bwps, "DL")!;
  return {
    ...wf,
    ssb: wf.ssb.enabled ? wf.ssb : { ...wf.ssb, enabled: true, startRb: dl.startRb, kSsb: 0, positionsInBurst: [true, false, true] },
    si: { ...si, sib1: { ...si.sib1, enabled: true, settings: { ...DEFAULT_SIB1_SETTINGS, ...si.sib1.settings, ...settings } } },
  };
}

/** The PDCCHs of the cell with other parameters. */
const withControl = (wf: Waveform, change: (pdcch: ChannelAllocation) => Partial<ChannelAllocation>): Waveform => ({
  ...wf,
  slots: wf.slots.map((slot) => ({ ...slot, allocations: slot.allocations.map((a) => (a.type === "PDCCH" ? { ...a, ...change(a) } : a)) })),
});

/** The cells are test signals. `sib1` has something to say in each part of SIB1. */
export function sib1Table(cells: { file: string; waveform: Waveform }[]): Row[] {
  const cell = (name: string) => cells.find(({ file }) => file === `${name}.json`)!.waveform;
  const [everything, tdd] = [cell("sib1"), cell("full-band-64qam-ssb-si")];
  const rows: Row[] = [];
  const add = (name: string, wf: Waveform) => {
    const built = builtSib1(wf);
    if (built?.hex) rows.push({ name, hex: built.hex, value: built.value });
  };
  for (const { file, waveform } of cells) add(file, sending(waveform));

  const each = <K extends keyof Sib1Settings>(key: K, values: Sib1Settings[K][]) =>
    values.forEach((v) => add(`${key} ${JSON.stringify(v)}`, sending(everything, { [key]: v })));
  each("mcc", ["999", "000"]);
  each("mnc", ["99", "000", "987"]);
  each("trackingAreaCode", [0, 2 ** 24 - 1]);
  each("cellIdentity", [0, 2 ** 36 - 1, 2 ** 35]);
  each("band", [1, 512, 1024]);
  each("minLevelDbm", [-140, -44]);
  each("pagingCycle", [32, 64, 128, 256]);
  each("pagingFrames", ["oneT", "halfT", "quarterT", "oneEighthT", "oneSixteenthT"]);
  each("pagingOccasions", [1, 2, 4]);
  each("pucchResource", [0, 15]);
  each("preamblePowerDbm", [-202, -60]);
  each("bars2Rx", [true]);
  each("barsFrequency", [false]);
  each("earlyPaging", [{ occasions: 1, groups: 1, framesAhead: 0 }, { occasions: 4, groups: 2, framesAhead: 16 }]);

  // Paging at times that no default table has, and a Msg3 with transform precoding and group hopping.
  const paging = everything.slots.flatMap((s) => s.allocations).find((a) => a.params.searchSpaceType === "common-Type2")!;
  const access: ChannelAllocation = { ...paging, id: "access", params: { ...paging.params, dciFormat: "0_0", searchSpaceType: "common-Type1", searchSpaceId: 9, cceStart: 4 } };
  const msg3: ChannelAllocation = {
    id: "msg3", type: "PUSCH", bwpId: initialBwp(everything.bwps, "UL")!.id, scheduledBy: access.id, startSymbol: 1, numSymbols: 9, startRb: 3, numRb: 12,
    params: { ...defaultParams("PUSCH"), transformPrecoding: true, dmrsSequenceHopping: "groupHopping", rntiType: "TC-RNTI" },
  };
  const late = everything.slots.map((slot, i) => ({
    ...slot,
    allocations: [
      ...slot.allocations.map((a) => (a.scheduledBy === paging.id ? { ...a, startSymbol: 6, numSymbols: 7, params: { ...a.params, mappingType: "B" } } : a)),
      ...(i === 30 ? [access] : i === 37 ? [msg3] : []),
    ],
  }));
  add("time allocation lists", sending({ ...everything, si: { ...everything.si, messages: [] }, slots: late }));

  const message = defaultSiMessage(tdd.config, "si-1");
  for (const w of siWindowSlots(tdd.config.mu)) {
    const wf = sending(tdd);
    add(`window of ${w} slots`, { ...wf, si: { ...wf.si, messages: [["SIB2", "SIB3"], ["SIB6", "SIB7", "SIB8"], ["SIB9"]].map((sibs, i) => ({ ...message, id: `si-${i}`, sibs, siWindowLengthSlots: w, siPeriodicityFrames: 512 })) } });
  }
  for (const periodicityMs of TDD_PERIODICITIES) {
    const pattern = { periodicityMs, nrofDownlinkSlots: 0, nrofDownlinkSymbols: 9, nrofUplinkSlots: 0, nrofUplinkSymbols: 3 };
    add(`TDD period of ${periodicityMs} ms`, sending({ ...tdd, config: { ...tdd.config, tddPattern: pattern } }));
    add(`TDD period of ${periodicityMs} ms twice`, sending({ ...tdd, config: { ...tdd.config, tddPattern: pattern, tddPattern2: { ...pattern, nrofDownlinkSymbols: 13, nrofUplinkSymbols: 0 } } }));
  }
  for (const periodicityMs of [5, 10, 20, 40, 80, 160] as const) add(`SSB every ${periodicityMs} ms`, sending({ ...tdd, ssb: { ...tdd.ssb, periodicityMs } }));

  const shared = cell("beyond-ocudu/ssb-shared-30khz");
  for (const semiStaticPeriodMs of [1, 2, 2.5, 4, 5, 10] as const) {
    add(`channel access every ${semiStaticPeriodMs} ms`, sending({ ...shared, config: { ...shared.config, sharedSpectrum: { ...shared.config.sharedSpectrum, semiStatic: true } } }, { semiStaticPeriodMs }));
  }
  for (const [name, windows] of [["beyond-ocudu/ssb-shared-30khz", [0.5, 1, 2, 3, 4, 5]], ["fr2-2/120khz-shared", [0.125, 0.25, 0.5, 0.75, 1, 1.25]]] as const) {
    for (const discoveryWindowMs of windows) add(`${name}, SSBs within ${discoveryWindowMs} ms`, sending({ ...cell(name), ssb: { ...cell(name).ssb, discoveryWindowMs } }));
  }

  // Search spaces that last longer or come more seldom, with groups of slots at 480 and 960 kHz.
  for (const [name, group] of [["fr2-2/480khz", 4], ["fr2-2/960khz", 8]] as const) {
    for (const [period, offset, duration] of [[1, 0, 1], [group, 1, 1], [32, group, 2 * group], [64, 2 * group + 1, 2], [5120, 0, group], [20480, 8, 1]]) {
      const base = sending(cell(name));
      const pdcch: ChannelAllocation = {
        id: "paging", type: "PDCCH", coresetId: CORESET_0, bwpId: base.bwps[0].id, startSymbol: 0, numSymbols: 2, startRb: 0, numRb: 24,
        params: {
          ...defaultParams("PDCCH"), dciFormat: "1_0", searchSpaceType: "common-Type2", searchSpaceId: 7, coreset0: true,
          monitoringPeriodicitySlots: period, monitoringOffsetSlots: offset, searchSpaceDuration: duration,
        },
      };
      const [first, ...rest] = base.slots;
      add(`${name}, paging every ${period} slots from ${offset} for ${duration}`, { ...base, slots: [{ ...first, allocations: [...first.allocations, pdcch] }, ...rest] });
    }
  }
  // Paging late in its frame, and in a CORESET of its own.
  const paged = (params: ParamMap) => (a: ChannelAllocation) => (a.params.searchSpaceType === "common-Type2" ? { params: { ...a.params, ...params } } : {});
  add("one paging occasion, late", sending(withControl(everything, paged({ monitoringPeriodicitySlots: 1, monitoringOffsetSlots: 0, searchSpaceDuration: 1 })), { pagingOccasions: 1 }));
  add("paging in a CORESET of its own", sending(withControl(everything, (a) =>
    a.params.searchSpaceType === "common-Type2"
      ? { coresetId: "own", startRb: 49, numRb: 18, params: { ...a.params, coreset0: false, coresetId: 3, coresetRb: 18, cceRegMappingType: "interleaved", regBundleSize: 6, interleaverSize: 3, shiftIndex: 40, pdcchDmrsScramblingId: 900 } }
      : {},
  )));
  return rows;
}
