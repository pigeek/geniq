// The waveform document — one JSON file that is both the shareable/loadable
// project and the generator's input.
//
// Two sections, with a strict relationship between them:
//
//   waveform  The authored configuration, verbatim and lossless. This is what
//             the editor reads back on import. It is the single source of truth.
//   fapi      The FAPI-shaped per-slot projection, *derived* from `waveform`.
//             This is what a backend consumes to produce C-plane and U-plane.
//
// `fapi` is a cache, never an input. Import ignores it entirely and re-derives,
// so the two can never drift apart in a way that changes behaviour — and a test
// asserts that re-deriving reproduces it exactly.

import { fapiProjection, type FapiProjection } from "./fapi";
import type { Bwp } from "./carrier";
import { allCoresets, resolveCoresets, withCoresets, withOwnNumbers } from "./coresets";
import { slotDirection } from "./nr";
import { defaultPrachConfig, prachTable, type PrachConfig } from "./prach";
import type { SiConfig } from "./si";
import type { SsbConfig } from "./ssb";
import type { Coreset, Slot, Waveform, WaveformConfig } from "./types";

/**
 * Document schema version.
 *
 * Bump the major when a change makes older documents unreadable, the minor when
 * fields are added that older readers can ignore. `deserializeWaveform` refuses
 * a major it does not know.
 *
 * 2.1 added `waveform.coresets`. Every PDCCH also has the values of its CORESET
 * itself, as before, so older readers can go without the list.
 *
 * 2.2 added `preambles` to the random access settings. Older readers send the
 * same preamble on every occasion.
 */
export const SCHEMA_VERSION = "2.2.0";
export const SCHEMA_ID = "geniq.waveform";
/** What documents said while the app was called siggen. They are the same otherwise. */
const FORMER_SCHEMA_ID = "siggen.waveform";

export interface WaveformDocument {
  $schema: string;
  schemaVersion: string;
  generator: {
    name: string;
    /** Set by the caller; the domain layer has no clock. */
    exportedAt?: string;
  };
  /** Authored configuration — lossless, and what import reads. */
  waveform: {
    config: WaveformConfig;
    bwps: Bwp[];
    /** Since 2.1. */
    coresets: Coreset[];
    slots: Slot[];
    ssb: SsbConfig;
    si: SiConfig;
    prach: PrachConfig;
  };
  /** Derived FAPI projection — what the generator consumes. Ignored on import. */
  fapi: FapiProjection;
}

/** Structural clone that drops undefined and any non-JSON values. */
function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface SerializeOptions {
  /** ISO timestamp to stamp into the document. Omitted when not supplied. */
  exportedAt?: string;
}

/** The document without what is derived: all that `deserializeWaveform` reads. */
export function authoredDocument(wf: Waveform, options: SerializeOptions = {}): Omit<WaveformDocument, "fapi"> {
  return {
    $schema: SCHEMA_ID,
    schemaVersion: SCHEMA_VERSION,
    generator: {
      name: "geniq",
      ...(options.exportedAt ? { exportedAt: options.exportedAt } : {}),
    },
    waveform: jsonClone({
      config: wf.config,
      bwps: wf.bwps,
      coresets: wf.coresets,
      slots: wf.slots,
      ssb: wf.ssb,
      si: wf.si,
      prach: wf.prach,
    }),
  };
}

export function serializeWaveform(wf: Waveform, options: SerializeOptions = {}): WaveformDocument {
  return { ...authoredDocument(wf, options), fapi: jsonClone(fapiProjection(wf)) };
}

/** The waveform's name as the start of a file name. */
export function fileSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "waveform";
}

/** What the generator reads of the document, and no more: every worker holds a copy of it. */
export function generatorInput(wf: Waveform): string {
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, waveform: { si: wf.si }, fapi: fapiProjection(wf) });
}

/** Pretty-printed document, ready to write to a file. */
export function serializeWaveformJson(wf: Waveform, options: SerializeOptions = {}): string {
  return JSON.stringify(serializeWaveform(wf, options), null, 2) + "\n";
}

// ---- Import ----

export interface DeserializeResult {
  waveform: Waveform | null;
  errors: string[];
  warnings: string[];
}

function majorOf(version: string): number {
  return Number(version.split(".")[0]);
}

/** Whether a document can have something this build does not know, or needs its channels brought up to date. */
function isAnotherSchema(version: string): boolean {
  const minor = (v: string) => Number(v.split(".")[1] ?? 0);
  return majorOf(version) !== majorOf(SCHEMA_VERSION) || minor(version) > minor(SCHEMA_VERSION);
}

