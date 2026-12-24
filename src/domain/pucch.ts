// What a PUCCH's parameters resolve to: its extent, its hops, its DM-RS and the
// room its UCI has (TS 38.211 §6.3.2, TS 38.212 §6.3.1, TS 38.213 §9.2).

import type { ParamValue } from "./channelParams";
import { isTransformPrecodingSize, uciCrcBits } from "./pusch";
import { interlacesOf, isInterlaced } from "./rbSets";
import { configured } from "./scrambling";

type Params = Record<string, ParamValue>;
/** `numRb` is how many blocks it occupies, which for an interlaced one is not the height of its rectangle. */
type Allocation = { params: Params; startSymbol: number; numSymbols: number; numRb: number };

/** maxCodeRate, by its index in TS 38.213 Table 9.2.5.2-1. */
export const PUCCH_CODE_RATES = [0.08, 0.15, 0.25, 0.35, 0.45, 0.6, 0.8];

/** Most UCI bits a PUCCH carries (TS 38.213 §9.2.1). */
export const MAX_PUCCH_BITS = 1706;

export function pucchFormat(params: Params): number {
  return Number(params.format ?? 1);
}

/** Fewest and most symbols of a format (TS 38.211 Table 6.3.2.1-1). */
export function pucchSymbolRange(format: number): [number, number] {
  return format === 0 || format === 2 ? [1, 2] : [4, 14];
}

/** Resource blocks a format can have (TS 38.213 §9.2.1). Formats 0, 1 and 4 have one below 52.6 GHz. */
export function pucchRbSizes(format: number, carrierFreqMHz: number): number[] {
  const several = format === 2 || format === 3 || carrierFreqMHz >= 52600;
  const sizes = Array.from({ length: several ? 16 : 1 }, (_, i) => i + 1);
  return format >= 3 ? sizes.filter(isTransformPrecodingSize) : sizes;
}

/** Whether formats 3 and 4 have the DM-RS of dmrs-UplinkTransformPrecodingPUCCH, which goes with π/2-BPSK (TS 38.211 §6.4.1.3.3.1). */
export function pucchLowPaprDmrs(params: Params): boolean {
  return pucchFormat(params) >= 3 && Boolean(params.pi2Bpsk && params.lowPaprDmrs);
}

/** Whether it is spread over an RB set by interlaces, as in shared spectrum. */
export const pucchIsInterlaced = (params: Params): boolean => isInterlaced({ type: "PUCCH", params });

/**
 * Length of the orthogonal sequences that let devices share formats 2 to 4, or 1
 * without: always on format 4, and by choice on one interlace of formats 2 and 3
 * (TS 38.211 §6.3.2.5.2A, §6.3.2.6.3).
 */
export function pucchSpreading(params: Params): number {
  const format = pucchFormat(params);
  if (format === 4) return Number(params.occLength ?? 2);
  return format >= 2 && pucchIsInterlaced(params) && interlacesOf(params).length === 1 ? Number(params.interlaceOcc ?? 1) : 1;
}

/** Whether it hops within the slot. One symbol has nowhere to hop to. */
export function pucchHopping(params: Params, numSymbols: number): boolean {
  return Boolean(params.freqHopping) && numSymbols > 1;
}

/** Length of format 1's orthogonal sequences: of data and of DM-RS in every hop (TS 38.211 Tables 6.3.2.4.1-1, 6.4.1.3.1.1-1). */
function format1Spreading(params: Params, numSymbols: number): number[] {
  const first = pucchHopping(params, numSymbols) ? Math.floor(numSymbols / 2) : numSymbols;
  const pilots = (from: number, to: number) => Math.ceil(to / 2) - Math.ceil(from / 2);
  const hops = first === numSymbols ? [[0, numSymbols]] : [[0, first], [first, numSymbols]];
  return hops.flatMap(([from, to]) => [pilots(from, to), to - from - pilots(from, to)]);
}

/** How many devices format 1 can tell apart by timeDomainOCC. */
export function pucchTimeDomainCodes(params: Params, numSymbols: number): number {
  return Math.min(...format1Spreading(params, numSymbols));
}

