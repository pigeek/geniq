import { describe, expect, it } from "vitest";
import { codedWaveform } from "./fixtures";
import { buildPreset, PRESETS } from "./presets";
import { fapiProjection } from "./fapi";
import {
  authoredDocument,
  deserializeWaveform,
  parseWaveformDocument,
  SCHEMA_ID,
  SCHEMA_VERSION,
  serializeWaveform,
  serializeWaveformJson,
} from "./serialize";
import type { Waveform } from "./types";

function counterUid() {
  let n = 0;
  return (prefix: string) => `${prefix}-${n++}`;
}

/** A representative waveform with SSB, SI and PRACH all switched on. */
function richWaveform(): Waveform {
  const wf = codedWaveform("boosted-prb");
  wf.si.sib1.enabled = true;
  wf.prach = { ...wf.prach, enabled: true, configurationIndex: 225 };
  return wf;
}

describe("document envelope", () => {
  it("stamps the schema id and version", () => {
    const doc = serializeWaveform(richWaveform());
    expect(doc.$schema).toBe(SCHEMA_ID);
    expect(doc.schemaVersion).toBe(SCHEMA_VERSION);
    expect(doc.generator.name).toBe("geniq");
  });

  it("omits the timestamp unless one is supplied", () => {
    expect(serializeWaveform(richWaveform()).generator.exportedAt).toBeUndefined();
    const stamped = serializeWaveform(richWaveform(), { exportedAt: "2026-01-01T00:00:00Z" });
    expect(stamped.generator.exportedAt).toBe("2026-01-01T00:00:00Z");
  });

  it("emits valid, stable, pretty-printed JSON", () => {
    const wf = richWaveform();
    const a = serializeWaveformJson(wf);
    const b = serializeWaveformJson(wf);
    expect(a).toBe(b); // deterministic — no clocks or randomness
    expect(a.endsWith("\n")).toBe(true);
    expect(() => JSON.parse(a)).not.toThrow();
  });
});

describe("round trip", () => {
  it("finds the index of a PRACH whose table columns were typed in", () => {
    const typed = {
      enabled: true, configurationIndex: 158, format: "B4", scsKhz: 30, x: 1, y: 0, subframeNumbers: [9], startingSymbol: 0,
      numPrachSlotsWithinSubframe: 1, numOccasionsPerSlot: 1, msg1FrequencyStart: 3, msg1Fdm: 2, rootSequenceIndex: 7,
      zeroCorrelationZoneConfig: 1, restrictedSetConfig: "unrestricted", preambleIndex: 5,
    };
    const open = (prach: object) => {
      const doc = JSON.parse(serializeWaveformJson(richWaveform()));
      return parseWaveformDocument(JSON.stringify({ ...doc, waveform: { ...doc.waveform, prach } }));
    };
    const { waveform, warnings } = open(typed);
    expect(warnings).toEqual([]);
    expect(waveform!.prach).toEqual({
      enabled: true, configurationIndex: 159, scsKhz: 30, sequenceLength: 139, msg1FrequencyStart: 3, msg1Fdm: 2,
      rootSequenceIndex: 7, zeroCorrelationZoneConfig: 1, restrictedSetConfig: "unrestricted", preambleIndex: 5,
      powerControlOffsetSsDb: 0,
    });
    const odd = open({ ...typed, startingSymbol: 5 });
    expect(odd.waveform!.prach.configurationIndex).toBe(158);
    expect(odd.warnings).toEqual([expect.stringContaining("match no prach-ConfigurationIndex")]);
  });

  it("restores every preset losslessly", () => {
    for (const p of PRESETS) {
      const original = buildPreset(p, { duplexMode: "TDD", mu: 1, bandwidthMHz: 20 }, counterUid());
      const { waveform, errors } = parseWaveformDocument(serializeWaveformJson(original));
      expect(errors, p.name).toEqual([]);
      expect(waveform, p.name).toEqual(original);
    }
  });

  it("restores a waveform with all derived overlays enabled", () => {
    const original = richWaveform();
    const { waveform, errors, warnings } = parseWaveformDocument(serializeWaveformJson(original));
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(waveform).toEqual(original);
  });

  it("needs nothing that is derived: a saved waveform goes without", () => {
    const saved = structuredClone(authoredDocument(richWaveform()));
    expect(saved).not.toHaveProperty("fapi");
    expect(deserializeWaveform(saved)).toEqual(deserializeWaveform(serializeWaveform(richWaveform())));
  });

  it("survives a second round trip unchanged", () => {
    const original = richWaveform();
    const once = parseWaveformDocument(serializeWaveformJson(original)).waveform!;
    const twice = parseWaveformDocument(serializeWaveformJson(once)).waveform!;
    expect(twice).toEqual(once);
    expect(serializeWaveformJson(twice)).toBe(serializeWaveformJson(once));
  });

  it("preserves allocation parameters exactly, including zero and false", () => {
    const original = richWaveform();
    const alloc = original.slots.flatMap((s) => s.allocations).find((a) => a.type === "PDSCH")!;
    alloc.params = { ...alloc.params, ndi: false, rv: 0, mcs: 0, data: "" };
    const restored = parseWaveformDocument(serializeWaveformJson(original)).waveform!;
    const back = restored.slots.flatMap((s) => s.allocations).find((a) => a.id === alloc.id)!;
    expect(back.params.ndi).toBe(false);
    expect(back.params.rv).toBe(0);
    expect(back.params.mcs).toBe(0);
    expect(back.params.data).toBe("");
  });
});

