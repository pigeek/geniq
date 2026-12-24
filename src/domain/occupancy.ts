// Which resource blocks a channel really occupies, for drawing and for power.
//
// The rectangle a user draws is only the same thing for a contiguous grant:
// interleaving, allocation type 0 and a CORESET bitmap all move or drop blocks.

import { allocationCarrierRb, type Bwp } from "./carrier";
import { hasLateDmrsChoice, pdschDmrs } from "./dmrs";
import { dciCount, schedulerOf } from "./grants";
import { lteCrsKnownTo, lteCrsSymbols } from "./lteCrs";
import { symbolsPerSlot } from "./nr";
import { frequencyPieces, type Piece } from "./pusch";
import { isInterlaced } from "./rbSets";
import { dmrsSymbolsFor } from "./reMap";
import { knowsReservedResources } from "./mbs";
import { allocatedPrbs, coresetRbs, pdcchRbs, reservesCoreset } from "./scheduling";
import { coreset0Bwp, grantContext, siAllocationsInSlot, siInstancesForSlot, type SiConfig } from "./si";
import { srsPieces } from "./srs";
import type { SsbConfig } from "./ssb";
import { channelDef, type ChannelAllocation, type Slot, type WaveformConfig } from "./types";

export interface SlotOccupancy {
  /** Authored allocations and the slot's derived system information. */
  allocations: ChannelAllocation[];
  /** Carrier RBs of an allocation, ascending. Of a PDCCH they are its CORESET, where devices keep their data out of that. */
  rbsOf: (a: ChannelAllocation) => number[];
  /** Those it sends anything on: of a PDCCH only the ones of its DCIs, or of the first one while it has none. */
  sentRbsOf: (a: ChannelAllocation) => number[];
  /** The same, split where the allocation hops to other blocks. */
  piecesOf: (a: ChannelAllocation) => Piece[];
  /** The rectangle as placed, on the carrier. */
  rectOf: (a: ChannelAllocation) => { startRb: number; numRb: number };
}

/**
 * The slot with the DM-RS of its PDSCHs where they really go (TS 38.211 §7.4.1.1.2).
 *
 * The DM-RS of a type B PDSCH starts with it, unless that is on a CORESET: then it
 * waits until the CORESET is over. How far it moves decides how many DM-RS symbols
 * fit, and with that the transport block size. LTE's reference signals move it too,
 * but only that of a 10-symbol PDSCH, and by one symbol. In a type A PDSCH they
 * move the additional DM-RS from symbol 11 to 12, if the device can do that.
 */
export function withDmrsPlaced(
  config: WaveformConfig,
  bwps: Bwp[],
  slot: Slot,
  si: SiConfig | undefined,
  ssb: SsbConfig | undefined,
  slots?: Slot[],
): Slot {
  const typeB = (a: ChannelAllocation) => a.type === "PDSCH" && String(a.params.mappingType ?? "A") === "B";
  const lte = (a: ChannelAllocation) => lteCrsKnownTo(config, a, knowsReservedResources(a.params));
  const late = (a: ChannelAllocation) =>
    a.type === "PDSCH" && !typeB(a) && hasLateDmrsChoice(a.params) && Boolean(a.params.additionalDmrsDlAlt) && lte(a).length > 0;
  if (!slot.allocations.some((a) => typeB(a) || late(a))) return slot;
  const { allocations, rbsOf } = slotOccupancy(config, bwps, slot, si, ssb, slots);
  const coresets = allocations.filter((a) => a.type === "PDCCH").map((a) => ({
    rbs: new Set(rbsOf(a)),
    start: a.startSymbol,
    end: a.startSymbol + a.numSymbols,
  }));
  const place = (a: ChannelAllocation): ChannelAllocation => {
    const rbs = rbsOf(a);
    const inTheWay = coresets.filter((c) => rbs.some((rb) => c.rbs.has(rb)));
    const { frontLoad } = pdschDmrs(a.params);
    let first = a.startSymbol;
    for (;;) {
      const hit = inTheWay.find((c) => first < c.end && first + frontLoad > c.start);
      if (!hit) break;
      first = hit.end;
    }
    const shifted = { ...a, params: { ...a.params, dmrsShift: first - a.startSymbol } };
    const crs = lteCrsSymbols(config, lte(a));
    const nSym = symbolsPerSlot(config.cyclicPrefix);
    if (a.numSymbols !== 10 || nSym !== 14 || config.mu !== 0 || frontLoad !== 1 || !dmrsSymbolsFor(shifted, nSym).some((l) => crs.has(l))) {
      return shifted;
    }
    return { ...a, params: { ...a.params, dmrsShift: first + 1 - a.startSymbol } };
  };
  const alternative = (a: ChannelAllocation) => (late(a) ? { ...a, params: { ...a.params, dmrsL1: 12 } } : a);
  return { ...slot, allocations: slot.allocations.map((a) => (typeB(a) ? place(a) : alternative(a))) };
}

export function slotOccupancy(
  config: WaveformConfig,
  bwps: Bwp[],
  slot: Slot,
  si: SiConfig | undefined,
  ssb: SsbConfig | undefined,
  /** The whole waveform: a PDSCH can be scheduled from an earlier slot. */
  slots?: Slot[],
): SlotOccupancy {
  const instances = si && ssb ? siInstancesForSlot(config, si, ssb, slot.index) : [];
  const allocations = [...slot.allocations, ...siAllocationsInSlot(instances)];
  const grant = si && ssb ? grantContext(config, si, ssb) : { offsetToCarrier: config.offsetToCarrier };
  // System information is placed in CORESET#0, a bandwidth part of its own that is not in the list.
  const coreset0 = si && ssb ? coreset0Bwp(config, si.sib1, ssb) : null;
  const all = coreset0 ? [...bwps, coreset0] : bwps;
  const rectOf = (a: ChannelAllocation) => allocationCarrierRb(all, a, channelDef(a.type).link);
  const sounded = (a: ChannelAllocation) => srsPieces(config, a, rectOf(a).startRb, slot.index);
  const rbsOf = (a: ChannelAllocation) => {
    if (a.type === "PDSCH" || a.type === "PUSCH" || isInterlaced(a)) {
      const own = instances.find((inst) => inst.pdsch === a);
      return allocatedPrbs(a, own ? own.pdcch : schedulerOf(slots, slot, a), all, grant);
    }
    if (a.type === "PDCCH") {
      // Where devices take part of a CORESET for data, that part is not the PDCCH's.
      return reservesCoreset(a)
        ? coresetRbs(a, all, config.offsetToCarrier)
        : pdcchRbs(a, all, config.offsetToCarrier, dciCount(slots, slot, a));
    }
    if (a.type === "SRS") return [...new Set(sounded(a).flatMap((piece) => piece.rbs))].sort((x, y) => x - y);
    const { startRb, numRb } = rectOf(a);
    return Array.from({ length: numRb }, (_, i) => startRb + i);
  };
  const sentRbsOf = (a: ChannelAllocation) =>
    a.type === "PDCCH" ? pdcchRbs(a, all, config.offsetToCarrier, Math.max(1, dciCount(slots, slot, a))) : rbsOf(a);
  return { allocations, rectOf, rbsOf, sentRbsOf, piecesOf: (a) => (a.type === "SRS" ? sounded(a) : frequencyPieces(a, rbsOf(a))) };
}
