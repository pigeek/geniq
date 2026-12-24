import { describe, expect, it } from "vitest";
import { fapiProjection, type FapiPdcchPdu, type FapiPdschPdu, type FapiSlot } from "./fapi";
import { counterUid } from "./fixtures";
import { pdcchInSlot } from "./grants";
import { slotsPerFrame, type DuplexMode, type Mu } from "./nr";
import { buildPreset, chosenGroups, PRESETS, PRESET_NUMEROLOGIES, presetBandwidths, presetById, type PresetCarrier, referenceSlot } from "./presets";
import { validateWaveform } from "./validate";

const build = (id: string, duplexMode: DuplexMode, mu: Mu, bandwidthMHz: number) => buildPreset(presetById(id)!, { duplexMode, mu, bandwidthMHz }, counterUid());
const pdschs = (slot: FapiSlot) => slot.dlTti.pdus.filter((p): p is FapiPdschPdu => p.pduType === "PDSCH");
const pdcchs = (slot: FapiSlot) => slot.dlTti.pdus.filter((p): p is FapiPdcchPdu => p.pduType === "PDCCH");
const ofRnti = (slot: FapiSlot, rnti: number) => pdschs(slot).filter((p) => p.RNTI === rnti);

describe("the catalogue", () => {
  it("has the ten test models, one of them with two layers too, and four reference channels", () => {
    expect(PRESETS.map((p) => p.name)).toEqual([
      "NR-FR1-TM1.1", "NR-FR1-TM1.1, two layers", "NR-FR1-TM1.2", "NR-FR1-TM2", "NR-FR1-TM2a", "NR-FR1-TM2b",
      "NR-FR1-TM3.1", "NR-FR1-TM3.1a", "NR-FR1-TM3.1b", "NR-FR1-TM3.2", "NR-FR1-TM3.3",
      "Downlink RMC, QPSK 1/3", "Downlink RMC, 64QAM 3/4", "Downlink RMC, 256QAM 4/5", "Downlink RMC, 1024QAM 0.78",
    ]);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
  });

  it("builds something valid for the smallest, a middle and the largest carrier of every kind", () => {
    for (const preset of PRESETS) {
      for (const duplexMode of ["FDD", "TDD"] as const) {
        for (const mu of PRESET_NUMEROLOGIES) {
          const all = presetBandwidths({ duplexMode, mu });
          for (const bandwidthMHz of [all[0], all[3], all.at(-1)!]) {
            const carrier: PresetCarrier = { duplexMode, mu, bandwidthMHz };
            const { findings, generatable } = validateWaveform(buildPreset(preset, carrier, counterUid()));
            const serious = findings.map((f) => `${f.field}: ${f.message}`);
            expect([...new Set(serious)], `${preset.name} at ${JSON.stringify(carrier)}`).toEqual([]);
            expect(generatable).toBe(true);
          }
        }
      }
    }
  }, 30_000);
});

describe("Contents", () => {
  it.each(PRESETS.map((p) => [p.name, p] as const))("has every PDSCH of %s under the PDCCH of its slot", (_, preset) => {
    for (const duplexMode of ["FDD", "TDD"] as const) {
      const { slots } = buildPreset(preset, { duplexMode, mu: 1, bandwidthMHz: 20 }, counterUid());
      const pdschs = slots.flatMap((slot) => slot.allocations.filter((a) => a.type === "PDSCH").map((a) => ({ slot, under: pdcchInSlot(slots, slot, a) })));
      expect(pdschs.length).toBeGreaterThan(0);
      for (const { slot, under } of pdschs) expect(under).toBe(slot.allocations.find((a) => a.type === "PDCCH"));
    }
  });
});

