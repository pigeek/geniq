// CORESET#0 and its monitoring occasions, as a UE looks them up from the eight bits of pdcch-ConfigSIB1 in the MIB
// (TS 38.213 §13).

import { frequencyRange, isSharedFr1, scsKhz } from "./nr";
import { ssbCaseMu, type SsbConfig } from "./ssb";
import type { WaveformConfig } from "./types";

/** CORESET#0 (controlResourceSetZero) resolved parameters — TS 38.213 §13. */
export interface Coreset0 {
  muxPattern: 1 | 2 | 3;
  nSymb: 1 | 2 | 3;
  nRb: number;
  rbOffset: number;
}

/** Pattern, blocks, symbols and offset. A negative offset is one less when k_SSB is not 0. */
type Row = [Coreset0["muxPattern"], number, Coreset0["nSymb"], number];

const TABLES: Record<string, Row[]> = {
  "13-1": [
    [1, 24, 2, 0], [1, 24, 2, 2], [1, 24, 2, 4], [1, 24, 3, 0], [1, 24, 3, 2], [1, 24, 3, 4], [1, 48, 1, 12],
    [1, 48, 1, 16], [1, 48, 2, 12], [1, 48, 2, 16], [1, 48, 3, 12], [1, 48, 3, 16], [1, 96, 1, 38], [1, 96, 2, 38],
    [1, 96, 3, 38],
  ],
  // Shared spectrum has two tables of its own, for equal spacings.
  "13-1A": [[1, 96, 1, 10], [1, 96, 1, 12], [1, 96, 1, 14], [1, 96, 1, 16], [1, 96, 2, 10], [1, 96, 2, 12], [1, 96, 2, 14], [1, 96, 2, 16]],
  "13-4A": [[1, 48, 1, 0], [1, 48, 1, 1], [1, 48, 1, 2], [1, 48, 1, 3], [1, 48, 2, 0], [1, 48, 2, 1], [1, 48, 2, 2], [1, 48, 2, 3]],
  "13-2": [
    [1, 24, 2, 5], [1, 24, 2, 6], [1, 24, 2, 7], [1, 24, 2, 8], [1, 24, 3, 5], [1, 24, 3, 6], [1, 24, 3, 7],
    [1, 24, 3, 8], [1, 48, 1, 18], [1, 48, 1, 20], [1, 48, 2, 18], [1, 48, 2, 20], [1, 48, 3, 18], [1, 48, 3, 20],
  ],
  "13-3": [
    [1, 48, 1, 2], [1, 48, 1, 6], [1, 48, 2, 2], [1, 48, 2, 6], [1, 48, 3, 2], [1, 48, 3, 6], [1, 96, 1, 28],
    [1, 96, 2, 28], [1, 96, 3, 28],
  ],
  "13-4": [
    [1, 24, 2, 0], [1, 24, 2, 1], [1, 24, 2, 2], [1, 24, 2, 3], [1, 24, 2, 4], [1, 24, 3, 0], [1, 24, 3, 1],
    [1, 24, 3, 2], [1, 24, 3, 3], [1, 24, 3, 4], [1, 48, 1, 12], [1, 48, 1, 14], [1, 48, 1, 16], [1, 48, 2, 12],
    [1, 48, 2, 14], [1, 48, 2, 16],
  ],
  "13-5": [
    [1, 48, 1, 4], [1, 48, 2, 4], [1, 48, 3, 4], [1, 96, 1, 0], [1, 96, 1, 56], [1, 96, 2, 0], [1, 96, 2, 56],
    [1, 96, 3, 0], [1, 96, 3, 56],
  ],
  "13-6": [
    [1, 24, 2, 0], [1, 24, 2, 4], [1, 24, 3, 0], [1, 24, 3, 4], [1, 48, 1, 0], [1, 48, 1, 28], [1, 48, 2, 0],
    [1, 48, 2, 28], [1, 48, 3, 0], [1, 48, 3, 28],
  ],
  "13-7": [
    [1, 48, 1, 0], [1, 48, 1, 8], [1, 48, 2, 0], [1, 48, 2, 8], [1, 48, 3, 0], [1, 48, 3, 8], [1, 96, 1, 28],
    [1, 96, 2, 28], [2, 48, 1, -41], [2, 48, 1, 49], [2, 96, 1, -41], [2, 96, 1, 97],
  ],
  "13-8": [
    [1, 24, 2, 0], [1, 24, 2, 4], [1, 48, 1, 14], [1, 48, 2, 14], [3, 24, 2, -20], [3, 24, 2, 24], [3, 48, 2, -20],
    [3, 48, 2, 48],
  ],
  "13-9": [[1, 96, 1, 0], [1, 96, 1, 16], [1, 96, 2, 0], [1, 96, 2, 16]],
  "13-10": [
    [1, 48, 1, 0], [1, 48, 1, 8], [1, 48, 2, 0], [1, 48, 2, 8], [2, 24, 1, -41], [2, 24, 1, 25], [2, 48, 1, -41],
    [2, 48, 1, 49],
  ],
  "13-10A": [
    [1, 24, 2, 0], [1, 24, 2, 4], [1, 48, 1, 0], [1, 48, 1, 14], [1, 48, 1, 28], [1, 48, 2, 0], [1, 48, 2, 14],
    [1, 48, 2, 28], [1, 96, 1, 0], [1, 96, 1, 76], [1, 96, 2, 0], [1, 96, 2, 76], [3, 24, 2, -20], [3, 24, 2, 24],
    [3, 48, 2, -20], [3, 48, 2, 48],
  ],
};

