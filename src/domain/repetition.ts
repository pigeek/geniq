// A transport block that a device sends several times, or spread over several
// slots (TS 38.214 §6.1.2.1). Each transmission is a PUSCH of its own on the
// grid; this finds out which of them carry the same transport block.

import type { ChannelAllocation, Slot } from "./types";

type Params = ChannelAllocation["params"];

/** Repetition type B: back to back, cut at slot borders and symbols that are not for the uplink. */
export const isRepetitionB = (p: Params): boolean => String(p.repetitionType ?? "A") === "B";

/** N: slots that one transport block is sized for and spread over (numberOfSlotsTBoMS). */
export const slotsPerBlock = (p: Params): number => (isRepetitionB(p) ? 1 : Number(p.slotsPerBlock ?? 1));

/** n: which transmission of its transport block this is, from 0. */
export const occasion = (p: Params): number => Number(p.occasion ?? 0);

/** L of repetition type B, before anything is cut; otherwise simply the length. */
export function nominalSymbols(a: ChannelAllocation): number {
  return isRepetitionB(a.params) ? Number(a.params.nominalSymbols || a.numSymbols) : a.numSymbols;
}

/** The repetition as if nothing had been cut: transport block and UCI are sized for this one. */
export function nominalRepetition(a: ChannelAllocation): ChannelAllocation {
  return isRepetitionB(a.params) ? { ...a, startSymbol: 0, numSymbols: nominalSymbols(a) } : a;
}

const RV_ORDER = [0, 2, 3, 1];
/** The redundancy version `rounds` rounds after one with `rv` (Table 6.1.2.1-2). */
export const rvAfter = (rv: number, rounds: number): number => RV_ORDER[(((RV_ORDER.indexOf(rv) + rounds) % 4) + 4) % 4];

export interface Transmission {
  slot: Slot;
  data: ChannelAllocation;
}

interface Blocks {
  byObject: WeakMap<ChannelAllocation, Transmission[]>;
  byPlace: Map<string, Transmission[]>;
}
const known = new WeakMap<Slot[], Blocks>();
const place = (slot: Slot, a: ChannelAllocation) => `${slot.index}|${a.id}`;

function blocksOf(slots: Slot[]): Blocks {
  const before = known.get(slots);
  if (before) return before;
  const blocks: Blocks = { byObject: new WeakMap(), byPlace: new Map() };
  // By device and HARQ process, as the receiver tells them apart.
  const latest = new Map<string, Transmission[]>();
  for (const slot of slots) {
    const sent = slot.allocations.filter((a) => a.type === "PUSCH" && (!a.params.uciOnPusch || a.params.ulSch !== false));
    for (const data of sent.sort((a, b) => a.startSymbol - b.startSymbol)) {
      const process = `${data.params.rnti ?? 1}|${data.params.harqProcess ?? 0}`;
      let all = latest.get(process);
      if (!all || occasion(all[all.length - 1].data.params) >= occasion(data.params)) latest.set(process, (all = []));
      all.push({ slot, data });
      blocks.byObject.set(data, all);
      blocks.byPlace.set(place(slot, data), all);
    }
  }
  known.set(slots, blocks);
  return blocks;
}

/**
 * Every transmission of the transport block that a PUSCH carries, in order. The
 * first is occasion 0 unless the waveform does not have it.
 */
export function transmissionsOf(slots: Slot[] | undefined, a: ChannelAllocation, slot?: Slot): Transmission[] {
  if (!slots) return [];
  const { byObject, byPlace } = blocksOf(slots);
  return byObject.get(a) ?? (slot && byPlace.get(place(slot, a))) ?? [];
}

/** Values of numberOfRepetitions and, for type A, numberOfRepetitionsExt (TS 38.331). */
const REPETITIONS = { A: [1, 2, 3, 4, 7, 8, 12, 16, 20, 24, 28, 32], B: [1, 2, 3, 4, 7, 8, 12, 16] };

/** Symbols from the first transmission's start to where another one starts. */
const distance = (sent: Transmission[], t: Transmission, nSym: number) =>
  (t.slot.index - sent[0].slot.index) * nSym + t.data.startSymbol - sent[0].data.startSymbol;

/** K: the fewest repetitions a device can be configured with that these transmissions are part of, or null. */
export function repetitionCount(sent: Transmission[], nSym: number): number | null {
  if (sent.length === 0) return 1;
  const last = sent[sent.length - 1];
  const p = last.data.params;
  const least = isRepetitionB(p)
    ? Math.ceil((distance(sent, last, nSym) + last.data.numSymbols) / nominalSymbols(last.data))
    : Math.ceil((occasion(p) + 1) / slotsPerBlock(p));
  return REPETITIONS[isRepetitionB(p) ? "B" : "A"].find((k) => k >= least) ?? null;
}

/**
 * RB_start and the start of the other hop, for transmissions that hop from one to
 * the next: by slot, or with type B also by nominal repetition (TS 38.214 §6.3).
 * Null if they stay where they are, "neither" if they move in another way.
 */
export function hopsBetween(sent: Transmission[], nSym: number): [from: number, to: number] | "neither" | null {
  const starts = [...new Set(sent.map((t) => t.data.startRb))];
  if (starts.length < 2) return null;
  const ways = [
    ...(isRepetitionB(sent[0].data.params) ? [(t: Transmission) => Math.floor(distance(sent, t, nSym) / nominalSymbols(t.data)) % 2] : []),
    (t: Transmission) => t.slot.index % 2,
  ];
  for (const hop of ways) {
    const at = [0, 1].map((side) => new Set(sent.filter((t) => hop(t) === side).map((t) => t.data.startRb)));
    if (at.every((side) => side.size === 1)) return [[...at[0]][0], [...at[1]][0]];
  }
  return "neither";
}
