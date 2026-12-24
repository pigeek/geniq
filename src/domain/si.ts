// System Information (SIB1 + other SIBs) — scheduled DL data.
// Each SIB transmission is a PDCCH (SI-RNTI, DCI 1_0) + PDSCH pair.
// Timing per TS 38.213 §13 (Type0-PDCCH / SIB1) and TS 38.331 §5.2.2.3.2 (SI windows).

import type { Bwp } from "./carrier";
import type { ParamMap } from "./channelParams";
import { coreset0Index, coreset0Rows, coreset0Table, pdcchBesideSsb, type Coreset0 } from "./coreset0";
import { frequencyRange, slotsPerFrame, symbolsPerSlot, type Mu } from "./nr";
import { defaultTimeDomainRows, siTimeDomainTable, type GrantContext } from "./scheduling";
import { channelDef, type ChannelAllocation, type Slot, type WaveformConfig } from "./types";
import { defaultSsbCase, ssbSpansForSlot, transmittedSsbs, type SsbConfig } from "./ssb";

export const SI_RNTI = 0xffff;

/** Id of the synthetic initial DL BWP that IS CORESET#0 (ocudu models it the
 *  same way: `coreset0_bwp_cfg.crbs = get_coreset0_crbs(...)`). SIB1's PDCCH and
 *  PDSCH live inside it, so DCI 1_0 FD-RA is sized over its N_RB^CORESET0. */
export const SI_CORESET0_BWP_ID = "si-coreset0";

/** The CORESET#0 lowest common RB, TS 38.213 §13: the SSB's
 *  lowest RB minus the resolved `rbOffset`. The offset counts blocks of the PDCCH's
 *  SCS (subCarrierSpacingCommon). In this system that is the carrier's, as for `ssb.startRb`,
 *  whatever the SSB's own is. */
export function coreset0StartCrb(sib1: Sib1Config, ssb: SsbConfig): number {
  return Math.floor(ssb.startRb) - sib1.coreset0.rbOffset;
}

/** The synthetic CORESET#0 initial DL BWP, or null when SIB1/SSB are off or the
 *  resolved CORESET#0 would fall outside the carrier. */
export function coreset0Bwp(config: WaveformConfig, sib1: Sib1Config, ssb: SsbConfig): Bwp | null {
  if (!sib1.enabled || !ssb.enabled) return null;
  const startRb = coreset0StartCrb(sib1, ssb);
  const numRb = sib1.coreset0.nRb;
  if (startRb < 0 || startRb + numRb > config.nRB) return null;
  return {
    id: SI_CORESET0_BWP_ID,
    label: "CORESET#0",
    link: "DL",
    startRb,
    numRb,
    mu: config.mu as Mu,
    cyclicPrefix: config.cyclicPrefix,
    isInitial: true,
  };
}

/** The `coresetId` of a PDCCH in CORESET#0. The MIB describes that one, so it is not in the waveform's list. */
export const CORESET_0 = "coreset-0";

/** What the MIB's CORESET#0 is like, always (TS 38.211 §7.3.2.2). `coreset0`: its DMRS counts from its own first RB. */
export const coreset0Params = (config: WaveformConfig, duration: number): ParamMap => ({
  coreset0: true,
  coresetId: 0,
  coresetDuration: duration,
  cceRegMappingType: "interleaved",
  regBundleSize: 6,
  interleaverSize: 2,
  shiftIndex: config.pci,
});

export interface SibContent {
  sib: string;
  dataHex: string;
}

export interface SiTemplate {
  /** Which slot within the window/occasion carries the transmission. */
  slotOffsetInWindow: number;
  pdcch: { aggregationLevel: number };
  /** Resource blocks counted from CORESET#0's first. */
  pdsch: {
    startRb: number;
    numRb: number;
    mcs: number;
    mcsTable: string;
    /** First symbol and length where the author chose them, by the first symbol of the PDCCH: a slot can have several. Left out, the longest that is free. */
    symbols?: Record<number, [number, number]>;
  };
}

/** SearchSpaceZero resolved parameters — TS 38.213 §13 Tables 13-11..13-15. */
export interface SearchSpace0 {
  O: number;
  M: number; // 1, 0.5, or 2
  /** First symbol of the CORESET; with two sets per slot, of the odd beams' one. */
  firstSymbol: number;
  nSlots: 1 | 2; // search-space sets per slot
}

