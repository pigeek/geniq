import { describe, expect, it } from "vitest";
import { makeAlloc, makeBwps, makeConfig, makeSlot } from "./fixtures";
import { defaultParams } from "./channelParams";
import { fapiCellConfig, fapiProjection, type FapiPuschPdu } from "./fapi";
import { defaultPrachConfig } from "./prach";
import { defaultSiConfig } from "./si";
import type { ChannelAllocation, Waveform, WaveformConfig } from "./types";
import { mcsInfo } from "./scheduling";
import { validateWaveform } from "./validate";
import {
  betaOffset,
  cgUciBits,
  codeBlockBits,
  isTransformPrecodingSize,
  puschDmrs,
  puschIsPi2Bpsk,
  slotHops,
  puschPortTable,
  puschPtrsPorts,
  puschPtrsRatioDb,
  splitUci,
  transformPtrsPositions,
  uciPlaces,
  uciSizes,
} from "./pusch";

type Params = ChannelAllocation["params"];

function pusch(params: Params = {}, patch: Partial<ChannelAllocation> = {}): ChannelAllocation {
  return makeAlloc("PUSCH", { numRb: 20, ...patch, params: { ...defaultParams("PUSCH"), ...params } });
}

function waveform(allocations: ChannelAllocation[], config: Partial<WaveformConfig> = {}): Waveform {
  const cfg = makeConfig(config);
  return {
    config: cfg,
    bwps: makeBwps(cfg),
    slots: [makeSlot(0, cfg.duplexMode === "FDD" ? "D" : "U", allocations)],
    ssb: { enabled: false, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0 },
    si: defaultSiConfig(cfg),
    prach: defaultPrachConfig(), coresets: [],
  } as Waveform;
}

const problems = (params: Params, patch: Partial<ChannelAllocation> = {}, config: Partial<WaveformConfig> = {}) =>
  validateWaveform(waveform([pusch(params, patch)], config)).findings.filter((f) => f.severity === "error").map((f) => f.field);

describe("PUSCH antenna ports (TS 38.212 §7.3.1.1.2)", () => {
  it("has the rows of Tables 7.3.1.1.2-6 to -23", () => {
    const sizes = (type: number, dmrsMaxLength: number) =>
      [1, 2, 3, 4].map((numLayers) => puschPortTable({ dmrsType: type, dmrsMaxLength, numLayers }).length);
    expect(sizes(1, 1)).toEqual([6, 4, 1, 1]);
    expect(sizes(1, 2)).toEqual([14, 10, 3, 4]);
    expect(sizes(2, 1)).toEqual([12, 7, 3, 2]);
    expect(sizes(2, 2)).toEqual([28, 19, 6, 5]);
    expect(puschPortTable({ transformPrecoding: true, dmrsMaxLength: 1 })).toHaveLength(4);
    expect(puschPortTable({ transformPrecoding: true, dmrsMaxLength: 2 })).toHaveLength(12);
  });

  it("gives low-PAPR DMRS even ports, each with either n_SCID (Tables 7.3.1.1.2-6A and -7A)", () => {
    const lowPapr = { transformPrecoding: true, pi2Bpsk: true, mcs: 0, lowPaprDmrs: true };
    const table = (dmrsMaxLength: number) => puschPortTable({ ...lowPapr, dmrsMaxLength }).map((r) => [r.value, r.ports[0], r.nScid, r.frontLoad]);
    expect(table(1)).toEqual([[0, 0, 0, 1], [1, 0, 1, 1], [2, 2, 0, 1], [3, 2, 1, 1]]);
    expect(table(2)).toEqual([
      ...table(1),
      [4, 0, 0, 2], [5, 0, 1, 2], [6, 2, 0, 2], [7, 2, 1, 2], [8, 4, 0, 2], [9, 4, 1, 2], [10, 6, 0, 2], [11, 6, 1, 2],
    ]);
    expect(puschDmrs({ ...lowPapr, nSCID: 1, dmrsPorts: "4" }).row?.value).toBe(3);
    expect(puschDmrs({ ...lowPapr, dmrsPorts: "2" }).row).toBeNull();
    expect(puschDmrs({ ...lowPapr, mcs: 2, dmrsPorts: "2" }).row?.value).toBe(1); // QPSK, so Table -6
    expect(problems({ ...lowPapr, dmrsPorts: "2" })).toEqual(["dmrsPorts"]);
    expect(problems({ ...lowPapr, dmrsPorts: "4", nSCID: 1 })).toEqual([]);
  });

  it("only assigns ports in the CDM groups without data", () => {
    for (const type of [1, 2]) {
      for (const numLayers of [1, 2, 3, 4]) {
        const table = puschPortTable({ dmrsType: type, dmrsMaxLength: 2, numLayers });
        expect(new Set(table.map((r) => `${r.cdmGroups}/${r.frontLoad}/${r.ports}`)).size).toBe(table.length);
        for (const row of table) {
          expect(row.ports).toHaveLength(numLayers);
          for (const port of row.ports) {
            const perSymbol = type === 1 ? 4 : 6;
            expect(Math.floor((port % perSymbol) / 2)).toBeLessThan(row.cdmGroups);
            expect(port).toBeLessThan(perSymbol * row.frontLoad);
          }
        }
      }
    }
  });

  it("keeps the ports asked for, and says when no row has them", () => {
    expect(puschDmrs({ numLayers: 2, dmrsCdmGroups: 2, dmrsPorts: "5" }).ports).toEqual([0, 2]);
    const unlisted = puschDmrs({ numLayers: 2, dmrsCdmGroups: 2, dmrsPorts: "6" });
    expect(unlisted).toMatchObject({ ports: [1, 2], row: null });
    expect(problems({ numLayers: 2, dmrsCdmGroups: 2, dmrsPorts: "6" })).toEqual(["dmrsPorts"]);
  });
});

