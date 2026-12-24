// PDCCH search-space CCE hashing, TS 38.213 §10.1.
//
// The first CCE of blind-decode candidate m at aggregation level L is
//
//   n_CCE(m) = L · { ( Y_{p,n} + floor(m·N_CCE / (L·M)) + n_CI ) mod floor(N_CCE / L) }
//
// with n_CI = 0 (no carrier aggregation). For a UE-specific search space the
// hash is seeded by the RNTI — Y_{p,-1} = n_RNTI, Y_{p,n} = (A_p·Y_{p,n-1}) mod D
// — so a C-RNTI DCI's location *depends on its RNTI*. For a common search space
// Y_{p,n} = 0 and the location is RNTI-independent.
//
// This is why a passive blind decoder that recovers an RNTI can cross-check it:
// the location it was found at must be one this RNTI hashes to. It is also why a
// real candidate's first CCE is always a multiple of L.

import type { ParamMap } from "./channelParams";

const SS_A = [39827, 39829, 39839];
const SS_D = 65537;

/** Whether a search-space type string denotes a common search space. */
export function isCommonSearchSpace(searchSpaceType: string): boolean {
  return searchSpaceType.startsWith("common");
}

/**
 * Y_{p,n} for slot `slot`, TS 38.213 §10.1. Returns 0 for a common search space.
 * `searchSpaceId` selects A_p via p mod 3.
 */
export function searchSpaceY(
  rnti: number,
  slot: number,
  searchSpaceId: number,
  searchSpaceType: string,
): number {
  if (isCommonSearchSpace(searchSpaceType)) return 0;
  const a = SS_A[searchSpaceId % 3];
  let y = rnti % SS_D; // Y_{p,-1} = n_RNTI
  for (let n = 0; n <= slot; n++) y = (a * y) % SS_D;
  return y;
}

/**
 * First-CCE indices of every monitored candidate at aggregation level `al`,
 * given the hash value `y` (from {@link searchSpaceY}). Each is a multiple of
 * `al`.
 */
export function searchSpaceCandidates(nCce: number, al: number, nCandidates: number, y: number): number[] {
  const q = Math.floor(nCce / al);
  if (q === 0 || nCandidates < 1) return [];
  const out: number[] = [];
  for (let m = 0; m < nCandidates; m++) {
    out.push(al * ((y + Math.floor((m * nCce) / (al * nCandidates))) % q));
  }
  return out;
}

/** The CCEs from which a device looks for a PDCCH with these settings, at an aggregation level and in a slot of the frame. */
export function monitoredCces(params: ParamMap, nCce: number, al: number, rnti: number, slotInFrame: number): number[] {
  const y = searchSpaceY(rnti, slotInFrame, Number(params.searchSpaceId ?? 1), String(params.searchSpaceType ?? "ue-Specific"));
  return searchSpaceCandidates(nCce, al, Math.max(Number(params[`nrofCandidatesAL${al}`] ?? 0), 1), y);
}

/**
 * The first-CCE index of candidate `m`, the common case when authoring a single
 * DCI at a known slot for a known RNTI.
 */
export function firstCandidateCce(
  rnti: number,
  slot: number,
  nCce: number,
  al: number,
  nCandidates: number,
  searchSpaceId: number,
  searchSpaceType: string,
  m = 0,
): number {
  const y = searchSpaceY(rnti, slot, searchSpaceId, searchSpaceType);
  const cands = searchSpaceCandidates(nCce, al, Math.max(nCandidates, m + 1), y);
  return cands[m] ?? 0;
}
