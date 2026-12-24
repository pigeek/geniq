import { describe, expect, it } from "vitest";
import { makeConfig } from "./fixtures";
import {
  activeSsbIndices,
  defaultSiConfig,
  defaultSiMessage,
  hasSiInSlot,
  SI_CORESET0_BWP_ID,
  SI_RNTI,
  searchSpaceZeroIndex,
  searchSpaceZeroRows,
  sib1BeamsAtSlot,
  sib1SlotInPeriod,
  siInstancesForSlot,
  siMessageOccurrenceAtSlot,
  siMessageWindowCoversSlot,
  withSiTemplate,
  withSiTime,
  type SearchSpace0,
  type SiMessage,
} from "./si";
import type { Mu } from "./nr";
import type { SsbConfig } from "./ssb";

const config = makeConfig({ mu: 1, carrierFreqMHz: 3500 }); // 20 slots/frame, L_max=8
const ssb: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 0, betaPssDb: 0, kSsb: 0 };

describe("Type0-PDCCH monitoring slot (TS 38.213 §13)", () => {
  it("n0 = O*2^mu + floor(i*M)", () => {
    const ss0: SearchSpace0 = { O: 0, M: 1, firstSymbol: 0, nSlots: 1 };
    expect([0, 1, 2, 3].map((i) => sib1SlotInPeriod(config, ss0, i))).toEqual([0, 1, 2, 3]);
  });

  it("applies the O offset scaled by the numerology", () => {
    const ss0: SearchSpace0 = { O: 2, M: 1, firstSymbol: 0, nSlots: 1 };
    // O=2, mu=1 -> 2*2 = 4 slot offset
    expect(sib1SlotInPeriod(config, ss0, 0)).toBe(4);
  });

  it("packs two beams per slot when M = 0.5", () => {
    const ss0: SearchSpace0 = { O: 0, M: 0.5, firstSymbol: 2, nSlots: 2 };
    expect([0, 1, 2, 3].map((i) => sib1SlotInPeriod(config, ss0, i))).toEqual([0, 0, 1, 1]);
  });

  it("spills into the odd frame rather than wrapping within one", () => {
    // 24 slots at 20 per frame is slot 4 of the odd frame: floor(24/20) mod 2 = 1.
    const ss0: SearchSpace0 = { O: 0, M: 2, firstSymbol: 0, nSlots: 1 };
    expect(sib1SlotInPeriod(config, ss0, 12)).toBe(24);
    expect(sib1SlotInPeriod(config, ss0, 20)).toBe(0); // 40 slots is the next even frame
  });
});

/** The default with searchSpaceZero moved to O = 0, where n0(i) = i. */
function siFromSlot0() {
  const si = defaultSiConfig(config);
  si.sib1.enabled = true;
  si.sib1.searchSpace0 = { O: 0, M: 1, firstSymbol: 0, nSlots: 1 };
  return si;
}

describe("searchSpaceZero (TS 38.213 Tables 13-11, 13-12 and 13-12A)", () => {
  const at = (carrierFreqMHz: number, mu: Mu, nSymb = 2) => searchSpaceZeroRows({ carrierFreqMHz, mu }, nSymb);

  it("has the rows of each table in order", () => {
    const [fr1, fr2, khz480, khz960] = [at(3500, 1), at(28_000, 3), at(60_000, 5), at(60_000, 6)];
    expect([fr1, fr2, khz480, khz960].map((rows) => rows.length)).toEqual([16, 14, 14, 14]);
    expect(fr1[7]).toEqual({ O: 7, M: 0.5, firstSymbol: 2, nSlots: 2 });
    expect(fr1[9]).toEqual({ O: 5, M: 2, firstSymbol: 0, nSlots: 1 });
    expect(fr1[13]).toEqual({ O: 2, M: 1, firstSymbol: 2, nSlots: 1 });
    expect(fr2[3]).toEqual({ O: 2.5, M: 0.5, firstSymbol: 7, nSlots: 2 });
    expect(fr2[8]).toEqual({ O: 5, M: 0.5, firstSymbol: 2, nSlots: 2 });
    expect(fr2[9]).toEqual({ O: 7.5, M: 1, firstSymbol: 0, nSlots: 1 });
    expect([khz480[2].O, khz480[9].O, khz960[2].O, khz960[11].O]).toEqual([1.25, 6.25, 0.625, 5.625]);
    expect(at(60_000, 3)).toEqual(fr2);
    expect(at(3500, 1, 1)[1].firstSymbol).toBe(1);
  });

  it("finds each row again", () => {
    for (const [carrierFreqMHz, mu] of [[3500, 1], [28_000, 3], [60_000, 5], [60_000, 6]] as const) {
      const { sib1 } = defaultSiConfig(makeConfig({ carrierFreqMHz, mu }));
      const found = at(carrierFreqMHz, mu).map((searchSpace0) => searchSpaceZeroIndex({ carrierFreqMHz, mu }, { ...sib1, searchSpace0 }));
      expect(found).toEqual(found.map((_, i) => i));
      expect(searchSpaceZeroIndex({ carrierFreqMHz, mu }, sib1)).toBe(2);
    }
  });
});

