// What SIB1 says (TS 38.331 §6.2.2). Everything that the waveform already has comes from there, so that a device finds
// what it is told of: the carrier, initial bandwidth parts, search spaces, random access, SSBs, the TDD pattern, other
// system information and what is different for RedCap devices. `Sib1Settings` has the rest. The author can give SIB1 as
// bytes instead, and then nothing here is used.

import { Asn1Error, describeValue, encodeUper, type Asn1Value } from "./asn1";
import { arfcnOf, bandNear, bandsOf, pairedUplinkMHz } from "./bands";
import { bwpForAllocation, bwpLocationAndBandwidth, type Bwp } from "./carrier";
import type { ParamMap } from "./channelParams";
import { cceCount, coresetName, coresetNumber, monitoredSymbols, symbolBit, wholeCoreset } from "./coresets";
import { commonTimeRows, dciFromBits, type TimeRow } from "./dci";
import { dciFormat, grantLinks, schedulerOf } from "./grants";
import { rntiType } from "./mbs";
import { scsKhz, slotFormat, slotsPerFrame, symbolsPerSlot, type Mu, type TddPattern } from "./nr";
import { prachFirstRb, prachSetups, preamblesSent, resolvePrach, type PrachSetup } from "./prach";
import { pucchFormat } from "./pucch";
import { isInterlaced } from "./rbSets";
import { initialBwp } from "./redcap";
import { computeSLIV, computeTbs, coresetGroups, coresetRbs, isCoreset0 } from "./scheduling";
import {
  coreset0Bwp, DEFAULT_EARLY_PAGING, grantContext, MAX_SI_BITS, siInstancesForSlot, siTemplateOf, withSiTemplate, withSiTime,
  type EarlyPaging, type Sib1Settings, type SiConfig, type SiInstance, type SiMessage, type SiPdschTiming, type SiTemplate,
} from "./si";
import { BcchDlSchMessage, FIRST_OCCASION, FIRST_OCCASIONS_R17, inPdcchConfig } from "./sib1Types";
import { sharedPlaces, ssbBlockedRbs, ssbOffsetToPointA, ssbPositionQcl, transmittedSsbs } from "./ssb";
import { channelDef, type ChannelAllocation, type Slot, type Waveform, type WaveformConfig } from "./types";

export interface Sib1Problem {
  field: string;
  message: string;
  severity: "error" | "warning";
}

export interface NumberField {
  label: string;
  min: number;
  max: number;
  step?: number;
}
/** What the numbers among the settings can be. */
export const SIB1_NUMBERS = {
  trackingAreaCode: { label: "Tracking area code", min: 0, max: 2 ** 24 - 1 },
  cellIdentity: { label: "Cell identity", min: 0, max: 2 ** 36 - 1 },
  minLevelDbm: { label: "Lowest level (dBm)", min: -140, max: -44, step: 2 },
  preamblePowerDbm: { label: "Preamble power (dBm)", min: -202, max: -60, step: 2 },
  pucchResource: { label: "Common PUCCH resource", min: 0, max: 15 },
} satisfies Partial<Record<keyof Sib1Settings, NumberField>>;
export const EARLY_PAGING_NUMBERS = {
  groups: { label: "Groups of devices", min: 1, max: 8 },
  framesAhead: { label: "Frames before the paging", min: 0, max: 16 },
} satisfies Partial<Record<keyof EarlyPaging, NumberField>>;

function numberProblem({ label, min, max, step = 1 }: NumberField, value: number): string | null {
  if (value >= min && value <= max && (value - min) % step === 0) return null;
  return `“${label}” is ${step > 1 ? "an even" : "a whole"} number from ${min} to ${max}, and this one is ${value}.`;
}

/** The band that SIB1 has if the author does not give one. */
export const defaultBand = (config: WaveformConfig): number | undefined => (bandsOf(config)[0] ?? bandNear(config))?.band;

export interface BuiltSib1 {
  /** Empty if there is an error. */
  hex: string;
  /** In the notation of ASN.1. */
  text: string;
  value: Asn1Value;
  problems: Sib1Problem[];
}

type Sequence = { [name: string]: Asn1Value | undefined };
type Report = (field: string, message: string, severity?: Sib1Problem["severity"]) => void;

const spacing = (mu: number) => `kHz${scsKhz(mu as Mu)}${mu >= 5 ? "-v1700" : ""}`;
const bitsOf = (value: number, size: number) => Array.from({ length: size }, (_, i) => Math.floor(value / 2 ** (size - 1 - i)) % 2).join("");
const setup = (value: Asn1Value) => ({ setup: value });

// ---- The downlink's bandwidth parts: search spaces and their CORESETs ----

/** Above 120 kHz a device looks for PDCCHs in groups of so many slots (TS 38.213 §10). */
const slotGroup = (mu: number) => (mu === 5 ? 4 : mu === 6 ? 8 : 1);

/** One SearchSpace, and what SearchSpaceExt-v1700 adds to it. */
interface Space {
  base: Sequence;
  extension: Sequence;
}

interface SpaceTimes {
  period: number;
  offset: number;
  duration: number;
}

/** The periods of Release 17, for 480 and 960 kHz. */
const isLong = (slots: number) => [32, 64, 128].includes(slots) || slots > 2560;

/** When a search space is monitored, or null if a device cannot be told so. */
function timesOf(mu: number, { period, offset, duration }: SpaceTimes): Space | null {
  const group = slotGroup(mu);
  if (group === 1) {
    return {
      base: { monitoringSlotPeriodicityAndOffset: { [`sl${period}`]: period === 1 ? null : offset }, duration: duration > 1 ? duration : undefined },
      extension: {},
    };
  }
  // The period has whole groups, and the groups that are monitored are alike and follow each other.
  if (period % group && group % period) return null;
  const whole = Math.max(period, group);
  const on = Array.from({ length: whole }, (_, slot) => ((((slot - offset) % period) + period) % period < duration ? "1" : "0")).join("");
  const groups = on.match(new RegExp(`.{${group}}`, "g")) ?? [];
  const first = groups.findIndex((g) => g.includes("1"));
  const used = groups.filter((g) => g.includes("1"));
  if (first < 0 || used.some((g, i) => g !== used[0] || groups[first + i] !== g)) return null;
  return {
    base: isLong(whole) ? {} : { monitoringSlotPeriodicityAndOffset: { [`sl${whole}`]: first * group } },
    extension: {
      "monitoringSlotPeriodicityAndOffset-v1710": isLong(whole) ? { [`sl${whole}`]: first * group } : undefined,
      "monitoringSlotsWithinSlotGroup-r17": { [`slotGroupLength${group}-r17`]: used[0] },
      "duration-r17": used.length > 1 ? used.length * group : undefined,
    },
  };
}

const LEVELS = [1, 2, 4, 8, 16];
type CommonFormat = "1_0" | "2_7" | "4_0";

const candidatesOf = ({ params }: ChannelAllocation) => LEVELS.map((level) => Number(params[`nrofCandidatesAL${level}`] ?? (level === 4 ? 1 : 0)));

function spaceOf(id: number, coreset: number, times: Space, symbols: number, candidates: number[]): Space {
  return {
    base: {
      searchSpaceId: id,
      controlResourceSetId: coreset,
      ...times.base,
      monitoringSymbolsWithinSlot: bitsOf(symbols >> 2, 14),
      nrofCandidates: Object.fromEntries(LEVELS.map((level, i) => [`aggregationLevel${level}`, `n${candidates[i]}`])),
    },
    extension: times.extension,
  };
}

