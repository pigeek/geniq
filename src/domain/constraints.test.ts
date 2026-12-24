import { describe, expect, it } from "vitest";
import { makeAlloc, makeConfig, makeSlot } from "./fixtures";
import { clampAllocation, dragged, isAllowedInSlot, isFixedFootprint, ownWindow, resizable, resolveAllocation, symbolWindow } from "./constraints";
import type { Bwp } from "./carrier";
import { allocatedVrbs } from "./scheduling";
import type { Slot, WaveformConfig } from "./types";

describe("symbolWindow — where a channel may sit in a slot", () => {
  const config = makeConfig({ duplexMode: "TDD" });

  it("allows DL anywhere in a D slot and forbids UL", () => {
    const slot = makeSlot(0, "D");
    expect(symbolWindow(config, slot, "PDSCH")).toEqual([0, 14]);
    expect(symbolWindow(config, slot, "PUSCH")).toBeNull();
  });

  it("allows UL anywhere in a U slot and forbids DL", () => {
    const slot = makeSlot(0, "U");
    expect(symbolWindow(config, slot, "PUSCH")).toEqual([0, 14]);
    expect(symbolWindow(config, slot, "PDSCH")).toBeNull();
  });

  it("keeps each link out of the other's symbols of a special slot, and lets both have the flexible ones", () => {
    const slot = makeSlot(3, "S"); // default pattern: 10 DL symbols, 2 UL symbols
    expect(symbolWindow(config, slot, "PDSCH")).toEqual([0, 12]);
    expect(symbolWindow(config, slot, "PUSCH")).toEqual([10, 14]);
    // What a new channel fills until the user asks for more.
    expect(ownWindow(config, slot, "PDSCH")).toEqual([0, 10]);
    expect(ownWindow(config, slot, "PUSCH")).toEqual([12, 14]);
  });

  it("allows both directions in a flexible slot", () => {
    const slot = makeSlot(0, "F");
    expect(symbolWindow(config, slot, "PDSCH")).toEqual([0, 14]);
    expect(symbolWindow(config, slot, "PUSCH")).toEqual([0, 14]);
  });

  it("ignores slot direction entirely in FDD", () => {
    const fdd = makeConfig({ duplexMode: "FDD" });
    expect(symbolWindow(fdd, makeSlot(0, "D"), "PUSCH")).toEqual([0, 14]);
  });

  it("has no room for the uplink in a special slot without flexible or uplink symbols", () => {
    const pattern = { ...config.tddPattern, nrofDownlinkSymbols: 14, nrofUplinkSymbols: 0 };
    const noUl = makeConfig({ tddPattern: pattern });
    expect(symbolWindow(noUl, makeSlot(3, "S"), "PUSCH")).toBeNull();
    expect(isAllowedInSlot(noUl, makeSlot(3, "S"), "PUSCH")).toBe(false);
    const flexible = makeConfig({ tddPattern: { ...pattern, nrofDownlinkSymbols: 10 } });
    expect(symbolWindow(flexible, makeSlot(3, "S"), "PUSCH")).toEqual([10, 14]);
    expect(ownWindow(flexible, makeSlot(3, "S"), "PUSCH")).toEqual([10, 14]);
  });
});

