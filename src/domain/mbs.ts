// Multicast and broadcast services (MBS): one PDSCH for a group of devices. DCI formats 4_0 to
// 4_2 schedule it (TS 38.212 §7.3.1.5), and it stays in a common frequency resource, the CFR
// (TS 38.211 §4.4.6), which takes the place of the bandwidth part in all numbering.

import { type Bwp, bwpForAllocation } from "./carrier";
import type { ParamMap } from "./channelParams";
import type { ChannelAllocation } from "./types";

/** RNTIs that always mean the same (TS 38.321 Table 7.1-1). */
export const FIXED_RNTIS: Record<number, string> = { 0xffff: "SI-RNTI", 0xfffe: "P-RNTI", 0xfffd: "MCCH-RNTI" };

/** RNTIs the MAC addresses by type rather than by UE (TS 38.321 Table 7.1-1). */
export function rntiType(params: ParamMap): string {
  return FIXED_RNTIS[Number(params.rnti ?? 1)] ?? String(params.rntiType ?? "C-RNTI");
}

/** A G-RNTI is for multicast to connected devices or for broadcast to all, and the rules differ. */
export const BROADCAST_G_RNTI = "G-RNTI (broadcast)";

export type MbsService = "broadcast" | "multicast";

export function mbsService(params: ParamMap): MbsService | null {
  const kind = rntiType(params);
  if (kind === "MCCH-RNTI" || kind === BROADCAST_G_RNTI) return "broadcast";
  return kind === "G-RNTI" || kind === "G-CS-RNTI" ? "multicast" : null;
}

/** Whether the devices of a PDSCH know of the slot's CORESETs and LTE carriers: SI, paging and random access do without (TS 38.214 §5.1.4). */
export const knowsReservedResources = (params: ParamMap) => rntiType(params) === "C-RNTI" || mbsService(params) !== null;

/** Whether they know of CSI-RS: not in broadcast (TS 38.211 §7.3.1.5, TS 38.214 §5.1.4.2). */
export const knowsCsiRs = (params: ParamMap) => rntiType(params) === "C-RNTI" || mbsService(params) === "multicast";

/** What else decides where a broadcast PDSCH may be. */
export interface Coreset0Place {
  coreset0Start?: number;
  coreset0Size?: number;
}

/** Whether RRC says where the CFR is. */
export const hasOwnCfr = (params: ParamMap) => String(params.cfrNumRb ?? "").trim() !== "";

/**
 * The CFR of a PDSCH, as a bandwidth part. Without locationAndBandwidth it is
 * CORESET#0 for broadcast, and the bandwidth part for multicast (TS 38.213 §18).
 */
export function cfrOf(bwps: Bwp[], pdsch: ChannelAllocation, { coreset0Start, coreset0Size }: Coreset0Place = {}): Bwp | undefined {
  const bwp = bwpForAllocation(bwps, pdsch.bwpId, "DL");
  const service = mbsService(pdsch.params);
  if (!bwp || !service) return bwp;
  if (hasOwnCfr(pdsch.params)) {
    return { ...bwp, startRb: bwp.startRb + Number(pdsch.params.cfrStartRb ?? 0), numRb: Number(pdsch.params.cfrNumRb) };
  }
  if (service === "multicast" || coreset0Start === undefined || !coreset0Size) return bwp;
  return { ...bwp, startRb: coreset0Start, numRb: coreset0Size };
}

/** A PDSCH and what its resource blocks are counted in: its bandwidth part or, for MBS, the CFR. */
export function inCfr(bwps: Bwp[], pdsch: ChannelAllocation, place?: Coreset0Place): { bwp: Bwp | undefined; pdsch: ChannelAllocation } {
  const bwp = cfrOf(bwps, pdsch, place);
  if (!bwp || !mbsService(pdsch.params)) return { bwp, pdsch };
  const base = bwpForAllocation(bwps, pdsch.bwpId, "DL")!.startRb;
  return { bwp, pdsch: { ...pdsch, startRb: pdsch.startRb + base - bwp.startRb } };
}

/** The DCI formats that schedule a PDSCH of MBS. */
export const MBS_FORMATS: Record<MbsService, string[]> = { broadcast: ["4_0"], multicast: ["4_1", "4_2"] };