/** A search space with the DCI formats that devices look for in it. Those of Release 17 are in the extension. */
function withFormats({ base, extension }: Space, formats: Set<CommonFormat>): Space {
  const { aggregationLevel4, aggregationLevel8, aggregationLevel16 } = base.nrofCandidates as { [level: string]: string };
  const newer = formats.has("2_7") || formats.has("4_0");
  return {
    base: { ...base, searchSpaceType: formats.has("1_0") || !newer ? { common: { "dci-Format0-0-AndFormat1-0": {} } } : undefined },
    extension: {
      ...extension,
      "searchSpaceType-r17": newer
        ? {
            "common-r17": {
              "dci-Format4-0-r17": formats.has("4_0") ? {} : undefined,
              "dci-Format2-7-r17": formats.has("2_7")
                ? { "nrofCandidates-PEI-r17": { "aggregationLevel4-r17": aggregationLevel4, "aggregationLevel8-r17": aggregationLevel8, "aggregationLevel16-r17": aggregationLevel16 } }
                : undefined,
            },
          }
        : undefined,
    },
  };
}

/** The search space of a PDCCH, as its author describes it. */
function authoredSpace(mu: number, id: number, pdcch: ChannelAllocation): Space | null {
  const { params } = pdcch;
  const times = timesOf(mu, {
    period: Number(params.monitoringPeriodicitySlots ?? 1),
    offset: Number(params.monitoringOffsetSlots ?? 0),
    duration: Number(params.searchSpaceDuration ?? 1),
  });
  return times && spaceOf(id, isCoreset0(pdcch) ? 0 : coresetNumber(params), times, monitoredSymbols(params), candidatesOf(pdcch));
}

function controlResourceSet(wf: Waveform, pdcch: ChannelAllocation): Sequence {
  const p: ParamMap = pdcch.params;
  const id = p.pdcchDmrsScramblingId;
  return {
    controlResourceSetId: coresetNumber(p),
    frequencyDomainResources: coresetGroups(pdcch, wf.bwps, wf.config.offsetToCarrier).join("").padEnd(45, "0"),
    duration: pdcch.numSymbols,
    "cce-REG-MappingType": String(p.cceRegMappingType ?? "interleaved") === "interleaved"
      ? { interleaved: { "reg-BundleSize": `n${p.regBundleSize ?? 6}`, interleaverSize: `n${p.interleaverSize ?? 2}`, shiftIndex: Number(p.shiftIndex ?? 0) } }
      : { nonInterleaved: null },
    precoderGranularity: String(p.precoderGranularity ?? "sameAsREG-bundle"),
    "pdcch-DMRS-ScramblingID": id === undefined || id === "" ? undefined : Number(id),
  };
}

interface Placed {
  slot: Slot;
  pdcch: ChannelAllocation;
}

/** Numbers of search spaces. They count over all bandwidth parts of a cell (TS 38.331, SearchSpaceId). */
interface SpaceNumbers {
  /** Of the PDCCHs in the waveform. */
  authored: Set<number>;
  /** Of the search spaces that SIB1 has so far. */
  used: Set<number>;
}
const nextNumber = ({ authored, used }: SpaceNumbers) => Array.from({ length: 40 }, (_, i) => i).find((i) => i > 0 && !authored.has(i) && !used.has(i)) ?? 39;

