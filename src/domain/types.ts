import type { LteCrsPattern } from "./lteCrs";
import type { SharedSpectrum } from "./rbSets";
import type { CyclicPrefix, DuplexMode, Mu, SlotDirection, TddPattern } from "./nr";
import type { Bwp } from "./carrier";
import type { PrachConfig } from "./prach";
import type { RateMatchPattern } from "./rateMatch";
import type { RedCapConfig } from "./redcap";
import type { SsbConfig } from "./ssb";
import type { SiConfig } from "./si";

/** Physical channels & signals that can be placed on the resource grid. */
export type ChannelType =
  | "SSB"
  | "PDCCH"
  | "PDSCH"
  | "CSI-RS"
  | "PRS"
  | "PDCCH-DMRS"
  | "PRACH"
  | "PUSCH"
  | "PUCCH"
  | "SRS";

export type Link = "DL" | "UL";

export interface ChannelDef {
  type: ChannelType;
  label: string;
  link: Link;
  color: string;
  description: string;
}

export const CHANNEL_CATALOG: ChannelDef[] = [
  { type: "SSB", label: "SSB", link: "DL", color: "#a855f7", description: "PSS/SSS/PBCH synchronization block" },
  { type: "PDCCH", label: "PDCCH", link: "DL", color: "#0ea5e9", description: "Downlink control channel (CORESET)" },
  { type: "PDSCH", label: "PDSCH", link: "DL", color: "#3b82f6", description: "Downlink shared data channel" },
  { type: "CSI-RS", label: "CSI-RS", link: "DL", color: "#14b8a6", description: "Channel state information reference signal" },
  { type: "PRS", label: "PRS", link: "DL", color: "#f472b6", description: "Positioning reference signal" },
  { type: "PRACH", label: "PRACH", link: "UL", color: "#ef4444", description: "Random access channel" },
  { type: "PUSCH", label: "PUSCH", link: "UL", color: "#22c55e", description: "Uplink shared data channel" },
  { type: "PUCCH", label: "PUCCH", link: "UL", color: "#84cc16", description: "Uplink control channel" },
  { type: "SRS", label: "SRS", link: "UL", color: "#eab308", description: "Sounding reference signal" },
];

export function channelDef(type: ChannelType): ChannelDef {
  return CHANNEL_CATALOG.find((c) => c.type === type) ?? CHANNEL_CATALOG[0];
}

/**
 * Grid draw priority (higher = on top). Reflects rate-matching precedence:
 * data (PDSCH/PUSCH) sits at the bottom; control (PDCCH/PUCCH) and reference
 * signals are drawn over it, since data is rate-matched around them.
 */
const CHANNEL_Z: Record<ChannelType, number> = {
  PDSCH: 0,
  PUSCH: 0,
  PRACH: 1,
  SSB: 1,
  "CSI-RS": 2,
  PRS: 2,
  SRS: 2,
  PUCCH: 2,
  PDCCH: 3,
  "PDCCH-DMRS": 3,
};

export function channelZ(type: ChannelType): number {
  return CHANNEL_Z[type] ?? 1;
}

/** Allocations ordered back-to-front for drawing (stable within equal z). */
export function drawOrder(allocations: ChannelAllocation[]): ChannelAllocation[] {
  return allocations
    .map((a, i) => ({ a, i }))
    .sort((x, y) => channelZ(x.a.type) - channelZ(y.a.type) || x.i - y.i)
    .map((e) => e.a);
}

