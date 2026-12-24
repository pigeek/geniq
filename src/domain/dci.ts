// Downlink control information: TS 38.212 §7.3.1 v17.5.0.
//
// Most widths depend on how RRC configured the device, which no document says.
// What a device was told is taken to be what its grants need: a field is there,
// and as wide, as the grants of that device and format in the waveform require.
// docs/design/fapi-projection.md lists what is assumed beyond that.

import { accessEntry, accessMode, FALLBACK_ACCESS, grantAccess } from "./channelAccess";
import { bwpForAllocation, type Bwp } from "./carrier";
import { zpCsiRsTrigger } from "./csirs";
import { antennaPortFieldBits, codewordsForLayers, pdschDmrs } from "./dmrs";
import { dciFormat, grantLinks, sendsTestBits } from "./grants";
import { FIXED_RNTIS, inCfr, mbsService } from "./mbs";
import { frequencyRange, symbolsPerSlot } from "./nr";
import { precoderOrder, puschAntennaPorts, puschCarriesData, puschDmrs } from "./pusch";
import { interlaceField, interlacesOf, isInterlaced, rbSetsInBwp } from "./rbSets";
import { bwpsFor, bwpsOfDevice, isOnlyForRedCap } from "./redcap";
import { groupsOf, groupsTurnedOn, patternsKnownTo } from "./rateMatch";
import { hopsBetween, isRepetitionB, nominalSymbols, repetitionCount, slotsPerBlock, transmissionsOf } from "./repetition";
import {
  allocatedPrbs, codewordParams, computeRIV, computeSLIV, computeTbs, defaultPuschRow, defaultTimeDomainRow,
  type GrantContext, isCommonGrant, isType0, mcsInfo, mcsOptions, modulationName, pdschMapping, rbgBitmap, rntiType,
  tdraTableFor,
} from "./scheduling";
import { isCommonSearchSpace } from "./searchSpace";
import type { ChannelAllocation, Slot, WaveformConfig } from "./types";
import { rbgs } from "./vrb";

export interface DciField {
  field: string;
  value: string;
  bits?: number;
  /** Numeric value actually encoded into the payload, when the field carries one. */
  raw?: number;
}

/** DCI payload: the ordered field list plus the assembled bit string. */
export interface Dci {
  format: string;
  fields: DciField[];
  /** Total payload size in bits, excluding the 24-bit CRC. */
  sizeBits: number;
  /** The payload as a binary string, MSB first, in field order. */
  bits: string;
  /** RNTI the CRC is scrambled with. */
  rnti: number;
  /** What the DCI should say but has no way to. */
  problems: { field: string; message: string }[];
}

const ceilLog2 = (n: number) => Math.ceil(Math.log2(Math.max(1, n)));

/** Big-endian binary rendering of `value` in `width` bits. */
function toBits(value: number, width: number): string {
  if (width <= 0) return "";
  const v = Math.max(0, Math.floor(value)) % 2 ** width;
  return v.toString(2).padStart(width, "0");
}

/**
 * Number of bits for the type-1 frequency-domain resource assignment over an
 * N-RB bandwidth part (TS 38.212 §7.3.1.2.1).
 */
export function fdRaBitsType1(nBwp: number): number {
  return ceilLog2((nBwp * (nBwp + 1)) / 2);
}

/**
 * Bandwidth-part indicator (TS 38.212 §7.3.1.2.2). `n` counts every BWP of the
 * link including the initial one, which the spec's n_BWP,RRC does not: up to three
 * configured BWPs share the field with BWP#0, but a fourth takes BWP#0's code
 * point, so five BWPs still need only two bits.
 */
export function bwpIndicatorBits(numBwps: number): number {
  const configured = Math.max(0, numBwps - 1);
  return ceilLog2(configured <= 3 ? configured + 1 : configured);
}

const FALLBACK = ["0_0", "1_0"];
/** Formats whose fields have the same widths for everybody. */
const FIXED_FIELDS = [...FALLBACK, "4_0", "4_1"];
/** Bits of a C-RNTI's format 1_0 and 0_0 besides the frequency assignment. */
const FIXED_BITS: Record<string, number> = { "1_0": 28, "0_0": 20 };
/** In shared spectrum both fallback formats have a field that says how to access the channel. */
const accessBits = (config: WaveformConfig) => (accessMode(config) === "none" ? 0 : 2);
/** What makes 1_0 longer in a common search space: two bits more, in shared spectrum and above 52.6 GHz. */
const reservedBits = (config: WaveformConfig) => (frequencyRange(config.carrierFreqMHz) === "FR2-2" ? 2 : accessBits(config));

/** N_RB^DL,BWP of format 1_0 in a common search space: CORESET#0, else the initial BWP. */
function initialDlSize(config: WaveformConfig, bwps: Bwp[], context: GrantContext): number {
  return context.coreset0Size ?? bwps.find((b) => b.link === "DL" && b.isInitial)?.numRb ?? config.nRB;
}
const initialUlSize = (config: WaveformConfig, bwps: Bwp[]) =>
  bwps.find((b) => b.link === "UL" && b.isInitial)?.numRb ?? config.nRB;

/** Payload bits of format 1_0 in a common search space, which 0_0, 2_2 and 2_3 are brought to (§7.3.1.0). */
export function commonDciSize(config: WaveformConfig, bwps: Bwp[], context: GrantContext): number {
  return FIXED_BITS["1_0"] + fdRaBitsType1(initialDlSize(config, bwps, context)) + reservedBits(config);
}

// ---- One device, one configuration ----

/** A grant, wherever it is: the part of `Grant` that its DCI depends on. */
interface OneGrant {
  data: ChannelAllocation;
  pdcch: ChannelAllocation;
  k: number;
}

/** What one DCI says about all transmissions of a PUSCH. */
interface Repeated {
  /** K, or null for more than a device can be configured with. */
  count: number | null;
  /** The first RB of both hops, within a slot or from one transmission to the next. */
  hops: [from: number, to: number] | null;
}
type Repetitions = (g: OneGrant) => Repeated;

const repetitionsIn = (config: WaveformConfig, slots: Slot[] | undefined): Repetitions => {
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  return ({ data }) => {
    const sent = data.type === "PUSCH" ? transmissionsOf(slots, data) : [];
    const between = hopsBetween(sent, nSym);
    return {
      count: repetitionCount(sent, nSym),
      hops: data.params.freqHopping ? [data.startRb, Number(data.params.secondHopPrb ?? 0)] : between === "neither" ? null : between,
    };
  };
};