/** `whole`: the part has all of CORESET#0 and the cell's SSB, so that devices stay in it for everything. */
function pdcchConfigCommon(wf: Waveform, part: Bwp, whole: boolean, numbers: SpaceNumbers, report: Report): Sequence {
  const { config, bwps, slots, coresets, si } = wf;
  const place = coreset0Bwp(config, si.sib1, wf.ssb);
  const all: Placed[] = slots.flatMap((slot) => slot.allocations.filter((a) => a.type === "PDCCH").map((pdcch) => ({ slot, pdcch })));
  // Those in CORESET 0 are where RedCap devices look too, in a part of their own that has all of it.
  const inPart = all.filter(({ pdcch }) => {
    const bwp = bwpForAllocation(bwps, pdcch.bwpId, "DL");
    return bwp?.id === part.id || (whole && part.isRedCapInitial && isCoreset0(pdcch) && bwp?.id === initialBwp(bwps, "DL")?.id);
  });
  /** The number in SIB1 of a search space of this part: the author's, unless another part has it. */
  const inSib1 = new Map<number, number>([[0, 0]]);
  const numberOf = (id: number): number => {
    let number = inSib1.get(id);
    if (number === undefined) {
      number = numbers.used.has(id) ? nextNumber(numbers) : id;
      inSib1.set(id, number);
      numbers.used.add(number);
    }
    return number;
  };
  const spaces = new Map<number, { space: Space; formats: Set<CommonFormat> }>();
  const own = new Map<number, ChannelAllocation>();
  const inCoreset0 = (pdcch: ChannelAllocation) =>
    place !== null && coresetRbs(pdcch, bwps, config.offsetToCarrier).every((rb) => rb >= place.startRb && rb < place.startRb + place.numRb);

  /** The search space that the author gave the PDCCHs for some purpose. */
  const authored = (purpose: string, format: CommonFormat, pdcchs: Placed[]): number | undefined => {
    const ids = [...new Set(pdcchs.map(({ pdcch }) => Number(pdcch.params.searchSpaceId ?? 1)))];
    if (ids.length > 1) report("commonSearchSpaceList", `“${part.label}” has ${ids.length} search spaces for ${purpose} (${ids.join(", ")}), and devices are told of one.`);
    for (const { pdcch } of pdcchs) {
      const id = numberOf(Number(pdcch.params.searchSpaceId ?? 1));
      if (id === 0) {
        if (!isCoreset0(pdcch)) report("searchSpaceId", `Search space 0 is the one SIB1 is found in, so the PDCCH for ${purpose} in ${coresetName(pdcch.params)} needs another number (TS 38.331, SearchSpaceId).`);
        continue;
      }
      const space = authoredSpace(config.mu, id, pdcch);
      if (!space) {
        report("monitoringSlotPeriodicityAndOffset", `Above 120 kHz, search space ${id} has to repeat after whole groups of ${slotGroup(config.mu)} slots (TS 38.331, SearchSpace).`);
        continue;
      }
      const known = spaces.get(id);
      if (known && JSON.stringify(known.space) !== JSON.stringify(space)) {
        report("commonSearchSpaceList", `PDCCHs in “${part.label}” give search space ${id} different settings.`);
      }
      spaces.set(id, { space, formats: new Set([...(known?.formats ?? []), format]) });
      // One for broadcast that is larger than CORESET#0 is given in SIB20 (commonControlResourceSetExt).
      if (!isCoreset0(pdcch) && (format !== "4_0" || inCoreset0(pdcch))) own.set(coresetNumber(pdcch.params), pdcch);
    }
    return ids.length ? numberOf(ids[0]) : undefined;
  };
  const ofType = (type: string) => inPart.filter(({ pdcch }) => pdcch.params.searchSpaceType === type);

  let fallback: number | undefined;
  /** One for everything that the author has no PDCCH for: the first symbol of any slot. */
  const common = (): number | undefined => {
    if (fallback !== undefined) return fallback;
    const other = coresets.find((c) => c.bwpId === part.id);
    const pdcch = whole || !other ? undefined : wholeCoreset(other);
    if (!whole && !pdcch) return undefined;
    const id = nextNumber(numbers);
    numbers.used.add(id);
    const cces = pdcch ? cceCount(config, bwps, pdcch) : ((place?.numRb ?? 24) * si.sib1.coreset0.nSymb) / 6;
    // As many candidates as in search space 0 (TS 38.213 Table 10.1-1).
    const candidates = LEVELS.map((level, i) => {
      const used = whole && si.messages.some((m) => [m.template, ...Object.values(m.overrides)].some((t) => t.pdcch.aggregationLevel === level));
      return Math.min([Number(used), Number(used), 4, 2, 1][i], Math.floor(cces / level));
    });
    const group = slotGroup(config.mu);
    const wanted = new Set(whole ? si.messages.map((m, i) => (i * m.siWindowLengthSlots + m.template.slotOffsetInWindow) % group) : []);
    const inGroup = Array.from({ length: group }, (_, slot) => (wanted.size ? wanted.has(slot) : slot === 0) ? "1" : "0").join("");
    const times: Space = group === 1
      ? { base: { monitoringSlotPeriodicityAndOffset: { sl1: null } }, extension: {} }
      : { base: { monitoringSlotPeriodicityAndOffset: { [`sl${group}`]: 0 } }, extension: { "monitoringSlotsWithinSlotGroup-r17": { [`slotGroupLength${group}-r17`]: inGroup } } };
    spaces.set(id, { space: spaceOf(id, pdcch ? coresetNumber(pdcch.params) : 0, times, 0x8000, candidates), formats: new Set(["1_0"]) });
    if (pdcch) own.set(coresetNumber(pdcch.params), pdcch);
    return (fallback = id);
  };

  // Outside CORESET#0, a device only gets the answers to its random access (TS 38.331, PDCCH-ConfigCommon).
  const forAccess = authored("random access", "1_0", ofType("common-Type1")) ?? common();
  if (forAccess === undefined) {
    report("commonControlResourceSet", `Devices get the answers to their random access in “${part.label}”, which has neither CORESET 0 nor another CORESET.`, "warning");
  }
  const pagings = whole ? ofType("common-Type2") : [];
  const forPaging = whole ? (authored("paging", "1_0", pagings) ?? common()) : undefined;
  const forMessages = whole ? (authored("other system information", "1_0", ofType("common-Type0A")) ?? (si.messages.length ? common() : undefined)) : undefined;

  const early = whole ? ofType("common-Type2A").filter(({ pdcch }) => dciFormat(pdcch) === "2_7") : [];
  const forEarlyPaging = authored("early paging indications", "2_7", early);

  // Broadcast services: what there is (MCCH) and the services themselves (MTCH).
  const broadcast = whole ? inPart.filter(({ pdcch }) => dciFormat(pdcch) === "4_0" && ["common-Type0", "common-Type0B"].includes(String(pdcch.params.searchSpaceType))) : [];
  const isMcch = ({ slot, pdcch }: Placed) => grantLinks(slots).by(slot, pdcch).some((g) => rntiType(g.data.params) === "MCCH-RNTI");
  const forMcch = authored("the MCCH", "4_0", broadcast.filter(isMcch));
  const forMtch = authored("broadcast services", "4_0", broadcast.filter((p) => !isMcch(p)));
  if (forMtch !== undefined && forMcch === undefined) {
    report("searchSpaceMCCH", "Devices learn from the MCCH which broadcast services there are, and this waveform sends services without one.", "warning");
  }

  if (own.size > 1) {
    report("commonControlResourceSet", `Common PDCCHs in “${part.label}” are in CORESETs ${[...own.keys()].join(" and ")}, and devices are told of one besides CORESET 0.`);
  }
  const [coreset] = own.values();
  if (coreset && whole && !inCoreset0(coreset)) {
    report("commonControlResourceSet", `${coresetName(coreset.params)} has common PDCCHs, so it has to be inside the resource blocks of CORESET 0 (TS 38.331, PDCCH-ConfigCommon).`);
  }
  if (spaces.size > 4) report("commonSearchSpaceList", `“${part.label}” has ${spaces.size} common search spaces, and SIB1 can tell of 4.`);
  const list = [...spaces.values()].map(({ space, formats }) => withFormats(space, formats));
  const extended = list.some(({ extension }) => Object.values(extension).some((v) => v !== undefined));
  return {
    commonControlResourceSet: coreset && controlResourceSet(wf, coreset),
    commonSearchSpaceList: list.length ? list.map((s) => s.base) : undefined,
    searchSpaceSIB1: whole ? 0 : undefined,
    searchSpaceOtherSystemInformation: forMessages,
    pagingSearchSpace: forPaging,
    "ra-SearchSpace": forAccess,
    // The cell's initial part has it in PCCH-Config.
    ...(part.isRedCapInitial ? firstPagings(wf, pagings, inPdcchConfig, report) : {}),
    "searchSpaceMCCH-r17": forMcch,
    "searchSpaceMTCH-r17": forMtch === forMcch ? undefined : forMtch,
    "commonSearchSpaceListExt2-r17": extended ? list.map((s) => s.extension) : undefined,
    "pei-ConfigBWP-r17": forEarlyPaging === undefined ? undefined : {
      "pei-SearchSpace-r17": forEarlyPaging,
      "firstPDCCH-MonitoringOccasionOfPEI-O-r17": firstEarlyPagings(wf, early, report),
    },
  };
}

// ---- Paging occasions (TS 38.304 §7.1) and their early indication (TS 38.213 §10.4A) ----

/** Frames from one paging frame to the next. Paging frames begin with SFN 0, since SIB1 gives them no offset. */
const PAGING_FRAMES = { oneT: 1, halfT: 2, quarterT: 4, oneEighthT: 8, oneSixteenthT: 16 };

/**
 * Where the paging occasions of a paging frame begin, so that devices find the paging messages of the waveform.
 * It is a number of a monitoring occasion, counted from the start of the paging frame without those in the uplink.
 */
