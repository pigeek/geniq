// Devices that send and receive one after the other: all of them in TDD, and in FDD the RedCap ones that are half-duplex
// (TS 38.213 §17.2). Between the two they need time (TS 38.211 §4.3.2).

import { bwpForAllocation, type Bwp } from "./carrier";
import { grantLinks } from "./grants";
import { switchingSymbols, symbolsPerSlot } from "./nr";
import { bwpsOfDevice, isDedicated, isForRedCap } from "./redcap";
import { cellSsbs, ssbBlockedRbs, ssbSpansForSlot, type CellSsb } from "./ssb";
import { channelDef, type ChannelAllocation, type Slot, type Waveform } from "./types";

/** Something a device receives. Times are symbols from the start of the waveform. */
interface Reception {
  what: "PDCCH" | "PDSCH" | "SSB";
  from: number;
  to: number;
  bwpId?: string;
}

/** What each device receives, by RNTI and slot, and the bandwidth parts it does that in, in order. */
interface Receptions {
  inSlot: Map<string, Reception[]>;
  parts: Map<number, { from: number; bwpId?: string }[]>;
}
const known = new WeakMap<Slot[], Receptions>();

const rntiOf = (a: ChannelAllocation) => Number(a.params.rnti ?? 1);

function receptions({ config, slots }: Waveform): Receptions {
  const before = known.get(slots);
  if (before) return before;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const out: Receptions = { inSlot: new Map(), parts: new Map() };
  const links = grantLinks(slots);
  for (const slot of slots) {
    for (const a of [...slot.allocations].sort((x, y) => x.startSymbol - y.startSymbol)) {
      // A PDCCH is for the devices whose channels it schedules.
      const rntis =
        a.type === "PDSCH" && isDedicated(a) ? [rntiOf(a)]
        : a.type === "PDCCH" ? [...new Set(links.by(slot, a).filter(({ data }) => isDedicated(data)).map(({ data }) => rntiOf(data)))]
        : [];
      const from = slot.index * nSym + a.startSymbol;
      for (const rnti of rntis) {
        const key = `${rnti}|${slot.index}`;
        const reception = { what: a.type as "PDCCH" | "PDSCH", from, to: from + a.numSymbols, bwpId: a.bwpId };
        out.inSlot.set(key, [...(out.inSlot.get(key) ?? []), reception]);
        const parts = out.parts.get(rnti) ?? [];
        if (parts.at(-1)?.bwpId !== a.bwpId || !parts.length) parts.push({ from, bwpId: a.bwpId });
        out.parts.set(rnti, parts);
      }
    }
  }
  known.set(slots, out);
  return out;
}

/** The downlink bandwidth part a device is in at a time: that of the last thing it received, or else of the next. */
function downlinkPart(wf: Waveform, rnti: number, redCap: boolean, at: number): Bwp | undefined {
  const parts = receptions(wf).parts.get(rnti);
  if (!parts) return bwpsOfDevice(wf.config, wf.bwps, { redCap, rnti }).find((b) => b.link === "DL");
  const now = parts.findLast(({ from }) => from <= at) ?? parts[0];
  return bwpForAllocation(wf.bwps, now.bwpId, "DL");
}

/** SSBs a device is told of that are in its bandwidth part. */
function ssbsIn(wf: Waveform, part: Bwp | undefined): CellSsb[] {
  if (!part) return [];
  return cellSsbs(wf.config, wf.ssb).filter((ssb) => {
    if (ssb.bwpId !== undefined) return ssb.bwpId === part.id;
    const { startRb, numRb } = ssbBlockedRbs(wf.config, ssb);
    return startRb >= part.startRb && startRb + numRb <= part.startRb + part.numRb;
  });
}

/** Whether a device cannot send and receive at once in FDD. */
export const isHalfDuplex = ({ config, bwps }: Pick<Waveform, "config" | "bwps">, a: ChannelAllocation): boolean =>
  config.duplexMode === "FDD" && isDedicated(a) && isForRedCap(config.redCap, bwps, a) && (config.redCap?.halfDuplex?.includes(rntiOf(a)) ?? false);

export interface Turnaround {
  up: ChannelAllocation;
  what: ChannelAllocation["type"] | "SSB";
  /** Whether both are of one device. If not, or if that is not known, they have to be of different ones. */
  sameDevice: boolean;
  /** Symbols between the two, below 0 where they overlap. */
  gap: number;
  needs: number;
}

/** What is sent in a slot too close to something received. For each channel, the worst of it. */
export function turnaroundProblems(wf: Waveform, slot: Slot): Turnaround[] {
  const { config } = wf;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const first = slot.index * nSym;
  const { toSend, toReceive } = switchingSymbols(config);
  const out: Turnaround[] = [];
  for (const up of slot.allocations.filter((a) => channelDef(a.type).link === "UL")) {
    const halfDuplex = isHalfDuplex(wf, up);
    if (config.duplexMode === "FDD" && !halfDuplex) continue;
    const from = first + up.startSymbol;
    const to = from + up.numSymbols;
    const check = (what: Turnaround["what"], start: number, end: number, sameDevice: boolean): Turnaround[] => {
      const after = start >= to;
      const gap = after ? start - to : from >= end ? from - end : -1;
      const needs = after ? toReceive : toSend;
      return gap < needs ? [{ up, what, sameDevice, gap, needs: gap < 0 ? toSend : needs }] : [];
    };
    // Changing direction takes less than a slot.
    const near = [slot.index - 1, slot.index, slot.index + 1];
    const own = near.flatMap((n) => receptions(wf).inSlot.get(`${rntiOf(up)}|${n}`) ?? []);
    const found = own.flatMap((r) => check(r.what, r.from, r.to, true));
    if (halfDuplex) {
      const ssbs = ssbsIn(wf, downlinkPart(wf, rntiOf(up), true, from));
      for (const n of near.filter((x) => x >= 0)) {
        for (const span of ssbs.flatMap((ssb) => ssbSpansForSlot(config, ssb, n, "assumed"))) {
          found.push(...check("SSB", n * nSym + span.from, n * nSym + span.to, true));
        }
      }
    } else {
      const others = slot.allocations.filter((a) => channelDef(a.type).link === "DL");
      found.push(...others.flatMap((a) => check(a.type, first + a.startSymbol, first + a.startSymbol + a.numSymbols, false)));
    }
    const worst = (list: Turnaround[]) => [...list].sort((a, b) => a.gap - b.gap)[0];
    // An SSB says less than a channel does, and another device's channel says less still.
    const problem = worst(found.filter((t) => t.sameDevice && (t.what !== "SSB" || t.gap < 0))) ?? worst(found.filter((t) => t.sameDevice)) ?? worst(found);
    if (problem) out.push(problem);
  }
  return out;
}