/** What SIB1 says that nothing else in the waveform does. The rest of it follows from the waveform (`sib1.ts`). */
export interface Sib1Settings {
  /** Three digits, and two or three. */
  mcc: string;
  mnc: string;
  trackingAreaCode: number;
  /** 36 bits. */
  cellIdentity: number;
  /** Left out, the narrowest band that has the carrier. */
  band?: number;
  /** Q_rxlevmin (TS 38.304): an even number of dBm. */
  minLevelDbm: number;
  /** defaultPagingCycle, in frames. */
  pagingCycle: 32 | 64 | 128 | 256;
  /** N of TS 38.304 §7.1 as a part of the cycle, and Ns. */
  pagingFrames: "oneT" | "halfT" | "quarterT" | "oneEighthT" | "oneSixteenthT";
  pagingOccasions: 1 | 2 | 4;
  /** pucch-ResourceCommon: a row of TS 38.213 Table 9.2.1-1. */
  pucchResource: number;
  /** preambleReceivedTargetPower: an even number of dBm. */
  preamblePowerDbm: number;
  /** Of semi-static channel access (TS 37.213 §4.3), in ms. */
  semiStaticPeriodMs: 1 | 2 | 2.5 | 4 | 5 | 10;
  /** Which RedCap devices are kept out: those with one receive branch, and those with two. */
  bars1Rx?: boolean;
  bars2Rx?: boolean;
  /** Only where the waveform has early paging indications. */
  earlyPaging?: EarlyPaging;
  /** intraFreqReselectionRedCap: RedCap devices that are kept out have to stay away from other cells on this frequency too. */
  barsFrequency?: boolean;
}

/** What devices know of early paging indications, DCI format 2_7 (PEI-Config, TS 38.213 §10.4A). */
export interface EarlyPaging {
  /** Paging occasions that one indication is for. */
  occasions: 1 | 2 | 4 | 8;
  /** Groups of devices in each occasion, by their identity. */
  groups: number;
  /** pei-FrameOffset: how many frames before the paging frame. */
  framesAhead: number;
}
export const DEFAULT_EARLY_PAGING: EarlyPaging = { occasions: 1, groups: 1, framesAhead: 0 };

/** PLMN 001-01 is for test networks (TS 23.003). */
export const DEFAULT_SIB1_SETTINGS: Sib1Settings = {
  mcc: "001", mnc: "01", trackingAreaCode: 1, cellIdentity: 1, minLevelDbm: -140, pagingCycle: 128, pagingFrames: "oneT", pagingOccasions: 1,
  pucchResource: 0, preamblePowerDbm: -100, semiStaticPeriodMs: 10,
};

export interface Sib1Config {
  enabled: boolean;
  /** SIB1 is written from the waveform and these. Left out, it is `content`, as the author gives it. */
  settings?: Sib1Settings;
  coreset0: Coreset0;
  searchSpace0: SearchSpace0;
  content: SibContent;
  template: SiTemplate;
  overrides: Record<number, SiTemplate>;
}

export const SI_PERIODICITY_FRAMES = [8, 16, 32, 64, 128, 256, 512];
/** si-WindowLength in slots (TS 38.331 §6.3.2, SI-SchedulingInfo). The last two are for 480 kHz only. */
export function siWindowSlots(mu: Mu): number[] {
  return [5, 10, 20, 40, 80, 160, 320, 640, 1280, ...(mu === 5 ? [2560, 5120] : [])];
}
export const KNOWN_SIBS = ["SIB2", "SIB3", "SIB4", "SIB5", "SIB6", "SIB7", "SIB8", "SIB9"];

export interface SiMessage {
  id: string;
  sibs: string[]; // SIB names bundled into this SI message
  dataHex: string; // combined payload for the message
  siPeriodicityFrames: number;
  siWindowLengthSlots: number;
  template: SiTemplate;
  overrides: Record<number, SiTemplate>;
}

export interface SiConfig {
  sib1: Sib1Config;
  messages: SiMessage[];
}

/** The largest transport block with system information (TS 38.214 §5.1.3.2). */
export const MAX_SI_BITS = 2976;

export function defaultSiTemplate(config: WaveformConfig): SiTemplate {
  return {
    slotOffsetInWindow: 0,
    pdcch: { aggregationLevel: 4 },
    pdsch: { startRb: 0, numRb: Math.min(24, config.nRB), mcs: 5, mcsTable: "64QAM" },
  };
}