const params = (g: OneGrant) => g.data.params;
const rntiOf = (g: OneGrant) => Number(params(g).rnti ?? 1);
const isDedicated = (g: OneGrant) => g.data.type === "PUSCH" || rntiType(params(g)) === "C-RNTI";
/** A grant to repeat Msg3, which a format 0_0 with the TC-RNTI gives in the common search space of random access. */
const isMsg3 = (g: OneGrant) => dciFormat(g.pdcch) === "0_0" && String(g.pdcch.params.searchSpaceType) === "common-Type1";
/** Whose configuration a grant follows: its device's, or that of a service, or what is common to all. */
const audience = (g: OneGrant): number => {
  if (isDedicated(g)) return rntiOf(g);
  const service = mbsService(params(g));
  // One time allocation table goes for all G-RNTIs of multicast (TS 38.214 Table 5.1.2.1.1-1, note 1).
  if (service === "multicast") return -2;
  return service ? (rntiType(params(g)) === "MCCH-RNTI" ? -3 : -4) : -1;
};
const inCommonSpace = (g: OneGrant) => isCommonSearchSpace(String(g.pdcch.params.searchSpaceType ?? "ue-Specific"));

/** What RRC has to have told a device for all its grants of one format to be possible. */
interface FormatConfig {
  types: [boolean, boolean];
  interleaver: boolean;
  zpSets: number;
  codewords: number;
  portBits: number;
  /** Whether a row other than the first is ever signalled. */
  ports: boolean;
  tci: boolean;
  scid: boolean;
  rvBits: number;
  harqBits: number;
  priority: boolean;
  hopping: boolean;
  csi: boolean;
  ptrs: boolean;
  maxRank: number;
  precoderBits: number;
  /** ul-AccessConfigListDCI: the ways to access the channel that its DCIs ever name, as rows of the table for them. */
  access: number[];
}

const portRow = (g: OneGrant) => (g.data.type === "PUSCH" ? puschDmrs(params(g)).row : pdschDmrs(params(g)).row);

function portFieldBits(data: ChannelAllocation): number {
  if (data.type === "PDSCH") {
    const { type, maxLength } = pdschDmrs(data.params);
    return antennaPortFieldBits(type, maxLength);
  }
  const { type, maxLength } = puschDmrs(data.params);
  if (data.params.transformPrecoding) return maxLength === 2 ? 4 : 2;
  return 2 + type + (maxLength - 1);
}

const hasCsi = (g: OneGrant) => Boolean(params(g).uciOnPusch) && Number(params(g).csiPart1BitLen ?? 0) > 0;

function formatConfig(config: WaveformConfig, grants: OneGrant[], repeated: Repetitions): FormatConfig {
  const any = (f: (g: OneGrant) => unknown) => grants.some((g) => Boolean(f(g)));
  const most = (f: (g: OneGrant) => number) => grants.reduce((n, g) => Math.max(n, f(g)), 0);
  const maxRank = most((g) => (params(g).transformPrecoding ? 1 : Number(params(g).numLayers ?? 1)));
  const rvs = (g: OneGrant) => (g.data.type === "PUSCH" ? [0] : Array.from({ length: codewordsOf(g) }, (_, i) => i)).map((cw) => codewordParams(g.data, cw).rv);
  return {
    types: [any((g) => isType0(g.data)), any((g) => !isType0(g.data))],
    interleaver: any((g) => g.data.type === "PDSCH" && params(g).vrbToPrbMapping === "interleaved" && !isType0(g.data)),
    zpSets: most((g) => (params(g).rateMatchAroundZpCsiRs === false ? 0 : Number(params(g).zpCsiRsSets ?? 0))),
    codewords: most(codewordsOf),
    portBits: most((g) => portFieldBits(g.data)),
    ports: any((g) => portRow(g)?.value !== 0),
    tci: any((g) => Number(params(g).tciState ?? 0)),
    scid: any((g) => Number(params(g).nSCID ?? 0) && !params(g).transformPrecoding),
    rvBits: any((g) => rvs(g).some((rv) => rv === 1 || rv === 2)) ? 2 : any((g) => rvs(g).includes(3)) ? 1 : 0,
    harqBits: ceilLog2(most((g) => Number(params(g).harqProcess ?? 0)) + 1),
    priority: any((g) => g.data.type === "PUSCH" && Number(params(g).priorityIndex ?? 0) === 1),
    hopping: any((g) => repeated(g).hops),
    csi: any(hasCsi),
    ptrs: any((g) => params(g).ptrsEnabled && !params(g).transformPrecoding),
    maxRank,
    precoderBits: most((g) => ceilLog2(precoderOrder(params(g), maxRank).length)),
    access: [...new Set(grants.map((g) => accessEntry(config, params(g), g.data.type === "PUSCH")))].sort((a, b) => a - b),
  };
}

const codewordsOf = (g: OneGrant) => (g.data.type === "PUSCH" ? 1 : codewordsForLayers(Number(params(g).numLayers ?? 1)));

/** What a device was told, as far as its DCIs show it. */
interface Device {
  /** Its configuration for one format and the bandwidth part the format's channel is in. */
  format(g: OneGrant): FormatConfig;
  /** Row of a grant in the time allocation table of its link, and how many the table has. */
  timeRow(g: OneGrant): { row: number; rows: number; configured: boolean };
  /** Row of a grant in frequencyHoppingOffsetLists. */
  hopRow(g: OneGrant, bwpSize: number): number;
  repeated: Repetitions;
  /** The first grant of each format. */
  first: Map<string, OneGrant>;
  /** Whether the fallback formats are used in a search space of its own. */
  ownFallback: boolean;
}

const hopOffset = ([from, to]: [number, number], size: number) => (((to - from) % size) + size) % size;

function defaultRow(config: WaveformConfig, g: OneGrant, muxPattern?: number): number {
  if (g.data.type === "PUSCH") return defaultPuschRow(config, g.data, g.k);
  const { data } = g;
  return defaultTimeDomainRow(
    String(params(g).mappingType ?? "A"), data.startSymbol, data.numSymbols, Number(params(g).dmrsTypeAPosition ?? 2),
    tdraTableFor(config, data, muxPattern), g.k,
  );
}

