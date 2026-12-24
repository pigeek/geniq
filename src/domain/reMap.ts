// Resource-element level occupancy for a slot.
//
// The grid model above this file works in rectangles (symbols x RBs), which is
// the right granularity for *scheduling*. But DMRS, PT-RS, CSI-RS, SRS, PRS and
// the SSB are comb/CDM patterns that occupy specific resource elements inside
// those rectangles. This module resolves them, so the editor can show — and the
// rate-matching arithmetic can count — what actually lands on each RE.
//
// References: TS 38.211 §7.4.1 (DL reference signals), §6.4.1 (UL reference
// signals), §7.4.2/7.4.3 (PSS/SSS/PBCH).

import { symbolAt, symbolsPerSlot, symbolStartKappa, SUBCARRIERS_PER_RB } from "./nr";
import { allocationCarrierRb, type Bwp } from "./carrier";
import { symbolWindow } from "./constraints";
import { csiRsPattern, patternElements } from "./csirs";
import {
  pdschDmrsPositions,
  ptrsBlocks,
  ptrsPort,
  ptrsSent,
  ptrsSubcarrier,
  ptrsSymbols,
  puschDmrsPositions,
  puschHoppingDmrsPositions,
  shiftedTypeBPositions,
} from "./dmrs";
import { lteCrsRegions } from "./lteCrs";
import { prsSubcarriers, prsSymbols } from "./prs";
import { pucchDmrsSymbols, pucchFormat } from "./pucch";
import { frequencyPieces, type Piece, PTRS_GROUPS, slotHops, puschPtrsPorts, sharedChannelDmrs } from "./pusch";
import { srsLines } from "./srs";
import { cellSsbs, cellSsbSymbolsInSlot, ssbCaseMu, ssbExtent, ssbTimesInSubframe, ssbLabel, ssbToDataScale, type SsbConfig } from "./ssb";
import { channelDef, type ChannelAllocation, type Slot, type WaveformConfig } from "./types";

export type ReKind =
  | "dmrs"
  | "ptrs"
  | "csi-rs"
  | "srs"
  | "prs"
  | "pdcch-dmrs"
  | "lte-crs"
  | "pss"
  | "sss"
  | "pbch"
  | "pbch-dmrs";

export interface Re {
  /** OFDM symbol within the slot. */
  symbol: number;
  /** Subcarrier index within the carrier (carrierRb * 12 + k). */
  subcarrier: number;
  /** Its size where it is not one of the carrier's elements, as those of an SSB with another spacing. */
  symbols?: number;
  subcarriers?: number;
}

export interface ReGroup {
  kind: ReKind;
  label: string;
  /** Owning allocation, when the group belongs to one. */
  allocationId?: string;
  /** CDM group / port group index, for colouring. */
  group?: number;
  res: Re[];
}

export const RE_KIND_COLOR: Record<ReKind, string> = {
  dmrs: "#fbbf24",
  ptrs: "#fb923c",
  "csi-rs": "#2dd4bf",
  srs: "#facc15",
  prs: "#f472b6",
  "pdcch-dmrs": "#38bdf8",
  "lte-crs": "#e5e7eb",
  pss: "#c084fc",
  sss: "#a78bfa",
  pbch: "#8b5cf6",
  "pbch-dmrs": "#ddd6fe",
};

export const RE_KIND_LABEL: Record<ReKind, string> = {
  dmrs: "DMRS",
  ptrs: "PT-RS",
  "csi-rs": "CSI-RS",
  srs: "SRS",
  prs: "PRS",
  "pdcch-dmrs": "PDCCH DMRS",
  "lte-crs": "LTE CRS",
  pss: "PSS",
  sss: "SSS",
  pbch: "PBCH",
  "pbch-dmrs": "PBCH DMRS",
};

// ---- PDSCH / PUSCH DMRS ----

/**
 * Subcarrier offsets within a PRB occupied by a DMRS CDM group.
 * Type 1: k = 4n + 2k' + Δ, Δ ∈ {0,1} — 6 RE per group (comb 2).
 * Type 2: k = 6n + k' + Δ, Δ ∈ {0,2,4} — 4 RE per group (adjacent pairs).
 */