/** A channel instance placed on a slot's resource grid. */
export interface ChannelAllocation {
  id: string;
  type: ChannelType;
  /** Start OFDM symbol (0-based) and count within the slot. */
  startSymbol: number;
  numSymbols: number;
  /**
   * Start resource block (0-based) and count, **relative to the start of the
   * allocation's bandwidth part** — not to the carrier. This is the coordinate
   * system the spec uses for scheduling (DCI RIV is over N_BWP^size), so it is
   * the one stored. Use `allocationCarrierRb` to project onto the carrier grid.
   */
  startRb: number;
  numRb: number;
  /** Bandwidth part this allocation lives in. */
  bwpId?: string;
  /** For PDCCH: the CORESET of the waveform it is in, which decides its bandwidth part, blocks and duration. */
  coresetId?: string;
  /** Channel-specific parameters (keyed by ParamSpec.key). */
  params: Record<string, number | string | boolean>;
  /** For PDSCH and PUSCH: id of the PDCCH whose DCI schedules it, in this slot or an earlier one. */
  scheduledBy?: string;
  /** Optional display label override (e.g. "SIB1", "SI#2"). */
  label?: string;
  /** Derived/projected allocation (e.g. system information) — not directly editable on the grid. */
  readonly?: boolean;
}

export interface Slot {
  id: string;
  /** Absolute slot index within the waveform timeline. */
  index: number;
  direction: SlotDirection;
  allocations: ChannelAllocation[];
}

/**
 * The cell and its carrier. The grid is given with a new waveform and stays: duplex mode, numerology, bandwidth and TDD
 * pattern. The frequencies change with `retuned`, and the PCI and the power of the SSB are set where the SSB is.
 */
export interface WaveformConfig {
  id: string;
  name: string;
  duplexMode: DuplexMode;
  mu: Mu;
  cyclicPrefix: CyclicPrefix;
  bandwidthMHz: number;
  nRB: number;
  pci: number; // physical cell ID 0..1007
  carrierFreqMHz: number;
  /** FDD: centre of the uplink carrier, which has the downlink's grid. Left out, it is taken to be the downlink's. */
  uplinkFreqMHz?: number;
  /** absoluteFrequencyPointA — origin of the common RB grid (TS 38.211 §4.4.4.2). */
  pointAMHz: number;
  /** offsetToCarrier — common RBs from Point A to the carrier's first RB. */
  offsetToCarrier: number;
  /**
   * ss-PBCH-BlockPower — the SSB EPRE, in dBm (TS 38.331, range -60..50).
   *
   * This is the absolute reference the whole waveform hangs off: every other
   * power parameter in the editor is an EPRE *ratio* relative to either the SSB
   * or the PDSCH DMRS, so without this they cannot resolve to a level.
   */
  ssbPowerDbm: number;
  tddPattern: TddPattern; // used when duplexMode === "TDD"
  /** pattern2 of tdd-UL-DL-ConfigurationCommon: takes turns with the first. */
  tddPattern2?: TddPattern;
  /** LTE carriers on the same frequencies, whose reference signals a PDSCH is mapped around (TS 38.214 §5.1.4.2). */
  lteCrs?: LteCrsPattern[];
  /** Blocks that devices were told to keep free of their PDSCHs. */
  rateMatchPatterns?: RateMatchPattern[];
  /** Present when others share the carrier's band without a licence: RB sets, interlaces and DCI fields for channel access. */
  sharedSpectrum?: SharedSpectrum;
  /** Present when some of the devices are RedCap ones, with less bandwidth and fewer antennas (TS 38.213 §17.1). */
  redCap?: RedCapConfig;
}

/** A CORESET, which PDCCHs of any slot can be in (`coresets.ts`). */
export interface Coreset {
  id: string;
  bwpId: string;
  /** Counted in the bandwidth part, as for an allocation. With a bitmap in `params` they are only its outline. */
  startRb: number;
  numRb: number;
  /** Its other settings: the PDCCH parameters of the group "CORESET". */
  params: Record<string, number | string | boolean>;
}

export interface Waveform {
  config: WaveformConfig;
  /** Bandwidth parts. Allocations address frequency relative to one of these. */
  bwps: Bwp[];
  /** CORESETs. Every PDCCH is in one of these, except those of system information, which are in the MIB's. */
  coresets: Coreset[];
  slots: Slot[];
  /** Waveform-level SSB signal, auto-projected onto slots by periodicity. */
  ssb: SsbConfig;
  /** Waveform-level system information (SIB1 + SI messages), auto-projected as scheduled PDCCH+PDSCH. */
  si: SiConfig;
  /** Waveform-level PRACH; occasions are derived from the resolved configuration. */
  prach: PrachConfig;
}