function firstPagings({ config, ssb, si }: Waveform, pagings: Placed[], nameOf: (name: string) => string, report: Report): Sequence {
  const { pagingFrames = "oneT", pagingOccasions = 1 } = si.sib1.settings ?? {};
  if (pagings.length === 0) return {};
  const { muxPattern } = si.sib1.coreset0;
  if (pagings.some(({ pdcch }) => Number(pdcch.params.searchSpaceId ?? 1) === 0)) {
    // Then devices look where SIB1 is, and that depends on how often it comes.
    const [most, frames] = muxPattern === 1 ? [1, 2] : [ssb.periodicityMs === 5 ? 2 : 1, ssb.periodicityMs / 10];
    if (pagingOccasions > most) report("ns", `Paging in search space 0 has ${most === 1 ? "one occasion" : "at most two occasions"} in a paging frame here (TS 38.304 §7.1).`);
    if (PAGING_FRAMES[pagingFrames] < frames) report("nAndPagingFrameOffset", `Search space 0 comes every ${frames} frames here, so there cannot be more paging frames than that (TS 38.331, PCCH-Config).`);
    return {};
  }
  const beams = transmittedSsbs(config, ssb).filter(Boolean).length || 1;
  const apart = PAGING_FRAMES[pagingFrames] * slotsPerFrame(config.mu as Mu);
  const places = [...new Set(pagings.map(({ slot, pdcch }) => {
    const { params, numSymbols } = pdcch;
    const [period, offset, duration] = [Number(params.monitoringPeriodicitySlots ?? 1), Number(params.monitoringOffsetSlots ?? 0), Number(params.searchSpaceDuration ?? 1)];
    const begins = Array.from({ length: 14 }, (_, l) => l).filter((l) => monitoredSymbols(params) & symbolBit(l));
    const paged = slot.index - (slot.index % apart);
    let before = 0;
    for (let i = paged; i <= slot.index; i++) {
      if ((((i - offset) % period) + period) % period >= duration) continue;
      const { uplink } = config.duplexMode === "TDD" ? slotFormat(config, i) : { uplink: 0 };
      before += begins.filter((l) => l + numSymbols <= symbolsPerSlot(config.cyclicPrefix) - uplink && (i < slot.index || l < pdcch.startSymbol)).length;
    }
    return before;
  }))].sort((a, b) => a - b);
  // An occasion has one place for each SSB, and without this field they follow each other from the first place on.
  if (places[places.length - 1] < pagingOccasions * beams) return {};
  const starts: number[] = [];
  for (const place of places) if (starts.length === 0 || place >= starts[starts.length - 1] + beams) starts.push(place);
  if (starts.length > pagingOccasions) {
    report("ns", `This waveform has paging at ${starts.length} places in a paging frame, and SIB1 tells of ${pagingOccasions}.`, "warning");
  }
  const all = Array.from({ length: pagingOccasions }, (_, i) => starts[i] ?? starts[starts.length - 1] + (i - starts.length + 1) * beams);
  const length = Math.log2(PAGING_FRAMES[pagingFrames]) + config.mu;
  const name = FIRST_OCCASION[length];
  if (config.mu > 5 || !name) {
    report("firstPDCCH-MonitoringOccasionOfPO", "SIB1 cannot say where in a paging frame the paging is at 960 kHz (TS 38.331, PCCH-Config), so it has to be at the first places of its search space.");
    return {};
  }
  return { [`firstPDCCH-MonitoringOccasionOfPO${length < FIRST_OCCASIONS_R17 ? "" : "-v1710"}`]: { [nameOf(name)]: all } };
}

const ofTypeIn = (type: string) => ({ bwps, slots }: Waveform, part: Bwp): Placed[] =>
  slots.flatMap((slot) => slot.allocations
    .filter((a) => a.type === "PDCCH" && a.params.searchSpaceType === type && bwpForAllocation(bwps, a.bwpId, "DL")?.id === part.id)
    .map((pdcch) => ({ slot, pdcch })));
const pagingsIn = ofTypeIn("common-Type2");
const earlyPagingsIn = ofTypeIn("common-Type2A");

/** How many symbols after the start of its reference frame the first indication for each paging occasion is. */
function firstEarlyPagings({ config, si }: Waveform, early: Placed[], report: Report): Sequence | undefined {
  const { pagingFrames = "oneT", pagingOccasions = 1, earlyPaging = DEFAULT_EARLY_PAGING } = si.sib1.settings ?? {};
  const apart = PAGING_FRAMES[pagingFrames];
  const inFrame = slotsPerFrame(config.mu as Mu);
  const name = FIRST_OCCASION[Math.log2(apart) + config.mu];
  if (config.mu > 5 || !name) {
    report("firstPDCCH-MonitoringOccasionOfPEI-O", "SIB1 cannot say where early paging indications are at 960 kHz (TS 38.331, PDCCH-ConfigCommon).");
    return undefined;
  }
  const starts = [...new Set(early.map(({ slot, pdcch }) => {
    const frame = (Math.floor(slot.index / inFrame) + earlyPaging.framesAhead) % apart;
    return (frame * inFrame + (slot.index % inFrame)) * symbolsPerSlot(config.cyclicPrefix) + pdcch.startSymbol;
  }))].sort((a, b) => a - b);
  const needed = Math.max(1, pagingOccasions / earlyPaging.occasions);
  if (starts.length % needed) {
    report("firstPDCCH-MonitoringOccasionOfPEI-O", `With ${pagingOccasions} paging occasions in a frame and ${earlyPaging.occasions} for each early indication, there are indications at ${needed} places in a frame, and this waveform has them at ${starts.length}.`);
  }
  // Several in a row are one after another for each beam, and the first counts.
  return { [name]: Array.from({ length: needed }, (_, i) => starts[Math.floor((i * starts.length) / needed)]) };
}

function peiConfig(wf: Waveform, early: Placed[], report: Report): Sequence | undefined {
  if (early.length === 0) return undefined;
  const { config, bwps, si, ssb, slots } = wf;
  const { pagingOccasions = 1, earlyPaging = DEFAULT_EARLY_PAGING } = si.sib1.settings ?? {};
  const { occasions, groups, framesAhead } = earlyPaging;
  const sizes = [...new Set(early.map(({ pdcch }) => dciFromBits(config, pdcch, bwps, grantContext(config, si, ssb, slots)).sizeBits))];
  if (sizes.length > 1) report("payloadSizeDCI-2-7", `Early paging indications have one size, and these have ${sizes.join(", ")} bits.`);
  if (occasions * groups > sizes[0]) report("payloadSizeDCI-2-7", `${occasions} paging occasions with ${groups} groups of devices need ${occasions * groups} bits, and DCI format 2_7 has ${sizes[0]} here.`);
  if (occasions > 2 * pagingOccasions) report("po-NumPerPEI", `One early indication is for the occasions of two paging frames at most, which are ${2 * pagingOccasions} (TS 38.331, PEI-Config).`);
  return {
    "po-NumPerPEI-r17": `po${occasions}`,
    "payloadSizeDCI-2-7-r17": sizes[0],
    "pei-FrameOffset-r17": framesAhead,
    "subgroupConfig-r17": { "subgroupsNumPerPO-r17": groups, "subgroupsNumForUEID-r17": groups },
  };
}

const genericParameters = (part: Bwp): Sequence => ({
  locationAndBandwidth: bwpLocationAndBandwidth(part),
  subcarrierSpacing: spacing(part.mu),
  cyclicPrefix: part.cyclicPrefix === "extended" ? "extended" : undefined,
});

const timeList = (rows: TimeRow[] | null, k: "k0" | "k2") =>
  rows?.map((row) => ({ [k]: row.k, mappingType: `type${row.mappingType}`, startSymbolAndLength: computeSLIV(row.startSymbol, row.numSymbols) }));

function downlinkPart(wf: Waveform, part: Bwp, whole: boolean, numbers: SpaceNumbers, report: Report): Sequence {
  const { config, si, ssb, slots } = wf;
  const rowsOf = (bwpId = part.id) => commonTimeRows(config, grantContext(config, si, ssb, slots), "PDSCH", bwpId);
  // RedCap devices get the paging of the cell's initial part.
  const rows = rowsOf() ?? (whole && part.isRedCapInitial ? rowsOf(initialBwp(wf.bwps, "DL")?.id) : null);
  if (rows && whole && si.messages.length) {
    report("pdsch-TimeDomainAllocationList", "Paging or random access responses need a time allocation list of their own, and then other system information follows it too. Put them at times that default table A has (TS 38.214 Table 5.1.2.1.1-2).");
  }
  return {
    genericParameters: genericParameters(part),
    "pdcch-ConfigCommon": setup(pdcchConfigCommon(wf, part, whole, numbers, report)),
    "pdsch-ConfigCommon": setup({ "pdsch-TimeDomainAllocationList": timeList(rows, "k0") }),
  };
}

