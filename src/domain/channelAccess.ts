// How a device gets hold of a channel that it shares with others, as far as a waveform shows it: the cyclic prefix that
// is extended into the gap before an uplink transmission (TS 38.211 §5.3.1), and the DCI fields that ask for it (TS
// 38.212 §7.3.1). What the device listens for before it sends is in TS 37.213 and is not part of the signal.

import type { ParamMap } from "./channelParams";
import { schedulerOf } from "./grants";
import { frequencyRange, slotsPerSubframe, symbolsPerSlot, symbolStartKappa, type CyclicPrefix, type Mu } from "./nr";
import { transmissionsOf } from "./repetition";
import type { ChannelAllocation, Slot, WaveformConfig } from "./types";

type Cell = Pick<WaveformConfig, "carrierFreqMHz" | "sharedSpectrum">;

/**
 * Which of the three tables a cell's DCIs take. Below 7.125 GHz it follows from channelAccessMode; above 52.6 GHz the
 * field is there with channelAccessMode2, and says nothing about the cyclic prefix.
 */
export type AccessMode = "none" | "dynamic" | "semiStatic" | "mode2";

export function accessMode({ carrierFreqMHz, sharedSpectrum }: Cell): AccessMode {
  if (!sharedSpectrum) return "none";
  const range = frequencyRange(carrierFreqMHz);
  if (range === "FR1") return sharedSpectrum.semiStatic ? "semiStatic" : "dynamic";
  return range === "FR2-2" && sharedSpectrum.accessMode2 ? "mode2" : "none";
}

/** Whether an uplink transmission can begin with an extended prefix at all. */
export const canExtendPrefix = (cell: Cell | undefined) => cell !== undefined && ["dynamic", "semiStatic"].includes(accessMode(cell));

/** Row of TS 38.211 Table 5.3.1-1. 0 is no extension. */
export type ExtensionIndex = 0 | 1 | 2 | 3;

interface Access {
  /** What a document says: the type, and the index of the extension. */
  value: string;
  label: string;
  extension: ExtensionIndex;
}

export const EXTENSIONS = ["no extension", "25 µs gap", "16 µs gap + T_TA", "25 µs gap + T_TA"];
const row = (type: string, extension: ExtensionIndex): Access => ({ value: `${type}/${extension}`, label: `Type ${type}, ${EXTENSIONS[extension]}`, extension });

/** TS 38.212 Table 7.3.1.2.2-6. Table 7.3.1.1.2-35 has each of these rows with the four priority classes. */
export const DYNAMIC_ACCESS: Access[] = [
  row("2C", 0), row("2C", 2), row("2B", 0), row("2B", 2), row("2A", 0), row("2A", 1), row("2A", 3), row("1", 0), row("1", 1), row("1", 2), row("1", 3),
];
/** Table 7.3.1.1.1-4: the ones that formats 0_0 and 1_0 can say. */
export const FALLBACK_ACCESS = ["2C/2", "2A/3", "2A/1", "1/0"];
/** Table 7.3.1.1.1-4A. */
export const SEMI_STATIC_ACCESS: Access[] = [
  { value: "0", label: "No sensing, no extension", extension: 0 },
  { value: "1", label: "No sensing, 16 µs gap + T_TA", extension: 2 },
  { value: "2", label: "Sensing within 25 µs, no extension", extension: 0 },
  { value: "3", label: "Sensing for the device's own occupancy, no extension", extension: 0 },
];
/** Tables 7.3.1.1.1-4B, 7.3.1.1.2-35A and 7.3.1.2.2-6A. */
export const MODE_2_ACCESS: Access[] = ["1", "2", "3"].map((value) => ({ value, label: `Type ${value}`, extension: 0 }));

/** The parameter that holds a grant's channel access, and its choices. */
const CHOICES: Record<Exclude<AccessMode, "none">, { key: string; rows: Access[]; default: string }> = {
  dynamic: { key: "channelAccess", rows: DYNAMIC_ACCESS, default: "1/0" },
  semiStatic: { key: "semiStaticAccess", rows: SEMI_STATIC_ACCESS, default: "0" },
  mode2: { key: "channelAccess2", rows: MODE_2_ACCESS, default: "1" },
};

/** What the DCI of a grant says about the channel access of the uplink it asks for, or null where it has no field for it. */
export function grantAccess(cell: Cell, params: ParamMap): (Access & { index: number }) | null {
  const mode = accessMode(cell);
  if (mode === "none") return null;
  const { key, rows, default: usual } = CHOICES[mode];
  const value = String(params[key] ?? usual);
  const index = rows.findIndex((r) => r.value === value);
  return index < 0 ? null : { ...rows[index], index };
}

/**
 * Row of ul-AccessConfigListDCI-0-1 or -0-2, Table 7.3.1.1.2-35, where `uplink`; of -1-1 or -1-2 otherwise. Above 52.6 GHz
 * neither has priority classes.
 */