export function dmrsSubcarriers(dmrsType: number, cdmGroup: number): number[] {
  if (dmrsType === 2) {
    const delta = cdmGroup * 2;
    return [0 + delta, 1 + delta, 6 + delta, 7 + delta];
  }
  const delta = cdmGroup;
  return [0, 2, 4, 6, 8, 10].map((k) => k + delta);
}

/**
 * DMRS symbols occupied by a data allocation, as absolute slot symbols.
 *
 * A PDSCH may need `dmrsShift` or `dmrsL1` first, which depend on the CORESETs
 * of the slot and on LTE: `withDmrsPlaced` in `occupancy.ts` fills them in.
 */
export function dmrsSymbolsFor(alloc: ChannelAllocation, nSym: number): number[] {
  const p = alloc.params;
  const addPos = Number(p.dmrsAddPos ?? 0);
  const mappingType = String(p.mappingType ?? "A");
  const l0 = Number(p.dmrsTypeAPosition ?? 2);
  const { frontLoad } = sharedChannelDmrs(alloc);
  const end = alloc.startSymbol + alloc.numSymbols;

  let base: number[];
  if (alloc.type === "PUSCH" && p.freqHopping) {
    // Each hop carries its own DMRS, counted from that hop's first symbol
    // (TS 38.211 Table 6.4.1.1.3-6, for single-symbol DMRS only).
    base = slotHops(p, alloc.numSymbols).flatMap(({ offset, length }, hop) =>
      frontLoad === 2
        ? []
        : puschHoppingDmrsPositions(mappingType, hop as 0 | 1, length, l0, addPos).map((l) => alloc.startSymbol + offset + l),
    );
  } else {
    const positions = alloc.type === "PUSCH" ? puschDmrsPositions : pdschDmrsPositions;
    // Type A counts the duration and the positions from the start of the slot,
    // type B from the start of the allocation.
    base =
      mappingType === "B"
        ? shiftedTypeBPositions(
            positions("B", alloc.numSymbols, 0, addPos, frontLoad),
            alloc.numSymbols,
            Number(p.dmrsShift ?? 0),
            frontLoad,
            nSym === 12,
          ).map((l) => alloc.startSymbol + l)
        : positions("A", end, l0, addPos, frontLoad, p.dmrsL1 == null ? undefined : Number(p.dmrsL1));
  }

  const out = new Set<number>();
  for (const l of base) {
    for (let i = 0; i < frontLoad; i++) {
      if (l + i >= alloc.startSymbol && l + i < end && l + i < nSym) out.add(l + i);
    }
  }
  return [...out].sort((a, b) => a - b);
}

// ---- PT-RS (TS 38.211 §7.4.1.2, §6.4.1.2) ----

/** PT-RS of a PDSCH or PUSCH. With transform precoding it is spread over the whole PUSCH and has no elements of its own. */
export function ptrsRes(alloc: ChannelAllocation, pieces: Piece[], dmrsSyms: ReadonlySet<number>): Re[] {
  const p = alloc.params;
  if (p.transformPrecoding || !ptrsSent(p, alloc.numSymbols)) return [];
  const { type, ports } = sharedChannelDmrs(alloc);
  const dmrsPorts = alloc.type === "PUSCH" ? puschPtrsPorts(p, ports).map((x) => x.dmrsPort) : [ptrsPort(p)];
  const subcarriers = dmrsPorts.flatMap((port) => ptrsSubcarrier(type, port, Number(p.ptrsReOffset ?? 0)) ?? []);
  return pieces.flatMap(({ startSymbol, numSymbols, rbs }) => {
    const blocks = ptrsBlocks(rbs.length, Number(p.ptrsFreqDensity ?? 2), Number(p.rnti ?? 1)).map((i) => rbs[i]);
    return ptrsSymbols(startSymbol, numSymbols, Number(p.ptrsTimeDensity ?? 1), dmrsSyms).flatMap((symbol) =>
      blocks.flatMap((rb) => subcarriers.map((k) => ({ symbol, subcarrier: rb * SUBCARRIERS_PER_RB + k }))),
    );
  });
}