describe("the fapi section is strictly derived", () => {
  it("matches a fresh projection of the waveform", () => {
    for (const p of PRESETS) {
      const wf = buildPreset(p, { duplexMode: "TDD", mu: 1, bandwidthMHz: 20 }, counterUid());
      const doc = serializeWaveform(wf);
      // Round-tripped through JSON so undefined-vs-absent differences show up.
      expect(doc.fapi, p.name).toEqual(JSON.parse(JSON.stringify(fapiProjection(wf))));
    }
  });

  it("is regenerated on import rather than trusted", () => {
    const doc = serializeWaveform(richWaveform());
    // Corrupt the derived section; import must not care.
    const tampered = JSON.parse(JSON.stringify(doc));
    tampered.fapi.slots = [];
    tampered.fapi.cellConfig.physCellId = 999;

    const { waveform, errors } = deserializeWaveform(tampered);
    expect(errors).toEqual([]);
    expect(waveform!.config.pci).not.toBe(999);
    // Re-deriving from the restored waveform gives the original projection back.
    expect(fapiProjection(waveform!).slots.length).toBe(doc.fapi.slots.length);
  });
});

describe("import validation", () => {
  const good = () => JSON.parse(serializeWaveformJson(richWaveform()));

  it("rejects a non-object", () => {
    expect(deserializeWaveform(42).errors[0]).toMatch(/not a JSON object/i);
    expect(deserializeWaveform(null).errors[0]).toMatch(/not a JSON object/i);
  });

  it("reads what was exported while the app was called siggen", () => {
    const former = deserializeWaveform({ ...good(), $schema: "siggen.waveform" });
    expect(former).toEqual(deserializeWaveform(good()));
    expect(former.errors).toEqual([]);
  });

  it("rejects a foreign document", () => {
    expect(deserializeWaveform({ hello: "world" }).errors[0]).toMatch(/Not a geniq waveform document/);
  });

  it("rejects a schema major newer than this build", () => {
    const doc = good();
    doc.schemaVersion = "99.0.0";
    const res = deserializeWaveform(doc);
    expect(res.waveform).toBeNull();
    expect(res.errors[0]).toMatch(/newer than this build/);
  });

  it("reads its own version without comment", () => {
    const res = deserializeWaveform(good());
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  describe("a version 1 document", () => {
    const v1 = (edit: (channels: { type: string; params: Record<string, unknown> }[]) => void) => {
      const doc = structuredClone(good()) as unknown as {
        schemaVersion: string;
        waveform: { slots: { allocations: { type: string; params: Record<string, unknown> }[] }[] };
      };
      doc.schemaVersion = "1.0.0";
      edit(doc.waveform.slots.flatMap((s) => s.allocations));
      return deserializeWaveform(doc);
    };
    const allocations = (res: ReturnType<typeof v1>) => res.waveform!.slots.flatMap((s) => s.allocations);

    it("opens, and says what will look different", () => {
      const res = v1(() => {});
      expect(res.errors).toEqual([]);
      expect(res.warnings.join(" ")).toMatch(/1\.0\.0/);
      expect(res.warnings.join(" ")).toMatch(/PDCCH/);
    });

    it("drops parameters that no longer exist", () => {
      const res = v1((all) => {
        for (const a of all) if (a.type === "PDSCH") Object.assign(a.params, { numCodewords: 1, ptrsPortIndex: 1 });
      });
      const pdsch = allocations(res).filter((a) => a.type === "PDSCH");
      expect(pdsch.length).toBeGreaterThan(0);
      for (const a of pdsch) {
        expect(a.params).not.toHaveProperty("numCodewords");
        expect(a.params).not.toHaveProperty("ptrsPortIndex");
      }
    });

    it("moves identities nobody set from 0 to the cell ID, and says so", () => {
      const res = v1((all) => {
        for (const a of all) if (a.type === "PDSCH") Object.assign(a.params, { nIdPdsch: 0, dmrsScramblingId0: 7 });
      });
      for (const a of allocations(res).filter((x) => x.type === "PDSCH")) {
        expect(a.params).not.toHaveProperty("nIdPdsch");
        expect(a.params.dmrsScramblingId0).toBe(7);
      }
      const { pci } = res.waveform!.config;
      expect(pci).toBeGreaterThan(0);
      expect(res.warnings.join(" ")).toMatch(new RegExp(`cell ID, ${pci}`));
    });

    it("lets several layers fall back to a legal port set instead of the old lone port", () => {
      const res = v1((all) => {
        for (const a of all) if (a.type === "PDSCH") Object.assign(a.params, { dmrsPorts: "1", numLayers: 2 });
      });
      for (const a of allocations(res).filter((x) => x.type === "PDSCH")) expect(a.params.dmrsPorts ?? "").toBe("");
    });
  });

  it("reports a missing waveform section", () => {
    const doc = good();
    delete doc.waveform;
    expect(deserializeWaveform(doc).errors[0]).toMatch(/no `waveform` section/);
  });

  it("names the missing sub-section", () => {
    for (const key of ["config", "bwps", "slots", "ssb", "si", "prach"]) {
      const doc = good();
      delete doc.waveform[key];
      expect(deserializeWaveform(doc).errors[0], key).toContain(key);
    }
  });

  it("names a missing required config field", () => {
    const doc = good();
    delete doc.waveform.config.ssbPowerDbm;
    expect(deserializeWaveform(doc).errors[0]).toMatch(/ssbPowerDbm/);
  });

  it("reports invalid JSON with the parser's message", () => {
    const res = parseWaveformDocument("{ not json");
    expect(res.waveform).toBeNull();
    expect(res.errors[0]).toMatch(/Invalid JSON/);
  });

  it("warns about a dangling bandwidth part reference without failing", () => {
    const doc = good();
    const slot = doc.waveform.slots.find((s: { allocations: unknown[] }) => s.allocations.length > 0);
    slot.allocations[0].bwpId = "does-not-exist";
    const res = deserializeWaveform(doc);
    expect(res.errors).toEqual([]);
    expect(res.waveform).not.toBeNull();
    expect(res.warnings.some((w) => w.includes("unknown bandwidth part"))).toBe(true);
  });

  it("warns about a dangling scheduledBy reference without failing", () => {
    const doc = good();
    const slot = doc.waveform.slots.find((s: { allocations: { type: string }[] }) =>
      s.allocations.some((a) => a.type === "PDSCH"),
    );
    const pdsch = slot.allocations.find((a: { type: string }) => a.type === "PDSCH");
    pdsch.scheduledBy = "ghost";
    const res = deserializeWaveform(doc);
    expect(res.errors).toEqual([]);
    expect(res.warnings.some((w) => w.includes("scheduled by"))).toBe(true);
  });
});