// ---- The uplink's ----

/** The first contention-based preamble of RedCap devices, where they share occasions and sequences with normal ones. */
function firstRedCapPreamble(wf: Waveform, [cell, own]: PrachSetup[], report: Report): number | undefined {
  const { config } = wf;
  if (!cell?.prach.enabled || !own?.prach.enabled) return undefined;
  const same = (["configurationIndex", "scsKhz", "sequenceLength", "rootSequenceIndex", "zeroCorrelationZoneConfig", "restrictedSetConfig"] as const)
    .every((key) => cell.prach[key] === own.prach[key]);
  const places = ({ prach, bwp }: PrachSetup) => Array.from({ length: prach.msg1Fdm }, (_, i) => prachFirstRb(config, { prach, bwp }, i));
  if (!same || !places(cell).some((rb) => rb !== undefined && places(own).includes(rb))) return undefined;
  const [theirs, others] = [own, cell].map(({ prach }) => preamblesSent({ ...wf, prach }, wf.slots));
  const first = 4 * Math.floor(theirs[0] / 4);
  if (first > others[others.length - 1]) return first;
  report("startPreambleForThisPartition", `RedCap devices share the random access occasions of normal ones, so the cell only knows them by later preambles, from a multiple of 4 on. They send ${theirs.join(", ")}, and normal devices ${others.join(", ")}.`);
  return undefined;
}

/** Whether Msg3 has transform precoding: as in the PUSCHs of format 0_0, or those that no PDCCH in the waveform schedules. */
function msg3IsPrecoded({ bwps, slots }: Waveform, part: Bwp): boolean {
  const inPart = slots.flatMap((slot) => slot.allocations.flatMap((a) =>
    a.type === "PUSCH" && bwpForAllocation(bwps, a.bwpId, "UL")?.id === part.id ? [{ a, by: schedulerOf(slots, slot, a) }] : []));
  const first = inPart.find(({ by }) => by && dciFormat(by) === "0_0") ?? inPart.find(({ by }) => !by);
  return Boolean(first?.a.params.transformPrecoding);
}

const RESTRICTED = { unrestricted: "unrestrictedSet", typeA: "restrictedSetTypeA", typeB: "restrictedSetTypeB" };

function rachConfigCommon(wf: Waveform, { prach, isRedCap }: PrachSetup, part: Bwp, firstRedCap: number | undefined): Sequence | undefined {
  const { config, si } = wf;
  const resolved = resolvePrach(config, prach);
  if (!prach.enabled || !resolved) return undefined;
  const { long, sequenceLength } = resolved;
  const window = slotsPerFrame(config.mu as Mu); // 10 ms, the longest there is outside shared spectrum
  return {
    "rach-ConfigGeneric": {
      "prach-ConfigurationIndex": prach.configurationIndex > 255 ? 0 : prach.configurationIndex,
      "msg1-FDM": { 1: "one", 2: "two", 4: "four", 8: "eight" }[prach.msg1Fdm],
      "msg1-FrequencyStart": prach.msg1FrequencyStart,
      zeroCorrelationZoneConfig: prach.zeroCorrelationZoneConfig,
      preambleReceivedTargetPower: si.sib1.settings?.preamblePowerDbm,
      preambleTransMax: "n10",
      powerRampingStep: "dB2",
      "ra-ResponseWindow": `sl${Math.min(80, window)}`,
      "prach-ConfigurationIndex-v1610": prach.configurationIndex > 255 ? prach.configurationIndex : undefined,
      "ra-ResponseWindow-v1700": window > 80 ? `sl${window}` : undefined,
    },
    "ssb-perRACH-OccasionAndCB-PreamblesPerSSB": { one: `n${firstRedCap ?? 64}` },
    "ra-ContentionResolutionTimer": "sf64",
    // The longer short sequences have a field of their own, and this one is ignored then.
    "prach-RootSequenceIndex": long ? { l839: prach.rootSequenceIndex } : { l139: sequenceLength === 139 ? prach.rootSequenceIndex : 0 },
    "msg1-SubcarrierSpacing": long ? undefined : spacing(Math.log2(prach.scsKhz / 15)),
    restrictedSetConfig: RESTRICTED[prach.restrictedSetConfig],
    "msg3-transformPrecoder": msg3IsPrecoded(wf, part) ? "enabled" : undefined,
    "prach-RootSequenceIndex-r16": sequenceLength === 571 || sequenceLength === 1151 ? { [`l${sequenceLength}`]: prach.rootSequenceIndex } : undefined,
    "featureCombinationPreamblesList-r17": isRedCap && firstRedCap !== undefined
      ? [{ "featureCombination-r17": { "redCap-r17": "true" }, "startPreambleForThisPartition-r17": firstRedCap, "numberOfPreamblesPerSSB-ForThisPartition-r17": 64 - firstRedCap }]
      : undefined,
  };
}

function uplinkPart(wf: Waveform, part: Bwp, setupOf: PrachSetup | undefined, isRedCap: boolean, firstRedCap: number | undefined): Sequence {
  const { config, bwps, slots, si, ssb } = wf;
  const inPart = slots.flatMap((s) => s.allocations.filter((a) => ["PUSCH", "PUCCH"].includes(a.type) && bwpForAllocation(bwps, a.bwpId, "UL")?.id === part.id));
  const pucch = inPart.find((a) => a.type === "PUCCH" && pucchFormat(a.params) !== 2);
  const hoppingId = pucch?.params.hoppingId;
  const rach = setupOf && rachConfigCommon(wf, setupOf, part, firstRedCap);
  const resource = si.sib1.settings?.pucchResource;
  return {
    genericParameters: genericParameters(part),
    "rach-ConfigCommon": rach && setup(rach),
    "pusch-ConfigCommon": setup({
      groupHoppingEnabledTransformPrecoding: inPart.some((a) => a.type === "PUSCH" && a.params.transformPrecoding && a.params.dmrsSequenceHopping === "groupHopping") ? "enabled" : undefined,
      "pusch-TimeDomainAllocationList": timeList(commonTimeRows(config, grantContext(config, si, ssb, slots), "PUSCH", part.id), "k2"),
    }),
    "pucch-ConfigCommon": setup({
      "pucch-ResourceCommon": isRedCap ? undefined : resource,
      "pucch-GroupHopping": String(pucch?.params.groupHopping ?? "neither"),
      hoppingId: hoppingId === undefined || hoppingId === "" ? undefined : Number(hoppingId),
      "p0-nominal": -90,
      "pucch-ResourceCommonRedCap-r17": isRedCap ? resource : undefined,
    }),
    "useInterlacePUCCH-PUSCH-r16": inPart.some(isInterlaced) ? "enabled" : undefined,
  };
}

// ---- The cell ----