/**
 * Elements of each symbol that UCI in a PUSCH of `numRb` blocks may use: none
 * beside DM-RS, and none that have PT-RS (M_sc^UCI of TS 38.212 §6.3.2.4).
 */
export function uciElements(alloc: ChannelAllocation, numRb: number, nSym: number): number[] {
  const p = alloc.params;
  const dmrsSyms = new Set(dmrsSymbolsFor(alloc, nSym));
  const withPtrs = ptrsSent(p, alloc.numSymbols)
    ? new Set(slotHops(p, alloc.numSymbols).flatMap(({ offset, length }) =>
        ptrsSymbols(alloc.startSymbol + offset, length, Number(p.ptrsTimeDensity ?? 1), dmrsSyms),
      ))
    : new Set<number>();
  const [groups, samples] = PTRS_GROUPS[String(p.ptrsGroups ?? "2x2")] ?? [0, 0];
  const ptrs = p.transformPrecoding
    ? groups * samples
    : ptrsBlocks(numRb, Number(p.ptrsFreqDensity ?? 2), Number(p.rnti ?? 1)).length * puschPtrsPorts(p, sharedChannelDmrs(alloc).ports).length;
  return Array.from({ length: alloc.numSymbols }, (_, i) => alloc.startSymbol + i).map((l) =>
    dmrsSyms.has(l) ? 0 : SUBCARRIERS_PER_RB * numRb - (withPtrs.has(l) ? ptrs : 0),
  );
}

// ---- SRS (TS 38.211 §6.4.1.4.3) ----

function srsRes(config: WaveformConfig, alloc: ChannelAllocation, carrierStartRb: number, slotIndex: number, nSym: number): Re[] {
  // Ports that share a comb are on the same elements.
  const combs = new Map(srsLines(config, alloc, carrierStartRb, slotIndex).map((line) => [`${line.symbol}:${line.first}`, line]));
  return [...combs.values()]
    .filter(({ symbol }) => symbol < nSym)
    .flatMap(({ symbol, first, count, comb }) => Array.from({ length: count }, (_, n) => ({ symbol, subcarrier: first + comb * n })));
}

// ---- PRS (TS 38.211 §7.4.1.7.3) ----

function prsRes(alloc: ChannelAllocation, carrierStartRb: number, ssbSymbols: ReadonlySet<number>): Re[] {
  return prsSymbols(alloc, ssbSymbols).flatMap((symbol) =>
    prsSubcarriers(alloc.params, symbol - alloc.startSymbol).flatMap((k) =>
      Array.from({ length: alloc.numRb }, (_, i) => ({ symbol, subcarrier: (carrierStartRb + i) * SUBCARRIERS_PER_RB + k })),
    ),
  );
}

// ---- PDCCH DMRS (TS 38.211 §7.4.1.3) ----

/** PDCCH DMRS sits on k = 12n + 4k' + 1, i.e. subcarriers 1, 5, 9 of each RB. */
function pdcchDmrsRes(alloc: ChannelAllocation, rbs: number[], nSym: number): Re[] {
  const out: Re[] = [];
  for (let s = alloc.startSymbol; s < Math.min(alloc.startSymbol + alloc.numSymbols, nSym); s++) {
    for (const rb of rbs) {
      const base = rb * SUBCARRIERS_PER_RB;
      for (const k of [1, 5, 9]) out.push({ symbol: s, subcarrier: base + k });
    }
  }
  return out;
}

// ---- SSB (TS 38.211 §7.4.3.1) ----

/**
 * SSB internal structure over its 4 symbols x 240 subcarriers:
 *   symbol 0: PSS on subcarriers 56..182
 *   symbol 1: PBCH across all 240
 *   symbol 2: SSS on 56..182, PBCH on 0..47 and 192..239
 *   symbol 3: PBCH across all 240
 * PBCH DMRS occupies every 4th subcarrier, offset by PCI mod 4.
 */
