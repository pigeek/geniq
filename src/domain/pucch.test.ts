// Expected values are worked out from the clauses, not from the code.

import { describe, expect, it } from "vitest";
import { defaultParams, type ParamValue } from "./channelParams";
import { resolveAllocation } from "./constraints";
import { fapiProjection, type FapiPucchPdu } from "./fapi";
import { alloc, makeSlot, makeWaveform } from "./fixtures";
import { pucchDmrsSymbols, pucchRbSizes, pucchRbsNeeded, pucchSizes, pucchTimeDomainCodes } from "./pucch";
import { frequencyPieces } from "./pusch";
import { validateWaveform } from "./validate";

type Params = Record<string, ParamValue>;
const pucch = (params: Params, place: Partial<{ startSymbol: number; numSymbols: number; startRb: number; numRb: number }> = {}) =>
  alloc("PUCCH", { startSymbol: 0, numSymbols: 14, startRb: 0, numRb: 1, ...place, params: { ...defaultParams("PUCCH"), ...params } });
const waveform = (...allocations: ReturnType<typeof pucch>[]) => makeWaveform([makeSlot(0, "U", allocations)]);
const findings = (...allocations: ReturnType<typeof pucch>[]) => validateWaveform(waveform(...allocations)).findings;
const errors = (...allocations: ReturnType<typeof pucch>[]) => findings(...allocations).filter((f) => f.severity === "error").map((f) => f.field);
const pdusOf = (...allocations: ReturnType<typeof pucch>[]) => fapiProjection(waveform(...allocations)).slots[0].ulTti.pdus as FapiPucchPdu[];

describe("PUCCH extent", () => {
  it("has the symbols of its format", () => {
    const wf = waveform();
    const fit = (format: number, numSymbols: number, numRb = 1) => {
      const a = resolveAllocation(wf.config, wf.slots[0], pucch({ format }, { numSymbols, numRb }), wf.bwps);
      return [a.numSymbols, a.numRb];
    };
    expect(fit(0, 14, 5)).toEqual([2, 1]);
    expect(fit(1, 2, 5)).toEqual([4, 1]);
    expect(fit(2, 14, 20)).toEqual([2, 16]);
    // 7, 11, 13 and 14 have a prime factor above 5.
    expect(fit(3, 14, 14)).toEqual([14, 15]);
    expect(fit(4, 14, 5)).toEqual([14, 1]);
  });

  it("has several resource blocks for every format above 52.6 GHz", () => {
    expect(pucchRbSizes(0, 28000)).toEqual([1]);
    expect(pucchRbSizes(0, 60000)).toHaveLength(16);
    expect(pucchRbSizes(4, 60000)).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 12, 15, 16]);
  });

  it("needs low-PAPR DMRS for π/2-BPSK on several blocks of format 4 (TS 38.211 §6.4.1.3.3.1)", () => {
    const fields = (params: Params, numRb: number) => {
      const wf = waveform(pucch({ format: 4, harqAckBitLen: 5, pi2Bpsk: true, ...params }, { numRb }));
      return validateWaveform({ ...wf, config: { ...wf.config, carrierFreqMHz: 60000 } }).findings.map((f) => f.field);
    };
    expect(fields({}, 1)).not.toContain("lowPaprDmrs");
    expect(fields({}, 2)).toContain("lowPaprDmrs");
    expect(fields({ lowPaprDmrs: true }, 2)).not.toContain("lowPaprDmrs");
    expect(fields({ pi2Bpsk: false }, 2)).not.toContain("lowPaprDmrs");
  });

  it("hops after half its symbols, rounded down", () => {
    const hop = { freqHopping: true, secondHopPrb: 40 };
    expect(frequencyPieces(pucch({ format: 1, ...hop }, { numSymbols: 5, startSymbol: 3 }), [0])).toEqual([
      { startSymbol: 3, numSymbols: 2, rbs: [0] },
      { startSymbol: 5, numSymbols: 3, rbs: [40] },
    ]);
    expect(frequencyPieces(pucch({ format: 0, ...hop }, { numSymbols: 1 }), [0])).toHaveLength(1);
  });
});

describe("PUCCH reference signals", () => {
  it("are where TS 38.211 §6.4.1.3 puts them", () => {
    expect(pucchDmrsSymbols({ format: 0 }, 2)).toEqual([]);
    expect(pucchDmrsSymbols({ format: 1 }, 7)).toEqual([0, 2, 4, 6]);
    expect(pucchDmrsSymbols({ format: 3 }, 4)).toEqual([1]);
    expect(pucchDmrsSymbols({ format: 3, freqHopping: true }, 4)).toEqual([0, 2]);
    expect(pucchDmrsSymbols({ format: 4 }, 14)).toEqual([3, 10]);
    expect(pucchDmrsSymbols({ format: 4, addDmrs: true }, 14)).toEqual([1, 5, 8, 12]);
  });

  it("limit how many devices share a resource block on format 1", () => {
    // 14 symbols are 7 and 7; in two hops of 7 there are 4 with DM-RS and 3 with data, then 3 and 4.
    expect(pucchTimeDomainCodes({}, 14)).toBe(7);
    expect(pucchTimeDomainCodes({ freqHopping: true }, 14)).toBe(3);
    expect(pucchTimeDomainCodes({ freqHopping: true }, 5)).toBe(1);
    expect(errors(pucch({ format: 1, timeDomainOCC: 3, freqHopping: true, secondHopPrb: 20 }))).toContain("TimeDomainOccIdx");
  });
});