function isCoreset(v: unknown): v is Coreset {
  return isObject(v) && typeof v.id === "string" && typeof v.bwpId === "string" && Number.isFinite(v.startRb) && Number.isFinite(v.numRb) && isObject(v.params);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Identities version 1 stored as 0 when nobody had set them. */
const V1_IDENTITIES = [
  "pdcchDmrsScramblingId", "nIdPdsch", "nIdPusch", "dmrsScramblingId0", "dmrsScramblingId1", "hoppingId", "nIdPucchScrambling",
];

/**
 * Bring a version 1 document's channels up to date.
 *
 * Version 1 stored several PDSCH parameters its generator ignored, at defaults
 * that contradict the rest of the configuration now that they count: `dmrsPorts`
 * said port 1000 whatever the layer count. Dropping those keeps the signal the
 * file produced. The PDCCH is the exception — its CORESET spanned the whole
 * bandwidth part wherever it was drawn, and now goes where it is drawn.
 */
function migrateV1(slots: Slot[], pci: number, warnings: string[]): Slot[] {
  let movedPdcch = false;
  let rescrambled = false;
  const migrated = slots.map((slot) => ({
    ...slot,
    allocations: (slot.allocations ?? []).map((a) => {
      const params = { ...a.params };
      if (a.type === "PDSCH") {
        for (const key of ["numCodewords", "ptrsPortIndex", "powerControlOffsetDb"]) delete params[key];
        if (Number(params.numLayers ?? 1) > 1 && String(params.dmrsPorts ?? "") === "1") delete params.dmrsPorts;
      }
      if (a.type === "PDCCH") {
        delete params.betaPdcchDb;
        movedPdcch ||= !/[1-9a-fA-F]/.test(String(params.freqDomainResources ?? ""));
      }
      // The DCI's scrambling now follows from its search space and DMRS identity.
      delete params.dciScramblingId;
      delete params.dciScramblingRnti;
      for (const key of V1_IDENTITIES) {
        if (key in params && Number(params[key]) === 0) {
          delete params[key];
          rescrambled ||= pci !== 0;
        }
      }
      return { ...a, params };
    }),
  }));
  if (movedPdcch) {
    warnings.push("PDCCHs are now transmitted where they are drawn; earlier versions spread them over the whole bandwidth part.");
  }
  if (rescrambled) {
    warnings.push(`Scrambling identities left at 0 now follow the cell ID, ${pci}, as the specification says.`);
  }
  return migrated;
}

/**
 * PRACH as documents had it before it was part of the signal: the columns of a table row, typed in, and
 * an index nothing used. The row says which index was meant.
 */
function migratePrach(old: Record<string, unknown>, config: WaveformConfig, warnings: string[]): PrachConfig {
  const usual = defaultPrachConfig();
  const kept = Object.fromEntries(Object.entries(old).filter(([key]) => key in usual || key === "preambles")) as Partial<PrachConfig>;
  if (!("format" in old)) return { ...usual, ...kept };
  const same = (list: number[], value: unknown) => JSON.stringify(list) === JSON.stringify(value);
  const index = prachTable(config).findIndex(
    (row) =>
      row.format === old.format && row.x === old.x && same(row.y, [old.y]) && same(row.slots, old.subframeNumbers) &&
      row.startingSymbol === old.startingSymbol &&
      (row.prachSlots === 0 || (row.prachSlots === old.numPrachSlotsWithinSubframe && row.occasions === old.numOccasionsPerSlot)),
  );
  if (index >= 0) return { ...usual, ...kept, configurationIndex: index };
  if (old.enabled) warnings.push(`The PRACH occasions in this document match no prach-ConfigurationIndex. Index ${kept.configurationIndex} is used instead.`);
  return { ...usual, ...kept };
}

/**
 * Read a document back into a Waveform.
 *
 * Deliberately conservative: it checks the shape it depends on and reports what
 * is wrong rather than throwing, so the UI can show the reason. The `fapi`
 * section is ignored — it is derived output, and trusting it on import would let
 * a hand-edited file put the editor into a state it could not have authored.
 */
export function deserializeWaveform(input: unknown): DeserializeResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (msg: string): DeserializeResult => ({ waveform: null, errors: [...errors, msg], warnings });

  if (!isObject(input)) return fail("Document is not a JSON object.");
  if (input.$schema !== SCHEMA_ID && input.$schema !== FORMER_SCHEMA_ID) {
    return fail(`Not a geniq waveform document (expected $schema "${SCHEMA_ID}").`);
  }

  const version = typeof input.schemaVersion === "string" ? input.schemaVersion : "";
  if (!version) return fail("Document has no schemaVersion.");
  const major = majorOf(version);
  if (!Number.isFinite(major)) return fail(`Unrecognised schemaVersion "${version}".`);
  if (major > majorOf(SCHEMA_VERSION)) {
    return fail(
      `Document schema ${version} is newer than this build supports (${SCHEMA_VERSION}). Update geniq to open it.`,
    );
  }
  if (isAnotherSchema(version)) {
    warnings.push(`Document was written by schema ${version}; this build is ${SCHEMA_VERSION}.`);
  }

  const w = input.waveform;
  if (!isObject(w)) return fail("Document has no `waveform` section.");

  for (const key of ["config", "bwps", "slots", "ssb", "si", "prach"]) {
    if (!(key in w)) return fail(`Waveform section is missing \`${key}\`.`);
  }
  if (!isObject(w.config)) return fail("`waveform.config` is not an object.");
  if (!Array.isArray(w.bwps)) return fail("`waveform.bwps` is not an array.");
  if (!Array.isArray(w.slots)) return fail("`waveform.slots` is not an array.");
  const coresets = w.coresets ?? [];
  if (!Array.isArray(coresets) || !coresets.every(isCoreset)) return fail("`waveform.coresets` is not a list of CORESETs.");

  const config = w.config as unknown as WaveformConfig;
  for (const key of ["mu", "nRB", "cyclicPrefix", "duplexMode", "pointAMHz", "ssbPowerDbm"] as const) {
    if (config[key] === undefined) return fail(`\`waveform.config.${key}\` is missing.`);
  }

  const waveform: Waveform = {
    config,
    bwps: w.bwps as unknown as Bwp[],
    coresets,
    slots: w.slots as unknown as Slot[],
    ssb: w.ssb as unknown as SsbConfig,
    si: w.si as unknown as SiConfig,
    prach: migratePrach(isObject(w.prach) ? w.prach : {}, config, warnings),
  };

  // The pattern decides, not what the file says of a slot.
  if (config.duplexMode === "TDD" && !isObject(config.tddPattern)) return fail("`waveform.config.tddPattern` is missing.");
  const turned = waveform.slots.filter((slot) => slot.direction !== slotDirection(config, slot.index));
  if (turned.length > 0) {
    warnings.push(`The TDD pattern gives ${turned.length} slot(s) another direction than the file does, from slot #${turned[0].index} on (TS 38.213 §11.1).`);
    for (const slot of turned) slot.direction = slotDirection(config, slot.index);
  }

  // Referential integrity the editor relies on but a hand-edited file can break.
  const bwpIds = new Set(waveform.bwps.map((b) => b.id));
  const sofar = new Set<string>();
  for (const slot of waveform.slots) {
    if (!Array.isArray(slot.allocations)) {
      return fail(`Slot #${slot.index} has no allocations array.`);
    }
    for (const a of slot.allocations) sofar.add(a.id);
    for (const a of slot.allocations) {
      if (a.bwpId && !bwpIds.has(a.bwpId)) {
        warnings.push(
          `Slot #${slot.index}: ${a.type} references unknown bandwidth part "${a.bwpId}"; it will fall back to the first of its link.`,
        );
      }
      if (a.scheduledBy && !sofar.has(a.scheduledBy)) {
        warnings.push(
          `Slot #${slot.index}: ${a.type} is scheduled by an allocation that is not in this slot or an earlier one.`,
        );
      }
    }
  }

  // Until LTE carriers could be described, this said nothing or made the document invalid.
  // tdraIndex was the row a DCI named when no default table had one. Now the grants say which list there is.
  for (const a of waveform.slots.flatMap((slot) => slot.allocations)) {
    delete a.params?.rateMatchAroundLteCrs;
    delete a.params?.tdraIndex;
  }

  if (major < 2) waveform.slots = migrateV1(waveform.slots, waveform.config.pci, warnings);

  waveform.coresets = withOwnNumbers(waveform.coresets, warnings);
  // The list counts, and not what a PDCCH says. Where a PDCCH is in none of the list, it describes one itself.
  waveform.slots = resolveCoresets(config, waveform.slots, waveform.bwps, allCoresets(waveform));
  return { waveform: withCoresets(waveform), errors, warnings };
}

/** Parse and deserialize in one step, turning JSON syntax errors into findings. */
export function parseWaveformDocument(text: string): DeserializeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { waveform: null, errors: [`Invalid JSON: ${(e as Error).message}`], warnings: [] };
  }
  return deserializeWaveform(parsed);
}
