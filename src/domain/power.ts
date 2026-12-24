// Power resolution.
//
// Every per-channel power parameter in the editor is an EPRE *ratio* in dB
// relative to the SSB (`powerControlOffsetSsDb`). Ratios alone cannot produce a
// signal, so the carrier carries one absolute anchor (`ssbPowerDbm`, i.e.
// ss-PBCH-BlockPower) and everything else resolves against it. The DMRS level is
// not a choice: TS 38.214 fixes it from the CDM groups that carry no data.
//
// EPRE is *energy per resource element*, so total channel power also depends on
// how many REs the channel occupies — that conversion is here too.

import { csiRsReCount } from "./csirs";
import { dmrsPowerBoostDb } from "./dmrs";
import { prsComb } from "./prs";
import { sharedChannelDmrs } from "./pusch";
import { srsReCount } from "./srs";
import type { ChannelAllocation, WaveformConfig } from "./types";

/** Valid ss-PBCH-BlockPower range in dBm (TS 38.331). */
export const SSB_POWER_MIN_DBM = -60;
export const SSB_POWER_MAX_DBM = 50;

/**
 * Absolute EPRE of an allocation, in dBm.
 *
 * SSB EPRE is the anchor; `powerControlOffsetSsDb` shifts a channel relative to
 * it. Channels that declare no offset sit at the SSB EPRE.
 */
export function allocationEpreDbm(config: WaveformConfig, alloc: ChannelAllocation): number {
  const offsetSs = Number(alloc.params.powerControlOffsetSsDb ?? 0);
  return config.ssbPowerDbm + offsetSs;
}

/**
 * EPRE of an allocation's DMRS, in dBm. The REs its CDM groups leave empty hand
 * their power to the DMRS (TS 38.214 Table 4.1-1 for PDSCH, 6.2.2-1 for PUSCH).
 */
export function dmrsEpreDbm(config: WaveformConfig, alloc: ChannelAllocation): number {
  return allocationEpreDbm(config, alloc) + dmrsPowerBoostDb(sharedChannelDmrs(alloc).cdmGroups);
}

/** Resource elements an allocation occupies (before rate matching), given its RBs if they are not the rectangle's. */
export function allocationReCount(alloc: ChannelAllocation, nPrb = alloc.numRb): number {
  if (alloc.type === "CSI-RS") return csiRsReCount(alloc);
  if (alloc.type === "SRS") return srsReCount(alloc);
  if (alloc.type === "PRS") return (12 / prsComb(alloc.params)) * alloc.numSymbols * nPrb;
  return 12 * alloc.numSymbols * nPrb;
}

/**
 * Total power of an allocation over its occupied REs, in dBm.
 * P_total = EPRE + 10·log10(N_RE).
 */
export function allocationPowerDbm(config: WaveformConfig, alloc: ChannelAllocation, nPrb = alloc.numRb): number {
  const nRe = allocationReCount(alloc, nPrb);
  if (nRe <= 0) return -Infinity;
  return allocationEpreDbm(config, alloc) + 10 * Math.log10(nRe);
}

/** Sum a set of dBm values in the linear domain. */
export function sumDbm(values: number[]): number {
  const linear = values.filter((v) => isFinite(v)).reduce((acc, v) => acc + 10 ** (v / 10), 0);
  return linear > 0 ? 10 * Math.log10(linear) : -Infinity;
}

/**
 * Total power radiated in one slot, in dBm — the linear sum of every
 * allocation's power. Useful as a sanity readout: a test model's whole point is
 * that this is flat across slots.
 */
export function slotPowerDbm(config: WaveformConfig, allocations: ChannelAllocation[]): number {
  return sumDbm(allocations.map((a) => allocationPowerDbm(config, a)));
}