export function defaultSiMessage(config: WaveformConfig, id: string): SiMessage {
  return {
    id,
    sibs: ["SIB2"],
    dataHex: "",
    siPeriodicityFrames: 32,
    siWindowLengthSlots: 20,
    template: defaultSiTemplate(config),
    overrides: {},
  };
}

export function defaultSiConfig(config: WaveformConfig): SiConfig {
  const ssbCase = defaultSsbCase(config.mu, config.carrierFreqMHz);
  const coreset0 = coreset0Rows(config, { ssbCase, kSsb: 0 })[0] ?? { muxPattern: 1, nSymb: 2, nRb: 24, rbOffset: 0 };
  return {
    sib1: {
      enabled: false,
      // A UE recovers CORESET#0 from controlResourceSetZero, so only what TS 38.213
      // Tables 13-1 to 13-10A have can be pointed to. This is their first entry.
      coreset0,
      searchSpace0: searchSpaceZeroRows(config, coreset0.nSymb)[2],
      settings: DEFAULT_SIB1_SETTINGS,
      content: { sib: "SIB1", dataHex: "" },
      template: defaultSiTemplate(config),
      overrides: {},
    },
    messages: [],
  };
}

/** Whether anything is sent at all. */
export function siIsOn(si: SiConfig): boolean {
  return si.sib1.enabled || si.messages.length > 0;
}

/** SIB1 with another CORESET#0. The second search space set of a slot can start where the first one's CORESET ends, so it moves along. */
export function withCoreset0(config: WaveformConfig, sib1: Sib1Config, coreset0: Coreset0): Sib1Config {
  const row = searchSpaceZeroIndex(config, sib1);
  const searchSpace0 = searchSpaceZeroRows(config, coreset0.nSymb)[row] ?? sib1.searchSpace0;
  return { ...sib1, coreset0, searchSpace0 };
}

/** A carrier and its SSB, which decide together which CORESET#0 there is. */
interface Cell {
  config: WaveformConfig;
  ssb: SsbConfig;
}

/**
 * SI for a cell that changes. controlResourceSetZero stays as it is while the SSB leads to the same table, and
 * otherwise a CORESET#0 that the new one does not have becomes its first.
 */
export function siForCell(si: SiConfig, before: Cell, { config, ssb }: Cell): SiConfig {
  const rows = coreset0Rows(config, ssb);
  const { coreset0 } = si.sib1;
  if (rows.length === 0 || coreset0Index(config, ssb, coreset0) >= 0) return si;
  const same = coreset0Table(before.config, before.ssb) === coreset0Table(config, ssb);
  const index = same ? Math.max(0, coreset0Index(before.config, before.ssb, coreset0)) : 0;
  return { ...si, sib1: withCoreset0(config, si.sib1, rows[index]) };
}

// ---- Derivation ----

/** Active SSB candidate indices (which beams are transmitted). */
export function activeSsbIndices(config: WaveformConfig, ssb: SsbConfig): number[] {
  return transmittedSsbs(config, ssb).flatMap((on, i) => (on ? [i] : []));
}

/**
 * SIB1 / Type0-PDCCH monitoring slot n0 for SSB index i, counted from the start
 * of an even frame (TS 38.213 §13, multiplexing pattern 1):
 * n0 = (O·2^µ + ⌊i·M⌋) mod N_slot,frame, in an even frame if
 * ⌊(O·2^µ + ⌊i·M⌋) / N_slot,frame⌋ is even and an odd one otherwise — which is
 * the same sum taken modulo the two-frame period.
 */
export function sib1SlotInPeriod(config: WaveformConfig, ss0: SearchSpace0, i: number): number {
  const mu = config.mu as Mu;
  return (Math.floor(ss0.O * 2 ** mu) + Math.floor(i * ss0.M)) % (2 * slotsPerFrame(mu));
}

/** From the first to the second of the two slots a UE monitors for SIB1 (TS 38.213 §13, multiplexing pattern 1). */
export function sib1MonitoringGap(mu: Mu): number {
  return mu === 5 ? 4 : mu === 6 ? 8 : 1;
}

/**
 * What searchSpaceZero can say with multiplexing pattern 1, by index: TS 38.213 Table 13-11 in FR1, 13-12A at 480
 * and 960 kHz, and 13-12 in the rest of FR2.
 */
