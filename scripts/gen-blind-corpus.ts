// Author a corpus of downlink frames for the Rust blind decoder (rx/).
//
// Each slot carries a PDCCH (CORESET, non-interleaved) scheduling one PDSCH
// addressed to a *random C-RNTI*. The RNTI is stamped once, on the PDSCH
// (`pdsch.params.rnti`); the scheduling DCI's CRC follows it. Aggregation level
// rotates so the corpus exercises AL 1/2/4/8. The decoder is never given any of
// this — it recovers the RNTI from the DCI CRC — so the emitted document is
// pure ground truth for scoring.
//
//   npx vite-node scripts/gen-blind-corpus.ts [out.json] [nSlots] [seed]

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { defaultParams } from "../src/domain/channelParams";
import { resolveAllocation } from "../src/domain/constraints";
import { codedWaveform, counterUid } from "../src/domain/fixtures";
import { firstCandidateCce } from "../src/domain/searchSpace";
import { serializeWaveformJson } from "../src/domain/serialize";
import { withCoresets } from "../src/domain/coresets";
import type { ChannelAllocation, Slot, WaveformConfig } from "../src/domain/types";

/** Deterministic LCG so a given seed reproduces the same corpus. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** A random C-RNTI in 0x0001..0xFFEF (avoid 0 and the reserved 0xFFF0+ block). */
function randomCRnti(rand: () => number): number {
  return 1 + Math.floor(rand() * (0xffef - 1));
}

const AGG_LEVELS = [1, 2, 4, 8];

// Modulation mix for the QAM corpus: (mcs, table) chosen to give QPSK/16/64/256-
// QAM, with rbSize sized so each stays a single BG2 code block.
const MOD_MIX = [
  { mcs: 4, table: "64QAM", rb: 24 }, // QPSK
  { mcs: 12, table: "64QAM", rb: 8 }, // 16QAM
  { mcs: 20, table: "64QAM", rb: 6 }, // 64QAM
  { mcs: 20, table: "256QAM", rb: 4 }, // 256QAM
];