describe("transform precoding", () => {
  it("takes 2^a·3^b·5^c resource blocks (TS 38.211 §6.3.1.4)", () => {
    const allowed = Array.from({ length: 30 }, (_, i) => i + 1).filter(isTransformPrecodingSize);
    expect(allowed).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 12, 15, 16, 18, 20, 24, 25, 27, 30]);
    expect(problems({ transformPrecoding: true })).toEqual([]);
    expect(problems({ transformPrecoding: true }, { numRb: 7 })).toEqual(["rbStart/rbSize"]);
  });

  it("puts PT-RS samples where TS 38.211 Table 6.4.1.2.2.2-1 does", () => {
    expect(transformPtrsPositions(2, 2, 96)).toEqual([23, 24, 71, 72]);
    expect(transformPtrsPositions(2, 4, 96)).toEqual([0, 1, 2, 3, 92, 93, 94, 95]);
    expect(transformPtrsPositions(4, 2, 96)).toEqual([11, 12, 35, 36, 59, 60, 83, 84]);
    // Groups 1 and 2 of 4: floor(sM/4) + floor(M/8) + {-2, -1, 0, 1}.
    expect(transformPtrsPositions(4, 4, 96)).toEqual([0, 1, 2, 3, 34, 35, 36, 37, 58, 59, 60, 61, 92, 93, 94, 95]);
    expect(transformPtrsPositions(8, 4, 96)).toHaveLength(32);
  });
});