describe("SIB1 occasions", () => {
  it("starts clear of an eight-beam SSB burst by default", () => {
    const si = defaultSiConfig(config);
    si.sib1.enabled = true;
    // The burst takes slots 0-3 at 30 kHz; O = 2 is slot 4, and SIB1 goes one later.
    for (const slot of [0, 1, 2, 3, 4]) expect(sib1BeamsAtSlot(config, si.sib1, ssb, slot)).toEqual([]);
    expect(sib1BeamsAtSlot(config, si.sib1, ssb, 5)).toEqual([0]);
  });

  it("is empty when SIB1 is disabled", () => {
    const si = defaultSiConfig(config);
    expect(sib1BeamsAtSlot(config, si.sib1, ssb, 0)).toEqual([]);
  });

  it("places beam i on slot n0+1 within the 20 ms period (ocudu SSB avoidance)", () => {
    const si = siFromSlot0();
    // n0(i) = i here; SIB1 is transmitted one slot later to clear the SSB.
    expect(sib1BeamsAtSlot(config, si.sib1, ssb, 1)).toEqual([0]);
    expect(sib1BeamsAtSlot(config, si.sib1, ssb, 4)).toEqual([3]);
    // 20 ms period = 40 slots at mu=1; slot 41 repeats slot 1.
    expect(sib1BeamsAtSlot(config, si.sib1, ssb, 41)).toEqual([0]);
    expect(sib1BeamsAtSlot(config, si.sib1, ssb, 0)).toEqual([]);
  });

  it("is four or eight slots after n0 at 480 and 960 kHz", () => {
    for (const [mu, ssbCase, gap] of [[5, "F", 4], [6, "G", 8]] as const) {
      const high = makeConfig({ mu, carrierFreqMHz: 60000 });
      const beams = { ...ssb, ssbCase };
      const si = defaultSiConfig(high);
      si.sib1.enabled = true;
      // Table 13-12A: O = 1.25 ms at 480 kHz and 0.625 ms at 960 kHz, both 40 slots.
      expect(si.sib1.searchSpace0.O * 2 ** mu).toBe(40);
      expect(sib1BeamsAtSlot(high, si.sib1, beams, 40 + gap)).toEqual([0]);
      expect(sib1BeamsAtSlot(high, si.sib1, beams, 40 + gap + 63)).toEqual([63]);
      expect(sib1BeamsAtSlot(high, si.sib1, beams, 40 + gap - 1)).toEqual([]);
    }
  });

  it("only schedules beams that are actually transmitted", () => {
    const si = siFromSlot0();
    const sparse: SsbConfig = { ...ssb, positionsInBurst: [true, false, true, false, true, false, true, false] };
    expect(activeSsbIndices(config, sparse)).toEqual([0, 2, 4, 6]);
    // Beam i at slot i+1: beam 0 → slot 1, beam 2 → slot 3; slot 2 (beam 1) is idle.
    expect(sib1BeamsAtSlot(config, si.sib1, sparse, 1)).toEqual([0]);
    expect(sib1BeamsAtSlot(config, si.sib1, sparse, 2)).toEqual([]);
    expect(sib1BeamsAtSlot(config, si.sib1, sparse, 3)).toEqual([2]);
  });

  it("builds a readonly SIB1 pair inside CORESET#0 (24 RB, interleaved, n_shift=PCI)", () => {
    const si = siFromSlot0();
    const [inst] = siInstancesForSlot(config, si, ssb, 1); // beam 0 → slot n0+1 = 1
    expect(inst.kind).toBe("sib1");
    expect(inst.pdcch.readonly).toBe(true);
    expect(inst.pdsch.readonly).toBe(true);
    expect(inst.pdsch.params.rnti).toBe(SI_RNTI);
    expect(inst.pdsch.scheduledBy).toBe(inst.pdcch.id);
    // Both live in the synthetic CORESET#0 initial DL BWP.
    expect(inst.pdcch.bwpId).toBe(SI_CORESET0_BWP_ID);
    expect(inst.pdsch.bwpId).toBe(SI_CORESET0_BWP_ID);
    expect(inst.pdcch.numRb).toBe(si.sib1.coreset0.nRb);
    // CORESET#0 uses the interleaved CCE-REG mapping, n_shift = PCI.
    expect(inst.pdcch.params.cceRegMappingType).toBe("interleaved");
    expect(inst.pdcch.params.shiftIndex).toBe(config.pci);
    // PDSCH starts immediately after the CORESET (post-SSB symbols).
    expect(inst.pdsch.startSymbol).toBe(inst.pdcch.numSymbols);
  });
});