export function searchSpaceZeroRows(
  { carrierFreqMHz, mu }: Pick<WaveformConfig, "carrierFreqMHz" | "mu">,
  coresetSymbols: number,
): SearchSpace0[] {
  const one = (O: number, firstSymbol = 0): SearchSpace0 => ({ O, M: 1, firstSymbol, nSlots: 1 });
  const two = (O: number, firstSymbol = coresetSymbols): SearchSpace0 => ({ O, M: 0.5, firstSymbol, nSlots: 2 });
  const sparse = (O: number): SearchSpace0 => ({ O, M: 2, firstSymbol: 0, nSlots: 1 });
  if (frequencyRange(carrierFreqMHz) === "FR1") {
    const pairs = [0, 2, 5, 7].flatMap((O) => [one(O), two(O)]);
    return [...pairs, sparse(0), sparse(5), ...[0, 2, 5].flatMap((O) => [one(O, 1), one(O, 2)])];
  }
  const x = mu === 5 ? 1.25 : mu === 6 ? 0.625 : 2.5;
  return [
    ...[0, x, 5].flatMap((O) => [one(O), two(O, 7)]),
    ...[0, x, 5].map((O) => two(O)),
    one(5 + x), two(5 + x, 7), two(5 + x),
    sparse(0), sparse(5),
  ];
}

export function searchSpaceZeroIndex(config: Pick<WaveformConfig, "carrierFreqMHz" | "mu">, sib1: Sib1Config): number {
  const { O, M, firstSymbol, nSlots } = sib1.searchSpace0;
  return searchSpaceZeroRows(config, sib1.coreset0.nSymb).findIndex(
    (row) => row.O === O && row.M === M && row.firstSymbol === firstSymbol && row.nSlots === nSlots,
  );
}

/** A SIB1 transmission of one beam, and what of it is in a slot. */
interface Sib1Occasion {
  ssbIndex: number;
  inSlot: { pdcch: boolean; pdsch: boolean };
  /** Patterns 2 and 3 only: first symbol of the PDCCH, and what the SSB takes in its slot, in symbols of the carrier. */
  beside?: { symbol: number; slotOffset: 0 | 1; from: number; to: number };
}

/**
 * SIB1 on the air in the given absolute slot.
 * - Multiplexing pattern 1: from n0 on per beam, in frames 0,2,… (every 20 ms).
 * - Multiplexing patterns 2/3 (FR2): on the resource blocks beside the SSB, so in the slot of that SSB. For two of the
 *   eight beams of a 240 kHz SSB the PDCCH comes in the slot before (TS 38.213 Table 13-14).
 */
function sib1Occasions(config: WaveformConfig, sib1: Sib1Config, ssb: SsbConfig, absSlot: number): Sib1Occasion[] {
  if (!sib1.enabled) return [];
  const { muxPattern } = sib1.coreset0;
  if (muxPattern === 1) {
    const N = slotsPerFrame(config.mu as Mu);
    const period = 2 * N; // 20 ms
    const slotInPeriod = absSlot % period;
    // Of the two slots it may be in, take the second, as ocudu does to stay clear of the SSB.
    const gap = sib1MonitoringGap(config.mu as Mu);
    return activeSsbIndices(config, ssb)
      .filter((i) => (sib1SlotInPeriod(config, sib1.searchSpace0, i) + gap) % period === slotInPeriod)
      .map((ssbIndex) => ({ ssbIndex, inSlot: { pdcch: true, pdsch: true } }));
  }
  const starting = (slot: number) => ssbSpansForSlot(config, ssb, slot).filter(({ continued }) => !continued);
  return [0, 1].flatMap((ahead) =>
    starting(absSlot + ahead).flatMap(({ ssbIndex, from, to }): Sib1Occasion[] => {
      const pdcch = pdcchBesideSsb(config, ssb, muxPattern, ssbIndex);
      if (!pdcch || (ahead === 1 && pdcch.slot === 0)) return [];
      const beside = { symbol: pdcch.symbol, slotOffset: pdcch.slot === 0 ? 0 : 1, from: Math.ceil(from), to: Math.floor(to) } as const;
      return [{ ssbIndex, beside, inSlot: { pdcch: ahead === 1 || pdcch.slot === 0, pdsch: ahead === 0 } }];
    }),
  );
}