export function ssbReGroups(pci: number, startSymbol: number, startSubcarrier: number): ReGroup[] {
  const v = pci % 4;
  const pss: Re[] = [];
  const sss: Re[] = [];
  const pbch: Re[] = [];
  const pbchDmrs: Re[] = [];

  for (let k = 56; k <= 182; k++) {
    pss.push({ symbol: startSymbol, subcarrier: startSubcarrier + k });
    sss.push({ symbol: startSymbol + 2, subcarrier: startSubcarrier + k });
  }
  const pbchRanges: [number, number[]][] = [
    [1, Array.from({ length: 240 }, (_, i) => i)],
    [2, [...Array.from({ length: 48 }, (_, i) => i), ...Array.from({ length: 48 }, (_, i) => 192 + i)]],
    [3, Array.from({ length: 240 }, (_, i) => i)],
  ];
  for (const [dl, ks] of pbchRanges) {
    for (const k of ks) {
      const re = { symbol: startSymbol + dl, subcarrier: startSubcarrier + k };
      if (k % 4 === v) pbchDmrs.push(re);
      else pbch.push(re);
    }
  }

  return [
    { kind: "pss", label: "PSS", res: pss },
    { kind: "sss", label: "SSS", res: sss },
    { kind: "pbch", label: "PBCH", res: pbch },
    { kind: "pbch-dmrs", label: "PBCH DMRS", res: pbchDmrs },
  ].filter((g) => g.res.length > 0) as ReGroup[];
}

// ---- Assembly ----

/**
 * All non-data resource elements occupied in a slot, projected onto the carrier
 * subcarrier grid. Data-bearing REs are not enumerated: they are whatever is
 * left inside an allocation's rectangle.
 */