const msName = (ms: number) => `ms${String(ms).replace(".", "p")}`;
const tddPattern = (p: TddPattern): Sequence => ({
  // 3 and 4 ms came later, and what the first field says is ignored then.
  "dl-UL-TransmissionPeriodicity": p.periodicityMs === 3 || p.periodicityMs === 4 ? "ms5" : msName(p.periodicityMs),
  nrofDownlinkSlots: p.nrofDownlinkSlots,
  nrofDownlinkSymbols: p.nrofDownlinkSymbols,
  nrofUplinkSlots: p.nrofUplinkSlots,
  nrofUplinkSymbols: p.nrofUplinkSymbols,
  "dl-UL-TransmissionPeriodicity-v1530": p.periodicityMs === 3 || p.periodicityMs === 4 ? `ms${p.periodicityMs}` : undefined,
});

/** ssb-PositionsInBurst: which blocks are sent, wherever in shared spectrum their places are. */
function positionsInBurst({ config, ssb }: Waveform, report: Report): Sequence {
  const sent = transmittedSsbs(config, ssb);
  const blocks = sharedPlaces(config) ? ssbPositionQcl(config, ssb) : sent.length;
  const on = Array.from({ length: blocks }, (_, block) => sent.some((yes, i) => yes && i % blocks === block));
  const bits = (list: boolean[]) => list.map(Number).join("").padEnd(8, "0");
  if (config.carrierFreqMHz < 24_250) return { inOneGroup: bits(on) };
  const groups = Array.from({ length: Math.ceil(blocks / 8) }, (_, g) => bits(on.slice(8 * g, 8 * g + 8)));
  const used = groups.filter((g) => g.includes("1"));
  if (used.some((g) => g !== used[0])) {
    report("ssb-PositionsInBurst", "SIB1 names groups of eight SSBs, and the SSBs that each of them has. The groups of this burst differ, so it names more SSBs than are sent.", "warning");
  }
  const inAny = bits(Array.from({ length: 8 }, (_, i) => used.some((g) => g[i] === "1")));
  return { inOneGroup: inAny, groupPresence: bits(groups.map((g) => g.includes("1"))) };
}

function sharedSpectrumFields({ config, ssb, si }: Waveform): Sequence {
  const { sharedSpectrum, carrierFreqMHz } = config;
  if (!sharedSpectrum) return {};
  const window = ssb.discoveryWindowMs;
  const name = window === undefined ? undefined : `ms${String(window).replace(".", "dot")}`;
  if (carrierFreqMHz < 24_250) {
    const semiStatic = { semiStatic: { "period-r16": `ms${String(si.sib1.settings?.semiStaticPeriodMs).replace(".", "dot")}` } };
    return { "channelAccessMode-r16": sharedSpectrum.semiStatic ? semiStatic : { dynamic: null }, "discoveryBurstWindowLength-r16": name };
  }
  return {
    "channelAccessMode2-r17": sharedSpectrum.accessMode2 ? "enabled" : undefined,
    "discoveryBurstWindowLength-v1700": sharedPlaces(config) ? name : undefined,
  };
}

const sendsUplink = ({ slots, prach }: Waveform) => prach.enabled || slots.some((s) => s.allocations.some((a) => channelDef(a.type).link === "UL"));

function servingCell(wf: Waveform, report: Report): Sequence {
  const { config, bwps, ssb, si } = wf;
  const settings = si.sib1.settings;
  const place = coreset0Bwp(config, si.sib1, ssb);
  const seen = ssbBlockedRbs(config, ssb);
  const has = (part: Bwp, block: { startRb: number; numRb: number } | null) =>
    block !== null && part.startRb <= block.startRb && block.startRb + block.numRb <= part.startRb + part.numRb;
  const carriers = [{ offsetToCarrier: config.offsetToCarrier, subcarrierSpacing: spacing(config.mu), carrierBandwidth: config.nRB }];

  const band = settings?.band ?? defaultBand(config);
  const what = `${config.duplexMode === "FDD" ? "an FDD" : "a TDD"} carrier of ${config.bandwidthMHz} MHz at ${config.carrierFreqMHz} MHz`;
  if (band === undefined) report("freqBandIndicatorNR", `No NR band has ${what}. Give SIB1 the number of one.`);
  else if (settings?.band === undefined && bandsOf(config).length === 0) report("freqBandIndicatorNR", `No NR band has ${what}, so devices will not look for this cell. SIB1 says n${band}.`, "warning");
  const bandList = [{ freqBandIndicatorNR: band }];

  const [dl, ul] = [initialBwp(bwps, "DL"), initialBwp(bwps, "UL")];
  const [redCapDl, redCapUl] = (["DL", "UL"] as const).map((link) => (config.redCap ? bwps.find((b) => b.link === link && b.isRedCapInitial) : undefined));
  if (!dl) report("initialDownlinkBWP", "There is no initial downlink bandwidth part.");
  else if (place && !has(dl, place)) report("initialDownlinkBWP", `The initial downlink bandwidth part “${dl.label}” needs to have all of CORESET 0, which is in resource blocks ${place.startRb} to ${place.startRb + place.numRb - 1} (TS 38.331, DownlinkConfigCommonSIB).`);

  const numbers: SpaceNumbers = {
    authored: new Set(wf.slots.flatMap((s) => s.allocations.filter((a) => a.type === "PDCCH").map((a) => Number(a.params.searchSpaceId ?? 1)))),
    used: new Set(),
  };
  const setups = prachSetups(wf);
  const firstRedCap = firstRedCapPreamble(wf, setups, report);

  let pointA: number | undefined;
  if (config.duplexMode === "FDD" && ul) {
    const paired = pairedUplinkMHz(band, config.carrierFreqMHz);
    const centre = config.uplinkFreqMHz ?? paired ?? config.carrierFreqMHz;
    if (!config.uplinkFreqMHz && centre !== config.carrierFreqMHz && sendsUplink(wf)) {
      report("absoluteFrequencyPointA", `Devices are told to send at ${Number(centre.toFixed(3))} MHz, as band n${band} has it, but this waveform's uplink is centred on the downlink's ${config.carrierFreqMHz} MHz. Set the uplink frequency under “Frequency”.`, "warning");
    }
    const half = ((config.offsetToCarrier + config.nRB / 2) * 12 * scsKhz(config.mu as Mu)) / 1000;
    const { arfcn, offKhz } = arfcnOf(centre - half);
    if (config.uplinkFreqMHz && offKhz > 0.01) report("absoluteFrequencyPointA", `Point A of the uplink is ${offKhz.toFixed(1)} kHz off the frequencies that SIB1 can name (TS 38.104 §5.4.2.1).`, "warning");
    pointA = arfcn;
  }

  const power = Math.round(config.ssbPowerDbm);
  if (power !== config.ssbPowerDbm) report("ss-PBCH-BlockPower", `SIB1 says ${power} dBm for the SSB's ${config.ssbPowerDbm}, because it only has whole numbers.`, "warning");
  const { tddPattern2 } = config;
  return {
    downlinkConfigCommon: {
      frequencyInfoDL: { frequencyBandList: bandList, offsetToPointA: ssbOffsetToPointA(config, ssb, config.offsetToCarrier), "scs-SpecificCarrierList": carriers },
      initialDownlinkBWP: dl && downlinkPart(wf, dl, true, numbers, report),
      "bcch-Config": { modificationPeriodCoeff: "n2" },
      "pcch-Config": {
        defaultPagingCycle: `rf${settings?.pagingCycle}`,
        nAndPagingFrameOffset: { [String(settings?.pagingFrames)]: settings?.pagingFrames === "oneT" ? null : 0 },
        ns: { 1: "one", 2: "two", 4: "four" }[settings?.pagingOccasions ?? 1],
        ...(dl && firstPagings(wf, pagingsIn(wf, dl), (name) => name, report)),
      },
      "pei-Config-r17": peiConfig(wf, [dl, redCapDl].flatMap((part) => (part ? earlyPagingsIn(wf, part) : [])), report),
      "initialDownlinkBWP-RedCap-r17": redCapDl && downlinkPart(wf, redCapDl, has(redCapDl, place) && has(redCapDl, seen), numbers, report),
    },
    uplinkConfigCommon: ul && {
      frequencyInfoUL: { frequencyBandList: pointA === undefined ? undefined : bandList, absoluteFrequencyPointA: pointA, "scs-SpecificCarrierList": carriers },
      initialUplinkBWP: uplinkPart(wf, ul, setups[0], false, firstRedCap),
      timeAlignmentTimerCommon: "infinity",
    },
    "ssb-PositionsInBurst": positionsInBurst(wf, report),
    "ssb-PeriodicityServingCell": `ms${ssb.periodicityMs}`,
    "tdd-UL-DL-ConfigurationCommon": config.duplexMode === "TDD"
      ? { referenceSubcarrierSpacing: spacing(config.mu), pattern1: tddPattern(config.tddPattern), pattern2: tddPattern2 && tddPattern(tddPattern2) }
      : undefined,
    "ss-PBCH-BlockPower": power,
    ...sharedSpectrumFields(wf),
    "uplinkConfigCommon-v1700": redCapUl && { "initialUplinkBWP-RedCap-r17": uplinkPart(wf, redCapUl, setups[1], true, firstRedCap) },
  };
}