/** Symbols with DM-RS of formats 3 and 4, from the start of the PUCCH (TS 38.211 Table 6.4.1.3.3.2-1). */
const LONG_DMRS: Record<number, [number[], number[]]> = {
  5: [[0, 3], [0, 3]],
  6: [[1, 4], [1, 4]],
  7: [[1, 4], [1, 4]],
  8: [[1, 5], [1, 5]],
  9: [[1, 6], [1, 6]],
  10: [[2, 7], [1, 3, 6, 8]],
  11: [[2, 7], [1, 3, 6, 9]],
  12: [[2, 8], [1, 4, 7, 10]],
  13: [[2, 9], [1, 4, 7, 11]],
  14: [[3, 10], [1, 5, 8, 12]],
};

/** Symbols that have DM-RS, from the start of the PUCCH. Format 0 has none: the sequence is the information. */
export function pucchDmrsSymbols(params: Params, numSymbols: number): number[] {
  const all = Array.from({ length: numSymbols }, (_, l) => l);
  switch (pucchFormat(params)) {
    case 0:
      return [];
    case 1:
      return all.filter((l) => l % 2 === 0);
    case 2:
      return all;
    default:
      if (numSymbols === 4) return pucchHopping(params, 4) ? [0, 2] : [1];
      return LONG_DMRS[numSymbols]?.[params.addDmrs ? 1 : 0] ?? [];
  }
}

export interface PucchUci {
  harqAck: number;
  /** HARQ-ACK of priority 0 on a PUCCH of priority 1 (TS 38.213 §9.2.5.3). */
  harqAckLow: number;
  /** Formats 0 and 1: 1 for a positive SR. Otherwise the bits that say which SR, if any (TS 38.213 §9.2.5.1). */
  sr: number;
  csiPart1: number;
  csiPart2: number;
}

/** UCI bits, without what the format has no place for. */
export function pucchUci(params: Params): PucchUci {
  const long = pucchFormat(params) >= 2;
  return {
    harqAck: Number(params.harqAckBitLen ?? 0),
    harqAckLow: Number(params.harqAckLowBitLen ?? 0),
    sr: Math.min(long ? 4 : 1, Number(params.srBitLen ?? 0)),
    csiPart1: long ? Number(params.csiPart1BitLen ?? 0) : 0,
    // CSI on format 2 has one part (TS 38.213 §9.2.5.2).
    csiPart2: pucchFormat(params) >= 3 ? Number(params.csiPart2BitLen ?? 0) : 0,
  };
}

/** Coded bits one resource block has for UCI in formats 2 to 4 (TS 38.212 Table 6.3.1.4-1). */
export function pucchBitsPerRb(params: Params, numSymbols: number): number {
  const format = pucchFormat(params);
  if (format === 2) return (16 * numSymbols) / pucchSpreading(params);
  const symbols = numSymbols - pucchDmrsSymbols(params, numSymbols).length;
  return ((params.pi2Bpsk ? 12 : 24) * symbols) / pucchSpreading(params);
}

export interface PucchSizes {
  /** Bits of each part with CRC; the second is 0 where all is coded together. */
  bits: [number, number];
  /** Coded bits of each part. */
  coded: [number, number];
}

const withCrc = (n: number) => (n > 0 ? n + uciCrcBits(n) : 0);

/**
 * How formats 2 to 4 divide their room between the first part of the UCI and CSI
 * part 2 or HARQ-ACK of priority 0 (TS 38.212 Tables 6.3.1.4.1-1 and 6.3.1.4.3-1).
 */