describe("UCI on PUCCH", () => {
  it("is divided by the code rate when CSI has two parts", () => {
    // 60 bits and 11 of CRC at 0.25 on QPSK: 284 of the 24 · 12 · 5 = 1440 coded bits.
    const a = pucch({ format: 3, harqAckBitLen: 0, csiPart1BitLen: 60, csiPart2BitLen: 100, maxCodeRate: 0.25 }, { numRb: 5 });
    expect(pucchSizes(a)).toEqual({ bits: [71, 111], coded: [284, 1156] });
  });

  it("takes the fewest blocks that keep the code rate", () => {
    // Format 2 has 32 coded bits per block on two symbols, so 8 information bits at 0.25: 40 + 11 bits need 7.
    const two = (harqAckBitLen: number, numRb: number) => pucch({ format: 2, harqAckBitLen, maxCodeRate: 0.25 }, { numSymbols: 2, numRb });
    expect(pucchRbsNeeded(two(40, 16))).toBe(7);
    // On format 3 7 is not a number of blocks: 24 · 12 = 288 coded bits, 23.04 at 0.08; 130 + 11 bits need 6.1.
    expect(pucchRbsNeeded(pucch({ format: 3, harqAckBitLen: 130, maxCodeRate: 0.08 }, { numRb: 16 }))).toBe(8);
    expect(findings(two(40, 16)).find((f) => f.field === "prbSize")?.severity).toBe("warning");
    expect(findings(two(40, 7))).toEqual([]);
  });

  it("of two priorities is two codewords, each with its code rate (TS 38.213 §9.2.5.3)", () => {
    const params = { format: 3, harqAckBitLen: 40, srBitLen: 1, harqAckLowBitLen: 2, maxCodeRate: 0.25 };
    // 41 bits and 11 of CRC at 0.25: 208 of 1440. The other has no CRC, and is not padded to three bits.
    expect(pucchSizes(pucch(params, { numRb: 5 }))).toEqual({ bits: [52, 2], coded: [208, 1232] });
    // Format 2, 32 coded bits per block: 51 / 0.25 + 18 / 0.6 = 234, and with one rate for all 276.
    const two = (maxCodeRateLow: number) =>
      pucch({ format: 2, harqAckBitLen: 40, harqAckLowBitLen: 12, maxCodeRate: 0.25, maxCodeRateLow }, { numSymbols: 2, numRb: 16 });
    expect([pucchRbsNeeded(two(0.6)), pucchRbsNeeded(two(0.25))]).toEqual([8, 9]);
  });

  it("of two priorities is one bit each on formats 0 and 1, the higher one first", () => {
    const one = { format: 1, harqAckBitLen: 1, harqAckLowBitLen: 1, uciPayload: "4" };
    const [pdu] = pdusOf(pucch(one));
    expect(pdu).toMatchObject({ BitLenHarq: 2, harqPayload: "01" });
    expect(pdu).not.toHaveProperty("BitLenLowPriorityHarq");
    expect(errors(pucch(one))).toEqual([]);
    expect(errors(pucch({ ...one, harqAckBitLen: 2, uciPayload: "" }))).toEqual(["FormatType"]);
    // 1011 0010 110: HARQ-ACK 101, SR 1, then priority 0.
    expect(pdusOf(pucch({ format: 3, harqAckBitLen: 3, srBitLen: 1, harqAckLowBitLen: 7, uciPayload: "B2C" }))[0]).toMatchObject({
      harqPayload: "101", srPayload: "1", BitLenLowPriorityHarq: 7, lowPriorityHarqPayload: "0010110",
    });
    expect(errors(pucch({ format: 3, harqAckBitLen: 0, srBitLen: 1, harqAckLowBitLen: 7 }))).toContain("BitLenLowPriorityHarq");
    expect(errors(pucch({ format: 3, harqAckBitLen: 3, harqAckLowBitLen: 7, csiPart1BitLen: 4 }))).toContain("BitLenCsiPart1");
  });

  it("goes on the format made for its size", () => {
    expect(errors(pucch({ format: 3, harqAckBitLen: 2 }))).toEqual(["FormatType"]);
    expect(errors(pucch({ format: 3, harqAckBitLen: 2, srBitLen: 1 }))).toEqual([]);
    expect(errors(pucch({ format: 0, harqAckBitLen: 3 }, { numSymbols: 2 }))).toContain("FormatType");
    expect(errors(pucch({ format: 1, harqAckBitLen: 0, srBitLen: 1 }))).toEqual([]);
    expect(errors(pucch({ format: 1, harqAckBitLen: 0 }))).toEqual(["UCI"]);
    expect(errors(pucch({ format: 3, harqAckBitLen: 2000 }, { numRb: 16 }))).toContain("UCI");
  });

  it("is exported field by field", () => {
    // 1011 0010 1100: HARQ-ACK 101, SR 1, CSI part 1 0010, CSI part 2 110, and a bit to fill the last digit.
    const params = { format: 3, harqAckBitLen: 3, srBitLen: 1, csiPart1BitLen: 4, csiPart2BitLen: 3, uciPayload: "B2C" };
    expect(pdusOf(pucch(params))[0]).toMatchObject({
      harqPayload: "101", srPayload: "1", csiPart1Payload: "0010", csiPart2Payload: "110", SrBitLen: 1,
    });
    // A positive SR on format 0 or 1 is no bit.
    expect(pdusOf(pucch({ format: 0, harqAckBitLen: 2, srBitLen: 1, uciPayload: "8" }, { numSymbols: 2 }))[0]).toMatchObject({
      harqPayload: "10", srPayload: null, SrBitLen: 1,
    });
  });

  it("has low-PAPR DMRS with π/2-BPSK only", () => {
    const pdu = (params: Params) => pdusOf(pucch({ harqAckBitLen: 5, lowPaprDmrs: true, nIdPucchDmrs: 900, ...params }))[0];
    expect(pdu({ format: 3, pi2Bpsk: true })).toMatchObject({ lowPaprDmrs: true, DmrsScramblingId: 900 });
    expect(pdu({ format: 3 })).toMatchObject({ lowPaprDmrs: false, DmrsScramblingId: 0 });
  });

  it("does not export what its format lacks", () => {
    const stale = { harqAckBitLen: 5, csiPart2BitLen: 9, pi2Bpsk: true, occLength: 4, occIndex: 3, timeDomainOCC: 5, groupHopping: "enable" };
    expect(pdusOf(pucch({ format: 2, ...stale }, { numSymbols: 2, numRb: 2 }))[0]).toMatchObject({
      BitLenCsiPart2: 0, pi2Bpsk: false, PreDftOccLen: 0, PreDftOccIdx: 0, TimeDomainOccIdx: 0, groupHopFlag: false,
      DmrsScramblingId: waveform().config.pci,
    });
  });
});