/** SIB6 to SIB8 are warnings and have no value tag (TS 38.331, SIB-TypeInfo). */
const NO_TAG = ["SIB6", "SIB7", "SIB8"];

function siSchedulingInfo(messages: SiMessage[], report: Report): Sequence | undefined {
  if (messages.length === 0) return undefined;
  const window = messages[0].siWindowLengthSlots;
  if (messages.some((m) => m.siWindowLengthSlots !== window)) {
    report("si-WindowLength", `All SI messages have windows of the same length (TS 38.331, SI-SchedulingInfo), and these have ${messages.map((m) => m.siWindowLengthSlots).join(", ")} slots.`);
  }
  return {
    schedulingInfoList: messages.map((m) => ({
      "si-BroadcastStatus": "broadcasting",
      "si-Periodicity": `rf${m.siPeriodicityFrames}`,
      "sib-MappingInfo": m.sibs.map((sib) => ({ type: sib.replace("SIB", "sibType"), valueTag: NO_TAG.includes(sib) ? undefined : 0 })),
    })),
    "si-WindowLength": `s${window}${window > 1280 ? "-v1710" : ""}`,
  };
}

function redCapFields({ config, si }: Waveform): Sequence | undefined {
  const { redCap, duplexMode } = config;
  if (!redCap) return undefined;
  const { bars1Rx, bars2Rx, barsFrequency } = si.sib1.settings ?? {};
  const barred = (yes?: boolean) => (yes ? "barred" : "notBarred");
  return {
    "redCap-ConfigCommon-r17": {
      "halfDuplexRedCapAllowed-r17": duplexMode === "FDD" && redCap.halfDuplex?.length ? "true" : undefined,
      "cellBarredRedCap-r17": { "cellBarredRedCap1Rx-r17": barred(bars1Rx), "cellBarredRedCap2Rx-r17": barred(bars2Rx) },
    },
    // Without this one, the cell has no RedCap support as far as a device can tell.
    "intraFreqReselectionRedCap-r17": barsFrequency ? "notAllowed" : "allowed",
  };
}

function build(wf: Waveform): BuiltSib1 {
  const problems: Sib1Problem[] = [];
  const report: Report = (field, message, severity = "error") => {
    if (!problems.some((p) => p.message === message)) problems.push({ field, message, severity });
  };
  const settings = wf.si.sib1.settings;
  const digits = (text = "") => [...text].map(Number);
  const inRange = <T extends object>(fields: { [K in keyof T]?: NumberField }, values: T) => {
    for (const [key, limits] of Object.entries(fields) as [keyof T, NumberField][]) {
      const problem = numberProblem(limits, Number(values[key]));
      if (problem) report(String(key), problem);
    }
  };
  if (settings) inRange(SIB1_NUMBERS, settings);
  if (settings?.earlyPaging) inRange(EARLY_PAGING_NUMBERS, settings.earlyPaging);
  if (settings && !/^\d{3}$/.test(settings.mcc)) report("mcc", `A mobile country code (MCC) has three digits, and this one is “${settings.mcc}”.`);
  if (settings && !/^\d{2,3}$/.test(settings.mnc)) report("mnc", `A mobile network code (MNC) has two or three digits, and this one is “${settings.mnc}”.`);
  const redCap = redCapFields(wf);
  const value = {
    message: {
      c1: {
        systemInformationBlockType1: {
          cellSelectionInfo: { "q-RxLevMin": (settings?.minLevelDbm ?? 0) / 2 },
          cellAccessRelatedInfo: {
            "plmn-IdentityInfoList": [{
              "plmn-IdentityList": [{ mcc: digits(settings?.mcc), mnc: digits(settings?.mnc) }],
              trackingAreaCode: bitsOf(settings?.trackingAreaCode ?? 0, 24),
              cellIdentity: bitsOf(settings?.cellIdentity ?? 0, 36),
              cellReservedForOperatorUse: "notReserved",
            }],
          },
          "si-SchedulingInfo": siSchedulingInfo(wf.si.messages, report),
          servingCellConfigCommon: servingCell(wf, report),
          "ue-TimersAndConstants": { t300: "ms1000", t301: "ms1000", t310: "ms1000", n310: "n1", t311: "ms1000", n311: "n1", t319: "ms1000" },
          nonCriticalExtension: redCap && { nonCriticalExtension: { nonCriticalExtension: redCap } },
        },
      },
    },
  } as Asn1Value;
  let hex = "";
  try {
    hex = encodeUper(BcchDlSchMessage, value, "SIB1");
  } catch (error) {
    if (!(error instanceof Asn1Error)) throw error;
    // Where something is missing, that has usually been said already.
    if (!problems.some((p) => p.severity === "error")) report(error.path.split(".").at(-1) ?? "SIB1", `SIB1 cannot say this. ${error.message}.`);
  }
  if (problems.some((p) => p.severity === "error")) hex = "";
  return { hex, text: describeValue(value), value, problems };
}

const built = new WeakMap<Waveform, BuiltSib1>();
const filled = new WeakMap<Waveform, Waveform>();

/** SIB1 as it follows from the waveform. Null if it is off, given as bytes, or cannot be found because there is no CORESET#0. */
export function builtSib1(wf: Waveform): BuiltSib1 | null {
  const { sib1 } = wf.si;
  if (!sib1.enabled || !sib1.settings || !coreset0Bwp(wf.config, sib1, wf.ssb)) return null;
  let own = built.get(wf);
  if (!own) built.set(wf, (own = build(wf)));
  return own;
}