/** By the spacings of the SSB and of its PDCCH, in kHz. */
const TABLE_FOR: Record<string, string> = {
  "15/15": "13-1", "15/30": "13-2", "30/15": "13-3", "30/30": "13-4",
  "120/60": "13-7", "120/120": "13-8", "240/60": "13-9", "240/120": "13-10",
};

/** n79 and n104, whose channels have at least 40 MHz (TS 38.104 Table 5.4.2.3-1). There is a frequency here, not a band. */
const MIN_40_MHZ = [[4400, 5000], [6425, 7125]];

/** Frequency range, SSB spacing and PDCCH spacing in kHz. */
function spacings(config: Pick<WaveformConfig, "mu">, ssb: Pick<SsbConfig, "ssbCase">): string {
  return `${scsKhz(ssbCaseMu(ssb.ssbCase))}/${scsKhz(config.mu)}`;
}

/** The table a UE uses for controlResourceSetZero, or undefined when there is none for these spacings. */
export function coreset0Table(
  config: Pick<WaveformConfig, "carrierFreqMHz" | "mu" | "sharedSpectrum">,
  ssb: Pick<SsbConfig, "ssbCase">,
): string | undefined {
  const pair = spacings(config, ssb);
  const range = frequencyRange(config.carrierFreqMHz);
  if (range === "FR2-2") return ["120/120", "480/480", "960/960"].includes(pair) ? "13-10A" : undefined;
  if (isSharedFr1(config)) return { "15/15": "13-1A", "30/30": "13-4A" }[pair];
  const table = TABLE_FOR[pair];
  if (!table || (range === "FR1") !== ["13-1", "13-2", "13-3", "13-4"].includes(table)) return undefined;
  const wide = MIN_40_MHZ.some(([low, high]) => low <= config.carrierFreqMHz && config.carrierFreqMHz <= high);
  if (wide && table === "13-3") return "13-5";
  if (wide && table === "13-4") return "13-6";
  return table;
}

/** What controlResourceSetZero can say, by index. */
export function coreset0Rows(
  config: Pick<WaveformConfig, "carrierFreqMHz" | "mu" | "sharedSpectrum">,
  ssb: Pick<SsbConfig, "ssbCase" | "kSsb">,
): Coreset0[] {
  return (TABLES[coreset0Table(config, ssb) ?? ""] ?? []).map(([muxPattern, nRb, nSymb, offset]) => ({
    muxPattern, nSymb, nRb, rbOffset: offset < 0 && ssb.kSsb > 0 ? offset - 1 : offset,
  }));
}

/** controlResourceSetZero for a CORESET#0, or -1 when the MIB cannot point to it. */
export function coreset0Index(
  config: Pick<WaveformConfig, "carrierFreqMHz" | "mu" | "sharedSpectrum">,
  ssb: Pick<SsbConfig, "ssbCase" | "kSsb">,
  { muxPattern, nRb, nSymb, rbOffset }: Coreset0,
): number {
  return coreset0Rows(config, ssb).findIndex(
    (row) => row.muxPattern === muxPattern && row.nRb === nRb && row.nSymb === nSymb && row.rbOffset === rbOffset,
  );
}

/** First symbols of the PDCCH by SSB index, Tables 13-13 to 13-15A. Below 0, it is in the slot before. */
const BESIDE_SSB: Record<string, number[]> = {
  "2:120/60": [0, 1, 6, 7],
  "2:240/120": [0, 1, 2, 3, -2, -1, 0, 1],
  "3:120/120": [4, 8, 2, 6],
  "3:480/480": [2, 9],
  "3:960/960": [2, 9],
};

/**
 * Where the PDCCH for SIB1 is with multiplexing patterns 2 and 3: the slot, counted from that of its SSB, and the first
 * symbol. Null where the pattern does not exist for these spacings.
 */
export function pdcchBesideSsb(
  config: Pick<WaveformConfig, "mu">,
  ssb: Pick<SsbConfig, "ssbCase">,
  muxPattern: number,
  ssbIndex: number,
): { slot: 0 | -1; symbol: number } | null {
  const symbols = BESIDE_SSB[`${muxPattern}:${spacings(config, ssb)}`];
  if (!symbols) return null;
  const symbol = symbols[ssbIndex % symbols.length];
  return symbol < 0 ? { slot: -1, symbol: 14 + symbol } : { slot: 0, symbol };
}
