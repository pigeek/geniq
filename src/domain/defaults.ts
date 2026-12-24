// What a new waveform starts with. Nothing of it is on, but whatever is turned on works as it is: the SSB, SIB1 and
// random access have places that this carrier and its TDD pattern leave them.

import { bandsOf, pairedUplinkMHz } from "./bands";
import { coreset0Rows } from "./coreset0";
import { carrierMus, scsKhz, slotFormat, slotsPerFrame, symbolsPerSlot, type DuplexMode, type Mu } from "./nr";
import { defaultPrachConfig, prachOccasionsForSlot, prachTable, resolvePrach, shortSpacings, type PrachConfig } from "./prach";
import { coreset0Bwp, defaultSiConfig, searchSpaceZeroRows, siAllocationsInSlot, siInstancesForSlot, withCoreset0, type SiConfig } from "./si";
import { defaultSsbCase, ssbBlockedRbs, ssbCases, ssbSpansForSlot, transmittedSsbs, type SsbConfig } from "./ssb";
import type { Waveform, WaveformConfig } from "./types";

/** The SSB in the middle of the carrier, or as near to that as leaves room for CORESET#0. */
function defaultSsb(config: WaveformConfig): SsbConfig {
  const usual = defaultSsbCase(config.mu, config.carrierFreqMHz);
  const base: SsbConfig = { enabled: false, periodicityMs: 20, ssbCase: usual, startRb: 0, betaPssDb: 0, kSsb: 0 };
  const width = (ssbCase: SsbConfig["ssbCase"]) => ssbBlockedRbs(config, { ...base, ssbCase }).numRb;
  // One of a narrower spacing, where the usual one is wider than the carrier.
  const ssbCase = [usual, ...ssbCases(config)].find((c) => width(c) <= config.nRB) ?? usual;
  const free = Math.max(0, config.nRB - width(ssbCase));
  const centre = Math.floor(free / 2);
  const [coreset0] = coreset0Rows(config, { ssbCase, kSsb: 0 });
  const fits = (startRb: number) => !coreset0 || (startRb >= coreset0.rbOffset && startRb - coreset0.rbOffset + coreset0.nRb <= config.nRB);
  const places = Array.from({ length: free + 1 }, (_, i) => i).filter(fits).sort((a, b) => Math.abs(a - centre) - Math.abs(b - centre));
  return { ...base, ssbCase, startRb: places[0] ?? centre };
}

/**
 * Which SSBs can be sent together with SIB1 for each of them: nothing in the uplink (TS 38.213 §11.1), and no SIB1 on
 * another's SSB, around which it is not mapped (TS 38.214 §5.1.4). The first ones win.
 */
function sendable(config: WaveformConfig, ssb: SsbConfig, si: SiConfig): boolean[] {
  const all = { ...ssb, enabled: true, positionsInBurst: undefined };
  const on = { ...si, sib1: { ...si.sib1, enabled: true }, messages: [] };
  const count = transmittedSsbs(config, all).length;
  const inUplink = new Set<number>();
  /** The SSBs and SIB1s that each SIB1 meets. */
  const meets = Array.from({ length: count }, () => new Set<number>());
  const place = coreset0Bwp(config, on.sib1, all);
  const blocks = ssbBlockedRbs(config, all);
  const beside = !place || place.startRb + place.numRb <= blocks.startRb || blocks.startRb + blocks.numRb <= place.startRb;
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  // SIB1 comes every 20 ms, and so does the SSB.
  for (let slot = 0; slot < 2 * slotsPerFrame(config.mu as Mu); slot++) {
    const end = config.duplexMode === "TDD" ? symbols - slotFormat(config, slot).uplink : symbols;
    const ssbs = ssbSpansForSlot(config, all, slot);
    const sib1s = siInstancesForSlot(config, on, all, slot).flatMap((inst) =>
      siAllocationsInSlot([inst]).map((a) => ({ beam: inst.ssbIndex ?? 0, from: a.startSymbol, to: a.startSymbol + a.numSymbols })));
    for (const { ssbIndex, to } of ssbs) if (to > end) inUplink.add(ssbIndex);
    for (const one of sib1s) {
      if (one.to > end) inUplink.add(one.beam);
      const met = (other: { from: number; to: number }) => other.from < one.to && one.from < other.to;
      if (!beside) for (const other of ssbs) if (met(other)) meets[one.beam].add(other.ssbIndex);
      for (const other of sib1s) if (other.beam !== one.beam && met(other)) meets[one.beam].add(other.beam);
    }
  }
  const chosen: number[] = [];
  for (let i = 0; i < count; i++) {
    if (!inUplink.has(i) && !meets[i].has(i) && chosen.every((j) => !meets[i].has(j) && !meets[j].has(i))) chosen.push(i);
  }
  return nameable(Array.from({ length: count }, (_, i) => chosen.includes(i)));
}

/**
 * Of up to 64 SSBs, as many as SIB1 can name: it says which groups of eight there are, and once for all of them which of
 * the eight each has (TS 38.331, ssb-PositionsInBurst).
 */