function describeDevice(config: WaveformConfig, grants: OneGrant[], repeated: Repetitions, muxPattern?: number): Device {
  const formats = new Map<string, FormatConfig>();
  const tables = new Map<string, string[] | null>();
  const hops = new Map<string, number[]>();
  const of = <T>(map: Map<string, T>, id: string, make: () => T): T => {
    if (!map.has(id)) map.set(id, make());
    return map.get(id) as T;
  };
  const part = (g: OneGrant) => `${g.data.type}|${g.data.bwpId}`;
  // A repetition of type B has a row with S and L, one of type A with a SLIV; either can have K, and type A N.
  const timeOf = (g: OneGrant) => [
    isRepetitionB(params(g)) ? "repetition B" : String(params(g).mappingType ?? "A"), g.data.startSymbol, nominalSymbols(g.data), g.k,
    g.data.type === "PUSCH" ? slotsPerBlock(params(g)) : 1, isMsg3(g) ? 1 : repeated(g).count,
  ].join();
  // The default tables have one transmission in every row.
  const inDefault = (g: OneGrant) => {
    const plain = g.data.type !== "PUSCH" || (!isRepetitionB(params(g)) && slotsPerBlock(params(g)) === 1);
    return (plain && repeated(g).count === 1) || isMsg3(g) ? defaultRow(config, g, muxPattern) : -1;
  };
  const first = new Map<string, OneGrant>();
  for (const g of grants) if (!first.has(dciFormat(g.pdcch))) first.set(dciFormat(g.pdcch), g);
  return {
    first,
    ownFallback: grants.some((g) => FALLBACK.includes(dciFormat(g.pdcch)) && !inCommonSpace(g)),
    format: (g) => {
      const id = `${dciFormat(g.pdcch)}|${part(g)}`;
      return of(formats, id, () => formatConfig(config, grants.filter((x) => `${dciFormat(x.pdcch)}|${part(x)}` === id), repeated));
    },
    timeRow: (g) => {
      const table = of(tables, part(g), () => {
        const peers = grants.filter((x) => part(x) === part(g));
        return peers.every((x) => inDefault(x) >= 0) ? null : [...new Set(peers.map(timeOf))];
      });
      if (!table) return { row: inDefault(g), rows: 16, configured: false };
      return { row: table.indexOf(timeOf(g)), rows: table.length, configured: true };
    },
    repeated,
    hopRow: (g, size) => {
      const offsets = (x: OneGrant) => [repeated(x).hops].flatMap((way) => (way ? [hopOffset(way, size)] : []));
      return of(hops, part(g), () => [...new Set(grants.filter((x) => part(x) === part(g)).flatMap(offsets))]).indexOf(offsets(g)[0]);
    },
  };
}

interface Described {
  config: WaveformConfig;
  devices: Map<number, Device>;
}
const described = new WeakMap<object, Described>();

/** SIB1 comes before any RRC message, so its time allocation is always from a default table. */
const isSib1 = (g: OneGrant) =>
  rntiType(params(g)) === "SI-RNTI" && String(g.pdcch.params.searchSpaceType) === "common-Type0";

function deviceOf(config: WaveformConfig, context: GrantContext, g: OneGrant): Device {
  const repeated = repetitionsIn(config, context.slots);
  const alone = () => describeDevice(config, [g], repeated, context.muxPattern);
  if (!context.slots || isSib1(g)) return alone();
  const { all } = grantLinks(context.slots);
  let cached = described.get(all);
  if (cached?.config !== config) described.set(all, (cached = { config, devices: new Map() }));
  // What is not for one device or service alone follows pdsch-ConfigCommon, which they all share.
  const who = audience(g);
  let device = cached.devices.get(who);
  if (!device) {
    const own = all.filter((x) => audience(x) === who && !isSib1(x));
    cached.devices.set(who, (device = describeDevice(config, own, repeated, context.muxPattern)));
  }
  // System information that follows from the SI configuration is not among the grants.
  return device.first.has(dciFormat(g.pdcch)) ? device : alone();
}

/** A row of pdsch-TimeDomainAllocationList or pusch-TimeDomainAllocationList. */
export interface TimeRow {
  /** K0 or K2. */
  k: number;
  mappingType: string;
  startSymbol: number;
  numSymbols: number;
}

/**
 * The time allocation list that pdsch-ConfigCommon or pusch-ConfigCommon of a bandwidth part needs to have for the
 * grants in it that come before any configuration of a device's own. Null if a default table does.
 */
export function commonTimeRows(config: WaveformConfig, context: GrantContext, type: "PDSCH" | "PUSCH", bwpId: string): TimeRow[] | null {
  const own = grantLinks(context.slots ?? []).all.filter((g) => g.data.type === type && g.data.bwpId === bwpId && !isSib1(g));
  const first = own.find((g) => (type === "PDSCH" ? audience(g) === -1 : isMsg3(g)) && deviceOf(config, context, g).timeRow(g).configured);
  if (!first) return null;
  const rows: TimeRow[] = [];
  for (const g of own.filter((x) => audience(x) === audience(first))) {
    const { data, k } = g;
    rows[deviceOf(config, context, g).timeRow(g).row] = { k, mappingType: String(params(g).mappingType ?? "A"), startSymbol: data.startSymbol, numSymbols: data.numSymbols };
  }
  return rows;
}

// ---- The fields of a grant ----

class Fields {
  list: DciField[] = [];
  problems: Dci["problems"] = [];
  add(field: string, value: string | number, bits: number, raw = Number(value)) {
    this.list.push({ field, value: String(value), bits, raw });
  }
  problem(field: string, message: string) {
    this.problems.push({ field, message });
  }
  get size() {
    return this.list.reduce((n, f) => n + (f.bits ?? 0), 0);
  }
  /** Zeros at the end, up to a size. */
  pad(size: number) {
    if (size > this.size) this.add("Padding", 0, size - this.size);
  }
}

const FD = "Freq-domain resource assignment";
const TD = "Time-domain resource assignment";

/** The bandwidth part that a channel of a grant is in, and how the DCI names it among those of its device. */
function bwpField(bwps: Bwp[], data: ChannelAllocation) {
  const link = data.type === "PUSCH" ? "UL" : "DL";
  const bwp = bwpForAllocation(bwps, data.bwpId, link);
  const parts = bwps.filter((b) => b.link === link);
  // BWP#0 is the initial one; the rest keep the order they were configured in.
  // With more than three configured, code point 0 is the first of *those*.
  const ordered = [...parts.filter((b) => b.isInitial), ...parts.filter((b) => !b.isInitial)];
  const id = Math.max(0, ordered.findIndex((b) => b.id === bwp?.id));
  return { bwp, bits: bwpIndicatorBits(parts.length), index: parts.length > 4 ? Math.max(0, id - 1) : id };
}

/**
 * A type 1 assignment. The fallback formats of a device with too many DCI sizes
 * count in steps of K (TS 38.214 §5.1.2.2.2, §6.1.2.2.2), and formats 0_2 and
 * 1_2 in groups of resource blocks.
 */