describe("PT-RS with CP-OFDM (TS 38.214 §6.2.3.1)", () => {
  it("shares the power as Table 6.2.3.1-3", () => {
    const row = (coherence: "full" | "partial" | "non", ports: number, state: number) =>
      [1, 2, 3, 4].map((layers) => puschPtrsRatioDb(layers, coherence, ports, state));
    expect(row("full", 1, 0)).toEqual([0, 3, 4.77, 6]);
    expect(row("partial", 1, 0)).toEqual([0, 0, 0, 3]);
    expect(row("partial", 2, 0)).toEqual([0, 3, 3, 6]);
    expect(row("non", 1, 0)).toEqual([0, 0, 0, 0]);
    expect(row("non", 2, 0)).toEqual([0, 3, 3, 3]);
    expect(row("non", 1, 1)).toEqual([0, 3, 4.77, 6]);
  });

  it("goes with the DM-RS port the DCI names", () => {
    expect(puschPtrsPorts({ numLayers: 4, ptrsAssociation: 2 }, [0, 1, 2, 3])).toEqual([{ port: 0, dmrsPort: 2 }]);
    // Two ports: the first bit chooses among the layers of PT-RS port 0, the second among those of port 1.
    const two = { numLayers: 4, ptrsPorts: 2 };
    expect(puschPtrsPorts({ ...two, ptrsAssociation: 0 }, [0, 1, 2, 3])).toEqual([{ port: 0, dmrsPort: 0 }, { port: 1, dmrsPort: 1 }]);
    expect(puschPtrsPorts({ ...two, ptrsAssociation: 2 }, [0, 1, 2, 3])).toEqual([{ port: 0, dmrsPort: 2 }, { port: 1, dmrsPort: 1 }]);
    expect(puschPtrsPorts({ ...two, ptrsAssociation: 1 }, [0, 1, 2, 3])).toEqual([{ port: 0, dmrsPort: 0 }, { port: 1, dmrsPort: 3 }]);
  });
});