/** SIB1 beams with a PDCCH, a PDSCH or both in the given absolute slot. */
export function sib1BeamsAtSlot(config: WaveformConfig, sib1: Sib1Config, ssb: SsbConfig, absSlot: number): number[] {
  return sib1Occasions(config, sib1, ssb, absSlot).map(({ ssbIndex }) => ssbIndex);
}

/**
 * SI-window occasion slot for the n-th SI message (TS 38.331 §5.2.2.3.2):
 * absolute = k·(T·N) + (n-1)·w + slotOffset. Returns the occurrence index k if
 * absSlot is that message's occasion, else null.
 */
export function siMessageOccurrenceAtSlot(
  config: WaveformConfig,
  messages: SiMessage[],
  msgIndex: number,
  absSlot: number,
): number | null {
  const msg = messages[msgIndex];
  const N = slotsPerFrame(config.mu as Mu);
  const T = msg.siPeriodicityFrames;
  const w = msg.siWindowLengthSlots;
  const period = T * N;
  const occasionInPeriod = msgIndex * w + msg.template.slotOffsetInWindow; // (n-1)·w, n=msgIndex+1
  if (occasionInPeriod >= period) return null; // window doesn't fit
  if (absSlot % period === occasionInPeriod) return Math.floor(absSlot / period);
  return null;
}

/** True if the n-th SI message's *window* covers absSlot (for timeline highlighting). */
export function siMessageWindowCoversSlot(
  config: WaveformConfig,
  messages: SiMessage[],
  msgIndex: number,
  absSlot: number,
): boolean {
  const msg = messages[msgIndex];
  const N = slotsPerFrame(config.mu as Mu);
  const period = msg.siPeriodicityFrames * N;
  const start = msgIndex * msg.siWindowLengthSlots;
  const inPeriod = absSlot % period;
  return inPeriod >= start && inPeriod < start + msg.siWindowLengthSlots;
}

/** Cheap check: does any SI transmission occur on this slot? (no allocation building) */
export function hasSiInSlot(config: WaveformConfig, si: SiConfig, ssb: SsbConfig, absSlot: number): boolean {
  if (sib1BeamsAtSlot(config, si.sib1, ssb, absSlot).length > 0) return true;
  return si.messages.some((_, i) => siMessageOccurrenceAtSlot(config, si.messages, i, absSlot) != null);
}

/** Does any SI message's window cover this slot? (for timeline highlighting) */
export function anySiWindowCoversSlot(config: WaveformConfig, si: SiConfig, absSlot: number): boolean {
  return si.messages.some((_, i) => siMessageWindowCoversSlot(config, si.messages, i, absSlot));
}

// ---- Transient allocation builders (derived, not stored) ----

export interface SiInstance {
  key: string;
  kind: "sib1" | "message";
  refIndex: number; // message index (or -1 for SIB1)
  occurrenceIndex: number;
  ssbIndex?: number;
  label: string;
  /** Slots from the PDCCH to the PDSCH. */
  k0: number;
  /** Which of the two is in the slot asked for. With `k0` above 0 it is only one. */
  inSlot: { pdcch: boolean; pdsch: boolean };
  /** The symbols that its PDSCH can have, and those that it has by itself. */
  times: SiPdschTiming[];
  ownTime: SiPdschTiming;
  pdcch: ChannelAllocation;
  pdsch: ChannelAllocation;
}

/** Where an SI PDSCH sits: always a row of the default table its DCI indexes. */
export interface SiPdschTiming {
  mappingType: string;
  startSymbol: number;
  numSymbols: number;
}

/** A three-symbol CORESET exists only with dmrs-TypeA-Position pos3 (TS 38.211 §7.3.2.2). */
export function siDmrsTypeAPosition(coresetNSymb: number): 2 | 3 {
  return coresetNSymb === 3 ? 3 : 2;
}

/** The longest allocation of a default table between two symbols. SIB1 has to do without some (Tables 5.1.2.1.1-4 and -5). */
function longestRow(table: string, nSymb: number, from: number, to: number, k0: number, sib1: boolean): SiPdschTiming | undefined {
  const rows = defaultTimeDomainRows(table, siDmrsTypeAPosition(nSymb), { k0, sib1 }).filter(([, S, L]) => S >= from && S + L <= to);
  const best = rows.sort((a, b) => b[2] - a[2] || a[1] - b[1])[0];
  return best && { mappingType: best[0], startSymbol: best[1], numSymbols: best[2] };
}