function type1(f: Fields, startRb: number, numRb: number, size: number, units?: [start: number, length: number][]) {
  if (!units) return { units: size, riv: computeRIV(size, startRb, numRb), text: `RB ${startRb}+${numRb}` };
  const from = units.findIndex(([start]) => start === startRb);
  const to = units.findIndex(([start, length]) => start + length === startRb + numRb);
  if (from < 0 || to < 0) {
    const [end, most] = [units.reduce((n, [start, length]) => Math.max(n, start + length), 0), Math.max(...units.map((u) => u[1]))];
    const beyond = startRb < 0 || startRb + numRb > end;
    const why = beyond ? `This DCI can only assign RBs 0 to ${end - 1} of those it counts` : `The DCI counts resource blocks in groups of ${most} here`;
    f.problem("rbStart/rbSize", `${why}, and RBs ${startRb} to ${startRb + numRb - 1} are not ${beyond ? "all among them" : "whole groups"}.`);
    return { units: units.length, riv: 0, text: beyond ? "out of reach" : "not whole groups" };
  }
  return { units: units.length, riv: computeRIV(units.length, from, to - from + 1), text: `group ${from}+${to - from + 1}` };
}

interface Layout {
  /** The fallback format takes its size from the initial BWP (§7.3.1.0, step 4A). */
  initial?: boolean;
  /** Bits of the frequency assignment of format 0_0, when they are cut. */
  assignmentBits?: number;
}