/** The waveform with the bytes of its SIB1, for whatever reads them from there. */
export function withBuiltSib1(wf: Waveform): Waveform {
  const sib1 = builtSib1(wf);
  if (!sib1) return wf;
  let own = filled.get(wf);
  if (!own) {
    const { si } = wf;
    filled.set(wf, (own = { ...wf, si: { ...si, sib1: { ...si.sib1, content: { ...si.sib1.content, dataHex: sib1.hex } } } }));
  }
  return own;
}

// ---- Room for it in its PDSCH ----

/** The highest MCS index with QPSK, which system information always has (TS 38.214 §5.1.3.1). */
const MAX_SI_MCS = 9;

/**
 * How large SIB1 is, and whether a PDSCH can hold it with every number of symbols that transmissions of this
 * template have: not every one has as many. Null where SIB1 is not written from the waveform.
 */
function sib1Room(wf: Waveform): { bits: number; holds: (own: SiTemplate, size: { mcs: number; numRb: number }) => boolean } | null {
  const bits = (builtSib1(wf)?.hex.length ?? 0) * 4;
  if (bits === 0) return null;
  const { config, ssb, si } = wf;
  const { template, overrides, coreset0 } = si.sib1;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const sent = new Map<SiTemplate, Map<string, ChannelAllocation>>();
  for (const { index } of wf.slots) {
    for (const { kind, occurrenceIndex, inSlot, pdsch } of siInstancesForSlot(config, si, ssb, index)) {
      if (kind !== "sib1" || !inSlot.pdsch) continue;
      const own = overrides[occurrenceIndex] ?? template;
      sent.set(own, (sent.get(own) ?? new Map()).set(`${pdsch.startSymbol}/${pdsch.numSymbols}`, pdsch));
    }
  }
  const holds = (own: SiTemplate, { mcs, numRb }: { mcs: number; numRb: number }) =>
    [...(sent.get(own)?.values() ?? [])].every((a) => {
      const { tbs } = computeTbs({ ...a, params: { ...a.params, mcs } }, 0, Math.min(numRb, coreset0.nRb), nSym);
      return tbs >= bits && tbs <= MAX_SI_BITS;
    });
  return { bits, holds };
}

/** What SIB1 leaves its PDSCH: the fewest blocks that hold it, and the lowest MCS with those it has. Undefined where none do. */
export function sib1Needs(wf: Waveform, inst: SiInstance): { bits: number; numRb?: number; mcs?: number } | null {
  const room = inst.kind === "sib1" ? sib1Room(wf) : null;
  if (!room) return null;
  const { template } = siTemplateOf(wf.si, inst);
  const upTo = (n: number) => Array.from({ length: n + 1 }, (_, i) => i);
  return {
    bits: room.bits,
    numRb: upTo(wf.si.sib1.coreset0.nRb).find((numRb) => numRb > 0 && room.holds(template, { mcs: MAX_SI_MCS, numRb })),
    mcs: upTo(MAX_SI_MCS).find((mcs) => room.holds(template, { mcs, numRb: template.pdsch.numRb })),
  };
}

/**
 * The settings after the PDSCH of a transmission was dragged to `wanted`, with blocks counted from CORESET#0's first.
 * It goes to the nearest symbols that its grant can name, and is never too small for SIB1. `held` is what does not
 * move: with nothing held all of it does, and stays as long as it is. `origin` is the template that the drag began with.
 */
export function draggedSi(
  wf: Waveform,
  inst: SiInstance,
  origin: SiTemplate,
  wanted: Pick<ChannelAllocation, "startSymbol" | "numSymbols" | "startRb" | "numRb">,
  held: { startSymbol?: boolean; endSymbol?: boolean; endRb?: boolean },
): SiConfig {
  const room = wf.si.sib1.coreset0.nRb;
  const end = wanted.startSymbol + wanted.numSymbols;
  const begins = (t: SiPdschTiming) => Math.abs(t.startSymbol - wanted.startSymbol);
  const ends = (t: SiPdschTiming) => Math.abs(t.startSymbol + t.numSymbols - end);
  // Of those as near, one that leaves the other side where it is, then one that it did not have yet, then the longest.
  const moved = (t: SiPdschTiming) => (held.startSymbol ? begins(t) : 0) + (held.endSymbol ? ends(t) : 0);
  const { startSymbol, numSymbols } = inst.ownTime;
  const [first, length] = origin.pdsch.symbols?.[inst.pdcch.startSymbol] ?? [startSymbol, numSymbols];
  const had = (t: SiPdschTiming) => Number(t.startSymbol === first && t.numSymbols === length);
  const [time] = inst.times
    .filter((t) => held.startSymbol || held.endSymbol || t.numSymbols === wanted.numSymbols)
    .sort((x, y) => begins(x) + ends(x) - begins(y) - ends(y) || moved(x) - moved(y) || had(x) - had(y) || y.numSymbols - x.numSymbols);
  const timed = time ? withSiTime(origin, inst, time) : origin;
  const fewest = sib1Needs({ ...wf, si: withSiTemplate(wf.si, inst, timed) }, inst)?.numRb ?? 1;
  const numRb = Math.min(room, Math.max(fewest, wanted.numRb));
  const startRb = held.endRb ? wanted.startRb + wanted.numRb - numRb : wanted.startRb;
  return withSiTemplate(wf.si, inst, { ...timed, pdsch: { ...timed.pdsch, numRb, startRb: Math.max(0, Math.min(room - numRb, startRb)) } });
}

/**
 * The waveform with a PDSCH for SIB1 that is large enough for it: SIB1 grows with what it has to tell. Where it does not fit,
 * the MCS is raised first and then the number of blocks. If nothing in CORESET#0 is enough, all is left as it is.
 */
export function withRoomForSib1(wf: Waveform): Waveform {
  const room = sib1Room(wf);
  if (!room) return wf;
  const { si } = wf;
  const { template, overrides, coreset0 } = si.sib1;
  const fitted = (own: SiTemplate): SiTemplate => {
    const holds = (size: SiTemplate["pdsch"]) => room.holds(own, size);
    const { pdsch } = own;
    if (holds(pdsch)) return own;
    const higher = Array.from({ length: Math.max(0, MAX_SI_MCS - pdsch.mcs) }, (_, i) => ({ ...pdsch, mcs: pdsch.mcs + 1 + i }));
    const wider = Array.from({ length: Math.max(0, coreset0.nRb - pdsch.numRb) }, (_, i) => {
      const numRb = pdsch.numRb + 1 + i;
      return { ...pdsch, mcs: MAX_SI_MCS, numRb, startRb: Math.min(pdsch.startRb, coreset0.nRb - numRb) };
    });
    const found = [...higher, ...wider].find(holds);
    return found ? { ...own, pdsch: found } : own;
  };
  const all = [template, ...Object.values(overrides)];
  const changed = new Map(all.map((own) => [own, fitted(own)]));
  if (all.every((own) => changed.get(own) === own)) return wf;
  const sib1 = {
    ...si.sib1,
    template: changed.get(template)!,
    overrides: Object.fromEntries(Object.entries(overrides).map(([occ, own]) => [occ, changed.get(own)!])),
  };
  return { ...wf, si: { ...si, sib1 } };
}