/**
 * The longest default allocation starting after the CORESET. SIB1 is read before
 * any pdsch-TimeDomainAllocationList exists, so a placement outside the default
 * table is one no DCI could describe.
 *
 * With two search space sets per slot an even and an odd beam share the slot and
 * the same resource blocks, so each gets its own half.
 */
function siPdschTiming(
  config: WaveformConfig, muxPattern: number, nSymb: number, firstSymbol: number, half?: "even" | "odd",
): SiPdschTiming {
  const slotEnd = symbolsPerSlot(config.cyclicPrefix);
  // Both beams' CORESETs come first, unless the odd one has the second half-slot.
  const clear = half === "even" && firstSymbol >= 7 ? nSymb : firstSymbol + nSymb;
  let from = clear;
  let to = slotEnd;
  if (half) {
    const middle = firstSymbol >= 7 ? firstSymbol : clear <= 4 ? 8 : 10;
    if (half === "even") to = middle;
    else from = Math.max(clear, middle);
  }
  return longestRow(siTimeDomainTable(config, muxPattern), nSymb, from, to, 0, false)
    ?? { mappingType: "A", startSymbol: clear, numSymbols: Math.max(1, slotEnd - clear) };
}

/** Beside an SSB, SIB1 has the symbols of that SSB, less those of its CORESET. */
function timingBesideSsb(config: WaveformConfig, { muxPattern, nSymb }: Coreset0, beside: NonNullable<Sib1Occasion["beside"]>): SiPdschTiming | undefined {
  const { symbol, slotOffset, from, to } = beside;
  const clear = slotOffset === 0 ? Math.max(from, symbol + nSymb) : from;
  return longestRow(siTimeDomainTable(config, muxPattern), nSymb, clear, to, slotOffset, true);
}

/**
 * What a grant can say of the time: every row of the default table that its PDCCH does not come too late for. That has
 * to be in the first three symbols for mapping type A, and to begin no later than the PDSCH for type B (TS 38.214 §5.1.2.1).
 */
function siPdschTimes(config: WaveformConfig, { muxPattern, nSymb }: Coreset0, firstSymbol: number, k0: number, sib1: boolean): SiPdschTiming[] {
  const slotEnd = symbolsPerSlot(config.cyclicPrefix);
  return defaultTimeDomainRows(siTimeDomainTable(config, muxPattern), siDmrsTypeAPosition(nSymb), { k0, sib1 })
    .filter(([type, S, L]) => S + L <= slotEnd && (k0 > 0 || (type === "A" ? firstSymbol + nSymb <= 3 : S >= firstSymbol)))
    .map(([mappingType, startSymbol, numSymbols]) => ({ mappingType, startSymbol, numSymbols }))
    .sort((a, b) => a.startSymbol - b.startSymbol || a.numSymbols - b.numSymbols);
}

/** The symbols the author chose, if a grant can still say them: with another CORESET#0 it may not. */
function chosenTime({ pdsch }: SiTemplate, firstSymbol: number, times: SiPdschTiming[]): SiPdschTiming | undefined {
  const [S, L] = pdsch.symbols?.[firstSymbol] ?? [];
  return times.find((t) => t.startSymbol === S && t.numSymbols === L);
}

