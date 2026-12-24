// Which PDCCH schedules which channel. The two can be in different slots, so
// this looks at the whole waveform.

import { transmissionsOf } from "./repetition";
import type { ChannelAllocation, Slot } from "./types";

export interface Grant {
  data: ChannelAllocation;
  slot: Slot;
  pdcch: ChannelAllocation;
  pdcchSlot: Slot;
  /** Slots from the PDCCH to the channel: K0 of a PDSCH, K2 of a PUSCH. */
  k: number;
}

/** The most slots a time allocation table can put in between (`k0` and `k2` of TS 38.331). */
export const maxSlotOffset = (mu: number) => (mu >= 5 ? 128 : 32);

/** The DCI format of a PDCCH, or the name of what it sends in place of a DCI. */
export const dciFormat = ({ params }: ChannelAllocation): string => (sendsTestBits(params) ? "PN23" : String(params.dciFormat ?? "1_1"));

/** The link a DCI format schedules a channel on; null for the formats that schedule nothing, or a sidelink. */
export function grantLink(format: string): "DL" | "UL" | null {
  return format.startsWith("1_") || format.startsWith("4_") ? "DL" : format.startsWith("0_") ? "UL" : null;
}

/** Whether a PDCCH or PDSCH sends a test sequence where its coded bits would be (TS 38.141-1 §4.9.2.3). */
export const sendsTestBits = (params: ChannelAllocation["params"]): boolean => (params.dciContent ?? params.dataContent) === "PN23";

/** Whether a DCI is written out by hand instead of following from what it schedules. */
export function writtenOut(params: ChannelAllocation["params"]): boolean {
  return grantLink(String(params.dciFormat ?? "1_1")) === null || params.dciContent === "bits";
}
/** Whether what a PDCCH carries has nothing to do with a grant. */
export const hasOwnBits = (pdcch: ChannelAllocation) => writtenOut(pdcch.params) || sendsTestBits(pdcch.params);

/** Whether a PDCCH can schedule channels of this type. */
export function canSchedule(pdcch: ChannelAllocation, type: ChannelAllocation["type"]): boolean {
  if (pdcch.type !== "PDCCH" || hasOwnBits(pdcch)) return false;
  return type === (grantLink(dciFormat(pdcch)) === "UL" ? "PUSCH" : "PDSCH");
}

export interface GrantLinks {
  all: Grant[];
  /** The grant of a channel. */
  of(slot: Slot, data: ChannelAllocation): Grant | undefined;
  /** What a PDCCH schedules, in the order its DCIs are sent in. */
  by(slot: Slot, pdcch: ChannelAllocation): Grant[];
}

const known = new WeakMap<Slot[], GrantLinks>();
const key = (slot: Slot, a: ChannelAllocation) => `${slot.index}|${a.id}`;

/** Every grant of a waveform. */
export function grantLinks(slots: Slot[]): GrantLinks {
  const before = known.get(slots);
  if (before) return before;
  const all: Grant[] = [];
  const of = new Map<string, Grant>();
  const by = new Map<string, Grant[]>();
  const earlier = new Map<string, { pdcch: ChannelAllocation; pdcchSlot: Slot }>();
  for (const slot of slots) {
    for (const pdcch of slot.allocations) if (pdcch.type === "PDCCH") earlier.set(pdcch.id, { pdcch, pdcchSlot: slot });
    for (const data of slot.allocations) {
      const from = data.scheduledBy ? earlier.get(data.scheduledBy) : undefined;
      if (!from || !canSchedule(from.pdcch, data.type)) continue;
      const grant = { data, slot, ...from, k: slot.index - from.pdcchSlot.index };
      all.push(grant);
      of.set(key(slot, data), grant);
      const k = key(from.pdcchSlot, from.pdcch);
      by.set(k, [...(by.get(k) ?? []), grant]);
    }
  }
  const links: GrantLinks = {
    all,
    of: (slot, data) => of.get(key(slot, data)),
    by: (slot, pdcch) => by.get(key(slot, pdcch)) ?? [],
  };
  known.set(slots, links);
  return links;
}

/** How many DCIs a PDCCH carries. */
export function dciCount(slots: Slot[] | undefined, slot: Slot, pdcch: ChannelAllocation): number {
  if (hasOwnBits(pdcch)) return 1;
  if (slots) return grantLinks(slots).by(slot, pdcch).length;
  return slot.allocations.filter((a) => a.scheduledBy === pdcch.id && canSchedule(pdcch, a.type)).length;
}

/** The RNTI of each DCI of a PDCCH, in their order. */
export const dciRntis = (slots: Slot[], slot: Slot, pdcch: ChannelAllocation): number[] =>
  hasOwnBits(pdcch) ? [Number(pdcch.params.dciRnti ?? 1)] : grantLinks(slots).by(slot, pdcch).map((g) => Number(g.data.params.rnti ?? 1));

/**
 * The PDCCH of its slot that a channel belongs to: the one that schedules it, or the first transmission of its
 * transport block. In a test model none has a DCI, and the PDSCHs belong to the one PDCCH that each slot has
 * (TS 38.141-1 §4.9.2.2).
 */
export function pdcchInSlot(slots: Slot[], slot: Slot, data: ChannelAllocation): ChannelAllocation | undefined {
  const first = (data.type === "PUSCH" && transmissionsOf(slots, data, slot)[0]) || { slot, data };
  const grant = grantLinks(slots).of(first.slot, first.data);
  if (grant) return grant.pdcchSlot.index === slot.index ? grant.pdcch : undefined;
  return data.type === "PDSCH" && sendsTestBits(data.params) ? slot.allocations.find((a) => a.type === "PDCCH" && sendsTestBits(a.params)) : undefined;
}

/** The PDCCH that schedules a channel, whichever slot it is in. */
export function schedulerOf(slots: Slot[] | undefined, slot: Slot, data: ChannelAllocation): ChannelAllocation | undefined {
  if (!data.scheduledBy) return undefined;
  return slot.allocations.find((a) => a.id === data.scheduledBy) ?? (slots && grantLinks(slots).of(slot, data)?.pdcch);
}

/** PDCCHs that a channel of this type in this slot can be scheduled by, the nearest first. */
export function possibleSchedulers(slots: Slot[], slot: Slot, type: ChannelAllocation["type"], mu: number) {
  return slots
    .filter((s) => s.index <= slot.index && s.index >= slot.index - maxSlotOffset(mu))
    .reverse()
    .flatMap((s) => s.allocations.filter((a) => canSchedule(a, type)).map((pdcch) => ({ pdcch, k: slot.index - s.index })));
}
