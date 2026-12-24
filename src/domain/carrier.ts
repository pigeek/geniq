// Common resource-block grid, carrier placement and bandwidth parts.
// References: TS 38.211 §4.4.4 (RB grids, Point A), TS 38.213 §12 (BWP
// locationAndBandwidth), TS 38.331 (frequencyInfoDL / BWP-Downlink).

import { scsKhz, SUBCARRIERS_PER_RB, type CyclicPrefix, type Mu } from "./nr";
import type { Link } from "./types";

/**
 * Point A is the origin of the *common* resource block grid: the centre of
 * subcarrier 0 of common RB 0. Every frequency-domain position in the waveform
 * is ultimately expressed relative to it (TS 38.211 §4.4.4.2).
 */
export interface CarrierPlacement {
  /** absoluteFrequencyPointA, in MHz. */
  pointAMHz: number;
  /**
   * offsetToCarrier: common RBs between Point A and the first RB of this
   * carrier, expressed in the carrier's own subcarrier spacing.
   */
  offsetToCarrier: number;
}

/** Largest N_RB the common grid supports (TS 38.211 Table 4.4.2-1). */
export const MAX_N_RB = 275;

/** Centre frequency of common RB `crb`'s subcarrier 0, for numerology µ. */
export function crbToFrequencyMHz(pointAMHz: number, crb: number, mu: Mu): number {
  return pointAMHz + (crb * SUBCARRIERS_PER_RB * scsKhz(mu)) / 1000;
}

/** Centre frequency of a single subcarrier within a common RB. */
export function subcarrierToFrequencyMHz(pointAMHz: number, crb: number, subcarrier: number, mu: Mu): number {
  return pointAMHz + ((crb * SUBCARRIERS_PER_RB + subcarrier) * scsKhz(mu)) / 1000;
}

/** Common RB index of the carrier's first RB. */
export function carrierStartCrb(placement: CarrierPlacement): number {
  return placement.offsetToCarrier;
}

/** Absolute frequency span of the carrier, in MHz. */
export function carrierFrequencyRangeMHz(
  placement: CarrierPlacement,
  nRB: number,
  mu: Mu,
): { lowMHz: number; highMHz: number; centreMHz: number } {
  const lowMHz = crbToFrequencyMHz(placement.pointAMHz, placement.offsetToCarrier, mu);
  const highMHz = crbToFrequencyMHz(placement.pointAMHz, placement.offsetToCarrier + nRB, mu);
  return { lowMHz, highMHz, centreMHz: (lowMHz + highMHz) / 2 };
}

/**
 * Derive a Point A that centres a carrier of `nRB` RBs on `centreMHz`, with the
 * carrier starting at common RB `offsetToCarrier`. Used to seed a new waveform
 * from the friendlier "carrier centre frequency" the user actually types.
 */
export function pointAForCentre(centreMHz: number, nRB: number, mu: Mu, offsetToCarrier: number): number {
  const halfSpanMHz = (nRB * SUBCARRIERS_PER_RB * scsKhz(mu)) / 2000;
  const carrierLowMHz = centreMHz - halfSpanMHz;
  return carrierLowMHz - (offsetToCarrier * SUBCARRIERS_PER_RB * scsKhz(mu)) / 1000;
}

// ---- Bandwidth parts ----

/**
 * A bandwidth part. `startRb` is relative to the start of the carrier (not to
 * Point A), matching how the UI presents frequency; `startCrb` converts.
 *
 * The BWP numerology is carried explicitly because the spec allows it to differ
 * from other BWPs on the same carrier. The editor currently requires it to match
 * the carrier numerology (enforced by the validator) since slot timing is
 * derived from the carrier µ.
 */
export interface Bwp {
  id: string;
  label: string;
  link: Link;
  /** First RB of the BWP, relative to the carrier's first RB. */
  startRb: number;
  numRb: number;
  mu: Mu;
  cyclicPrefix: CyclicPrefix;
  /** The initial BWP (BWP#0), used before RRC reconfiguration. */
  isInitial: boolean;
  /** BWP#0 of RedCap devices in place of that one: initialDownlinkBWP-RedCap or initialUplinkBWP-RedCap. */
  isRedCapInitial?: true;
  /** The devices that were given it, by kind or by RNTI. Without this it is all that can have it. */
  devices?: "normal" | "redcap" | number[];
}

