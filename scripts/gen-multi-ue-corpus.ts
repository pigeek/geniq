// Author a long, multi-UE downlink capture for the acquire-then-track sensor.
//
// Unlike gen-blind-corpus (one UE/slot, SSB off), this exercises the whole
// pipeline the sensor must survive:
//
//   * SSB burst + SIB1 at CORESET#0 — the acquire state machine's bootstrap.
//   * Up to 128 distinct C-RNTIs that ARRIVE and DEPART over time (a randomized
//     traffic model), so RNTIs come and go and the retirement logic has work.
//   * Several UEs per slot at disjoint RB lanes / CCE ranges, a mix of DCI 1_0
//     and 1_1 in *different* locations, and a mix of small and large transport
//     blocks so the ISAC size gate has both sides to sort.
//
// The document IS the recipe: it is small, deterministic from its seed, and
// regenerated to IQ on demand (rx/tools/regenerate_vector.py) rather than
// stored as terabytes of samples.
//
//   npx vite-node scripts/gen-multi-ue-corpus.ts [out.json] [nSlots] [seed] [nUe]

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { defaultParams } from "../src/domain/channelParams";
import { resolveAllocation } from "../src/domain/constraints";
import { codedWaveform, counterUid } from "../src/domain/fixtures";
import { firstCandidateCce } from "../src/domain/searchSpace";
import { serializeWaveformJson } from "../src/domain/serialize";
import { withCoresets } from "../src/domain/coresets";
import { siInstancesForSlot } from "../src/domain/si";
import type { ChannelAllocation, Slot, WaveformConfig } from "../src/domain/types";

/** Deterministic LCG so a given seed reproduces the same corpus bit-for-bit. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const randInt = (rand: () => number, lo: number, hi: number) =>
  lo + Math.floor(rand() * (hi - lo + 1));

/** A distinct random C-RNTI in 0x0001..0xFFEF (avoid 0 and the reserved block). */
function uniqueCRntis(rand: () => number, n: number): number[] {
  const seen = new Set<number>();
  while (seen.size < n) seen.add(1 + Math.floor(rand() * (0xffef - 1)));
  return [...seen];
}

interface Ue {
  rnti: number;
  arrival: number; // first slot it may be scheduled
  depart: number; // first slot it is gone
  /** Large-block UE (ISAC-interesting) vs small-block chatter. */
  big: boolean;
}

// (mcs, table, qm) presets, each sized to stay a single BG2 code block when small.
const SMALL_MODS = [
  { mcs: 4, table: "64QAM" }, // QPSK
  { mcs: 12, table: "64QAM" }, // 16QAM
  { mcs: 20, table: "64QAM" }, // 64QAM
];