export function reGroupsForSlot(
  config: WaveformConfig,
  bwps: Bwp[],
  slot: Slot,
  ssb: SsbConfig | undefined,
  extraAllocations: ChannelAllocation[] = [],
  /** Carrier RBs an allocation occupies, when they are not simply its rectangle. */
  rbsOf: (a: ChannelAllocation) => number[] = (a) => {
    const { startRb, numRb } = allocationCarrierRb(bwps, a, channelDef(a.type).link);
    return Array.from({ length: numRb }, (_, i) => startRb + i);
  },
): ReGroup[] {
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const out: ReGroup[] = [];

  for (const a of [...slot.allocations, ...extraAllocations]) {
    const link = channelDef(a.type).link;
    const carrierStartRb = allocationCarrierRb(bwps, a, link).startRb;
    const rbs = rbsOf(a);

    if (a.type === "PDSCH" || a.type === "PUSCH") {
      const { type, cdmGroups } = sharedChannelDmrs(a);
      const syms = dmrsSymbolsFor(a, nSym);
      const pieces = frequencyPieces(a, rbs);
      for (let g = 0; g < Math.min(cdmGroups, type === 2 ? 3 : 2); g++) {
        const ks = dmrsSubcarriers(type, g);
        const res = pieces.flatMap((piece) =>
          syms
            .filter((s) => s >= piece.startSymbol && s < piece.startSymbol + piece.numSymbols)
            .flatMap((symbol) =>
              piece.rbs.flatMap((rb) => ks.map((k) => ({ symbol, subcarrier: rb * SUBCARRIERS_PER_RB + k }))),
            ),
        );
        if (res.length) {
          out.push({ kind: "dmrs", label: `${a.type} DMRS CDM${g}`, allocationId: a.id, group: g, res });
        }
      }
      const ptrs = ptrsRes(a, pieces, new Set(syms));
      if (ptrs.length) out.push({ kind: "ptrs", label: `${a.type} PT-RS`, allocationId: a.id, res: ptrs });
    }

    if (a.type === "PUCCH") {
      // Format 2 has it on k = 3m + 1, the long formats on whole symbols (TS 38.211 §6.4.1.3).
      const ks = Array.from({ length: SUBCARRIERS_PER_RB }, (_, k) => k).filter((k) => pucchFormat(a.params) !== 2 || k % 3 === 1);
      const syms = pucchDmrsSymbols(a.params, a.numSymbols).map((l) => a.startSymbol + l);
      const res = frequencyPieces(a, rbs).flatMap((piece) =>
        syms
          .filter((s) => s >= piece.startSymbol && s < piece.startSymbol + piece.numSymbols)
          .flatMap((symbol) => piece.rbs.flatMap((rb) => ks.map((k) => ({ symbol, subcarrier: rb * SUBCARRIERS_PER_RB + k })))),
      );
      if (res.length) out.push({ kind: "dmrs", label: "PUCCH DMRS", allocationId: a.id, res });
    }

    if (a.type === "PDCCH" || a.type === "PDCCH-DMRS") {
      const res = pdcchDmrsRes(a, rbs, nSym);
      if (res.length) out.push({ kind: "pdcch-dmrs", label: "PDCCH DMRS", allocationId: a.id, res });
    }

    if (a.type === "CSI-RS") {
      const res = patternElements(csiRsPattern(config, bwps, a))
        .filter(([, symbol]) => symbol < nSym)
        .map(([rb, symbol, k]) => ({ symbol, subcarrier: rb * SUBCARRIERS_PER_RB + k }));
      const kind = String(a.params.csiType ?? "NZP");
      if (res.length) out.push({ kind: "csi-rs", label: kind === "TRS" ? "TRS" : `${kind}-CSI-RS`, allocationId: a.id, res });
    }

    if (a.type === "SRS") {
      const res = srsRes(config, a, carrierStartRb, slot.index, nSym);
      if (res.length) out.push({ kind: "srs", label: "SRS", allocationId: a.id, res });
    }

    if (a.type === "PRS") {
      const res = prsRes(a, carrierStartRb, cellSsbSymbolsInSlot(config, ssb, slot.index));
      if (res.length) out.push({ kind: "prs", label: "PRS", allocationId: a.id, res });
    }
  }

  // LTE's reference signals, which geniq does not send but may leave room for.
  const downlink = symbolWindow(config, slot, "PDSCH");
  for (const pattern of (downlink && config.lteCrs) || []) {
    const res = lteCrsRegions(config, pattern, slot.index)
      .flatMap(patternElements)
      .filter(([, symbol]) => symbol >= downlink![0] && symbol < downlink![1])
      .map(([rb, symbol, k]) => ({ symbol, subcarrier: rb * SUBCARRIERS_PER_RB + k }));
    if (res.length) out.push({ kind: "lte-crs", label: "LTE CRS", res });
  }

  // SSB overlay
  for (const own of cellSsbs(config, ssb)) {
    const { first } = ssbExtent(config, own);
    const scale = ssbToDataScale(config, own);
    const perSubframe = 2 ** config.mu;
    const symbols = symbolsPerSlot(config.cyclicPrefix);
    const before = (slot.index % perSubframe) * symbols;
    for (const { ssbIndex, symbol } of ssbTimesInSubframe(config, own, Math.floor(slot.index / perSubframe))) {
      // Its symbols and subcarriers may be longer or shorter than the carrier's, and lie between them.
      const edge = (l: number) => {
        const at = symbolAt(config.mu, symbolStartKappa(ssbCaseMu(own.ssbCase), symbol + l), config.cyclicPrefix) - before;
        return Math.min(symbols, Math.max(0, at));
      };
      const times = [0, 1, 2, 3].map((l) => ({ from: edge(l), length: edge(l + 1) - edge(l) }));
      for (const g of ssbReGroups(config.pci, 0, 0)) {
        const res = g.res
          .filter((re) => times[re.symbol].length > 0)
          .map((re) => {
            const { from, length } = times[re.symbol];
            const at = { symbol: from, subcarrier: first + re.subcarrier * scale };
            return scale === 1 && length === 1 ? at : { ...at, symbols: length, subcarriers: scale };
          });
        if (res.length) out.push({ ...g, label: `${g.label} (${ssbLabel(own, ssbIndex)})`, res });
      }
    }
  }

  return out;
}

/** Total non-data REs a group set occupies, deduplicated by (symbol, subcarrier). */
export function countRes(groups: ReGroup[]): number {
  const seen = new Set<number>();
  for (const g of groups) {
    for (const re of g.res) seen.add(re.symbol * 100000 + re.subcarrier);
  }
  return seen.size;
}
