// Scrambling identities. RRC may configure them; where it does not, the
// specification names the value a UE falls back to, almost always the cell ID.
// Channel parameters leave them blank to mean "not configured".

import type { ParamMap, ParamValue } from "./channelParams";
import { isCommonSearchSpace } from "./searchSpace";
import type { ChannelAllocation } from "./types";

/** A configured identity, or `fallback` when the parameter is blank. */
export function configured(value: ParamValue | undefined, fallback: number): number {
  return isConfigured(value) ? Number(value) : fallback;
}

export function isConfigured(value: ParamValue | undefined): boolean {
  return value !== undefined && String(value).trim() !== "";
}

/**
 * What scrambles a DCI, TS 38.211 §7.3.2.3: configuring pdcch-DMRS-ScramblingID
 * switches a UE-specific search space to that identity and to the UE's C-RNTI.
 * For the DCIs of multicast and broadcast it is configured in their CFR, and
 * gives the identity alone. Everything else uses the cell ID and no RNTI.
 */
export function dciScrambling(pci: number, params: ParamMap, rnti: number): { id: number; rnti: number } {
  if (!isConfigured(params.pdcchDmrsScramblingId)) return { id: pci, rnti: 0 };
  const id = Number(params.pdcchDmrsScramblingId);
  if (!isCommonSearchSpace(String(params.searchSpaceType ?? "ue-Specific"))) return { id, rnti };
  return { id: String(params.dciFormat ?? "").startsWith("4_") ? id : pci, rnti: 0 };
}

/** PDCCH DMRS n_ID, TS 38.211 §7.4.1.3.1. */
export function pdcchDmrsId(pci: number, a: ChannelAllocation): number {
  return configured(a.params.pdcchDmrsScramblingId, pci);
}