function buildPair(
  config: WaveformConfig,
  key: string,
  label: string,
  template: SiTemplate,
  coresetNSymb: number,
  payload: string,
  bwp: Bwp,
  si: { kind: "sib1" | "message"; firstSymbol: number; timing: SiPdschTiming },
): { pdcch: ChannelAllocation; pdsch: ChannelAllocation } {
  const pdcchId = `${key}:pdcch`;
  // The CORESET is the whole CORESET#0 BWP (all frequency-domain groups), with
  // the standard interleaved CCE-REG mapping L=6/R=2 and n_shift = N_ID^cell
  // (TS 38.211 §7.3.2.2). SIB1 uses the Type0 *common* search space; its DCI /
  // DM-RS scrambling identity is the PCI (no dedicated config exists yet).
  const pdcch: ChannelAllocation = {
    id: pdcchId,
    type: "PDCCH",
    startSymbol: si.firstSymbol,
    numSymbols: coresetNSymb,
    bwpId: bwp.id,
    startRb: 0, // BWP-relative: the CORESET spans the initial BWP
    numRb: bwp.numRb,
    coresetId: CORESET_0,
    params: {
      ...coreset0Params(config, coresetNSymb),
      aggregationLevel: template.pdcch.aggregationLevel,
      dciFormat: "1_0",
      cceStart: 0,
      searchSpaceType: si.kind === "sib1" ? "common-Type0" : "common-Type0A",
      searchSpaceId: 0,
      dciScramblingRnti: 0,
    },
    label,
    readonly: true,
  };
  // SIB1 PDSCH sits inside CORESET#0, in the symbols *after* the CORESET so it
  // never shares symbols with the SSB (ocudu schedules SIB1 in the n0+1 slot and
  // in post-CORESET symbols for exactly this reason). Everything below that a
  // dedicated configuration would choose is fixed for DCI format 1_0: type 1
  // DMRS on port 1000, no data in DMRS symbols unless there are only two, and
  // dmrs-AdditionalPosition pos2 (TS 38.214 §4.1 and §5.1.6.2).
  const pdsch: ChannelAllocation = {
    id: `${key}:pdsch`,
    type: "PDSCH",
    startSymbol: si.timing.startSymbol,
    numSymbols: si.timing.numSymbols,
    bwpId: bwp.id,
    startRb: Math.min(template.pdsch.startRb, bwp.numRb - Math.min(template.pdsch.numRb, bwp.numRb)),
    numRb: Math.min(template.pdsch.numRb, bwp.numRb),
    params: {
      mcs: template.pdsch.mcs,
      mcsTable: template.pdsch.mcsTable,
      rnti: SI_RNTI,
      systemInformationIndicator: si.kind === "sib1" ? 0 : 1,
      data: payload,
      numLayers: 1,
      dmrsType: 1,
      dmrsMaxLength: 1,
      dmrsCdmGroups: si.timing.numSymbols === 2 ? 1 : 2, // with two symbols, data goes beside the DMRS
      dmrsAddPos: 2,
      mappingType: si.timing.mappingType,
      dmrsTypeAPosition: siDmrsTypeAPosition(coresetNSymb),
      nSCID: 0,
      // SI-RNTI PDSCH uses interleaved VRB-to-PRB mapping (TS 38.211 §7.3.1.6).
      vrbToPrbMapping: "interleaved",
    },
    scheduledBy: pdcchId,
    label,
    readonly: true,
  };
  return { pdcch, pdsch };
}

