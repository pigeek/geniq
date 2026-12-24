// 5G NR domain constants and helpers.
// References: 3GPP TS 38.211 (physical channels), 38.213 (TDD), 38.104 (BW).

/** Subcarrier spacing configuration, TS 38.211 Table 4.2-1. */
export type Mu = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type FrequencyRange = "FR1" | "FR2-1" | "FR2-2";

/** Where FR2, and in it FR2-2, start, in MHz (TS 38.104 Table 5.1-1). */
const FR2_START_MHZ = 24250;
const FR2_2_START_MHZ = 52600;

export function frequencyRange(carrierFreqMHz: number): FrequencyRange {
  if (carrierFreqMHz < FR2_START_MHZ) return "FR1";
  return carrierFreqMHz < FR2_2_START_MHZ ? "FR2-1" : "FR2-2";
}

/** Operation with shared spectrum channel access below 7.125 GHz, which has rules of its own in many places. */
export const isSharedFr1 = (config: { carrierFreqMHz: number; sharedSpectrum?: object }): boolean =>
  config.sharedSpectrum !== undefined && frequencyRange(config.carrierFreqMHz) === "FR1";

export const SUBCARRIERS_PER_RB = 12;

/** Subcarrier spacing in kHz for a given numerology µ: SCS = 15 * 2^µ. */
export function scsKhz(mu: Mu): number {
  return 15 * 2 ** mu;
}

/** Number of slots per 1ms subframe = 2^µ. */
export function slotsPerSubframe(mu: Mu): number {
  return 2 ** mu;
}

/** Number of slots per 10ms radio frame. */
export function slotsPerFrame(mu: Mu): number {
  return 10 * slotsPerSubframe(mu);
}

export type CyclicPrefix = "normal" | "extended";

/** OFDM symbols per slot: 14 for normal CP, 12 for extended CP (only µ=2). */
export function symbolsPerSlot(cp: CyclicPrefix): number {
  return cp === "extended" ? 12 : 14;
}

/** Units of κ·T_c = 1/30.72 MHz in a subframe (TS 38.211 §4.1). */
export const KAPPA_PER_SUBFRAME = 30720;

/** Where symbol l starts, counted from the start of its subframe, in units of κ·T_c (TS 38.211 §5.3.1). Exact. */
export function symbolStartKappa(mu: number, l: number, cp: CyclicPrefix = "normal"): number {
  if (cp === "extended") return (l * (2048 + 512)) / 2 ** mu;
  // The first symbol of every half subframe has a prefix 16 units longer.
  return (l * (2048 + 144)) / 2 ** mu + 16 * Math.ceil(l / (7 * 2 ** mu));
}

/** A time from the start of a subframe, in units of κ·T_c, as symbols of a numerology, or parts of one. */
export function symbolAt(mu: number, time: number, cp: CyclicPrefix = "normal"): number {
  const start = (l: number) => symbolStartKappa(mu, l, cp);
  let l = Math.floor((time / KAPPA_PER_SUBFRAME) * symbolsPerSlot(cp) * 2 ** mu);
  while (start(l) > time) l--;
  while (start(l + 1) <= time) l++;
  return l + (time - start(l)) / (start(l + 1) - start(l));
}

/**
 * Resource blocks of a carrier by channel bandwidth in MHz and µ: TS 38.104 v17.10.0 Tables 5.3.2-1 to -3.
 * They also say which spacings a carrier can have. 240 kHz is not among them: only an SSB has it.
 */
const CARRIER_BLOCKS: Record<FrequencyRange, Record<number, Partial<Record<Mu, number>>>> = {
  FR1: {
    5: { 0: 25, 1: 11 },
    10: { 0: 52, 1: 24, 2: 11 },
    15: { 0: 79, 1: 38, 2: 18 },
    20: { 0: 106, 1: 51, 2: 24 },
    25: { 0: 133, 1: 65, 2: 31 },
    30: { 0: 160, 1: 78, 2: 38 },
    35: { 0: 188, 1: 92, 2: 44 },
    40: { 0: 216, 1: 106, 2: 51 },
    45: { 0: 242, 1: 119, 2: 58 },
    50: { 0: 270, 1: 133, 2: 65 },
    60: { 1: 162, 2: 79 },
    70: { 1: 189, 2: 93 },
    80: { 1: 217, 2: 107 },
    90: { 1: 245, 2: 121 },
    100: { 1: 273, 2: 135 },
  },
  "FR2-1": {
    50: { 2: 66, 3: 32 },
    100: { 2: 132, 3: 66 },
    200: { 2: 264, 3: 132 },
    400: { 3: 264 },
  },
  "FR2-2": {
    100: { 3: 66 },
    400: { 3: 264, 5: 66, 6: 33 },
    800: { 5: 124, 6: 62 },
    1600: { 5: 248, 6: 124 },
    2000: { 6: 148 },
  },
};