describe("clampAllocation", () => {
  const config = makeConfig({ nRB: 51 });

  it("clamps an over-long allocation into the slot", () => {
    const a = clampAllocation(config, makeSlot(0, "D"), makeAlloc("PDSCH", { startSymbol: 10, numSymbols: 14 }));
    expect(a.startSymbol + a.numSymbols).toBeLessThanOrEqual(14);
  });

  it("snaps PDCCH RB start to the 6-RB granularity", () => {
    const a = clampAllocation(config, makeSlot(0, "D"), makeAlloc("PDCCH", { startRb: 7, numRb: 12, numSymbols: 2 }));
    expect(a.startRb % 6).toBe(0);
  });

  it("keeps the granularity after clamping to the upper bound", () => {
    // A 48-RB CORESET in a 51-RB carrier: the only legal 6-RB-aligned start is 0.
    // Snapping 3 -> 6 then clamping to the 51-48=3 upper bound would leave 3,
    // which violates the 6-RB granularity.
    const a = clampAllocation(
      config,
      makeSlot(0, "D"),
      makeAlloc("PDCCH", { startSymbol: 0, numSymbols: 2, startRb: 3, numRb: 48 }),
    );
    expect(a.startRb % 6).toBe(0);
    expect(a.startRb).toBe(0);
    expect(a.startRb + a.numRb).toBeLessThanOrEqual(51);
  });

  it("never produces an off-grid start for any requested position", () => {
    for (let want = 0; want < 51; want++) {
      for (const numRb of [6, 12, 24, 48]) {
        const a = clampAllocation(
          config,
          makeSlot(0, "D"),
          makeAlloc("PDCCH", { startSymbol: 0, numSymbols: 2, startRb: want, numRb }),
        );
        expect(a.startRb % 6, `start=${want} numRb=${numRb}`).toBe(0);
        expect(a.startRb + a.numRb, `start=${want} numRb=${numRb}`).toBeLessThanOrEqual(51);
      }
    }
  });

  it("keeps an allocation inside the carrier in frequency", () => {
    const a = clampAllocation(config, makeSlot(0, "D"), makeAlloc("PDSCH", { startRb: 48, numRb: 20 }));
    expect(a.startRb + a.numRb).toBeLessThanOrEqual(51);
  });

  it("ends a DL channel before the UL symbols of a special slot", () => {
    const a = clampAllocation(config, makeSlot(3, "S"), makeAlloc("PDSCH", { startSymbol: 0, numSymbols: 14 }));
    expect(a.startSymbol).toBe(0);
    expect(a.numSymbols).toBe(12);
  });

  it("starts a UL channel after the DL symbols of a special slot", () => {
    const a = clampAllocation(config, makeSlot(3, "S"), makeAlloc("PUSCH", { startSymbol: 0, numSymbols: 14 }));
    expect(a.startSymbol).toBe(10);
    expect(a.numSymbols).toBe(4);
  });
});

describe("clampAllocation with bandwidth parts", () => {
  const config = makeConfig({ nRB: 51 });
  const narrow: Bwp = {
    id: "bwp-dl", label: "DL BWP", link: "DL",
    startRb: 10, numRb: 20, mu: 1, cyclicPrefix: "normal", isInitial: false,
  };

  it("bounds frequency by the BWP, not the carrier", () => {
    // 24 RB does not fit in a 20-RB BWP even though the carrier has 51.
    const a = clampAllocation(config, makeSlot(0, "D"), makeAlloc("PDSCH", { startRb: 0, numRb: 24, bwpId: "bwp-dl" }), [narrow]);
    expect(a.numRb).toBe(20);
    expect(a.startRb).toBe(0); // BWP-relative, so 0 means carrier RB 10
  });

  it("clamps a start that overruns the BWP", () => {
    const a = clampAllocation(config, makeSlot(0, "D"), makeAlloc("PDSCH", { startRb: 18, numRb: 8, bwpId: "bwp-dl" }), [narrow]);
    expect(a.startRb + a.numRb).toBeLessThanOrEqual(20);
  });

  it("falls back to the first BWP of the channel's link when none is named", () => {
    const ul: Bwp = { ...narrow, id: "bwp-ul", link: "UL", numRb: 12 };
    const a = clampAllocation(config, makeSlot(0, "U"), makeAlloc("PUSCH", { numRb: 51 }), [narrow, ul]);
    expect(a.bwpId).toBe("bwp-ul");
    expect(a.numRb).toBe(12);
  });

  it("uses the carrier when no BWPs are supplied", () => {
    const a = clampAllocation(config, makeSlot(0, "D"), makeAlloc("PDSCH", { startRb: 0, numRb: 51 }));
    expect(a.numRb).toBe(51);
  });
});