function fieldsOf(config: WaveformConfig, bwps: Bwp[], context: GrantContext, device: Device, g: OneGrant, layout: Layout): Fields {
  const f = new Fields();
  const { pdcch } = g;
  const uplink = g.data.type === "PUSCH";
  const part = bwpField(bwps, g.data);
  const { bits: bwpBits, index: bwpIndex } = part;
  // Of MBS, everything counts from the CFR.
  const { bwp, pdsch: data } = uplink ? { bwp: part.bwp, pdsch: g.data } : inCfr(bwps, g.data, context);
  const p = data.params;
  const format = dciFormat(pdcch);
  const fallback = FIXED_FIELDS.includes(format);
  const compact = format === "0_2" || format === "1_2";
  const rrc = device.format(g);
  const mapping = pdschMapping(g.data, pdcch, bwps, context);
  const common = uplink ? fallback && inCommonSpace(g) : isCommonGrant(pdcch);
  const active = bwp?.numRb ?? config.nRB;
  const bwpCrb = (config.offsetToCarrier ?? 0) + (bwp?.startRb ?? 0);
  const initial = uplink ? initialUlSize(config, bwps) : initialDlSize(config, bwps, context);
  const harq = Number(p.harqProcess ?? 0);
  const mbs = !uplink && format.startsWith("4_");
  const { count, hops } = device.repeated(g);

  /** Resource allocation type 2: which interlaces, and unless the PDCCH decides, which RB sets (TS 38.214 §6.1.2.2.3). */
  const interlaced = () => {
    const chosen = interlacesOf(p);
    const { value, bits } = interlaceField(chosen, bwp?.mu ?? config.mu);
    if (value === null) f.problem("interlaces", chosen.length ? `No value of the DCI stands for interlaces ${chosen.join(", ")} at 15 kHz: they follow each other or are a set of TS 38.214 Table 6.1.2.2.3-1.` : "The PUSCH has no interlace.");
    if (hops) f.problem("frequencyHopping", "An interlaced PUSCH does not hop, so its transmissions are in the same RB sets (TS 38.214 §6.3).");
    const sets = rbSetsInBwp(config, bwp);
    const taken = sets.flatMap((s, i) => (s.start < data.startRb + data.numRb && s.start + s.size > data.startRb ? [i] : []));
    const setBits = common ? 0 : fdRaBitsType1(sets.length);
    const riv = computeRIV(sets.length, taken[0] ?? 0, Math.max(1, taken.length));
    const where = common ? "in the PDCCH's RB set" : `RB set ${taken.join(", ")}`;
    f.add(FD, `interlace ${chosen.join(", ")}, ${where}`, bits + setBits, (value ?? 0) * 2 ** setBits + (common ? 0 : riv));
  };

  const assignment = () => {
    if (isInterlaced(data)) return interlaced();
    const start = (hops ? hops[0] : data.startRb) - (uplink ? 0 : mapping.coresetStart);
    let size = active;
    let units: [number, number][] | undefined;
    if (common) size = initial;
    else if (mbs && fallback) {
      // TS 38.214 §5.1.2.2.3: the size is CORESET#0's, in steps that let it reach across the CFR.
      const step = active > initial ? [12, 10, 8, 6, 4, 2, 1].find((n) => n <= Math.floor(active / initial))! : 1;
      units = Array.from({ length: initial }, (_, i) => [i * step, step]);
    } else if (fallback && layout.initial) {
      // The largest of 1, 2, 4 and 8 that the active part has room for.
      const step = active > initial ? ([8, 4, 2].find((n) => n <= Math.floor(active / initial)) ?? 1) : 1;
      units = Array.from({ length: initial }, (_, i) => [i * step, step]);
    } else if (compact) {
      const group = Number(pdcch.params.dciGranularity ?? 1);
      const head = group - (bwpCrb % group);
      units = Array.from({ length: Math.ceil((active + (bwpCrb % group)) / group) }, (_, i) => {
        const from = i === 0 ? 0 : head + (i - 1) * group;
        return [from, Math.min(active, head + i * group) - from];
      });
    }
    const one = type1(f, start, data.numRb, size, units);
    const oneBits = layout.assignmentBits ?? fdRaBitsType1(one.units);
    const [some0, some1] = fallback ? [false, true] : rrc.types;
    const bitmap = isType0(data) || some0 ? rbgBitmap(data, bwpCrb, active) : [];
    const groups = some0 ? rbgs(bwpCrb, active, Number(p.rbgConfig ?? 1)).length : 0;
    const width = Math.max(some1 ? oneBits : 0, groups);
    // With both types in use, the first bit tells them apart.
    const flag = some0 && some1 ? 1 : 0;
    if (isType0(data) && !fallback) {
      f.add(FD, `RBG bitmap ${bitmap.join("")}`, width + flag, bitmap.reduce((acc, b) => acc * 2 + b, 0));
      return;
    }
    let value = one.riv;
    let hop = "";
    let room = oneBits;
    if (hops) {
      const row = device.hopRow(g, active);
      const hopBits = active < 50 ? 1 : 2;
      room -= hopBits;
      if (row >= 2 ** hopBits) f.problem("frequencyHopping", `A device has at most ${2 ** hopBits} hopping offsets in a bandwidth part of ${active} RBs (TS 38.214 §6.3.1), and its grants use more.`);
      value += row * 2 ** room;
      hop = `, hop offset ${hopOffset(hops, active)} in row ${row}`;
    }
    if (one.riv >= 2 ** room) f.problem("rbStart/rbSize", `The assignment (RIV ${one.riv}) does not fit the ${room} bits that DCI format ${format} has for it.`);
    f.add(FD, `RIV ${one.riv} (${one.text}${hop})`, width + flag, value + flag * 2 ** width);
  };

  const time = () => {
    const { row, rows, configured } = device.timeRow(g);
    if (configured && isSib1(g)) f.problem("TimeDomainAllocationList", "SIB1 is always at a time that a default table has (TS 38.214 Table 5.1.2.1.1-1).");
    const most = uplink && !fallback ? 64 : 16;
    if (rows > most) f.problem("TimeDomainAllocationList", `The grants of ${isDedicated(g) ? `RNTI ${rntiOf(g)}` : (mbsService(p) ?? "the common RNTIs")} need ${rows} different time allocations, and a device has at most ${most} (TS 38.331).`);
    const later = g.k > 0 ? `, ${g.k} slot${g.k > 1 && uplink ? "s" : ""} later` : "";
    const where = configured ? ` of a configured list of ${rows}` : "";
    const length = nominalSymbols(data);
    const what = isRepetitionB(p) ? `S ${data.startSymbol}, L ${length}` : `SLIV ${computeSLIV(data.startSymbol, length)}`;
    const slots = uplink ? slotsPerBlock(p) : 1;
    const times = `${slots > 1 ? `, over ${slots} slots` : ""}${count !== 1 ? `, ${count ?? "too many"} times` : ""}`;
    f.add(TD, `row ${row}${where} → ${what} (sym ${data.startSymbol}+${length}${later}${times})`, fallback ? 4 : ceilLog2(rows), row);
  };

  const codeword = (cw: number, suffix = "", rvBits = 2) => {
    // A codeword that is not sent: TS 38.214 §5.1.3.2.
    const sent = cw < codewordsOf(g);
    const { mcs, ndi, rv } = sent ? codewordParams(data, cw) : { mcs: 26, ndi: false, rv: 1 };
    const { qm, codeRate } = mcsInfo(mcs, String(p.mcsTable ?? "64QAM"), mcsOptions(data));
    f.add(`Modulation and coding scheme${suffix}`, sent ? `${mcs} · ${modulationName(qm)} · R=${codeRate.toFixed(3)}` : `${mcs} (not sent)`, 5, mcs);
    f.add(`New data indicator${suffix}`, ndi ? 1 : 0, 1);
    f.add(`Redundancy version${suffix}`, rvBits === 1 ? `${rv === 3 ? 1 : 0} (rv ${rv})` : rv, rvBits, rvBits === 1 ? Number(rv === 3) : rvBits ? rv : 0);
  };
  const vrb = () => {
    const on = mapping.transType.startsWith("interleaved");
    f.add("VRB-to-PRB mapping", on ? "1 (interleaved)" : "0 (non-interleaved)", 1, on ? 1 : 0);
  };
  const feedback = () => {
    if (!mbs) f.add("TPC command for PUCCH", 0, 2);
    f.add("PUCCH resource indicator", 0, 3);
    f.add("PDSCH-to-HARQ feedback timing", "0 (K1 index)", 3, 0);
  };
  const process = () => {
    // Five bits come with 32 processes, and only the formats that RRC configures can have them.
    if ((fallback || mbs) && harq > 15) f.problem("harqProcess", `DCI format ${format} has four bits for the HARQ process, so it goes up to 15 (TS 38.212 §7.3.1).`);
    f.add("HARQ process number", harq, compact ? rrc.harqBits : !fallback && !mbs && rrc.harqBits > 4 ? 5 : 4);
  };
  /** A bit for each group of rate-match patterns the device has here, the first one's in front. */
  const indicator = () => {
    const groups = groupsOf(patternsKnownTo(config, bwps, g.data));
    const on = groupsTurnedOn(g.data).filter((group) => groups.includes(group));
    const value = groups.reduce((bits, group) => 2 * bits + Number(on.includes(group)), 0);
    f.add("Rate matching indicator", groups.length ? `${value} (${on.length ? `keeps off group ${on.join(" and ")}` : "keeps off neither group"})` : 0, groups.length, value);
  };
  const channelAccess = () => {
    const mode = accessMode(config);
    const access = grantAccess(config, p);
    if (!access) return;
    const field = uplink && !fallback ? "ChannelAccess-CPext-CAPC" : "ChannelAccess-CPext";
    if (fallback || mode === "semiStatic") {
      // The tables that are the same for everyone: TS 38.212 Tables 7.3.1.1.1-4 to -4B.
      const value = mode === "dynamic" ? FALLBACK_ACCESS.indexOf(access.value) : access.index;
      if (value < 0) f.problem("channelAccess", `DCI format ${format} can only say ${FALLBACK_ACCESS.join(", ")} here, not ${access.value} (TS 38.212 Table 7.3.1.1.1-4).`);
      f.add(field, `${Math.max(0, value)} (${access.label})`, 2, Math.max(0, value));
      return;
    }
    const entry = accessEntry(config, p, uplink);
    const row = rrc.access.indexOf(entry);
    const priority = uplink && mode === "dynamic" ? `, priority class ${p.accessPriority ?? 1}` : "";
    f.add(field, `row ${row} of ${rrc.access.length} → entry ${entry} (${access.label}${priority})`, ceilLog2(rrc.access.length), row);
  };
  const ports = () => {
    const dmrs = uplink ? puschDmrs(p) : pdschDmrs(p);
    const present = !compact || rrc.ports;
    const names = dmrs.ports.map((q) => (uplink ? 0 : 1000) + q).join(", ");
    const value = dmrs.row
      ? `${dmrs.row.value} (port ${names}${dmrs.row.nScid === undefined ? "" : `, n_SCID ${dmrs.row.nScid}`}; ${dmrs.cdmGroups} CDM group(s) w/o data)`
      : "no table row describes these ports";
    f.add("Antenna port(s)", value, present ? rrc.portBits : 0, dmrs.row?.value ?? 0);
  };

  // ---- Uplink: §7.3.1.1 ----
  if (uplink) {
    f.add("Identifier for DCI formats", "0 (UL)", 1, 0);
    if (!fallback) f.add("Bandwidth part indicator", bwpIndex, bwpBits);
    assignment();
    time();
    if (fallback || rrc.hopping) f.add("Frequency hopping flag", hops && !isInterlaced(data) ? 1 : 0, 1);
    codeword(0, "", compact ? rrc.rvBits : 2);
    if (isMsg3(g) && count !== null && count > 1) {
      // The first two bits of the MCS give K, for a device that asked for repetitions (TS 38.214 Table 6.1.2.1-1A, §6.1.4.1).
      const mcs = f.list.find((x) => x.field === "Modulation and coding scheme")!;
      mcs.raw = 8 * (count - 1) + Number(p.mcs ?? 0);
      mcs.value = `${mcs.raw} (${count} repetitions, MCS ${mcs.value})`;
    }
    process();
    if (format === "0_1") {
      // The total number of HARQ-ACK bits, counted modulo 4 (TS 38.213 Table 9.1.3-2). 4 also stands for none.
      const acks = p.uciOnPusch ? Number(p.harqAckBitLen ?? 0) : 0;
      f.add("1st downlink assignment index", acks ? `${(acks - 1) % 4} (${acks} HARQ-ACK bits)` : "3 (no HARQ-ACK)", 2, acks ? (acks - 1) % 4 : 3);
    }
    f.add("TPC command for scheduled PUSCH", 0, 2);
    if (fallback) {
      channelAccess();
      return f;
    }

    const layers = Number(p.numLayers ?? 1);
    if (String(p.txScheme ?? "nonCodebook") === "codebook") {
      const order = precoderOrder(p, rrc.maxRank);
      const row = order.findIndex(([rank, tpmi]) => rank === layers && tpmi === Number(p.tpmi ?? 0));
      f.add("Precoding information and number of layers", puschAntennaPorts(p) > 1 ? `${row} (${layers} layer(s), TPMI ${p.tpmi ?? 0})` : "single port", rrc.precoderBits, Math.max(0, row));
    } else {
      // As many SRS resources as the device ever has layers; a PUSCH takes the first ones (Tables 7.3.1.1.2-28 to -31).
      const choose = (n: number, k: number): number => (k === 0 ? 1 : (choose(n, k - 1) * (n - k + 1)) / k);
      const sets = Array.from({ length: rrc.maxRank }, (_, i) => choose(rrc.maxRank, i + 1));
      const row = sets.slice(0, layers - 1).reduce((a, b) => a + b, 0);
      f.add("SRS resource indicator", `${row} (${layers} resource(s))`, ceilLog2(sets.reduce((a, b) => a + b, 0)), row);
    }
    ports();
    if (!compact) f.add("SRS request", 0, 2);
    if (rrc.csi) f.add("CSI request", hasCsi(g) ? 1 : 0, 1);
    if (rrc.ptrs && rrc.maxRank > 1) f.add("PTRS-DMRS association", p.ptrsEnabled ? Number(p.ptrsAssociation ?? 0) : 0, 2);
    if (!p.transformPrecoding && (!compact || rrc.scid)) f.add("DMRS sequence initialization", Number(p.nSCID ?? 0), 1);
    f.add("UL-SCH indicator", puschCarriesData(p) ? 1 : 0, 1);
    channelAccess();
    if (rrc.priority) f.add("Priority indicator", Number(p.priorityIndex ?? 0), 1);
    return f;
  }

  // ---- Downlink: §7.3.1.2 ----
  const scaling = { 1: 0, 0.5: 1, 0.25: 2 }[Number(p.tbsScaling ?? 1)] ?? 0;
  const reserved = reservedBits(config);
  const mcsOnly = () => {
    const { mcs } = codewordParams(data, 0);
    const { qm, codeRate } = mcsInfo(mcs, String(p.mcsTable ?? "64QAM"));
    f.add("Modulation and coding scheme", `${mcs} · ${modulationName(qm)} · R=${codeRate.toFixed(3)}`, 5, mcs);
  };
  if (format === "1_0") {
    // §7.3.1.2.1. The four layouts are the same length for one CORESET#0 size, so
    // a UE blind-decodes once and reads the fields by the RNTI that unmasked the CRC.
    switch (rntiType(p)) {
      case "SI-RNTI": {
        const message = Number(p.systemInformationIndicator ?? 0);
        assignment();
        time();
        vrb();
        mcsOnly();
        f.add("Redundancy version", codewordParams(data, 0).rv, 2);
        f.add("System information indicator", message ? "1 (SI message)" : "0 (SIB1)", 1, message);
        f.add("Reserved bits", 0, 15 + reserved);
        return f;
      }
      case "P-RNTI":
        f.add("Short messages indicator", "01 (scheduling information only)", 2, 1);
        f.add("Short messages", "0 (reserved)", 8, 0);
        assignment();
        time();
        vrb();
        mcsOnly();
        f.add("TB scaling", String(p.tbsScaling ?? 1), 2, scaling);
        f.add("Reserved bits", 0, 6 + reserved);
        return f;
      case "RA-RNTI":
      case "MsgB-RNTI":
        assignment();
        time();
        vrb();
        mcsOnly();
        f.add("TB scaling", String(p.tbsScaling ?? 1), 2, scaling);
        f.add("Reserved bits", 0, 16 + reserved);
        return f;
      default:
        f.add("Identifier for DCI formats", "1 (DL)", 1, 1);
        assignment();
        time();
        vrb();
        codeword(0);
        process();
        f.add("Downlink assignment index", 0, 2);
        feedback();
        channelAccess();
        if (common && reserved > accessBits(config)) f.add("Reserved bits", 0, reserved);
        return f;
    }
  }

  if (mbs) {
    // §7.3.1.5. Formats 4_0 and 4_1 are as long as 1_0 in a common search space.
    assignment();
    time();
    if (fallback || rrc.interleaver) vrb();
    if (format === "4_0") {
      mcsOnly();
      f.add("Redundancy version", codewordParams(data, 0).rv, 2);
      if (rntiType(p) === "MCCH-RNTI") f.add("MCCH change notification", Number(p.mcchChange ?? 0), 2);
      else f.add("Reserved bits", 0, 2);
      f.add("Reserved bits", 0, 14);
      return f;
    }
    if (!fallback) indicator();
    if (!fallback) f.add("ZP CSI-RS trigger", zpCsiRsTrigger(p), ceilLog2(1 + rrc.zpSets));
    if (rrc.codewords > 1 && !fallback) for (let cw = 0; cw < rrc.codewords; cw++) codeword(cw, ` (CW${cw})`);
    else codeword(0);
    process();
    f.add("Downlink assignment index", 0, 2);
    feedback();
    if (fallback) {
      f.add("Reserved bits", 0, 3);
      return f;
    }
    ports();
    f.add("Transmission configuration indication", Number(p.tciState ?? 0), 3);
    f.add("DMRS sequence initialization", Number(p.nSCID ?? 0), 1);
    const size = Number(pdcch.params.dciSize ?? 0);
    if (size && f.size > size) f.problem("sizeDCI-4-2", `The fields of this DCI format 4_2 need ${f.size} bits, more than the ${size} it is configured to have (TS 38.331).`);
    f.pad(size);
    return f;
  }

  f.add("Identifier for DCI formats", "1 (DL)", 1, 1);
  if (!compact) f.add("Carrier indicator", "0 (no cross-carrier scheduling)", 0, 0);
  f.add("Bandwidth part indicator", `${bwpIndex}${bwpBits === 0 ? " (single BWP)" : ""}`, bwpBits, bwpIndex);
  assignment();
  time();
  if (rrc.interleaver) vrb();
  indicator();
  // ⌈log2(n+1)⌉ bits for n aperiodic zero-power resource sets.
  f.add("ZP CSI-RS trigger", zpCsiRsTrigger(p), ceilLog2(1 + rrc.zpSets));
  if (compact) {
    if (codewordsOf(g) > 1) f.problem("numLayers", "DCI format 1_2 schedules one transport block, so at most four layers (TS 38.212 §7.3.1.2.3).");
    codeword(0, "", rrc.rvBits);
    process();
  } else {
    for (let cw = 0; cw < rrc.codewords; cw++) codeword(cw, ` (CW${cw})`);
    process();
    f.add("Downlink assignment index", 0, 2);
  }
  feedback();
  ports();
  const tci = Number(p.tciState ?? 0);
  if (!compact || rrc.tci) f.add("Transmission configuration indication", tci, 3);
  if (!compact) f.add("SRS request", 0, 2);
  if (!compact || rrc.scid) f.add("DMRS sequence initialization", Number(p.nSCID ?? 0), 1);
  channelAccess();
  return f;
}