describe("test models (TS 38.141-1 §4.9.2)", () => {
  it("last one frame in FDD and two in TDD, without SSB", () => {
    for (const mu of PRESET_NUMEROLOGIES) {
      for (const [duplexMode, frames] of [["FDD", 1], ["TDD", 2]] as const) {
        const wf = build("nr-fr1-tm1-1", duplexMode, mu, 20);
        expect(wf.slots).toHaveLength(frames * slotsPerFrame(mu));
        expect([wf.ssb.enabled, wf.si.sib1.enabled, wf.config.pci]).toEqual([false, false, 1]);
      }
    }
  });

  it("have the downlink of Table 4.9.2.2-1 in TDD", () => {
    for (const [mu, whole, symbols, slots] of [[0, 3, 10, 5], [1, 7, 6, 10], [2, 14, 12, 20]] as const) {
      const projection = fapiProjection(build("nr-fr1-tm1-1", "TDD", mu, 20));
      const lengths = projection.slots.map((slot) => ofRnti(slot, 0)[0]?.NrOfSymbols ?? 0);
      const period = Array.from({ length: slots }, (_, i) => (i < whole ? 14 : i === whole ? symbols : 0));
      expect(lengths).toEqual([period, period, period, period].flat());
    }
  });

  it("have a PDCCH of one CCE on RB 0 to 2, at the level of everything else", () => {
    const [slot] = fapiProjection(build("nr-fr1-tm3-1", "FDD", 1, 100)).slots;
    const [pdcch] = pdcchs(slot);
    expect(pdcch).toMatchObject({ StartSymbolIndex: 0, DurationSymbols: 2, CceRegMappingType: "nonInterleaved", dmrsScramblingId: 1 });
    expect(pdcch.FreqDomainResource).toBe("1".padEnd(45, "0"));
    expect(pdcch.dci).toHaveLength(1);
    expect(pdcch.dci[0]).toMatchObject({ CceIndex: 0, AggregationLevel: 1, ScramblingId: 1, ScramblingRNTI: 0, powerControlOffsetSSDb: 0, Payload: "", pn23Start: 0 });
  });

  it("have the PDSCH of Tables 4.9.2.2-3 and -4", () => {
    const [slot] = fapiProjection(build("nr-fr1-tm3-1a", "FDD", 1, 100)).slots;
    for (const pdu of pdschs(slot)) {
      expect(pdu).toMatchObject({
        mappingType: "A", dmrsTypeAPosition: 2, dmrsConfigType: 1, numFrontLoadDmrsSymbols: 1, dlDmrsSymbPos: "00100000000100",
        // Data and DM-RS at the same level is what one CDM group without data gives (TS 38.214 Table 4.1-1).
        numDmrsCdmGrpsNoData: 1, dmrsPorts: 1, nIdPdsch: 1, dlDmrsScramblingId: 1, SCID: 0, modulation: "256QAM", powerControlOffsetSSDb: 0, TBSize: 0,
      });
      // Nothing is taken from it for the empty half of the CORESET.
      expect(pdu.rateMatchPatterns).toEqual([]);
    }
    expect(ofRnti(slot, 0)[0]).toMatchObject({ StartSymbolIndex: 0, NrOfSymbols: 14, rbStart: 3, rbSize: 270, resourceAlloc: 1 });
    expect(ofRnti(slot, 2)[0]).toMatchObject({ StartSymbolIndex: 2, NrOfSymbols: 12, rbStart: 0, rbSize: 3, resourceAlloc: 1 });
    expect(slot.txData.pdus).toEqual([]);
  });

  it("have the modulations of their clauses", () => {
    const used = (id: string) => Object.fromEntries(pdschs(fapiProjection(build(id, "FDD", 1, 100)).slots[0]).map((p) => [p.RNTI, p.modulation]));
    expect(used("nr-fr1-tm1-1")).toEqual({ 0: "QPSK", 2: "QPSK" });
    expect(used("nr-fr1-tm1-2")).toEqual({ 0: "QPSK", 1: "QPSK", 2: "QPSK" });
    expect(used("nr-fr1-tm2")).toEqual({ 2: "64QAM" });
    expect(used("nr-fr1-tm2a")).toEqual({ 2: "256QAM" });
    expect(used("nr-fr1-tm2b")).toEqual({ 2: "1024QAM" });
    expect(used("nr-fr1-tm3-1")).toEqual({ 0: "64QAM", 2: "64QAM" });
    expect(used("nr-fr1-tm3-1a")).toEqual({ 0: "256QAM", 2: "256QAM" });
    expect(used("nr-fr1-tm3-1b")).toEqual({ 0: "1024QAM", 2: "1024QAM" });
    expect(used("nr-fr1-tm3-2")).toEqual({ 0: "QPSK", 1: "16QAM", 2: "QPSK" });
    expect(used("nr-fr1-tm3-3")).toEqual({ 0: "QPSK", 1: "QPSK", 2: "QPSK" });
  });

  it("send the two layers of TM1.1 on ports 1000 and 1001", () => {
    for (const pdu of pdschs(fapiProjection(build("nr-fr1-tm1-1-two-layers", "FDD", 1, 20)).slots[0])) {
      expect(pdu).toMatchObject({ nrOfLayers: 2, dmrsPorts: 0b11, numDmrsCdmGrpsNoData: 1 });
    }
  });

  it("move the only block of TM2 with the slot, anew in each frame", () => {
    const starts = fapiProjection(build("nr-fr1-tm2", "TDD", 1, 100)).slots.map((slot) => pdschs(slot)[0]?.rbStart);
    const [a, b, c] = [0, 136, 272];
    // Slot 7 of ten has 6 downlink symbols and slots 8 and 9 none. Slot 20 is slot 0 of the second frame.
    expect(starts.slice(0, 24)).toEqual([a, b, c, a, b, c, a, b, undefined, undefined, b, c, a, b, c, a, b, c, undefined, undefined, a, b, c, a]);
    for (const slot of fapiProjection(build("nr-fr1-tm2", "FDD", 0, 5)).slots) {
      expect(pdschs(slot)).toHaveLength(1);
      expect(pdschs(slot)[0]).toMatchObject({ rbSize: 1, StartSymbolIndex: 2, rbStart: [0, 12, 24][slot.Slot % 3], powerControlOffsetSSDb: 0 });
    }
  });

  it("choose the groups of the formula, worked out by hand", () => {
    // 270 blocks from RB 3 in groups of 16: A = 273, 17 whole ones. 40 % is 6 groups, 60 % 10, but no more than 9 fit.
    expect(chosenGroups(273, 40)).toEqual([1, 3, 5, 7, 9, 16]);
    expect(chosenGroups(273, 50)).toEqual([1, 3, 5, 7, 9, 11, 13, 16]);
    expect(chosenGroups(273, 60)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 16]);
    // 22 blocks in groups of 2: A = 23, 11 whole ones.
    expect(chosenGroups(25, 40)).toEqual([1, 3, 5, 10]);
    // 8 blocks in groups of 2: A = 9, 4 whole ones, and 40 % is a single group.
    expect(chosenGroups(11, 40)).toEqual([3]);
  });

  it("keep the power of the whole carrier when some groups have another one", () => {
    for (const [id, chosen, db] of [["nr-fr1-tm1-2", 0, 3], ["nr-fr1-tm3-2", 1, -3], ["nr-fr1-tm3-3", 1, -6]] as const) {
      for (const [mu, bandwidthMHz, nRB] of [[0, 5, 25], [1, 100, 273], [2, 10, 11], [1, 40, 106]] as const) {
        const [slot] = fapiProjection(build(id, "FDD", mu, bandwidthMHz)).slots;
        const [mine] = ofRnti(slot, chosen);
        const [rest] = ofRnti(slot, 1 - chosen);
        expect(mine).toMatchObject({ powerControlOffsetSSDb: db, resourceAlloc: 0, BWPStart: 3, BWPSize: nRB - 3, StartSymbolIndex: 0 });
        expect(mine.rbSize + rest.rbSize).toBe(nRB - 3);
        expect(mine.rbSize % mine.rbgSize!).toBe(0);
        const power = [mine, rest].reduce((sum, p) => sum + p.rbSize * 10 ** (p.powerControlOffsetSSDb / 10), 0);
        expect(power).toBeCloseTo(nRB - 3, 9);
        // No group is in both.
        expect([...mine.rbBitmap!].every((bit, i) => bit !== rest.rbBitmap![i])).toBe(true);
      }
    }
  });

  it("continue the test sequence from slot to slot and start it anew in each frame", () => {
    const { slots } = fapiProjection(build("nr-fr1-tm3-1", "TDD", 1, 100));
    // 270 blocks with 14 symbols, less 6 elements on each of two DM-RS symbols, 6 bits each.
    const whole = 270 * (14 * 12 - 2 * 6) * 6;
    const starts = slots.map((slot) => ofRnti(slot, 0)[0]?.pn23Start);
    expect(starts.slice(0, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((n) => n * whole));
    // The special slot has 6 symbols, one of them with DM-RS.
    const special = 270 * (6 * 12 - 6) * 6;
    expect(starts.slice(8, 12)).toEqual([undefined, undefined, 7 * whole + special, 8 * whole + special]);
    expect(starts[20]).toBe(0);
    expect(slots.slice(0, 3).map((slot) => ofRnti(slot, 2)[0].pn23Start)).toEqual([0, 1, 2].map((n) => n * 3 * (12 * 12 - 2 * 6) * 6));
    expect([0, 1, 2, 10, 20].map((n) => pdcchs(slots[n])[0].dci[0].pn23Start)).toEqual([0, 108, 216, 8 * 108, 0]);
  });
});