/** All SI instances (SIB1 + SI messages) that fall on the given absolute slot. */
export function siInstancesForSlot(
  config: WaveformConfig,
  si: SiConfig,
  ssb: SsbConfig,
  absSlot: number,
): SiInstance[] {
  const out: SiInstance[] = [];

  // SI lives inside CORESET#0 (the initial DL BWP). Without a valid one there is
  // nowhere spec-legal to place it, so emit nothing.
  const bwp = coreset0Bwp(config, si.sib1, ssb);
  if (!bwp) return out;

  const { coreset0, searchSpace0: ss0 } = si.sib1;
  for (const { ssbIndex: beam, inSlot, beside } of sib1Occasions(config, si.sib1, ssb, absSlot)) {
    // Both slots of a transmission belong to one occurrence, the PDSCH's.
    const occ = Math.floor((absSlot + (inSlot.pdsch ? 0 : 1)) / (2 * slotsPerFrame(config.mu as Mu)));
    const tmpl = si.sib1.overrides[occ] ?? si.sib1.template;
    const label = `SIB1${beam > 0 ? ` (SSB#${beam})` : ""}`;
    const key = `sib1:${occ}:${beam}`;
    // With two search space sets per slot the even beams start at symbol 0 and
    // only the odd ones at the listed symbol (TS 38.213 Table 13-11).
    const half = ss0.nSlots === 2 ? (beam % 2 === 0 ? "even" : "odd") : undefined;
    const firstSymbol = beside ? beside.symbol : half === "even" ? 0 : ss0.firstSymbol;
    const ownTime = beside
      ? timingBesideSsb(config, coreset0, beside)
      : siPdschTiming(config, coreset0.muxPattern, coreset0.nSymb, ss0.firstSymbol, half);
    if (!ownTime) continue;
    const k0 = beside?.slotOffset ?? 0;
    const times = siPdschTimes(config, coreset0, firstSymbol, k0, true);
    const { pdcch, pdsch } = buildPair(config, key, "SIB1", tmpl, coreset0.nSymb, si.sib1.content.dataHex, bwp, {
      kind: "sib1",
      firstSymbol,
      timing: chosenTime(tmpl, firstSymbol, times) ?? ownTime,
    });
    out.push({ key, kind: "sib1", refIndex: -1, occurrenceIndex: occ, ssbIndex: beam, label, k0, inSlot, times, ownTime, pdcch, pdsch });
  }

  si.messages.forEach((msg, idx) => {
    const occ = siMessageOccurrenceAtSlot(config, si.messages, idx, absSlot);
    if (occ == null) return;
    const tmpl = msg.overrides[occ] ?? msg.template;
    const label = `SI#${idx + 1} (${msg.sibs.join(",")})`;
    const times = siPdschTimes(config, coreset0, 0, 0, false);
    const ownTime = siPdschTiming(config, coreset0.muxPattern, coreset0.nSymb, 0);
    const { pdcch, pdsch } = buildPair(config, `si${idx}:${occ}`, label, tmpl, si.sib1.coreset0.nSymb, msg.dataHex, bwp, {
      kind: "message",
      firstSymbol: 0,
      timing: chosenTime(tmpl, 0, times) ?? ownTime,
    });
    const inSlot = { pdcch: true, pdsch: true };
    out.push({ key: `si${idx}:${occ}`, kind: "message", refIndex: idx, occurrenceIndex: occ, label, k0: 0, inSlot, times, ownTime, pdcch, pdsch });
  });

  return out;
}

/** What a transmission is set with: the same as all of its kind, unless it was detached and has settings of its own. */
export function siTemplateOf(si: SiConfig, { kind, refIndex, occurrenceIndex }: SiInstance): { template: SiTemplate; detached: boolean } {
  const { template, overrides } = kind === "sib1" ? si.sib1 : si.messages[refIndex];
  const own = overrides[occurrenceIndex] as SiTemplate | undefined;
  return { template: own ?? template, detached: own !== undefined };
}

/** The settings with another template for a transmission, and for all of its kind unless it is detached. */
export function withSiTemplate(si: SiConfig, inst: SiInstance, template: SiTemplate): SiConfig {
  const change = <T extends Pick<Sib1Config, "template" | "overrides">>(of: T): T =>
    siTemplateOf(si, inst).detached ? { ...of, overrides: { ...of.overrides, [inst.occurrenceIndex]: template } } : { ...of, template };
  return inst.kind === "sib1"
    ? { ...si, sib1: change(si.sib1) }
    : { ...si, messages: si.messages.map((m, i) => (i === inst.refIndex ? change(m) : m)) };
}

/** A template with these symbols for the PDSCH of a transmission. What it has by itself is not a choice. */
export function withSiTime(template: SiTemplate, { pdcch, ownTime }: SiInstance, time: SiPdschTiming | undefined): SiTemplate {
  const { symbols: before, ...pdsch } = template.pdsch;
  const { [pdcch.startSymbol]: _, ...others } = before ?? {};
  const symbols = !time || time.startSymbol === ownTime.startSymbol && time.numSymbols === ownTime.numSymbols
    ? others
    : { ...others, [pdcch.startSymbol]: [time.startSymbol, time.numSymbols] as [number, number] };
  return { ...template, pdsch: Object.keys(symbols).length ? { ...pdsch, symbols } : pdsch };
}

/** The PDCCHs and PDSCHs of these instances that are in the slot they were asked for, back to front for drawing. */
export function siAllocationsInSlot(instances: SiInstance[]): ChannelAllocation[] {
  return instances.flatMap(({ inSlot, pdsch, pdcch }) => [...(inSlot.pdsch ? [pdsch] : []), ...(inSlot.pdcch ? [pdcch] : [])]);
}

export { channelDef };

/** What the cell contributes to every grant: CORESET#0's size sets N_BWP,init for DCI 1_0 in a common search space. */
export function grantContext(config: WaveformConfig, si: SiConfig, ssb: SsbConfig, slots?: Slot[]): GrantContext {
  const coreset0 = coreset0Bwp(config, si.sib1, ssb);
  return {
    slots,
    offsetToCarrier: config.offsetToCarrier,
    coreset0Size: coreset0?.numRb,
    coreset0Start: coreset0?.startRb,
    muxPattern: si.sib1.enabled ? si.sib1.coreset0.muxPattern : 1,
    redCap: config.redCap,
  };
}
