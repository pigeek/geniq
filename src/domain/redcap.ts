// Which bandwidth parts a device has. RRC tells each device its own, so two devices on one carrier need not know of
// each other's. RedCap devices (reduced capability, TS 38.213 §17.1) are why that matters most: they have 20 MHz of
// a carrier at most, and in place of the cell's initial bandwidth parts they can have initial ones of their own.

import type { Bwp } from "./carrier";
import { rntiType } from "./mbs";
import { frequencyRange, suggestNrb, type Mu } from "./nr";
import { cellSsbs, snapSsbStart, ssbBlockedRbs, type CellSsb, type NcdSsb, type SsbConfig } from "./ssb";
import { resolvePrach, type PrachConfig } from "./prach";
import type { ChannelAllocation, Link, Slot, WaveformConfig } from "./types";

export interface RedCapConfig {
  /** C-RNTIs of the devices that are RedCap ones. Every other device is a normal one. */
  rntis: number[];
  /** Those of them that cannot send and receive at once in FDD (halfDuplexFDD-TypeA-RedCap, TS 38.213 §17.2). */
  halfDuplex?: number[];
  /** SSBs of their own, one for a bandwidth part at most. */
  ssbs?: NcdSsb[];
  /**
   * Random access settings for their own initial uplink bandwidth part (its rach-ConfigCommon), and the preamble
   * that one of them sends. Without them they use the cell's.
   */
  prach?: PrachConfig;
}

/** TS 38.306 §4.2.21.1: two receive branches at most, and one to transmit. */
export const REDCAP_MAX_LAYERS = { DL: 2, UL: 1 };

type Carrier = Pick<WaveformConfig, "carrierFreqMHz" | "mu">;

/** The most bandwidth a RedCap device has (TS 38.306 §4.2.21.1), and the resource blocks of a channel that wide. */
export const redCapBandwidthMHz = ({ carrierFreqMHz }: Pick<Carrier, "carrierFreqMHz">): number =>
  frequencyRange(carrierFreqMHz) === "FR1" ? 20 : 100;
export const redCapMaxRbs = (config: Carrier): number => suggestNrb(redCapBandwidthMHz(config), config.mu as Mu, config.carrierFreqMHz);

/** Whether no normal device has this bandwidth part. */
export const isOnlyForRedCap = (bwp: Bwp): boolean => bwp.isRedCapInitial === true || bwp.devices === "redcap";

/** Channels that are for one device, or from it. */
export const isDedicated = ({ type, params }: Pick<ChannelAllocation, "type" | "params">): boolean =>
  type === "PDSCH" ? rntiType(params) === "C-RNTI" : ["PUSCH", "PUCCH", "SRS"].includes(type);

const rntiOf = ({ params }: Pick<ChannelAllocation, "params">) => Number(params.rnti ?? 1);

/** Whether a RedCap device is meant: by its RNTI or, where many devices are, by a bandwidth part only those have. */
export function isForRedCap(redCap: RedCapConfig | undefined, bwps: Bwp[], a: ChannelAllocation): boolean {
  if (!redCap) return false;
  if (isDedicated(a)) return redCap.rntis.includes(rntiOf(a));
  const own = bwps.find((b) => b.id === a.bwpId);
  return own !== undefined && isOnlyForRedCap(own);
}

/** BWP#0 of a link: the cell's, or the one for RedCap devices where there is one. */
export function initialBwp(bwps: Bwp[], link: Link, redCap = false): Bwp | undefined {
  const own = redCap ? bwps.find((b) => b.link === link && b.isRedCapInitial) : undefined;
  return own ?? bwps.find((b) => b.link === link && b.isInitial && !b.isRedCapInitial);
}

/** A device as its bandwidth parts depend on it. Without an RNTI, any of its kind. */
export interface DeviceKind {
  redCap: boolean;
  rnti?: number;
}

/**
 * The bandwidth parts a device has, each link's initial one first and marked as such. A RedCap device has none that
 * is wider than it can be.
 */
export function bwpsOfDevice(config: Carrier, bwps: Bwp[], { redCap, rnti }: DeviceKind): Bwp[] {
  const most = redCapMaxRbs(config);
  const has = (b: Bwp) => {
    if (b.devices === undefined) return !redCap || b.numRb <= most;
    if (typeof b.devices === "string") return (b.devices === "redcap") === redCap;
    return rnti !== undefined && b.devices.includes(rnti);
  };
  return (["DL", "UL"] as const).flatMap((link) => {
    const initial = initialBwp(bwps, link, redCap);
    const others = bwps.filter((b) => b.link === link && b !== initial && !b.isInitial && !b.isRedCapInitial && has(b));
    return [...(initial ? [{ ...initial, isInitial: true }] : []), ...others];
  });
}

/**
 * The bandwidth parts of the device that a channel is for. Those it is in, and the PDCCH that schedules it, are always
 * among them: where the device was not given one, the validator says so.
 */
export function bwpsFor(
  config: Carrier & Pick<WaveformConfig, "redCap">,
  bwps: Bwp[],
  a: ChannelAllocation,
  pdcch?: ChannelAllocation,
): Bwp[] {
  // Everybody has everything.
  if (!config.redCap && !bwps.some((b) => b.devices)) return bwps;
  const own = bwpsOfDevice(config, bwps, { redCap: isForRedCap(config.redCap, bwps, a), rnti: isDedicated(a) ? rntiOf(a) : undefined });
  const used = bwps.filter((b) => (b.id === a.bwpId || b.id === pdcch?.bwpId) && !own.some((x) => x.id === b.id));
  return used.length ? [...own, ...used.map((b) => ({ ...b, isInitial: false }))] : own;
}