/** The spacings a carrier can have at a frequency. */
export function carrierMus(carrierFreqMHz: number): Mu[] {
  const rows = Object.values(CARRIER_BLOCKS[frequencyRange(carrierFreqMHz)]);
  return ([0, 1, 2, 3, 4, 5, 6] as Mu[]).filter((mu) => rows.some((row) => row[mu]));
}

/** The channel bandwidths in MHz for a spacing at a frequency. */
export function carrierBandwidths(carrierFreqMHz: number, mu: Mu): number[] {
  const rows = CARRIER_BLOCKS[frequencyRange(carrierFreqMHz)];
  return Object.keys(rows).map(Number).filter((bandwidth) => rows[bandwidth][mu]);
}

/** Resource blocks for a channel bandwidth, or as many as fit in 95 % of it where the tables have no value. */
export function suggestNrb(bandwidthMHz: number, mu: Mu, carrierFreqMHz: number): number {
  const fromTable = CARRIER_BLOCKS[frequencyRange(carrierFreqMHz)][bandwidthMHz]?.[mu];
  return fromTable ?? Math.max(1, Math.floor((bandwidthMHz * 950) / (SUBCARRIERS_PER_RB * scsKhz(mu))));
}

// ---- TDD ----

export const DUPLEX_MODES = ["TDD", "FDD"] as const;
export type DuplexMode = (typeof DUPLEX_MODES)[number];

/** dl-UL-TransmissionPeriodicity values in ms (TS 38.213). */
export const TDD_PERIODICITIES = [0.5, 0.625, 1, 1.25, 2, 2.5, 3, 4, 5, 10];

/**
 * Whether a TDD pattern can repeat with this period (TS 38.213 §11.1). Most need a whole number of slots; 10 ms
 * is not there for 960 kHz.
 */
export function tddPeriodIsValid(periodicityMs: number, mu: Mu): boolean {
  return Number.isInteger(periodicityMs * slotsPerSubframe(mu)) && !(periodicityMs === 10 && mu === 6);
}

export interface TddPattern {
  periodicityMs: number;
  nrofDownlinkSlots: number;
  nrofDownlinkSymbols: number; // DL symbols at the start of the slot after those
  nrofUplinkSlots: number;
  nrofUplinkSymbols: number; // UL symbols at the end of the slot before those
}

/** tdd-UL-DL-ConfigurationCommon: one pattern that repeats, or two that take turns. */
export interface TddConfig {
  duplexMode: DuplexMode;
  mu: Mu;
  cyclicPrefix: CyclicPrefix;
  tddPattern: TddPattern;
  tddPattern2?: TddPattern;
}

/** Whether patterns of these periods can repeat: the sum has to divide 20 ms (TS 38.213 §11.1). */
export function tddPeriodsFit(...periodsMs: number[]): boolean {
  return Number.isInteger(20 / periodsMs.reduce((a, b) => a + b, 0));
}

export const DEFAULT_TDD_PATTERN: TddPattern = {
  periodicityMs: 2.5,
  nrofDownlinkSlots: 3,
  nrofDownlinkSymbols: 10,
  nrofUplinkSlots: 1,
  nrofUplinkSymbols: 2,
};

export type SlotDirection = "D" | "U" | "S" | "F"; // downlink, uplink, special, flexible

/** The default pattern's proportions over another period: one slot in five uplink, a special slot, the rest downlink. */
export function fillTddPeriod(periodicityMs: number, mu: Mu): TddPattern {
  const slots = slotsInPeriod({ ...DEFAULT_TDD_PATTERN, periodicityMs }, mu);
  const nrofUplinkSlots = slots > 1 ? Math.max(1, Math.floor(slots / 5)) : 0;
  return { ...DEFAULT_TDD_PATTERN, periodicityMs, nrofUplinkSlots, nrofDownlinkSlots: Math.max(0, slots - 1 - nrofUplinkSlots) };
}