export function accessEntry(cell: Cell, params: ParamMap, uplink: boolean): number {
  const index = grantAccess(cell, params)?.index ?? 0;
  return uplink && accessMode(cell) === "dynamic" ? 4 * index + Number(params.accessPriority ?? 1) - 1 : index;
}

// ---- The length of the extension ----

/** κ, TS 38.211 §4.1. */
const KAPPA = 64;
/** A microsecond is 49152/25 T_c, so 25ths of T_c keep every length exact. */
const MICROSECOND = 49152;
/** N_TA,offset in FR1, in T_c, for a cell that shares no frequencies with LTE (TS 38.133 Table 7.1.2-2). */
export const DEFAULT_TIMING_ADVANCE = 25600;
/** Range of cp-ExtensionC2 and -C3 for each µ (TS 38.331). */
export const EXTENSION_SYMBOLS = { max: 28, minC2: [1, 1, 2], minC3: [1, 2, 3] };

/** T_symb of the symbols before symbol l of a subframe, `count` of them, in T_c. Half subframes are all alike. */
function symbolsBefore(mu: number, l: number, count: number, cp: CyclicPrefix): number {
  const half = (symbolsPerSlot(cp) / 2) * 2 ** mu;
  let sum = 0;
  for (let k = 1; k <= count; k++) {
    const at = (((l - k) % half) + half) % half;
    sum += (symbolStartKappa(mu, at + 1, cp) - symbolStartKappa(mu, at, cp)) * KAPPA;
  }
  return sum;
}

/** T_ext before symbol `l` of a subframe of a transmission that a DCI asked for, in whole T_c, rounded down. */
export function dynamicExtension(config: WaveformConfig, l: number, index: ExtensionIndex): number {
  if (index === 0) return 0;
  const { mu, sharedSpectrum, cyclicPrefix } = config;
  const before = symbolsBefore(mu, l, 1, cyclicPrefix);
  const advance = index === 1 ? 0 : (sharedSpectrum?.timingAdvanceTc ?? DEFAULT_TIMING_ADVANCE);
  const delta = (index === 2 ? 16 : 25) * MICROSECOND + 25 * advance;
  // T'_ext in 25ths of T_c.
  const wanted = (count: number) => 25 * symbolsBefore(mu, l, count, cyclicPrefix) - delta;
  let count = mu === 2 ? 2 : 1;
  if (index > 1) {
    const configured = index === 2 ? sharedSpectrum?.cpExtensionC2 : sharedSpectrum?.cpExtensionC3;
    count = configured ?? 0;
    if (configured === undefined) while (wanted(count + 1) < 25 * before) count++;
  }
  return Math.floor(Math.min(Math.max(wanted(count), 0), 25 * before) / 25);
}

/** The same with a configured grant, whose offset is a row of Table 5.3.1-2. The last row leaves no extension. */
export function configuredGrantExtension({ mu, cyclicPrefix }: WaveformConfig, l: number, offset: number): number {
  if (offset >= 6) return 0;
  return Math.floor((25 * symbolsBefore(mu, l, 2 ** mu, cyclicPrefix) - (16 + 9 * offset) * MICROSECOND) / 25);
}

/** What an uplink channel says about its extension. A PUSCH takes it from its DCI, or from the configured grant. */
function wantedExtension(config: WaveformConfig, slots: Slot[], slot: Slot, a: ChannelAllocation): { dynamic: ExtensionIndex } | { offset: number } {
  if (a.type !== "PUSCH") return { dynamic: Number(a.params.cpExtension ?? 0) as ExtensionIndex };
  if (schedulerOf(slots, slot, a)) return { dynamic: grantAccess(config, a.params)?.extension ?? 0 };
  return { offset: Number(a.params.cgStartingOffset ?? 6) };
}

/**
 * T_ext of an uplink channel in whole T_c, and whether it was asked for one. Only the first transmission that a grant
 * is for has it.
 */
export function prefixExtension(config: WaveformConfig, slots: Slot[], slot: Slot, a: ChannelAllocation): { asked: boolean; length: number } {
  const none = { asked: false, length: 0 };
  if (!canExtendPrefix(config) || !["PUSCH", "PUCCH", "SRS"].includes(a.type)) return none;
  if (a.type === "PUSCH") {
    const [first] = transmissionsOf(slots, a, slot);
    if (first && (first.slot.index !== slot.index || first.data.id !== a.id)) return none;
  }
  const l = (slot.index % slotsPerSubframe(config.mu as Mu)) * symbolsPerSlot(config.cyclicPrefix) + a.startSymbol;
  const wanted = wantedExtension(config, slots, slot, a);
  if ("offset" in wanted) return { asked: wanted.offset < 6, length: configuredGrantExtension(config, l, wanted.offset) };
  return { asked: wanted.dynamic > 0, length: dynamicExtension(config, l, wanted.dynamic) };
}