/**
 * The SSBs that the devices a PDSCH is for know of, and take to be sent. That is the cell's own, and in a bandwidth part
 * that has another also that one, for RedCap devices alone (TS 38.213 §17.1). They are told of it once they are
 * connected, so in an initial part a PDSCH for many devices can be for some that are not.
 */
export function ssbsKnownTo(config: Pick<WaveformConfig, "redCap">, bwps: Bwp[], ssb: SsbConfig | undefined, pdsch: ChannelAllocation): CellSsb[] {
  const connected = isDedicated(pdsch) || !bwps.some((b) => b.id === pdsch.bwpId && (b.isInitial || b.isRedCapInitial));
  const told = connected && isForRedCap(config.redCap, bwps, pdsch);
  return cellSsbs(config, ssb).filter(({ bwpId }) => bwpId === undefined || (told && bwpId === pdsch.bwpId));
}

/** Downlink bandwidth parts that RedCap devices have, all of them or some. */
export function redCapDownlinkBwps(config: Carrier, bwps: Bwp[], redCap: RedCapConfig): Bwp[] {
  const theirs = new Set([undefined, ...redCap.rntis].flatMap((rnti) => bwpsOfDevice(config, bwps, { redCap: true, rnti }).map((b) => b.id)));
  return bwps.filter((b) => b.link === "DL" && theirs.has(b.id));
}

/** An SSB in the middle of a bandwidth part, otherwise like the cell's. */
export function defaultNcdSsb(config: WaveformConfig, ssb: SsbConfig, bwp: Bwp): NcdSsb {
  const { numRb } = ssbBlockedRbs(config, ssb);
  const startRb = snapSsbStart(config, ssb.ssbCase, bwp.startRb + Math.max(0, Math.floor((bwp.numRb - numRb) / 2)));
  return { bwpId: bwp.id, startRb, kSsb: ssb.kSsb };
}

/** Random access settings to begin with: the cell's, from the start of the devices' own part and no wider than that. */
export function defaultRedCapPrach(config: WaveformConfig, { preambles: _, ...prach }: PrachConfig, own: Bwp): PrachConfig {
  const blocks = resolvePrach(config, prach)?.blocks ?? 0;
  const msg1Fdm = ([8, 4, 2] as const).find((n) => n <= prach.msg1Fdm && n * blocks <= own.numRb) ?? 1;
  // Where they share occasions with the others, the cell knows them by a later preamble, counted from a multiple of four.
  const preambleIndex = Math.min(60, Math.max(32, 4 * Math.floor(prach.preambleIndex / 4) + 4));
  return { ...prach, enabled: true, msg1FrequencyStart: 0, msg1Fdm, preambleIndex };
}

/** The devices once the bandwidth parts are these: what was set for a part goes with it. */
export function redCapWithin(redCap: RedCapConfig, bwps: Bwp[]): RedCapConfig {
  const { ssbs = [], prach, ...rest } = redCap;
  const kept = ssbs.filter(({ bwpId }) => bwps.some((b) => b.id === bwpId));
  const hasUplink = bwps.some((b) => b.link === "UL" && b.isRedCapInitial);
  return { ...rest, ...(kept.length ? { ssbs: kept } : {}), ...(prach && hasUplink ? { prach } : {}) };
}

/** Layers a device can be configured for on a link, or undefined where being RedCap sets no limit. */
export const redCapMaxLayers = (redCap: RedCapConfig | undefined, a: Pick<ChannelAllocation, "type" | "params">): number | undefined =>
  isDedicated(a) && redCap?.rntis.includes(rntiOf(a)) ? REDCAP_MAX_LAYERS[a.type === "PDSCH" ? "DL" : "UL"] : undefined;

/** An RNTI for a new channel in a bandwidth part that only some devices have, or undefined where any will do. */
export const rntiInBwp = (redCap: RedCapConfig | undefined, bwp: Bwp | undefined): number | undefined =>
  !bwp ? undefined : Array.isArray(bwp.devices) ? bwp.devices[0] : isOnlyForRedCap(bwp) ? redCap?.rntis[0] : undefined;

/** Initial bandwidth parts for RedCap devices, as wide as those can have, with `around` in them where it fits. */
export function defaultRedCapBwps(
  config: Carrier & Pick<WaveformConfig, "nRB" | "cyclicPrefix">,
  around: { startRb: number; numRb: number } | null,
  newId: () => string,
): Bwp[] {
  const numRb = Math.min(redCapMaxRbs(config), config.nRB);
  const centred = around ? Math.floor(around.startRb + (around.numRb - numRb) / 2) : 0;
  const startRb = Math.max(0, Math.min(centred, config.nRB - numRb));
  return (["DL", "UL"] as const).map((link) => ({
    id: newId(), label: `RedCap initial ${link} BWP`, link, startRb, numRb, mu: config.mu, cyclicPrefix: config.cyclicPrefix, isInitial: false, isRedCapInitial: true,
  }));
}

/**
 * The bandwidth parts once no device is a RedCap one any more. Those that only RedCap devices had are gone, unless a
 * channel is in them: then they stay, for the devices of those channels.
 */
export function bwpsWithoutRedCap(bwps: Bwp[], slots: Slot[]): Bwp[] {
  return bwps.flatMap((b) => {
    if (!isOnlyForRedCap(b)) return [b];
    const inside = slots.flatMap((s) => s.allocations.filter((a) => a.bwpId === b.id));
    if (!inside.length) return [];
    const { isRedCapInitial: _, devices: __, ...rest } = b;
    const rntis = [...new Set(inside.filter(isDedicated).map(rntiOf))];
    return [rntis.length ? { ...rest, devices: rntis } : rest];
  });
}