describe("resolveAllocation — the shared commit/preview path", () => {
  const config = makeConfig({ nRB: 51 });

  it("derives PDCCH size from aggregation level and CORESET duration", () => {
    const a = resolveAllocation(
      config,
      makeSlot(0, "D"),
      makeAlloc("PDCCH", { startSymbol: 5, numSymbols: 1, numRb: 1, params: { aggregationLevel: 4, coresetDuration: 2 } }),
    );
    expect(a.startSymbol).toBe(5);
    expect(a.numSymbols).toBe(2);
    expect(a.numRb).toBe(12); // 4*6 REG / 2 symbols
  });

  it("lets a CORESET begin on any symbol from which it ends within the slot, or its downlink part (TS 38.213 §10.1)", () => {
    const start = (c: WaveformConfig, slot: Slot, startSymbol: number, coresetDuration: number) =>
      resolveAllocation(c, slot, makeAlloc("PDCCH", { startSymbol, params: { aggregationLevel: 4, coresetDuration } })).startSymbol;
    const fdd = { ...config, duplexMode: "FDD" as const };
    for (const duration of [1, 2, 3]) {
      for (let l = 0; l < 14; l++) expect(start(fdd, makeSlot(0, "D"), l, duration)).toBe(Math.min(l, 14 - duration));
      expect(start({ ...fdd, mu: 2, cyclicPrefix: "extended" }, makeSlot(0, "D"), 13, duration)).toBe(12 - duration);
    }
    const special = makeSlot(3, "S");
    const [first, end] = symbolWindow(config, special, "PDCCH")!;
    expect([first, start(config, special, 13, 2)]).toEqual([0, end - 2]);
  });

  it("keeps a legal non-zero CORESET start symbol (TS 38.211 §7.3.2.2)", () => {
    const a = resolveAllocation(
      config,
      makeSlot(0, "D"),
      makeAlloc("PDCCH", { startSymbol: 1, numSymbols: 1, numRb: 1, params: { aggregationLevel: 4, coresetDuration: 1 } }),
    );
    expect(a.startSymbol).toBe(1);
    expect(a.numSymbols).toBe(1);
  });

  it("is idempotent — resolving twice changes nothing", () => {
    const slot = makeSlot(0, "D");
    const once = resolveAllocation(config, slot, makeAlloc("PDSCH", { startSymbol: 3, numSymbols: 9, startRb: 5, numRb: 20 }));
    const twice = resolveAllocation(config, slot, once);
    expect(twice).toEqual(once);
  });

  it("flags which channels are placed by stamp rather than rubber-band", () => {
    expect(isFixedFootprint("PDCCH")).toBe(true);
    expect(isFixedFootprint("SSB")).toBe(true);
    expect(isFixedFootprint("PDSCH")).toBe(false);
  });
});

describe("resizable", () => {
  const of = (type: Parameters<typeof makeAlloc>[0], params = {}) => resizable(makeConfig({}), makeAlloc(type, { params }));

  it("says where a channel's settings decide its size", () => {
    expect(of("PDSCH")).toEqual({ symbols: true, blocks: true });
    expect(of("PUSCH")).toEqual({ symbols: true, blocks: true });
    expect(of("CSI-RS")).toEqual({ symbols: false, blocks: true }); // the row of Table 7.4.1.5.3-1
    expect(of("SRS")).toEqual({ symbols: false, blocks: false });
    // TS 38.211 §6.3.2: formats 2 and 3 alone can have several blocks in FR1.
    expect([0, 1, 2, 3, 4].map((format) => of("PUCCH", { format }))).toEqual([false, false, true, true, false].map((blocks) => ({ symbols: true, blocks })));
  });
});