describe("UCI on PUSCH", () => {
  it("reads β from TS 38.213 Tables 9.3-1 and 9.3-2", () => {
    expect([0, 11, 15, 16, 20].map((i) => betaOffset("harqAck", i))).toEqual([1, 20, 126, 0.6, 0.05]);
    expect([0, 13, 18].map((i) => betaOffset("csi", i))).toEqual([1.125, 6.25, 20]);
  });

  it("splits explicit bits in the order they are sent", () => {
    // 1010 0101 1100: 2 bits of HARQ-ACK, 5 of part 1, 4 of part 2, 1 unused.
    expect(splitUci("a5c", [2, 5, 4])).toEqual(["10", "10010", "1110"]);
    expect(splitUci("a5c", [2, 0, 4])).toEqual(["10", null, "1001"]);
    expect(splitUci("a", [2, 5, 4])).toEqual([null, null, null]);
  });

  it("counts the bits of all code blocks (TS 38.212 §5.2.2)", () => {
    // Base graph 2: 24 + 16 bits over 6 columns need a lifting size of 7, and K is 10 of them.
    expect(codeBlockBits(24, 0.5)).toBe(70);
    // Base graph 1 up to 8448 bits, with a 24-bit CRC; one more byte makes two blocks.
    expect(codeBlockBits(8424, 0.5)).toBe(8448);
    expect(codeBlockBits(8456, 0.5)).toBe(2 * 22 * 208);
  });

  // 10 RBs on 14 symbols with DM-RS on symbol 2: 13 symbols of 120 elements, 11 of them after it.
  const shape = { alpha: 1, qm: 2, codeRate: 0.5, perSymbol: Array.from({ length: 14 }, (_, l) => (l === 2 ? 0 : 120)), total: 1560 };

  it("shares a PUSCH with a transport block by TS 38.212 §6.3.2.4.1", () => {
    const sizes = uciSizes({ ...shape, bits: [4, 20, 0], beta: [20, 6.25, 6.25], sentBits: 8448 });
    // ⌈4·20·1560/8448⌉, and ⌈(20 + 11)·6.25·1560/8448⌉ with the CRC.
    expect(sizes).toEqual({ harqAck: 15, csiPart1: 36, csiPart2: 0, data: 1560 - 15 - 36 });
  });

  it("writes one or two HARQ-ACK bits over the rest", () => {
    const sizes = uciSizes({ ...shape, bits: [1, 0, 0], beta: [20, 6.25, 6.25], sentBits: 8448 });
    expect(sizes).toMatchObject({ harqAck: 4, data: 1560 });
  });

  it("limits the shares by α", () => {
    const sizes = uciSizes({ ...shape, alpha: 0.5, bits: [100, 100, 0], beta: [126, 20, 20], sentBits: 640 });
    // HARQ-ACK: half of the 1320 elements after the DM-RS. CSI: half of all, less that.
    expect(sizes).toMatchObject({ harqAck: 660, csiPart1: 120 });
  });

  it("fills a PUSCH without a transport block", () => {
    const alone = { ...shape, beta: [20, 6.25, 6.25] as [number, number, number], sentBits: null };
    // ⌈4·20/(0.5·2)⌉, then all of the rest to part 1.
    expect(uciSizes({ ...alone, bits: [4, 20, 0] })).toEqual({ harqAck: 80, csiPart1: 1480, csiPart2: 0, data: 0 });
    // With a part 2, part 1 gets ⌈31·6.25/(0.5·2)⌉ and part 2 the rest.
    expect(uciSizes({ ...alone, bits: [4, 20, 8] })).toEqual({ harqAck: 80, csiPart1: 194, csiPart2: 1286, data: 0 });
  });

  it("has two HARQ-ACK bits next to CSI part 1 alone, even if there are none (§6.3.2.1.1)", () => {
    const alone = { ...shape, beta: [20, 6.25, 6.25] as [number, number, number], sentBits: null };
    for (const ack of [0, 1, 2]) {
      expect(uciSizes({ ...alone, bits: [ack, 20, 0] }), `${ack} bits`).toEqual({ harqAck: 40, csiPart1: 1520, csiPart2: 0, data: 0 });
    }
    // With a part 2 the one bit stays alone. Two are kept free of part 1, and part 2 has everything but part 1.
    expect(uciSizes({ ...alone, bits: [1, 20, 8] })).toEqual({ harqAck: 20, csiPart1: 194, csiPart2: 1366, data: 0 });
  });

  it("has CG-UCI bit by bit (Table 6.3.2.1.3-1)", () => {
    const cg = { uciOnPusch: true, cgUci: true, harqProcess: 5, rv: 2, ndi: true };
    expect(cgUciBits(cg)).toBe("0101" + "10" + "1");
    expect(cgUciBits({ ...cg, ndi: false, cotSharingBits: 4, cotSharing: 3 })).toBe("0101" + "10" + "0" + "0011");
    expect(cgUciBits({ ...cg, cgHarqProcesses: 32, harqProcess: 17 })).toBe("10001" + "10" + "1");
    expect(cgUciBits({ ...cg, uciOnPusch: false })).toBe("");
  });

  it("goes to the places that TS 38.212 §6.3.2.7 gives it", () => {
    // β: index 11 is 20, 12 is 31, 10 is 15.875; of CSI 13 is 6.25 and 18 is 20.
    const base = { uciOnPusch: true, harqAckOtherBitLen: 7, betaOffsetHarqAck: 11, betaOffsetHarqAckOther: 12, betaOffsetCgUci: 10, betaOffsetCsi1: 13, betaOffsetCsi2: 18 };
    const at = (params: Params) => uciPlaces({ ...base, ...params }).places.map((x) => [x.bits, x.bits ? x.beta : 0]);
    const lost = (params: Params) => uciPlaces({ ...base, ...params }).leftOut;
    const high = { priorityIndex: 1, harqAckBitLen: 3 };
    expect(at({ ...high, csiPart1BitLen: 30 })).toEqual([[3, 20], [30, 6.25], [7, 31]]);
    expect(at(high)).toEqual([[3, 20], [7, 31], [0, 0]]);
    expect(at({ ...high, harqAckBitLen: 0, csiPart1BitLen: 30 })).toEqual([[0, 0], [30, 6.25], [7, 31]]);
    const low = { priorityIndex: 0, csiPart1BitLen: 30, csiPart2BitLen: 9 };
    expect(at({ ...low, harqAckBitLen: 0 })).toEqual([[7, 31], [30, 6.25], [9, 20]]);
    expect(at({ ...low, harqAckBitLen: 3 })).toEqual([[7, 31], [3, 20], [30, 6.25]]);
    // CG-UCI alone has an offset of its own, and that of HARQ-ACK if they are together.
    expect(at({ ...low, harqAckBitLen: 0, cgUci: true })).toEqual([[7, 31], [7, 15.875], [30, 6.25]]);
    expect(at({ ...low, harqAckBitLen: 3, cgUci: true })).toEqual([[7, 31], [10, 20], [30, 6.25]]);
    expect([lost({ ...low, harqAckBitLen: 0 }), lost({ ...low, harqAckBitLen: 3 }), lost({ ...low, ...high })]).toEqual([0, 9, 9]);
    // Without HARQ-ACK of the other priority, all is where it always was.
    expect(at({ ...low, harqAckBitLen: 3, cgUci: true, harqAckOtherBitLen: 0 })).toEqual([[10, 20], [30, 6.25], [9, 20]]);
  });

  it("of configured grants and two priorities is exported where there is some", () => {
    const uci = (params: Params) => {
      const a = pusch({ uciOnPusch: true, harqAckBitLen: 2, csiPart1BitLen: 0, csiPart2BitLen: 0, ...params });
      return (fapiProjection(waveform([a])).slots[0].ulTti.pdus[0] as FapiPuschPdu).uci;
    };
    for (const name of ["cgUciPayload", "priorityIndex", "otherHarqAckBitLength"]) expect(uci({})).not.toHaveProperty(name);
    // 1011 0010: HARQ-ACK 10, the other one 110, CSI part 1 010.
    expect(uci({ priorityIndex: 1, harqAckOtherBitLen: 3, csiPart1BitLen: 3, uciPayload: "B2", betaOffsetHarqAckOther: 12 })).toMatchObject({
      harqAckPayload: "10", otherHarqAckPayload: "110", csiPart1Payload: "010", otherHarqAckBitLength: 3, betaOffsetOtherHarqAck: 31, priorityIndex: 1,
    });
    expect(uci({ cgUci: true, harqProcess: 9, rv: 3, betaOffsetCgUci: 10 })).toMatchObject({ cgUciPayload: "1001111", betaOffsetCgUci: 15.875 });
  });

  it("is checked against what the specification allows", () => {
    const uci = { uciOnPusch: true, harqAckBitLen: 0, csiPart1BitLen: 0, csiPart2BitLen: 0 };
    expect(problems({ ...uci, harqAckBitLen: 2 })).toEqual([]);
    expect(problems(uci)).toEqual(["uci"]);
    expect(problems({ ...uci, csiPart2BitLen: 4 })).toEqual(["csiPart2BitLength"]);
    expect(problems({ ...uci, harqAckBitLen: 2, ulSch: false })).toEqual(["ulSchPresent"]);
    expect(problems({ ...uci, harqAckBitLen: 2, uciPayload: "ff" })).toEqual(["uciPayload"]);
    // CSI part 2 has no place next to HARQ-ACK of both priorities.
    const two = { ...uci, harqAckBitLen: 3, harqAckOtherBitLen: 4, csiPart1BitLen: 8 };
    expect(problems(two)).toEqual([]);
    expect(problems({ ...two, csiPart2BitLen: 5 })).toEqual(["csiPart2BitLength"]);
  });

  it("has CG-UCI in shared spectrum, with a configured grant and a transport block", () => {
    const cg = { uciOnPusch: true, harqAckBitLen: 0, cgUci: true };
    const cell = { carrierFreqMHz: 5500, sharedSpectrum: {} };
    expect(problems(cg)).toEqual(["cgUci"]);
    expect(problems(cg, {}, cell)).toEqual([]);
    expect(problems({ ...cg, ulSch: false, csiPart1BitLen: 4 }, {}, cell)).toEqual(["cgUci"]);
    expect(problems({ ...cg, harqProcess: 20 }, {}, cell)).toEqual(["cgHarqProcesses"]);
    expect(problems({ ...cg, harqProcess: 20, cgHarqProcesses: 32 }, {}, cell)).toEqual([]);
  });
});