function nameable(sent: boolean[]): boolean[] {
  if (sent.length !== 64) return sent;
  const groups = Array.from({ length: 8 }, (_, g) => sent.slice(8 * g, 8 * g + 8).reduce((bits, on, i) => bits | (Number(on) << i), 0));
  const ones = (bits: number) => bits.toString(2).replaceAll("0", "").length;
  let best = { count: 0, chosen: 0, pattern: 0 };
  for (let chosen = 1; chosen < 256; chosen++) {
    const pattern = groups.reduce((bits, group, g) => (chosen & (1 << g) ? bits & group : bits), 255);
    const count = ones(chosen) * ones(pattern);
    if (count > best.count) best = { count, chosen, pattern };
  }
  return sent.map((_, i) => Boolean(best.chosen & (1 << (i >> 3)) && best.pattern & (1 << (i & 7))));
}

/** The usual settings where they are possible, or others with short preambles that fit into the uplink of this carrier. */
function defaultPrach(config: WaveformConfig, ssb: SsbConfig): PrachConfig {
  const usual = defaultPrachConfig();
  // Of the first frame, so that a short waveform has a preamble too.
  const slots = Array.from({ length: slotsPerFrame(config.mu as Mu) }, (_, i) => i);
  const works = (prach: PrachConfig) => {
    const resolved = resolvePrach(config, prach);
    if (!resolved?.blocks || resolved.blocks > config.nRB) return false;
    if (!resolved.long && !shortSpacings(config, prach.sequenceLength).includes(prach.scsKhz)) return false;
    const cell = { config, ssb: { ...ssb, enabled: true }, prach: { ...prach, enabled: true } };
    return slots.some((slot) => prachOccasionsForSlot(cell, slot).length > 0);
  };
  if (works(usual)) return usual;
  const own = scsKhz(config.mu as Mu);
  const spacings = shortSpacings(config, 139).sort((a, b) => Math.abs(Math.log2(a / own)) - Math.abs(Math.log2(b / own)));
  // The format of the usual one, B4, is the longest: twelve symbols. Then any.
  const rows = prachTable(config).map(({ format }, configurationIndex) => ({ format, configurationIndex }));
  const inOrder = [...rows.filter((r) => r.format === "B4"), ...rows.filter((r) => r.format !== "B4")];
  for (const scs of spacings) {
    for (const { configurationIndex } of inOrder) {
      const prach = { ...usual, scsKhz: scs, configurationIndex };
      if (works(prach)) return prach;
    }
  }
  return usual;
}

/** Spacings of a carrier in a frequency range (TS 38.104 §5.3.2). 480 and 960 kHz are only in the upper part of FR2, FR2-2. */
export const spacingsIn = (range: "FR1" | "FR2"): Mu[] => (range === "FR1" ? carrierMus(3500) : [...new Set([...carrierMus(28_000), ...carrierMus(60_000)])]);

/** Where a new waveform is, until it is moved: in n78 or n1, and in FR2 in n257 or, for a spacing that is not there, n263. */
export function usualFrequencyMHz(range: "FR1" | "FR2", duplexMode: DuplexMode, mu: Mu): number {
  if (range === "FR1") return duplexMode === "FDD" ? 2140 : 3500;
  return carrierMus(28_000).includes(mu) ? 28_000 : 60_000;
}

/** Where the uplink of an FDD carrier is in the narrowest band that has its downlink, if there is one. */
export function defaultUplinkMHz(config: Pick<WaveformConfig, "duplexMode" | "carrierFreqMHz" | "bandwidthMHz">): number | undefined {
  if (config.duplexMode !== "FDD") return undefined;
  // An uplink that a whole configuration has already is not asked for, and must not rule out the band.
  const paired = pairedUplinkMHz(bandsOf({ ...config, uplinkFreqMHz: undefined })[0]?.band, config.carrierFreqMHz);
  return paired === undefined ? undefined : Number(paired.toFixed(3));
}

/** The SSB, system information and random access of a new waveform. */
export function defaultCell(config: WaveformConfig): Pick<Waveform, "ssb" | "si" | "prach"> {
  const ssb = defaultSsb(config);
  const [coreset0] = coreset0Rows(config, ssb);
  const usual = defaultSiConfig(config);
  const si = coreset0 ? { ...usual, sib1: withCoreset0(config, usual.sib1, coreset0) } : usual;
  // Where SIB1 of some beam has no place, another search space can have more.
  const spaces = [si.sib1.searchSpace0, ...searchSpaceZeroRows(config, si.sib1.coreset0.nSymb)];
  let best: { si: SiConfig; sent: boolean[]; count: number } | undefined;
  for (const searchSpace0 of spaces) {
    const own = { ...si, sib1: { ...si.sib1, searchSpace0 } };
    const sent = sendable(config, ssb, own);
    const count = sent.filter(Boolean).length;
    if (!best || count > best.count) best = { si: own, sent, count };
    if (count === sent.length) break;
  }
  const { sent, count } = best!;
  // With all of them there is nothing to say, and with none that would not help.
  const placed = count > 0 && count < sent.length ? { ...ssb, positionsInBurst: sent } : ssb;
  return { ssb: placed, si: best!.si, prach: defaultPrach(config, placed) };
}

/** The blocks of the SSB, and of CORESET#0 where there is one: RedCap devices look for both. */
export function broadcastSpan({ config, ssb, si }: Waveform): { startRb: number; numRb: number } | null {
  if (!ssb.enabled) return null;
  const spans = [ssbBlockedRbs(config, ssb), coreset0Bwp(config, si.sib1, ssb)].filter((x) => x !== null);
  const startRb = Math.min(...spans.map((x) => x.startRb));
  return { startRb, numRb: Math.max(...spans.map((x) => x.startRb + x.numRb)) - startRb };
}