describe("dragged — a channel whose blocks a bitmap says (resource allocation type 0)", () => {
  // 51 RBs that begin at CRB 6: groups of 4 on the common grid (TS 38.214 §5.1.2.2.1), so the first has 2 blocks and the last 1.
  const config = makeConfig({ nRB: 60, offsetToCarrier: 2, duplexMode: "FDD" });
  const bwps: Bwp[] = (["DL", "UL"] as const).map((link) => ({ id: link, label: link, link, startRb: 4, numRb: 51, mu: 1, cyclicPrefix: "normal", isInitial: true }));
  const GROUPS = [[0, 1], ...Array.from({ length: 12 }, (_, i) => [0, 1, 2, 3].map((k) => 2 + 4 * i + k)), [50]];
  const blocks = (groups: number[]) => groups.flatMap((g) => GROUPS[g]);

  for (const type of ["PDSCH", "PUSCH"] as const) {
    const link = type === "PDSCH" ? "DL" : "UL";
    const slot = makeSlot(0, "D");
    const place = (a: ReturnType<typeof makeAlloc>) => resolveAllocation(config, slot, a, bwps);
    const of = (groups: number[]) =>
      place(makeAlloc(type, {
        bwpId: link, startSymbol: 2, numSymbols: 12, startRb: 0, numRb: 51,
        params: { resourceAllocation: 0, rbgConfig: 1, rbgBitmap: parseInt(GROUPS.map((_, i) => Number(groups.includes(i))).join("") + "00", 2).toString(16).padStart(4, "0") },
      }));
    const after = (groups: number[], to: { startRb?: number; numRb?: number }) => {
      const a = of(groups);
      const { startSymbol, numSymbols, startRb, numRb } = a;
      const moved = place(dragged(config, a, { startSymbol, numSymbols, startRb, numRb, ...to }, bwps));
      const rbs = allocatedVrbs(moved, 6, 51);
      expect([moved.startRb, moved.numRb]).toEqual([rbs[0], rbs[rbs.length - 1] - rbs[0] + 1]);
      return rbs;
    };

    it(`${type}: a pulled edge drops the groups it passed, or adds those up to it, and gaps stay`, () => {
      const around = [0, 1, 2, 3, 9, 10, 11, 12, 13]; // as around an SSB
      expect([of(around).startRb, of(around).numRb]).toEqual([0, 51]);
      expect(after(around, { numRb: 41 })).toEqual(blocks([0, 1, 2, 3, 9, 10]));
      expect(after(around, { numRb: 30 })).toEqual(blocks([0, 1, 2, 3])); // into the gap
      expect(after(around, { startRb: 6, numRb: 45 })).toEqual(blocks([2, 3, 9, 10, 11, 12, 13]));
      expect(after([3, 5], { numRb: 50 - 10 })).toEqual(blocks([3, 5, 6, 7, 8, 9, 10, 11, 12]));
      expect(after([3, 5], { startRb: 1, numRb: 21 })).toEqual(blocks([0, 1, 2, 3, 5]));
      expect(after([3], { numRb: 1 })).toEqual(blocks([3])); // there is always one left
    });

    it(`${type}: a move takes all its groups along, as far as there is room`, () => {
      expect(after([3, 5], { startRb: 19 })).toEqual(blocks([5, 7]));
      expect(after([3, 5], { startRb: 11 })).toEqual(blocks([3, 5])); // nearer to where it is
      expect(after([3, 5], { startRb: 0 })).toEqual(blocks([0, 2]));
      expect(after([3, 5], { startRb: 45 })).toEqual(blocks([11, 13]));
    });
  }

  it("leaves other channels as they are placed", () => {
    const a = makeAlloc("PDSCH", { bwpId: "DL", startRb: 3, numRb: 9 });
    expect(dragged(config, a, { startSymbol: 4, numSymbols: 3, startRb: 7, numRb: 5 }, bwps)).toEqual({ ...a, startSymbol: 4, numSymbols: 3, startRb: 7, numRb: 5 });
  });
});