describe("downlink reference channels (TS 38.101-1 Annex A.3)", () => {
  // Bandwidth in MHz: transport block and channel bits per slot, for QPSK, 64QAM, 256QAM and 1024QAM.
  const TABLES: Record<number, Record<number, [number, number][]>> = {
    0: {
      5: [[1672, 5400], [12296, 16200], [16896, 21600], [21000, 27000]],
      10: [[3368, 11232], [25608, 33696], [34816, 44928], [44040, 56160]],
      15: [[5120, 17064], [38936, 51192], [53288, 68256], [67584, 85320]],
      20: [[6912, 22896], [52224, 68688], [71688, 91584], [90176, 114480]],
      25: [[8712, 28728], [64552, 86184], [90176, 114912], [112648, 143640]],
      30: [[10504, 34560], [77896, 103680], [108552, 138240], [135296, 172800]],
      40: [[14088, 46656], [106576, 139968], [143400, 186624], [184424, 233280]],
      50: [[17424, 58320], [131176, 174960], [180376, 233280], [229576, 291600]],
    },
    1: {
      5: [[736, 2376], [5376, 7128], [7424, 9504], [9224, 11880]],
      10: [[1608, 5184], [11784, 15552], [16136, 20736], [20496, 25920]],
      20: [[3368, 11016], [25104, 33048], [33816, 44064], [43032, 55080]],
      40: [[6912, 22896], [52224, 68688], [71688, 91584], [90176, 114480]],
      60: [[10504, 34992], [79896, 104976], [108552, 139968], [139376, 174960]],
      80: [[14088, 46872], [106576, 140616], [147576, 187488], [184424, 234360]],
      100: [[17928, 58968], [135296, 176904], [184424, 235872], [233608, 294840]],
    },
    2: {
      10: [[736, 2376], [5376, 7128], [7424, 9504], [9224, 11880]],
      15: [[1192, 3888], [8712, 11664], [12040, 15552], [15368, 19440]],
      25: [[2024, 6696], [15112, 20088], [21000, 26784], [26120, 33480]],
      50: [[4224, 14040], [31752, 42120], [44040, 56160], [55304, 70200]],
      70: [[6016, 20088], [45096, 60264], [62504, 80352], [79896, 100440]],
      100: [[8712, 29160], [65576, 87480], [90176, 116640], [114776, 145800]],
    },
  };
  const CHANNELS = [["dl-rmc-qpsk", 4, 2], ["dl-rmc-64qam", 24, 6], ["dl-rmc-256qam", 23, 8], ["dl-rmc-1024qam", 23, 10]] as const;

  it("have the transport blocks and channel bits of the tables", () => {
    for (const [mu, rows] of Object.entries(TABLES)) {
      for (const [bandwidth, expected] of Object.entries(rows)) {
        for (const [i, [id, mcsIndex, qamModOrder]] of CHANNELS.entries()) {
          const projection = fapiProjection(build(id, "FDD", Number(mu) as Mu, Number(bandwidth)));
          const [pdu] = pdschs(projection.slots.find((slot) => pdschs(slot).length)!);
          const elements = (pdu.NrOfSymbols - [...pdu.dlDmrsSymbPos].filter((bit) => bit === "1").length) * 12;
          expect([pdu.TBSize, pdu.rbSize * elements * pdu.qamModOrder], `${id} ${mu} ${bandwidth} MHz`).toEqual(expected[i]);
          expect(pdu).toMatchObject({ mcsIndex, qamModOrder, StartSymbolIndex: 2, NrOfSymbols: 12, dlDmrsSymbPos: "00100001000100", numDmrsCdmGrpsNoData: 2 });
        }
      }
    }
  });

  it("send the PDSCH in the slots of the tables", () => {
    const slots = (duplexMode: DuplexMode, mu: Mu) => Array.from({ length: slotsPerFrame(mu) }, (_, i) => i).filter((i) => referenceSlot({ duplexMode, mu }, i));
    expect(slots("FDD", 0)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(slots("TDD", 0)).toEqual([2, 5, 6, 7]);
    expect([slots("FDD", 1).length, slots("FDD", 2).length]).toEqual([17, 36]);
    expect(slots("TDD", 1)).toEqual([3, 4, 5, 6, 10, 11, 12, 13, 14, 15, 16]);
    expect([slots("TDD", 2).length, slots("TDD", 2)[0], slots("TDD", 2)[10]]).toEqual([24, 4, 20]);
  });

  it("send an SSB in slot 0 of each frame and tracking signals in two slots of every 20 ms", () => {
    for (const [mu, first] of [[0, 0], [1, 1], [2, 2]] as const) {
      const { slots } = fapiProjection(build("dl-rmc-qpsk", "TDD", mu, 20));
      const having = (type: string) => slots.filter((slot) => slot.dlTti.pdus.some((p) => p.pduType === type)).map((slot) => slot.absoluteSlot);
      expect(having("SSB")).toEqual([0, slotsPerFrame(mu)]);
      expect(having("CSI-RS")).toEqual([first, first + 1]);
      const trs = slots[first].dlTti.pdus.filter((p) => p.pduType === "CSI-RS");
      expect(trs.map((p) => [p.SymbL0, p.FreqDensity, p.CDMType, p.StartRB])).toEqual([[6, "three", "noCDM", 0], [10, "three", "noCDM", 0]]);
    }
  });

  it("use as many HARQ processes as Tables A.3.2.1-1 and A.3.3.1-1 give", () => {
    const processes = (duplexMode: DuplexMode, mu: Mu) => {
      const used = fapiProjection(build("dl-rmc-qpsk", duplexMode, mu, 20)).slots.flatMap(pdschs).map((p) => p.harqProcessId);
      return [new Set(used).size, used[0], used[1]];
    };
    expect(processes("FDD", 1)).toEqual([4, 0, 1]);
    expect(processes("TDD", 0)).toEqual([8, 0, 1]);
    expect(processes("TDD", 1)).toEqual([8, 0, 1]);
    expect(processes("TDD", 2)).toEqual([16, 0, 1]);
  });
});