export function pucchSizes(a: Allocation): PucchSizes {
  const { harqAck, harqAckLow, sr, csiPart1, csiPart2 } = pucchUci(a.params);
  const total = pucchBitsPerRb(a.params, a.numSymbols) * a.numRb;
  // CSI part 2 is padded to three bits (§6.3.1.1.3), HARQ-ACK is not.
  const bits: [number, number] = [withCrc(harqAck + sr + csiPart1), harqAckLow ? withCrc(harqAckLow) : csiPart2 ? withCrc(Math.max(3, csiPart2)) : 0];
  if (!bits[1]) return { bits, coded: [total, 0] };
  const qm = a.params.pi2Bpsk ? 1 : 2;
  // Rates are hundredths, so this is exact.
  const wanted = Math.ceil((bits[0] * 100) / (Math.round(Number(a.params.maxCodeRate ?? 0.25) * 100) * qm)) * qm;
  const first = Math.min(total, wanted);
  return { bits, coded: [first, total - first] };
}

/**
 * Resource blocks a device uses of the ones configured: with HARQ-ACK on formats
 * 2 and 3, the fewest that keep the code rate (TS 38.213 §9.2.3, §9.2.5.1 to §9.2.5.3).
 * HARQ-ACK of priority 0 has a rate of its own.
 */
export function pucchRbsNeeded(a: Allocation): number {
  const { bits } = pucchSizes(a);
  const percent = (rate: unknown) => Math.round(Number(rate ?? 0.25) * 100);
  const rate = percent(a.params.maxCodeRate);
  const second = pucchUci(a.params).harqAckLow ? percent(a.params.maxCodeRateLow) : rate;
  const coded = pucchBitsPerRb(a.params, a.numSymbols);
  let count = Math.max(1, Math.ceil(((bits[0] * second + bits[1] * rate) * 100) / (rate * second * coded)));
  while (pucchFormat(a.params) === 3 && !isTransformPrecodingSize(count)) count++;
  return count;
}

/**
 * Whether two PUCCHs on the same resources stay apart because their sequences
 * are orthogonal: cyclic shifts or codes of the same base sequence.
 */
export function pucchsAreOrthogonal(a: Allocation & { startRb: number }, b: Allocation & { startRb: number }, pci: number): boolean {
  const format = pucchFormat(a.params);
  const same = (key: string, fallback: ParamValue = "") => String(a.params[key] ?? fallback) === String(b.params[key] ?? fallback);
  const aligned =
    pucchFormat(b.params) === format && a.startSymbol === b.startSymbol && a.numSymbols === b.numSymbols &&
    a.startRb === b.startRb && a.numRb === b.numRb && same("freqHopping", false) && same("secondHopPrb", 0) &&
    pucchIsInterlaced(a.params) === pucchIsInterlaced(b.params) &&
    (!pucchIsInterlaced(a.params) || interlacesOf(a.params).join() === interlacesOf(b.params).join()) &&
    configured(a.params.hoppingId, pci) === configured(b.params.hoppingId, pci) && same("groupHopping", "neither");
  if (!aligned) return false;
  const shift = (x: Allocation) => Number(x.params.initialCyclicShift ?? 0);
  if (format === 0) {
    // Every shift either of them may use, whatever it reports.
    const shifts = (x: Allocation) => {
      const { harqAck: own, harqAckLow, sr } = pucchUci(x.params);
      const harqAck = own + harqAckLow;
      const apart = harqAck === 2 ? [0, 3, 6, 9] : harqAck === 1 ? [0, 6] : [0];
      const offset = sr && harqAck ? (harqAck === 2 ? 1 : 3) : 0;
      return apart.map((m) => (m + offset + shift(x)) % 12);
    };
    const taken = new Set(shifts(a));
    return shifts(b).every((m) => !taken.has(m));
  }
  if (format === 1) return shift(a) !== shift(b) || !same("timeDomainOCC", 0);
  const codes = pucchSpreading(a.params) > 1 && pucchSpreading(a.params) === pucchSpreading(b.params) && !same("occIndex", 0);
  // The code is on the DM-RS of format 2 as well, which has to be the same sequence.
  if (format === 2) return codes && configured(a.params.nIdPucchDmrs, pci) === configured(b.params.nIdPucchDmrs, pci);
  // Low-PAPR DM-RS has no cyclic shift: the codes keep the data apart, and nothing the DM-RS.
  if (pucchLowPaprDmrs(a.params) || pucchLowPaprDmrs(b.params)) return false;
  return codes && same("addDmrs", false);
}