// ---- Size alignment (§7.3.1.0) ----

interface Sizes {
  /** Formats 0_0 and 1_0 in the device's own search space. */
  fallback: number;
  initial: boolean;
  /** The other formats it is sent. */
  others: Map<string, number>;
}

/** What the sizes of a device's DCIs become. It is taken to look for the formats that the waveform sends it. */
function alignedSizes(config: WaveformConfig, bwps: Bwp[], context: GrantContext, device: Device, g: OneGrant): Sizes {
  const size = (link: "DL" | "UL", id: string | undefined) => bwpForAllocation(bwps, id, link)?.numRb ?? config.nRB;
  const uplink = [...device.first.values()].find((x) => x.data.type === "PUSCH");
  const activeUl = size("UL", (g.data.type === "PUSCH" ? g : uplink)?.data.bwpId);
  const activeDl = size("DL", g.pdcch.bwpId);
  const common = commonDciSize(config, bwps, context);
  // An interlaced assignment is always shorter than the one of format 1_0, whose size then counts.
  const access = accessBits(config);
  let fallback = Math.max(FIXED_BITS["1_0"] + fdRaBitsType1(activeDl), FIXED_BITS["0_0"] + (uplink && isInterlaced(uplink.data) ? 0 : fdRaBitsType1(activeUl))) + access;
  const others = new Map<string, number>();
  for (const [format, x] of device.first) {
    if (!FALLBACK.includes(format)) others.set(format, Math.max(12, fieldsOf(config, bwps, context, device, x, {}).size));
  }
  // Every device looks for its C-RNTI in the common search spaces too (TS 38.213
  // §10.1), so the limit of three sizes with a C-RNTI is always the tighter one.
  const tooMany = () => new Set([common, ...(device.ownFallback ? [fallback] : []), ...others.values()]).size > 3;
  // Step 2.
  const padded = ["0_1", "1_1"].filter((format) => device.ownFallback && others.get(format) === fallback);
  const widen = (formats: string[], by: number) => formats.forEach((x) => others.set(x, others.get(x)! + by));
  widen(padded, 1);
  if (!tooMany()) return { fallback, initial: false, others };
  // Step 4.
  widen(padded, -1);
  fallback = FIXED_BITS["1_0"] + fdRaBitsType1(initialDlSize(config, bwps, context)) + access;
  for (const pair of [["0_2", "1_2"], ["0_1", "1_1"]]) {
    if (!tooMany() || !pair.every((format) => others.has(format))) continue;
    const most = Math.max(...pair.map((format) => others.get(format)!));
    pair.forEach((format) => others.set(format, most));
  }
  return { fallback, initial: true, others };
}