describe("SI message windows (TS 38.331 §5.2.2.3.2)", () => {
  const messages: SiMessage[] = [
    { ...defaultSiMessage(config, "m1"), siPeriodicityFrames: 32, siWindowLengthSlots: 20 },
    { ...defaultSiMessage(config, "m2"), siPeriodicityFrames: 32, siWindowLengthSlots: 20 },
  ];

  it("places the n-th message at (n-1)*w + offset within the period", () => {
    expect(siMessageOccurrenceAtSlot(config, messages, 0, 0)).toBe(0);
    expect(siMessageOccurrenceAtSlot(config, messages, 1, 20)).toBe(0);
    expect(siMessageOccurrenceAtSlot(config, messages, 0, 20)).toBeNull();
  });

  it("repeats every T*N slots", () => {
    const period = 32 * 20; // T frames * slots per frame
    expect(siMessageOccurrenceAtSlot(config, messages, 0, period)).toBe(1);
    expect(siMessageOccurrenceAtSlot(config, messages, 0, 2 * period)).toBe(2);
  });

  it("honours the slot offset within the window", () => {
    const offset = [{ ...messages[0], template: { ...messages[0].template, slotOffsetInWindow: 5 } }];
    expect(siMessageOccurrenceAtSlot(config, offset, 0, 5)).toBe(0);
    expect(siMessageOccurrenceAtSlot(config, offset, 0, 0)).toBeNull();
  });

  it("reports the window span for timeline highlighting", () => {
    expect(siMessageWindowCoversSlot(config, messages, 0, 0)).toBe(true);
    expect(siMessageWindowCoversSlot(config, messages, 0, 19)).toBe(true);
    expect(siMessageWindowCoversSlot(config, messages, 0, 20)).toBe(false);
    expect(siMessageWindowCoversSlot(config, messages, 1, 20)).toBe(true);
  });

  it("rejects a window that does not fit inside the SI period", () => {
    const tooBig: SiMessage[] = [
      { ...defaultSiMessage(config, "m1"), siPeriodicityFrames: 8, siWindowLengthSlots: 640 },
      { ...defaultSiMessage(config, "m2"), siPeriodicityFrames: 8, siWindowLengthSlots: 640 },
    ];
    // Message 2 starts at slot 640 but the period is only 8*20 = 160 slots.
    expect(siMessageOccurrenceAtSlot(config, tooBig, 1, 640)).toBeNull();
  });
});