/** Number of slots contained in one TDD periodicity for a given µ. */
export function slotsInPeriod(pattern: TddPattern, mu: Mu): number {
  return Math.round(pattern.periodicityMs * slotsPerSubframe(mu));
}

/** Slots until the TDD pattern, or the two of them, start over. */
export function tddPeriodSlots({ mu, tddPattern, tddPattern2 }: TddConfig): number {
  return slotsInPeriod(tddPattern, mu) + (tddPattern2 ? slotsInPeriod(tddPattern2, mu) : 0);
}

/** What the symbols of a slot are for: downlink for so many at its start, uplink for so many at its end, flexible between. */
export interface SlotFormat {
  downlink: number;
  uplink: number;
}

/**
 * The format of a slot, counted from the start of an even frame (TS 38.213 §11.1). A pattern begins with its downlink
 * slots and ends with its uplink slots. Its downlink symbols follow the former and its uplink symbols precede the
 * latter, which may be two different slots with flexible ones between them.
 */
export function slotFormat(config: TddConfig, index: number): SlotFormat {
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const first = slotsInPeriod(config.tddPattern, config.mu);
  const within = index % Math.max(1, tddPeriodSlots(config));
  const second = config.tddPattern2 && within >= first;
  const pattern = second ? config.tddPattern2! : config.tddPattern;
  const slot = second ? within - first : within;
  const uplinkFrom = slotsInPeriod(pattern, config.mu) - pattern.nrofUplinkSlots;
  if (slot < pattern.nrofDownlinkSlots) return { downlink: symbols, uplink: 0 };
  if (slot >= uplinkFrom) return { downlink: 0, uplink: symbols };
  const downlink = slot === pattern.nrofDownlinkSlots ? Math.min(symbols, pattern.nrofDownlinkSymbols) : 0;
  const uplink = slot === uplinkFrom - 1 ? Math.min(symbols - downlink, pattern.nrofUplinkSymbols) : 0;
  return { downlink, uplink };
}

/** The direction of a slot, counted from the start of an even frame. With FDD each link has it to itself. */
export function slotDirection(config: TddConfig, index: number): SlotDirection {
  if (config.duplexMode === "FDD") return "D";
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const { downlink, uplink } = slotFormat(config, index);
  return downlink === symbols ? "D" : uplink === symbols ? "U" : downlink + uplink > 0 ? "S" : "F";
}

/** The directions of the slots until the pattern starts over. */
export function tddDirections(config: TddConfig): SlotDirection[] {
  return Array.from({ length: tddPeriodSlots(config) }, (_, i) => slotDirection({ ...config, duplexMode: "TDD" }, i));
}

/**
 * How many symbols lie at least between what a device receives and what it sends after it, and between what it sends and
 * what it receives after that. Changing direction takes it N_Rx-Tx and N_Tx-Rx (TS 38.211 Table 4.3.2-3). It also sends
 * N_TA,offset earlier than the cell counts (§4.3.1; TS 38.133 Table 7.1.2-2), which makes the first gap longer and the
 * second shorter. This is for a device next to the cell: one further away sends earlier still.
 */
export function switchingSymbols(
  config: { carrierFreqMHz: number; mu: Mu; cyclicPrefix: CyclicPrefix; duplexMode: DuplexMode; lteCrs?: unknown[] },
): { toSend: number; toReceive: number } {
  const fr1 = frequencyRange(config.carrierFreqMHz) === "FR1";
  const change = fr1 ? 25600 : 13792;
  const besideLte = config.duplexMode === "FDD" ? 0 : 39936;
  const early = !fr1 ? 13792 : config.lteCrs?.length ? besideLte : 25600;
  const symbol = (64 * (2048 + (config.cyclicPrefix === "extended" ? 512 : 144))) / 2 ** config.mu;
  return { toSend: Math.ceil((change + early) / symbol), toReceive: Math.ceil(Math.max(0, change - early) / symbol) };
}

export const DIRECTION_LABEL: Record<SlotDirection, string> = {
  D: "Downlink",
  U: "Uplink",
  S: "Special",
  F: "Flexible",
};

/** What a slot is for. With FDD it is both links at once. */
export function slotLabel(config: { duplexMode: DuplexMode }, direction: SlotDirection): string {
  return config.duplexMode === "FDD" ? "Downlink and uplink" : DIRECTION_LABEL[direction];
}

export const DIRECTION_COLOR: Record<SlotDirection, string> = {
  D: "#3b82f6",
  U: "#22c55e",
  S: "#f59e0b",
  F: "#6b7280",
};