/**
 * Formats of one device that end up the same size, though the size is all that
 * tells them apart: it is not expected to cope with that (end of §7.3.1.0).
 */
export function confusedFormats(config: WaveformConfig, everyBwp: Bwp[], context: GrantContext, g: OneGrant): string[] {
  const bwps = bwpsFor(config, everyBwp, g.data, g.pdcch);
  const device = deviceOf(config, context, g);
  const format = dciFormat(g.pdcch);
  if (!isDedicated(g) || FALLBACK.includes(format)) return [];
  const { fallback, others } = alignedSizes(config, bwps, context, device, g);
  const own = others.get(format);
  const link = format[0];
  return [
    ...[...others].filter(([other, size]) => other !== format && other[0] === link && size === own).map(([other]) => other),
    ...(device.ownFallback && fallback === own ? [`${link}_0`] : []),
  ];
}

// ---- DCIs ----

function finish(f: Fields, format: string, rnti: number, kind: string, remarks: DciField[] = []): Dci {
  // §7.3.1: a payload has 12 bits at least.
  f.pad(12);
  const bits = f.list.map((x) => toBits(x.raw ?? 0, x.bits ?? 0)).join("");
  const label = `${FIXED_RNTIS[rnti] ?? kind} (0x${rnti.toString(16).toUpperCase().padStart(4, "0")})`;
  // Informational trailers — not part of the payload, so they carry no width.
  const fields = [
    ...f.list,
    { field: "CRC scrambled by", value: label },
    { field: "Payload size", value: `${bits.length} bits + 24 CRC` },
    ...remarks,
  ];
  return { format, fields, sizeBits: bits.length, bits, rnti, problems: f.problems };
}

