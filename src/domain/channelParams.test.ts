import { describe, expect, it } from "vitest";
import { CHANNEL_PARAMS, defaultParams, resolveSpec } from "./channelParams";
import { CHANNEL_CATALOG, type ChannelType } from "./types";

describe("channel parameter catalog", () => {
  it("covers every channel type in the catalog", () => {
    for (const def of CHANNEL_CATALOG) {
      expect(CHANNEL_PARAMS[def.type]).toBeDefined();
    }
  });

  it("has no duplicate keys within a channel", () => {
    for (const [type, specs] of Object.entries(CHANNEL_PARAMS)) {
      const keys = specs.map((s) => s.key);
      expect(new Set(keys).size, `${type} has duplicate param keys`).toBe(keys.length);
    }
  });

  it("gives every spec a default inside its own declared range", () => {
    for (const [type, specs] of Object.entries(CHANNEL_PARAMS)) {
      for (const spec of specs) {
        // Blank stands for something other than a number.
        if (spec.kind === "number" && !(spec.blank && spec.default === "")) {
          if (spec.min != null) expect(Number(spec.default), `${type}.${spec.key}`).toBeGreaterThanOrEqual(spec.min);
          if (spec.max != null) expect(Number(spec.default), `${type}.${spec.key}`).toBeLessThanOrEqual(spec.max);
        }
        if (spec.kind === "select" && spec.options) {
          expect(spec.options.map((o) => String(o.value)), `${type}.${spec.key}`).toContain(String(spec.default));
        }
      }
    }
  });

  it("does not expose SSB as a placeable channel — it is a waveform-level overlay", () => {
    expect(CHANNEL_PARAMS.SSB).toEqual([]);
  });

  it("keeps every default legal under its own dependent bounds", () => {
    // A default that falls outside its resolved option list would render as
    // "(invalid)" the moment a channel is placed.
    for (const type of Object.keys(CHANNEL_PARAMS) as ChannelType[]) {
      const params = defaultParams(type);
      for (const spec of CHANNEL_PARAMS[type]) {
        const { min, max, options, visible } = resolveSpec(spec, params);
        if (!visible) continue;
        const label = `${type}.${spec.key}`;
        if (options) {
          expect(options.map((o) => String(o.value)), label).toContain(String(spec.default));
        }
        if (spec.kind === "number") {
          if (min != null) expect(Number(spec.default), label).toBeGreaterThanOrEqual(min);
          if (max != null) expect(Number(spec.default), label).toBeLessThanOrEqual(max);
        }
      }
    }
  });

  it("assigns every parameter to a group once a channel has more than a handful", () => {
    for (const type of Object.keys(CHANNEL_PARAMS) as ChannelType[]) {
      const specs = CHANNEL_PARAMS[type];
      if (specs.length <= 5) continue;
      for (const spec of specs) {
        expect(spec.group, `${type}.${spec.key} has no group`).toBeDefined();
      }
    }
  });

  it("builds a default param map from the specs", () => {
    const p = defaultParams("PDSCH");
    expect(p.mcs).toBe(16);
    expect(p.mcsTable).toBe("64QAM");
  });
});

describe("dependent parameter bounds", () => {
  it("narrows the MCS range to the selected table", () => {
    const spec = CHANNEL_PARAMS.PDSCH.find((s) => s.key === "mcs")!;
    expect(resolveSpec(spec, { mcsTable: "64QAM" }).max).toBe(28);
    expect(resolveSpec(spec, { mcsTable: "low-SE" }).max).toBe(28);
    expect(resolveSpec(spec, { mcsTable: "256QAM" }).max).toBe(27);
  });

  it("offers a third DMRS CDM group only for DMRS type 2", () => {
    const spec = CHANNEL_PARAMS.PDSCH.find((s) => s.key === "dmrsCdmGroups")!;
    const t1 = resolveSpec(spec, { dmrsType: 1 }).options!.map((o) => o.value);
    const t2 = resolveSpec(spec, { dmrsType: 2 }).options!.map((o) => o.value);
    expect(t1).toEqual([1, 2]);
    expect(t2).toEqual([1, 2, 3]);
  });

  it.each(["PDSCH", "PUSCH"] as const)("requires %s CDM groups without data to cover every layer's DMRS port", (type) => {
    // TS 38.212 Tables 7.3.1.2.2-1..-4 (PDSCH) and 7.3.1.1.2-8..-23 (PUSCH).
    const spec = CHANNEL_PARAMS[type].find((s) => s.key === "dmrsCdmGroups")!;
    const allowed = (dmrsType: number, numLayers: number) =>
      resolveSpec(spec, { dmrsType, numLayers }).options!.map((o) => o.value);

    expect(allowed(1, 2)).toEqual([1, 2]); // ports 0-1: group 0 only
    expect(allowed(1, 3)).toEqual([2]); // port 2 is in group 1
    expect(allowed(1, 4)).toEqual([2]);
    expect(allowed(2, 2)).toEqual([1, 2, 3]);
    expect(allowed(2, 4)).toEqual([2, 3]);
  });

  it("takes the CDM groups for 5-8 layers from the two-codeword port tables", () => {
    const spec = CHANNEL_PARAMS.PDSCH.find((s) => s.key === "dmrsCdmGroups")!;
    const allowed = (dmrsType: number, dmrsMaxLength: number, numLayers: number, dmrsFrontLoad = 2) =>
      resolveSpec(spec, { dmrsType, dmrsMaxLength, numLayers, dmrsFrontLoad }).options!.map((o) => o.value);

    expect(allowed(1, 2, 8)).toEqual([2]); // Table 7.3.1.2.2-2
    expect(allowed(2, 1, 5)).toEqual([3]); // Table 7.3.1.2.2-3, ports 0-4
    // Table 7.3.1.2.2-4: ports 0-4 use three groups and one symbol, ports
    // 0-3,6 two groups and two symbols.
    expect(allowed(2, 2, 5, 1)).toEqual([3]);
    expect(allowed(2, 2, 5)).toEqual([2]);
    expect(allowed(2, 2, 6)).toEqual([2]);
    expect(allowed(2, 2, 8)).toEqual([2]); // ports 0-3,6-9; no three-group row
  });

  it("falls back to the static bounds when no dependent hook is declared", () => {
    const spec = CHANNEL_PARAMS.PDSCH.find((s) => s.key === "rnti")!;
    expect(resolveSpec(spec, {}).max).toBe(65535);
    expect(resolveSpec(spec, {}).visible).toBe(true);
  });
});