/** Common RB index of a BWP's first RB. */
export function bwpStartCrb(placement: CarrierPlacement, bwp: Bwp): number {
  return placement.offsetToCarrier + bwp.startRb;
}

/**
 * locationAndBandwidth (TS 38.213 §12): a RIV over a 275-RB grid encoding
 * (RB_start, L_RB) in a single value.
 */
export function bwpLocationAndBandwidth(bwp: Bwp): number {
  const start = bwp.startRb;
  const L = Math.max(1, bwp.numRb);
  if (L - 1 <= Math.floor(MAX_N_RB / 2)) return MAX_N_RB * (L - 1) + start;
  return MAX_N_RB * (MAX_N_RB - L + 1) + (MAX_N_RB - 1 - start);
}

/**
 * Inverse of `bwpLocationAndBandwidth`.
 *
 * Both encoding branches produce a quotient <= floor(N/2), so the quotient alone
 * cannot identify the branch. They are separated by the remainder instead: the
 * low branch always satisfies q + r < N (since S <= N - L), while the high
 * branch always satisfies q + r >= N (since r = N - 1 - S and S <= q - 1).
 */
export function bwpFromLocationAndBandwidth(value: number): { startRb: number; numRb: number } {
  const q = Math.floor(value / MAX_N_RB);
  const r = value - q * MAX_N_RB;
  if (q + r < MAX_N_RB) return { startRb: r, numRb: q + 1 };
  return { startRb: MAX_N_RB - 1 - r, numRb: MAX_N_RB - q + 1 };
}

/** A BWP spanning the whole carrier — the default when the user configures none. */
export function fullCarrierBwp(
  id: string,
  link: Link,
  nRB: number,
  mu: Mu,
  cyclicPrefix: CyclicPrefix,
): Bwp {
  return {
    id,
    label: link === "DL" ? "Initial DL BWP" : "Initial UL BWP",
    link,
    startRb: 0,
    numRb: nRB,
    mu,
    cyclicPrefix,
    isInitial: true,
  };
}

/** True if a BWP fits inside the carrier. */
export function bwpFitsCarrier(bwp: Bwp, nRB: number): boolean {
  return bwp.startRb >= 0 && bwp.numRb >= 1 && bwp.startRb + bwp.numRb <= nRB;
}

/** The BWP an allocation belongs to, falling back to the first of its link. */
export function bwpForAllocation(bwps: Bwp[], bwpId: string | undefined, link: Link): Bwp | undefined {
  return bwps.find((b) => b.id === bwpId) ?? bwps.find((b) => b.link === link);
}

/** The part that the author chose for new channels of each link, by id. */
export type ActiveBwps = Partial<Record<Link, string>>;

/** The part that a new channel goes into: the chosen one, or else the first of its link. */
export function bwpInUse(bwps: Bwp[], active: ActiveBwps, link: Link): Bwp | undefined {
  const ofLink = bwps.filter((b) => b.link === link);
  return ofLink.find((b) => b.id === active[link]) ?? ofLink[0];
}

/** Frequency extent of a BWP-relative allocation, projected onto the carrier grid. */
export function allocationCarrierRb(
  bwps: Bwp[],
  alloc: { startRb: number; numRb: number; bwpId?: string },
  link: Link,
): { startRb: number; numRb: number } {
  const bwp = bwpForAllocation(bwps, alloc.bwpId, link);
  const base = bwp?.startRb ?? 0;
  return { startRb: base + alloc.startRb, numRb: alloc.numRb };
}

/** Inverse of `allocationCarrierRb`: carrier-relative RB back to BWP-relative. */
export function carrierRbToBwpRb(bwp: Bwp | undefined, carrierStartRb: number): number {
  return carrierStartRb - (bwp?.startRb ?? 0);
}