describe("frequency hopping within the slot (TS 38.214 §6.3.1)", () => {
  it("gives the first hop the smaller half", () => {
    expect(slotHops({ freqHopping: true }, 13)).toEqual([{ offset: 0, length: 6 }, { offset: 6, length: 7 }]);
    expect(slotHops({}, 13)).toEqual([{ offset: 0, length: 13 }]);
  });

  it("needs the second hop inside the bandwidth part", () => {
    expect(problems({ freqHopping: true, secondHopPrb: 31 })).toEqual([]);
    expect(problems({ freqHopping: true, secondHopPrb: 32 })).toEqual(["secondHopPRB"]);
  });
});

describe("the projection of a PUSCH", () => {
  const pduOf = (params: Params, config: Partial<WaveformConfig> = {}) =>
    fapiProjection(waveform([pusch(params)], config)).slots[0].ulTti.pdus[0] as FapiPuschPdu;

  it("names the codebook, and otherwise one antenna port per layer", () => {
    expect(pduOf({ numLayers: 2 })).toMatchObject({ nrOfLayers: 2, nrOfAntennaPorts: 2, tpmi: null });
    expect(pduOf({ numLayers: 2, txScheme: "codebook", numAntennaPorts: 4, tpmi: 7 })).toMatchObject({ nrOfAntennaPorts: 4, tpmi: 7 });
  });

  it("falls back to the cell ID for identities left blank", () => {
    expect(pduOf({}, { pci: 321 })).toMatchObject({ nIdPusch: 321, ulDmrsScramblingId: 321, puschIdentity: 321 });
    expect(pduOf({ nIdPusch: 0 }, { pci: 321 }).nIdPusch).toBe(0);
  });

  it("has low-PAPR DMRS where Release 16 defines it", () => {
    const own = { lowPaprDmrs: true, nSCID: 1, dmrsScramblingId0: 5, dmrsScramblingId1: 6 };
    expect(pduOf(own)).toMatchObject({ lowPaprDmrs: true, SCID: 1, ulDmrsScramblingId: 5, ulDmrsScramblingId1: 6 });
    const transformed = { ...own, transformPrecoding: true, pi2Bpsk: true };
    expect(pduOf({ ...transformed, mcs: 1 })).toMatchObject({ lowPaprDmrs: true, SCID: 1, modulation: "pi/2-BPSK" });
    expect(pduOf({ ...transformed, mcs: 2 })).toMatchObject({ lowPaprDmrs: false, SCID: 0, modulation: "QPSK" });
  });

  it("knows the rows with π/2-BPSK without asking the MCS tables", () => {
    for (const mcsTable of ["64QAM", "low-SE", "256QAM"]) {
      for (const pi2Bpsk of [false, true]) {
        for (let mcs = 0; mcs < 28; mcs++) {
          const { qm } = mcsInfo(mcs, mcsTable, { transformPrecoding: true, pi2Bpsk });
          expect(puschIsPi2Bpsk({ transformPrecoding: true, pi2Bpsk, mcsTable, mcs })).toBe(qm === 1);
        }
      }
    }
  });

  it("has no transport block when UCI is alone", () => {
    const alone = { uciOnPusch: true, ulSch: false, harqAckBitLen: 0, csiPart1BitLen: 9, csiPart2BitLen: 0 };
    expect(pduOf(alone)).toMatchObject({ ulSchPresent: false, TBSize: 0, uci: { csiPart1BitLength: 9 } });
  });

  it("says where an FDD uplink is, once it is known", () => {
    const frequency = (config: Partial<WaveformConfig>) => fapiCellConfig(waveform([], config)).uplinkCarrierCentreFrequencyMHz;
    expect(frequency({ duplexMode: "FDD", uplinkFreqMHz: 1950 })).toBe(1950);
    expect(frequency({ duplexMode: "FDD" })).toBeUndefined();
    expect(frequency({ duplexMode: "TDD", uplinkFreqMHz: 1950 })).toBeUndefined();
  });
});