function main(): void {
  const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const outPath = resolve(
    process.cwd(),
    positional[0] ?? "backend/tests/fixtures/multi-ue-corpus.json",
  );
  const nSlots = Number(positional[1] ?? 80);
  const seed = Number(positional[2] ?? 1);
  const nUe = Number(positional[3] ?? 128);
  const maxPerSlot = Number(process.env.MAX_PER_SLOT ?? 4);
  // LAYERS drives multi-layer (MIMO) PDSCH across every UE; 1 = SISO.
  const layers = Number(process.env.LAYERS ?? 1);
  // Configures pdcch-DMRS-ScramblingID: the DM-RS and the DCI scrambling move away
  // from the PCI, and the C-RNTI joins the latter (TS 38.211 §7.3.2.3).
  const ueSpecific = process.env.UE_SPECIFIC_SCRAMBLING;
  const rand = rng(seed);
  const uid = counterUid();

  // FR1 30 kHz / 100 MHz (273 RB), FDD all-DL so every slot carries traffic.
  const base = codedWaveform("full-band-64qam", uid);
  const config: WaveformConfig = { ...base.config, duplexMode: "FDD", name: "multi-ue-corpus" };

  const dlBwp = base.bwps.find((b) => b.link === "DL");
  if (!dlBwp) throw new Error("no DL BWP");

  const coresetDuration = 2;
  const searchSpaceId = 1;
  const nGroups = Math.floor(config.nRB / 6);
  const nCce = nGroups * coresetDuration;
  // Spelled out because an empty bitmap means "the rectangle drawn on the grid",
  // and here that is one candidate's resource blocks rather than the CORESET's.
  const width = Math.ceil(nGroups / 4) * 4;
  const freqDomainResources = (((1n << BigInt(nGroups)) - 1n) << BigInt(width - nGroups))
    .toString(16)
    .padStart(width / 4, "0");

  // ---- SSB burst + SIB1 bootstrap (the acquire stage's target) ----
  const ssb = { ...base.ssb, enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 126, kSsb: 0 };
  const si = {
    ...base.si,
    sib1: {
      ...base.si.sib1,
      enabled: true,
      // CORESET#0 index 0 for {30,30} FR1 → {pattern 1, 24 RB, 2 sym, offset 0}.
      coreset0: { muxPattern: 1, nSymb: 2, nRb: 24, rbOffset: 0 },
      // searchSpaceZero index 2 → O=2 (Table 13-11): SIB1 lands in slots 5-12
      // (n0+1), clear of the SSB burst in slots 0-3, so it never collides.
      searchSpace0: { O: 2, M: 1, firstSymbol: 0, nSlots: 1 },
      content: { sib: "SIB1", dataHex: "" }, // generator fills a deterministic payload
    },
  };

  // ---- Traffic model: 128 UEs arriving and departing over the capture ----
  const rntis = uniqueCRntis(rand, nUe);
  const ues: Ue[] = rntis.map((rnti) => {
    const arrival = randInt(rand, 0, nSlots - 1);
    const life = randInt(rand, 3, 30); // slots the UE stays active
    return { rnti, arrival, depart: Math.min(nSlots, arrival + life), big: rand() < 0.35 };
  });

  // The SSB occupies RBs 126..146 in the SSB slots; keep UE PDSCH clear of it so
  // no codeword lands on REs the SSB overwrites (rate-matching around the SSB is
  // the backend's job, but avoiding the DMRS collision keeps every TB decodable).
  const SSB_LO = 120;
  const SSB_HI = 150;

  const slots: Slot[] = [];
  for (let i = 0; i < nSlots; i++) {
    const slot: Slot = { id: uid("slot"), index: i, direction: "D", allocations: [] };

    // Now that CORESET#0 is a real 24-RB region (not full-band), UE traffic
    // coexists with the SSB/SIB1 in the same slot: UE PDSCH already dodges the
    // SSB/CORESET#0 band [SSB_LO, SSB_HI] (below), and in SIB1 slots we keep the
    // UE PDCCH out of the CORESET#0 CCE region too. No whole-slot reservation.
    const hasSi = siInstancesForSlot(config, si, ssb, i).length > 0;

    const active = ues.filter((u) => i >= u.arrival && i < u.depart);
    // Rotate which active UEs get served this slot (round-robin by slot).
    const served: Ue[] = [];
    for (let k = 0; k < active.length && served.length < maxPerSlot; k++) {
      served.push(active[(i + k) % active.length]);
    }
    const uniqueServed = [...new Set(served)];

    // Disjoint RB lanes across the band, skipping the SSB band.
    let lane = 0;
    const usedCce: Array<[number, number]> = [];
    for (const ue of uniqueServed) {
      const al = ue.big ? 8 : [1, 2, 4][randInt(rand, 0, 2)];
      const cceStart = firstCandidateCce(ue.rnti, i, nCce, al, 1, searchSpaceId, "ue-Specific", 0);
      // Skip UEs whose CCE range collides with one already placed this slot.
      const cceEnd = cceStart + al;
      if (usedCce.some(([a, b]) => cceStart < b && a < cceEnd)) continue;
      // In SIB1 slots, skip UE PDCCH that would overlap the CORESET#0 RB band
      // (symbols 0-1), where the interleaved SIB1 PDCCH lives.
      const rbPerCcePre = 6 / coresetDuration;
      const pdcchLo = cceStart * rbPerCcePre;
      const pdcchHi = pdcchLo + al * rbPerCcePre;
      if (hasSi && pdcchLo < SSB_HI && pdcchHi > SSB_LO) continue;
      usedCce.push([cceStart, cceEnd]);

      // A fallback DCI cannot schedule more than one layer.
      const dci11 = rand() < 0.5 || layers > 1;
      const rbPerCce = 6 / coresetDuration;
      const pdcchStartRb = Math.round(cceStart * rbPerCce);
      const pdcchRaw: ChannelAllocation = {
        id: uid("alloc"),
        type: "PDCCH",
        startSymbol: 0,
        numSymbols: coresetDuration,
        startRb: pdcchStartRb,
        numRb: al * rbPerCce,
        bwpId: dlBwp.id,
        params: {
          ...defaultParams("PDCCH"),
          coresetDuration,
          cceRegMappingType: "nonInterleaved",
          freqDomainResources,
          aggregationLevel: al,
          cceStart,
          dciFormat: dci11 ? "1_1" : "1_0",
          searchSpaceType: "ue-Specific",
          searchSpaceId,
          // Otherwise unconfigured: the PCI, all a passive sensor knows.
          ...(ueSpecific ? { pdcchDmrsScramblingId: Number(ueSpecific) } : {}),
        },
      };
      const pdcch = resolveAllocation(config, slot, pdcchRaw, base.bwps);

      // PDSCH lane: big UEs take a wide block (ISAC-interesting), small UEs a
      // narrow one. Lanes are disjoint and dodge the SSB band.
      const numRb = ue.big ? 60 : 12;
      let startRb = lane;
      // Advance the lane cursor past the SSB band if we'd straddle it.
      if (startRb < SSB_HI && startRb + numRb > SSB_LO) startRb = SSB_HI;
      if (startRb + numRb > config.nRB) break; // out of room this slot
      lane = startRb + numRb;
      const mod = ue.big ? { mcs: 4, table: "64QAM" } : SMALL_MODS[randInt(rand, 0, 2)];

      const pdschRaw: ChannelAllocation = {
        id: uid("alloc"),
        type: "PDSCH",
        startSymbol: 2,
        numSymbols: 12,
        startRb,
        numRb,
        bwpId: dlBwp.id,
        scheduledBy: pdcch.id,
        params: {
          ...defaultParams("PDSCH"),
          rnti: ue.rnti,
          mcs: mod.mcs,
          mcsTable: mod.table,
          // LAYERS spatial layers (identity-precoded onto that many TX ports);
          // 1 = SISO. Two CDM groups without data and pos2 are what a UE assumes
          // under DCI format 1_0 (TS 38.214 §5.1.6.2); 1_1 can signal the same.
          numLayers: layers,
          dmrsCdmGroups: 2,
          dmrsAddPos: 2,
          nSCID: 0,
        },
      };
      const pdsch = resolveAllocation(config, { ...slot, allocations: [...slot.allocations, pdcch] }, pdschRaw, base.bwps);
      slot.allocations.push(pdcch, pdsch);
    }
    slots.push(slot);
  }

  const wf = withCoresets({ ...base, config, bwps: base.bwps, coresets: [], slots, ssb, si });
  writeFileSync(outPath, serializeWaveformJson(wf));

  const totalPdsch = slots.reduce((n, s) => n + s.allocations.filter((a) => a.type === "PDSCH").length, 0);
  console.log(
    `wrote ${nSlots} DL slots, ${nUe} UEs (arriving/departing), ${totalPdsch} PDSCH, SSB+SIB1 on, to ${outPath}`,
  );
}

main();