describe("PUCCHs on the same resource block", () => {
  const overlap = (a: ReturnType<typeof pucch>, b: ReturnType<typeof pucch>) => errors(a, { ...b, id: "other" }).includes("rbStart/rbSize");

  it("are told apart by cyclic shift and orthogonal sequence", () => {
    const one = (p: Params) => pucch({ format: 1, ...p });
    expect(overlap(one({}), one({}))).toBe(true);
    expect(overlap(one({}), one({ initialCyclicShift: 1 }))).toBe(false);
    expect(overlap(one({}), one({ timeDomainOCC: 1 }))).toBe(false);
    expect(overlap(one({}), one({ timeDomainOCC: 1, hoppingId: 5 }))).toBe(true);
    expect(overlap(one({}), one({ timeDomainOCC: 1, hoppingId: waveform().config.pci }))).toBe(false);
    const four = (occIndex: number, more: Params = {}) => pucch({ format: 4, harqAckBitLen: 5, occIndex, ...more });
    expect(overlap(four(0), four(1))).toBe(false);
    expect(overlap(four(0), four(1, { occLength: 4 }))).toBe(true);
    // Low-PAPR DMRS has no cyclic shift, so both would send the same.
    const smooth = { pi2Bpsk: true, lowPaprDmrs: true };
    expect(overlap(four(0, { pi2Bpsk: true }), four(1, { pi2Bpsk: true }))).toBe(false);
    expect(overlap(four(0, smooth), four(1, smooth))).toBe(true);
  });

  it("collide on format 0 when one may use a shift of the other", () => {
    const zero = (initialCyclicShift: number, harqAckBitLen = 1, srBitLen = 0) =>
      pucch({ format: 0, initialCyclicShift, harqAckBitLen, srBitLen }, { numSymbols: 2 });
    // One bit takes shifts 0 and 6 from its own, two bits 0, 3, 6 and 9.
    expect(overlap(zero(0), zero(3))).toBe(false);
    expect(overlap(zero(0), zero(6))).toBe(true);
    expect(overlap(zero(0), zero(3, 2))).toBe(true);
    // A positive SR moves one bit by 3.
    expect(overlap(zero(0), zero(3, 1, 1))).toBe(true);
  });

  it("warn when a device sends a PUSCH at the same time", () => {
    const pusch = alloc("PUSCH", { startSymbol: 0, numSymbols: 14, startRb: 10, numRb: 10, params: { ...defaultParams("PUSCH"), rnti: 7 } });
    expect(findings(pucch({ rnti: 7 }), pusch).map((f) => f.field)).toContain("RNTI");
    expect(findings(pucch({ rnti: 8 }), pusch).map((f) => f.field)).not.toContain("RNTI");
  });
});