describe("hasSiInSlot", () => {
  it("is a cheap equivalent of siInstancesForSlot being non-empty", () => {
    const si = siFromSlot0();
    si.messages = [defaultSiMessage(config, "m1")];
    for (const slot of [0, 1, 5, 20, 40, 137]) {
      expect(hasSiInSlot(config, si, ssb, slot)).toBe(siInstancesForSlot(config, si, ssb, slot).length > 0);
    }
  });
});

describe("symbols of a PDSCH with system information (TS 38.214 §5.1.2.1)", () => {
  const cell = (searchSpace0: Partial<SearchSpace0> = {}, symbols?: Record<number, [number, number]>) => {
    const config = makeConfig({ mu: 1, nRB: 51, bandwidthMHz: 20, duplexMode: "FDD" });
    const ssb: SsbConfig = { enabled: true, periodicityMs: 20, ssbCase: "C", startRb: 16, betaPssDb: 0, kSsb: 0 };
    const { sib1, messages } = defaultSiConfig(config);
    const template = { ...sib1.template, pdsch: { ...sib1.template.pdsch, symbols } };
    const si = { messages, sib1: { ...sib1, enabled: true, template, coreset0: { muxPattern: 1 as const, nRb: 24 as const, nSymb: 2 as const, rbOffset: 0 }, searchSpace0: { O: 0, M: 1, firstSymbol: 0, nSlots: 1 as const, ...searchSpace0 } } };
    return { si, all: Array.from({ length: 40 }, (_, slot) => siInstancesForSlot(config, si, ssb, slot)).flat() };
  };
  const place = (a: { startSymbol: number; numSymbols: number }) => `${a.startSymbol}+${a.numSymbols}`;
  const TWO_IN_A_SLOT = { M: 0.5, firstSymbol: 2, nSlots: 2 as const };

  it("are any row of Table 5.1.2.1.1-2 after a PDCCH at the start of the slot", () => {
    // dmrs-TypeA-Position is pos2 with a CORESET of two symbols.
    expect(cell().all[0].times.map(place)).toEqual(["1+6", "1+13", "2+4", "2+5", "2+7", "2+9", "2+10", "2+12", "4+4", "4+7", "5+2", "5+7", "8+4", "9+2", "9+4", "12+2"]);
  });

  it("are only those of mapping type B once the PDCCH is not in the first three symbols", () => {
    const odd = cell(TWO_IN_A_SLOT).all.find((inst) => inst.pdcch.startSymbol === 2)!;
    expect(new Set(odd.times.map((t) => t.mappingType))).toEqual(new Set(["B"]));
    expect(odd.times.every((t) => t.startSymbol >= 2)).toBe(true);
  });

  it("are the author's where a grant can say them, each for the PDCCH on its symbol", () => {
    const { all } = cell(TWO_IN_A_SLOT, { 0: [5, 2], 2: [7, 3] });
    const [even, odd] = [0, 2].map((symbol) => all.find((inst) => inst.pdcch.startSymbol === symbol)!);
    expect([place(even.pdsch), even.pdsch.params.mappingType]).toEqual(["5+2", "B"]);
    // No row has 7+3.
    expect(place(odd.pdsch)).toBe(place(odd.ownTime));
  });

  it("go into the settings, and out again when they are what it has by itself", () => {
    const { si, all: [inst] } = cell();
    const { template } = si.sib1;
    const chosen = withSiTime(template, inst, inst.times[0]);
    expect(chosen.pdsch.symbols).toEqual({ 0: [1, 6] });
    expect(withSiTime(chosen, inst, inst.ownTime).pdsch).not.toHaveProperty("symbols");
    expect(withSiTemplate(si, inst, chosen).sib1.template).toBe(chosen);
    // A transmission with settings of its own keeps the others as they are.
    const detached = { ...si, sib1: { ...si.sib1, overrides: { [inst.occurrenceIndex]: template } } };
    const changed = withSiTemplate(detached, inst, chosen).sib1;
    expect([changed.template, changed.overrides[inst.occurrenceIndex]]).toEqual([template, chosen]);
  });
});