/** The DCI that schedules a PDSCH or PUSCH `k` slots after its PDCCH. */
export function dciForGrant(
  config: WaveformConfig,
  pdcch: ChannelAllocation,
  data: ChannelAllocation,
  everyBwp: Bwp[] = [],
  context: GrantContext = {},
  k = 0,
): Dci {
  // The DCI is written for a device that knows its own bandwidth parts and no others.
  const bwps = bwpsFor(config, everyBwp, data, pdcch);
  const g: OneGrant = { data, pdcch, k };
  const ctx = { offsetToCarrier: config.offsetToCarrier, ...context };
  const device = deviceOf(config, ctx, g);
  const format = dciFormat(pdcch);
  const fallback = FALLBACK.includes(format);
  const layout: Layout = {};
  let size = 0;
  if (isDedicated(g)) {
    if (fallback && inCommonSpace(g)) size = commonDciSize(config, bwps, ctx);
    else {
      const sizes = alignedSizes(config, bwps, ctx, device, g);
      layout.initial = sizes.initial;
      size = fallback ? sizes.fallback : (sizes.others.get(format) ?? 0);
    }
    // Only format 0_0 is ever cut: its assignment loses its first bits.
    if (format === "0_0") {
      const units = inCommonSpace(g) || layout.initial ? initialUlSize(config, bwps) : (bwpField(bwps, data).bwp?.numRb ?? config.nRB);
      layout.assignmentBits = Math.min(fdRaBitsType1(units), size - FIXED_BITS["0_0"] - accessBits(config));
    }
  }
  const f = fieldsOf(config, bwps, ctx, device, g, layout);
  f.pad(size);
  const nPrb = allocatedPrbs(data, pdcch, bwps, ctx).length;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const tbs = Array.from({ length: codewordsOf(g) }, (_, cw) => computeTbs(data, cw, nPrb, nSym).tbs).join(" + ");
  const kind = data.type === "PUSCH" ? "C-RNTI" : rntiType(data.params);
  return finish(f, format, rntiOf(g), kind, [{ field: "TBS (est.)", value: `${tbs} bits` }]);
}

/**
 * What the formats that schedule nothing here are for: the RNTI, the name of each group of bits, the
 * most bits (§7.3.1.3, §7.3.1.4). Those for a sidelink are for one device, the others for a group.
 */
export const GROUP_FORMATS: Record<string, { rnti: string; block: string; maxBits: number; space?: string }> = {
  "2_0": { rnti: "SFI-RNTI", block: "Slot format indicator", maxBits: 128 },
  "2_1": { rnti: "INT-RNTI", block: "Pre-emption indication", maxBits: 126 },
  "2_2": { rnti: "TPC-PUSCH-RNTI or TPC-PUCCH-RNTI", block: "TPC block", maxBits: 140 },
  "2_3": { rnti: "TPC-SRS-RNTI", block: "SRS block", maxBits: 140 },
  "2_4": { rnti: "CI-RNTI", block: "Cancellation indication", maxBits: 126 },
  "2_5": { rnti: "AI-RNTI", block: "Availability indicator", maxBits: 128 },
  "2_6": { rnti: "PS-RNTI", block: "Wake-up block", maxBits: 140 },
  "2_7": { rnti: "PEI-RNTI", block: "Paging and TRS indication", maxBits: 43, space: "common-Type2A" },
  "3_0": { rnti: "SL-RNTI or SL-CS-RNTI", block: "Field", maxBits: 140, space: "ue-Specific" },
  "3_1": { rnti: "SL Semi-Persistent Scheduling V-RNTI", block: "Field", maxBits: 140, space: "ue-Specific" },
};

/**
 * What a PDCCH sends that follows from no grant: a DCI whose bits are written out, as groups of 0 and 1
 * with spaces between them, or no DCI at all.
 */
export function dciFromBits(config: WaveformConfig, pdcch: ChannelAllocation, everyBwp: Bwp[] = [], context: GrantContext = {}): Dci {
  const forRedCap = everyBwp.some((b) => b.id === pdcch.bwpId && isOnlyForRedCap(b));
  const bwps = forRedCap ? bwpsOfDevice(config, everyBwp, { redCap: true }) : everyBwp;
  const p = pdcch.params;
  const format = dciFormat(pdcch);
  // n_RNTI of the scrambling is 0 in a test model (TS 38.141-1 §4.9.2.3.1), and there is no CRC to mask.
  if (sendsTestBits(p)) return { format, fields: [], sizeBits: 0, bits: "", rnti: 0, problems: [] };
  const group = GROUP_FORMATS[format];
  const f = new Fields();
  const blocks = String(p.dciBits ?? "").trim().split(/\s+/).filter(Boolean);
  if (blocks.some((b) => /[^01]/.test(b))) f.problem("dciBits", "DCI bits are written with 0 and 1, and spaces between the blocks.");
  // Values of more than 53 bits would not survive as numbers, so a block goes in pieces.
  blocks.forEach((block, i) =>
    (block.match(/.{1,48}/g) ?? []).forEach((piece, j) =>
      f.add(`${group?.block ?? "Bits"} ${i + 1}${j ? " (more)" : ""}`, piece, piece.length, parseInt(piece, 2) || 0),
    ),
  );
  const most = group?.maxBits ?? 140;
  const common = commonDciSize(config, bwps, { offsetToCarrier: config.offsetToCarrier, ...context });
  // These have the size of format 1_0 in a common search space.
  const fixed = format === "2_2" || format === "2_3" || (FALLBACK.includes(format) && isCommonSearchSpace(String(p.searchSpaceType ?? "ue-Specific"))) ? common : 0;
  const size = fixed || Number(p.dciSize ?? 0);
  // Format 2_7 is not longer than 1_0 either (TS 38.213 §10.4A).
  const limit = fixed || (format === "2_7" ? Math.min(most, common) : most);
  if (f.size === 0) f.problem("dciBits", "This PDCCH has no bits to send.");
  if (f.size > limit) f.problem("dciBits", `DCI format ${format} has at most ${limit} bits here, and these are ${f.size} (TS 38.212 §7.3.1).`);
  else if (size > limit) f.problem("dciSize", `DCI format ${format} has at most ${limit} bits (TS 38.212 §7.3.1).`);
  else if (size && f.size > size) f.problem("dciSize", `The blocks have ${f.size} bits, more than the ${size} of the DCI.`);
  if (format === "2_1" && blocks.some((b) => b.length !== 14)) f.problem("dciBits", "Each pre-emption indication of DCI format 2_1 has 14 bits (TS 38.212 §7.3.1.3.2).");
  if (format === "2_2" && blocks.some((b) => b.length !== 2 && b.length !== 3)) f.problem("dciBits", "Each block of DCI format 2_2 has 2 bits, or 3 with a closed loop indicator (TS 38.212 §7.3.1.3.3).");
  f.pad(Math.min(size, limit));
  return finish(f, format, Number(p.dciRnti ?? 1), group?.rnti ?? "RNTI");
}