function main(): void {
  const qamMix = process.argv.includes("--qam");
  const interleaved = process.argv.includes("--interleaved");
  const multicb = process.argv.includes("--multicb");
  const dci11 = process.argv.includes("--dci11");
  const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const defaultOut = qamMix
    ? "backend/tests/fixtures/blind-corpus-qam.json"
    : interleaved
      ? "backend/tests/fixtures/blind-corpus-interleaved.json"
      : multicb
        ? "backend/tests/fixtures/blind-corpus-multicb.json"
        : dci11
          ? "backend/tests/fixtures/blind-corpus-dci11.json"
          : "backend/tests/fixtures/blind-corpus.json";
  const outPath = resolve(process.cwd(), positional[0] ?? defaultOut);
  const nSlots = Number(positional[1] ?? 20);
  const seed = Number(positional[2] ?? 1);
  const rand = rng(seed);
  const uid = counterUid();

  // FR1 30 kHz / 100 MHz (273 RB) from the carrier of the whole-band 64QAM signal, but FDD
  // and all-DL so every slot is usable — the geometry the decoder must keep up with.
  // It comes with valid (disabled) SSB/SI/PRACH scaffolding.
  const base = codedWaveform("full-band-64qam", uid);
  const config: WaveformConfig = { ...base.config, duplexMode: "FDD", name: "blind-corpus" };

  const bwps = base.bwps;
  const dlBwp = bwps.find((b) => b.link === "DL");
  if (!dlBwp) throw new Error("no DL BWP");

  // Full-band CORESET. START_SYMBOL exercises a non-zero CORESET start (TS
  // 38.211 §7.3.2.2): a 1-symbol CORESET at that symbol, PDSCH still at symbol 2.
  const coresetStart = Number(process.env.START_SYMBOL ?? 0);
  const coresetDuration = coresetStart > 0 ? 1 : 2;
  // LAYERS drives multi-layer (MIMO) PDSCH; 1 = SISO.
  const layers = Number(process.env.LAYERS ?? 1);
  const searchSpaceId = 1;

  // FREQ_GROUPS="start:count" makes a partial-band CORESET: `count` active 6-RB
  // groups starting at group `start` (frequencyDomainResources bitmap), instead
  // of the full band. N_CCE shrinks with the active groups.
  const nGroupsTotal = Math.floor(config.nRB / 6);
  let activeGroups: number[] = Array.from({ length: nGroupsTotal }, (_, g) => g);
  if (process.env.FREQ_GROUPS) {
    const [gStart, gCount] = process.env.FREQ_GROUPS.split(":").map(Number);
    activeGroups = Array.from({ length: gCount }, (_, i) => gStart + i);
  }
  // TS 38.331 bitmap, MSB = group 0, packed into hex (width = 4·hexdigits). Always
  // spelled out: an empty one means "the rectangle drawn on the grid", and here
  // that is one candidate's resource blocks rather than the CORESET's.
  const width = Math.ceil(nGroupsTotal / 4) * 4;
  let value = 0n;
  for (const g of activeGroups) value |= 1n << BigInt(width - 1 - g);
  const freqDomainResources = value.toString(16).padStart(width / 4, "0");
  const nCce = activeGroups.length * coresetDuration;

  const slots: Slot[] = [];
  for (let i = 0; i < nSlots; i++) {
    const al = AGG_LEVELS[i % AGG_LEVELS.length];
    const rnti = randomCRnti(rand);
    const slot: Slot = { id: uid("slot"), index: i, direction: "D", allocations: [] };

    // PDSCH: type A, symbols 2..13, a small allocation (keeps LDPC encode fast),
    // addressed to the random C-RNTI.
    const mod = multicb
      ? { mcs: 4, table: "64QAM", rb: 120 } // large TBS → multiple code blocks
      : qamMix
        ? MOD_MIX[i % MOD_MIX.length]
        : { mcs: 4, table: "64QAM", rb: 24 };
    // Format 1_0 can say neither 256QAM (TS 38.214 §5.1.3.1) nor several layers.
    const dciFormat = dci11 || mod.table === "256QAM" || layers > 1 ? "1_1" : "1_0";

    // UE-specific search space: the candidate's first CCE is a function of the
    // RNTI (TS 38.213 §10.1). Placing the DCI where its own RNTI hashes is what
    // lets the blind decoder cross-check a recovered RNTI against its location.
    const cceStart = firstCandidateCce(rnti, i, nCce, al, 1, searchSpaceId, "ue-Specific", 0);
    // Non-interleaved, duration 2: first PRB = 3·cceStart, span = 3·AL. For the
    // interleaved mapping the candidate PRBs are scattered, so the rectangle is
    // cosmetic — ocudu computes the real PRBs from cceStart + the interleaver.
    const rbPerCce = (6 / coresetDuration);
    // Draw within the active band (partial CORESET starts at its first group).
    const bandStartRb = activeGroups[0] * 6;
    const pdcchStartRb = interleaved ? bandStartRb : bandStartRb + Math.round(cceStart * rbPerCce);
    const pdcchNumRb = al * rbPerCce;

    const pdcchRaw: ChannelAllocation = {
      id: uid("alloc"),
      type: "PDCCH",
      startSymbol: coresetStart,
      numSymbols: coresetDuration,
      startRb: pdcchStartRb,
      numRb: pdcchNumRb,
      bwpId: dlBwp.id,
      params: {
        ...defaultParams("PDCCH"),
        coresetDuration,
        cceRegMappingType: interleaved ? "interleaved" : "nonInterleaved",
        ...(interleaved ? { regBundleSize: 6, interleaverSize: 2, shiftIndex: config.pci } : {}),
        freqDomainResources,
        aggregationLevel: al,
        cceStart,
        dciFormat,
        searchSpaceType: "ue-Specific",
        searchSpaceId,
        // Unconfigured identities follow the PCI, which is all a passive sensor
        // knows. UE_SPECIFIC_SCRAMBLING configures pdcch-DMRS-ScramblingID, which
        // also brings the C-RNTI into the DCI scrambling (TS 38.211 §7.3.2.3).
        ...(process.env.UE_SPECIFIC_SCRAMBLING ? { pdcchDmrsScramblingId: Number(process.env.UE_SPECIFIC_SCRAMBLING) } : {}),
      },
    };
    const pdcch = resolveAllocation(config, slot, pdcchRaw, bwps);

    const pdschRaw: ChannelAllocation = {
      id: uid("alloc"),
      type: "PDSCH",
      startSymbol: 2,
      numSymbols: 12,
      startRb: 0,
      numRb: mod.rb,
      bwpId: dlBwp.id,
      scheduledBy: pdcch.id,
      params: {
        ...defaultParams("PDSCH"),
        rnti,
        mcs: mod.mcs,
        mcsTable: mod.table,
        // LAYERS spatial layers (identity-precoded onto that many antenna ports).
        // Two CDM groups without data and pos2 are what a UE assumes under DCI
        // format 1_0 (TS 38.214 §5.1.6.2); 1_1 can signal the same.
        numLayers: layers,
        dmrsCdmGroups: 2,
        dmrsAddPos: 2,
        nSCID: 0,
      },
    };
    const pdsch = resolveAllocation(config, { ...slot, allocations: [pdcch] }, pdschRaw, bwps);

    slot.allocations = [pdcch, pdsch];
    slots.push(slot);
  }

  // Keep base.ssb/si/prach (all disabled): the RU owns timing so no acquisition
  // is needed, and with the SSB off there is no PDSCH rate-matching constraint.
  const wf = withCoresets({ ...base, config, bwps, coresets: [], slots });

  writeFileSync(outPath, serializeWaveformJson(wf));
  console.log(`wrote ${nSlots} DL slots (AL rotating ${AGG_LEVELS.join("/")}, random C-RNTI) to ${outPath}`);
}

main();
