// Configuration validation for an authored waveform.
//
// Every rule here is computable from the configuration alone — no IQ samples
// are involved. Rules are organised by the FAPI P7 PDU the offending field
// would map to, so a violation points at the thing a real L1 would reject.
//
// This is deliberately *not* signal analysis: EVM, PAPR, spectrum masks and
// decode round-trips need generated samples and belong to the backend.

import { isConfigured } from "./scrambling";
import { CHANNEL_PARAMS, resolveSpec } from "./channelParams";
import { allocationCarrierRb, bwpFitsCarrier, bwpForAllocation } from "./carrier";
import { constraintFor, rbGridOrigin, symbolWindow } from "./constraints";
import { csiRsAvoidedBy, csiRsPattern, csiRsProblems, csiRsSymbols, isZeroPower, patternElements, zpCsiRsTrigger } from "./csirs";
import { cdmGroupsOf, codewordsForLayers, layersPerCodeword, pdschDmrs, pdschDmrsProblem, ptrsSent, ptrsSubcarrier } from "./dmrs";
import { cellDmrsTypeAPosition } from "./fapi";
import {
  lteCarrierSpan, lteCrsKnownTo, lteCrsProblems, lteCrsRegions, MAX_LTE_CRS_PATTERNS,
} from "./lteCrs";
import {
  carrierMus, frequencyRange, scsKhz, slotFormat, slotsInPeriod, symbolsPerSlot, tddPeriodIsValid,
  tddPeriodsFit, type Mu, type TddPattern,
  slotsPerFrame, slotsPerSubframe, symbolStartKappa,
  isSharedFr1,
} from "./nr";
import { canExtendPrefix, EXTENSION_SYMBOLS, grantAccess, prefixExtension } from "./channelAccess";
import { coreset0In, coresetChoices, coresetProblems, deviceCoresetProblems, monitoringProblems } from "./coresets";
import { slotOccupancy, withDmrsPlaced } from "./occupancy";
import { prsProblems, prsSubcarriers, prsSymbols } from "./prs";
import {
  MAX_PUCCH_BITS,
  pucchFormat,
  pucchHopping,
  pucchLowPaprDmrs,
  pucchRbSizes,
  pucchRbsNeeded,
  pucchsAreOrthogonal,
  pucchSizes,
  pucchSymbolRange,
  pucchTimeDomainCodes,
  pucchUci,
} from "./pucch";
import {
  cgUciBits,
  codeBlockBits,
  isTransformPrecodingSize,
  otherHarqAckBits,
  type Piece,
  PTRS_GROUPS,
  puschCarriesData,
  puschCoherence,
  puschDmrs,
  puschDmrsIsScrambled,
  puschLowPaprDmrs,
  slotHops,
  puschPtrsPorts,
  transformPtrsPositions,
  uciCrcBits,
  uciPlaces,
  uciSizes,
  puschAntennaPorts,
} from "./pusch";
import {
  interlaceCount, interlacesOf, isInterlaced, nominalRbSets, rbSetProblems, rbSetsInBwp, SHARED_SPECTRUM_MHZ, uplinkRbSets,
} from "./rbSets";
import {
  bwpsOfDevice, initialBwp, isDedicated, isForRedCap, isOnlyForRedCap, redCapBandwidthMHz, redCapDownlinkBwps, redCapMaxLayers,
  redCapMaxRbs, ssbsKnownTo, type DeviceKind,
} from "./redcap";
import { dmrsSubcarriers, dmrsSymbolsFor, uciElements } from "./reMap";
import {
  hopsBetween, isRepetitionB, nominalRepetition, nominalSymbols, occasion, repetitionCount, rvAfter, slotsPerBlock, transmissionsOf,
} from "./repetition";
import {
  allocatedPrbs,
  allocatedVrbs,
  cceRegs,
  codewordParams,
  computeTbs,
  coresetRbs,
  dmrsRePerSymbol,
  hasWideDmrs,
  isCoreset0,
  avoidsCoreset,
  isCommonGrant,
  isType0,
  mcsInfo,
  pdcchRbs,
  pdcchPlaceOf,
  pdcchsCollide,
  pdschCapacity,
  pdschMapping,
  rbsLeftToPdcch,
  formatOf,
  rntiType,
} from "./scheduling";
import { confusedFormats, dciForGrant, dciFromBits, GROUP_FORMATS } from "./dci";
import { canSchedule, dciCount, dciRntis, dciFormat, type Grant, grantLinks, hasOwnBits, maxSlotOffset, schedulerOf, sendsTestBits } from "./grants";
import { cfrOf, hasOwnCfr, knowsCsiRs, knowsReservedResources, MBS_FORMATS, type MbsService, mbsService } from "./mbs";
import { isCommonSearchSpace, monitoredCces } from "./searchSpace";
import { sharingProblems, type SharedGrant } from "./sharing";
import { isPositioning, srsAreOrthogonal, srsFrequencyShift, srsHopCount, srsLines, srsPieces, srsSettings } from "./srs";
import { MAX_RATE_MATCH_PATTERNS, patternProblems, reservedBlocks, type RateMatchPattern } from "./rateMatch";
import { turnaroundProblems } from "./turnaround";
import { cellSsbs, cellSsbSymbolsInSlot, kSsbRange, SSB_PERIODICITIES, SSB_TIME_OFFSETS, ssbBlockedRbs, ssbCaseMu, ssbCases, ssbCountPerBurst, ssbExtent, ssbOccurrencesForSlot, ssbPlacesProblems, ssbPositionQcl, ssbSpansForSlot, ssbStartStep, type CellSsb, type SsbConfig } from "./ssb";
import {
  maxZeroCorrelationZone, onePerRbSet, prachFirstRb, prachOccasionsForSlot, prachSetups, prachSlotCount, prachSpansForSlot, prachTable, preambleOf, resolvePrach, shortSpacings,
  unusablePrachOccasions, type PrachSetup,
} from "./prach";
import { SSB_POWER_MAX_DBM, SSB_POWER_MIN_DBM } from "./power";
import { coreset0Index, coreset0Table } from "./coreset0";
import { builtSib1, withBuiltSib1, withRoomForSib1 } from "./sib1";
import { CORESET_0, coreset0Bwp, coreset0StartCrb, grantContext, MAX_SI_BITS, searchSpaceZeroIndex, siAllocationsInSlot, siInstancesForSlot } from "./si";
import { channelDef, type ChannelAllocation, type Link, type Slot, type Waveform, type WaveformConfig } from "./types";

export type Severity = "error" | "warning";

/** Which FAPI P7 PDU (or config message) the finding belongs to. */
export type FapiPdu =
  | "CONFIG.request"
  | "DL_TTI.request/PDCCH"
  | "DL_TTI.request/PDSCH"
  | "DL_TTI.request/SSB"
  | "DL_TTI.request/CSI-RS"
  | "DL_TTI.request/PRS"
  | "UL_TTI.request/PUSCH"
  | "UL_TTI.request/PUCCH"
  | "UL_TTI.request/PRACH"
  | "UL_TTI.request/SRS"
  | "TX_Data.request";

export interface Finding {
  severity: Severity;
  /**
   * Set when the configuration is legal and it is geniq that cannot produce it
   * yet (docs/conformance/known-gaps.md). Without it, an error means the 3GPP
   * specification rules the configuration out.
   */
  unbuilt?: true;
  pdu: FapiPdu;
  /** The parameter or field at fault, in spec naming where one exists. */
  field: string;
  message: string;
  /** Where it is, for navigation. */
  slotIndex?: number;
  allocationId?: string;
}

/** The PDU an allocation's findings belong to. */
function pduFor(a: ChannelAllocation): FapiPdu {
  switch (a.type) {
    case "PDCCH":
    case "PDCCH-DMRS":
      return "DL_TTI.request/PDCCH";
    case "PDSCH":
      return "DL_TTI.request/PDSCH";
    case "CSI-RS":
      return "DL_TTI.request/CSI-RS";
    case "PRS":
      return "DL_TTI.request/PRS";
    case "PUSCH":
      return "UL_TTI.request/PUSCH";
    case "PUCCH":
      return "UL_TTI.request/PUCCH";
    case "PRACH":
      return "UL_TTI.request/PRACH";
    case "SRS":
      return "UL_TTI.request/SRS";
    default:
      return "DL_TTI.request/SSB";
  }
}

interface Rect {
  startSymbol: number;
  numSymbols: number;
  startRb: number;
  numRb: number;
}

function overlaps(a: Rect, b: Rect): boolean {
  const symOverlap =
    Math.min(a.startSymbol + a.numSymbols, b.startSymbol + b.numSymbols) > Math.max(a.startSymbol, b.startSymbol);
  const rbOverlap = Math.min(a.startRb + a.numRb, b.startRb + b.numRb) > Math.max(a.startRb, b.startRb);
  return symOverlap && rbOverlap;
}

// ---- Carrier / CONFIG.request ----

/** What is wrong with the TDD patterns: the field and the reason (TS 38.213 §11.1). */
function validateTddPatterns({ tddPattern, tddPattern2, mu, cyclicPrefix }: WaveformConfig): [string, string][] {
  const out: [string, string][] = [];
  const nSym = symbolsPerSlot(cyclicPrefix);
  const check = (pattern: TddPattern, name: string) => {
    const { periodicityMs, nrofDownlinkSlots, nrofUplinkSlots, nrofDownlinkSymbols, nrofUplinkSymbols } = pattern;
    if (!tddPeriodIsValid(periodicityMs, mu)) {
      out.push(["dl-UL-TransmissionPeriodicity", `${name} cannot repeat every ${periodicityMs} ms at ${scsKhz(mu)} kHz (TS 38.213 §11.1).`]);
      return;
    }
    const total = slotsInPeriod(pattern, mu);
    const between = total - nrofDownlinkSlots - nrofUplinkSlots;
    const symbols = nrofDownlinkSymbols + nrofUplinkSymbols;
    if (between < 0) {
      out.push(["nrofDownlinkSlots/nrofUplinkSlots", `${name} has ${nrofDownlinkSlots} downlink and ${nrofUplinkSlots} uplink slots in a period of ${total}.`]);
    } else if (symbols > between * nSym || Math.max(nrofDownlinkSymbols, nrofUplinkSymbols) >= nSym) {
      out.push([
        "nrofDownlinkSymbols/nrofUplinkSymbols",
        between === 0
          ? `${name} has no slot left for its ${nrofDownlinkSymbols} downlink and ${nrofUplinkSymbols} uplink symbols.`
          : `${name} cannot have ${nrofDownlinkSymbols} downlink and ${nrofUplinkSymbols} uplink symbols: each is less than a slot of ${nSym}, and both fit in what the other slots leave.`,
      ]);
    }
  };
  check(tddPattern, tddPattern2 ? "The first TDD pattern" : "A TDD pattern");
  if (tddPattern2) check(tddPattern2, "The second TDD pattern");
  const periods = [tddPattern, tddPattern2].flatMap((p) => (p ? [p.periodicityMs] : []));
  if (!tddPeriodsFit(...periods)) {
    out.push(["dl-UL-TransmissionPeriodicity", `${periods.join(" and ")} ms ${periods.length > 1 ? "together do" : "does"} not divide 20 ms, so the pattern would not start with an even frame (TS 38.213 §11.1).`]);
  }
  return out;
}

/** What is sent while the same device receives, or too soon before or after (TS 38.211 §4.3.2, TS 38.213 §17.2). */
function validateTurnaround(wf: Waveform, slot: Slot): Finding[] {
  const count = (n: number) => `${n} symbol${n === 1 ? "" : "s"}`;
  return turnaroundProblems(wf, slot).map(({ up, what, sameDevice, gap, needs }) => {
    const fdd = wf.config.duplexMode === "FDD";
    const a = what === "SSB" ? "an SSB" : `a ${what}`;
    const where = gap < 0 ? `This ${up.type} is sent while ${a} is received`
      : gap === 0 ? `Nothing lies between ${a} and this ${up.type}` : `Only ${count(Math.floor(gap))} lie${Math.floor(gap) === 1 ? "s" : ""} between ${a} and this ${up.type}`;
    const why = gap < 0 && fdd ? `The device with RNTI ${Number(up.params.rnti ?? 1)} is half-duplex and cannot do both (TS 38.213 §17.2)`
      : `A device needs ${count(needs)} to change direction (TS 38.211 §4.3.2)`;
    const so = !sameDevice ? ", so they have to be for different devices" : what === "SSB" && gap >= 0 ? ". A half-duplex one sends this only if a DCI asks for it (TS 38.213 §17.2)" : "";
    return {
      pdu: pduFor(up), slotIndex: slot.index, allocationId: up.id, field: "StartSymbolIndex",
      severity: sameDevice && !(what === "SSB" && gap >= 0) ? "error" : "warning",
      message: `${where}. ${why}${so}.`,
    };
  });
}

function validateCarrier(wf: Waveform): Finding[] {
  const out: Finding[] = [];
  const { config } = wf;
  const cfg = (field: string, message: string, severity: Severity = "error"): Finding => ({
    severity,
    pdu: "CONFIG.request",
    field,
    message,
  });

  if (config.cyclicPrefix === "extended" && config.mu !== 2) {
    out.push(
      cfg(
        "cyclicPrefix",
        `Extended CP is only defined for µ=2 (60 kHz); this carrier is µ=${config.mu} (${scsKhz(config.mu)} kHz).`,
      ),
    );
  }
  const spacings = carrierMus(config.carrierFreqMHz);
  if (!spacings.includes(config.mu)) {
    out.push(
      cfg(
        "subcarrierSpacing",
        `A carrier at ${config.carrierFreqMHz} MHz (${frequencyRange(config.carrierFreqMHz)}) can have ` +
          `${spacings.map((mu) => `${scsKhz(mu)} kHz`).join(", ").replace(/, ([^,]*)$/, " or $1")}, not ${scsKhz(config.mu)} kHz (TS 38.104 §5.3.2).`,
      ),
    );
  }
  if (config.duplexMode === "TDD") out.push(...validateTddPatterns(config).map(([field, message]) => cfg(field, message)));
  if (config.pci < 0 || config.pci > 1007) {
    out.push(cfg("physCellId", `PCI ${config.pci} is outside the valid range 0–1007.`));
  }
  if (config.ssbPowerDbm < SSB_POWER_MIN_DBM || config.ssbPowerDbm > SSB_POWER_MAX_DBM) {
    out.push(
      cfg(
        "ss-PBCH-BlockPower",
        `SSB EPRE ${config.ssbPowerDbm} dBm is outside the valid range ` +
          `${SSB_POWER_MIN_DBM}..${SSB_POWER_MAX_DBM} dBm. Every other power parameter is a ratio ` +
          `relative to it, so nothing resolves to an absolute level.`,
      ),
    );
  }
  if (config.nRB < 1 || config.nRB > 275) {
    out.push(cfg("carrierBandwidth", `N_RB ${config.nRB} is outside the 1–275 common-grid range.`));
  }

  // Bandwidth parts
  if (wf.bwps.length === 0) {
    out.push(cfg("BWP", "No bandwidth parts configured — no channel can be placed."));
  }
  for (const b of wf.bwps) {
    if (!bwpFitsCarrier(b, config.nRB)) {
      out.push(
        cfg(
          "locationAndBandwidth",
          `BWP "${b.label}" spans RB ${b.startRb}–${b.startRb + b.numRb - 1}, outside the ${config.nRB}-RB carrier.`,
        ),
      );
    }
    // One that nothing is sent in only counts in the DCIs, whatever its spacing is.
    const other = b.mu !== config.mu ? `has ${scsKhz(b.mu)} kHz` : b.cyclicPrefix !== config.cyclicPrefix ? `has the ${b.cyclicPrefix} cyclic prefix` : null;
    const isUsed = () =>
      (wf.prach.enabled && b.link === "UL" && (b.isInitial || b.isRedCapInitial)) ||
      wf.slots.some((slot) => slot.allocations.some((a) => bwpForAllocation(wf.bwps, a.bwpId, channelDef(a.type).link) === b));
    if (other && isUsed()) {
      out.push(
        cfg(
          "subcarrierSpacing",
          `BWP "${b.label}" ${other} and channels in it, and the carrier has ${scsKhz(config.mu)} kHz with the ${config.cyclicPrefix} cyclic prefix. ` +
            "The specification allows both on one carrier. geniq cannot send channels in another numerology than the carrier's yet (GAP-53).",
          "error",
        ),
      );
    }
  }
  for (const link of ["DL", "UL"] as const) {
    if (!wf.bwps.some((b) => b.link === link)) {
      out.push(cfg("BWP", `No ${link} bandwidth part — ${link} channels cannot be placed.`, "warning"));
    }
  }

  return out;
}

// ---- Devices and their bandwidth parts ----

const LINKS: Link[] = ["DL", "UL"];
/** The first RNTI that no device can have as its C-RNTI (TS 38.321 Table 7.1-1). */
const FIRST_RESERVED_RNTI = 0xfff0;
const spanOf = (b: { startRb: number; numRb: number }) => `RB ${b.startRb}–${b.startRb + b.numRb - 1}`;
const isWithin = (inner: { startRb: number; numRb: number }, outer: { startRb: number; numRb: number }) =>
  inner.startRb >= outer.startRb && inner.startRb + inner.numRb <= outer.startRb + outer.numRb;

/** Which bandwidth parts devices can have been given: TS 38.213 §12, and §17.1 for RedCap ones. */
export function validateDevices(wf: Waveform): Finding[] {
  const { config, bwps } = wf;
  const { redCap } = config;
  const out: Finding[] = [];
  const report = (field: string, message: string, severity: Severity = "error") => out.push({ severity, pdu: "CONFIG.request", field, message });

  if (!redCap) {
    for (const b of bwps.filter(isOnlyForRedCap)) report("BWP", `BWP "${b.label}" is for RedCap devices, and no device here is one.`);
  } else {
    for (const rnti of redCap.rntis) {
      if (!Number.isInteger(rnti) || rnti < 1 || rnti >= FIRST_RESERVED_RNTI) {
        report("C-RNTI", `A RedCap device has a C-RNTI from 1 to ${FIRST_RESERVED_RNTI - 1}, not ${rnti} (TS 38.321 Table 7.1-1).`);
      }
    }
    for (const rnti of (redCap.halfDuplex ?? []).filter((x) => !redCap.rntis.includes(x))) {
      report("halfDuplexFDD-TypeA-RedCap", `RNTI ${rnti} is listed as half-duplex, and is not a RedCap device. In FDD every other device can send and receive at once.`);
    }
    const most = redCapMaxRbs(config);
    const limit = `RedCap devices have ${redCapBandwidthMHz(config)} MHz at most, which is ${most} RB (TS 38.306 §4.2.21.1)`;
    for (const link of LINKS) {
      const field = `initial${link === "DL" ? "Down" : "Up"}linkBWP-RedCap`;
      if (bwps.filter((b) => b.link === link && b.isRedCapInitial).length > 1) report(field, `RedCap devices have one initial ${link} bandwidth part, not several.`);
      const initial = initialBwp(bwps, link, true);
      if (initial && initial.numRb > most) {
        report(
          field,
          initial.isRedCapInitial
            ? `${limit}, and their initial ${link} bandwidth part has ${initial.numRb}.`
            : `${limit}, and the cell's initial ${link} bandwidth part has ${initial.numRb}. They need an initial one of their own (TS 38.213 §17.1).`,
        );
      }
    }
    for (const b of bwps) {
      const theirs = b.devices === "redcap" || (Array.isArray(b.devices) && b.devices.some((rnti) => redCap.rntis.includes(rnti)));
      if (theirs && !b.isInitial && !b.isRedCapInitial && b.numRb > most) report("locationAndBandwidth", `${limit}, and BWP "${b.label}" has ${b.numRb}.`);
    }
  }

  // In unpaired spectrum, bandwidth parts of both links with the same number belong together.
  if (config.duplexMode === "TDD" && (redCap || bwps.some((b) => b.devices))) {
    const listed = [...new Set(bwps.flatMap((b) => (Array.isArray(b.devices) ? b.devices : [])))];
    const kinds: DeviceKind[] = [{ redCap: false }, ...(redCap ? [{ redCap: true }] : []), ...listed.map((rnti) => ({ redCap: redCap?.rntis.includes(rnti) ?? false, rnti }))];
    const said = new Set<string>();
    for (const kind of kinds) {
      const own = bwpsOfDevice(config, bwps, kind);
      const [down, up] = LINKS.map((link) => own.filter((b) => b.link === link));
      down.forEach((dl, id) => {
        const ul = up[id];
        if (!ul || 2 * dl.startRb + dl.numRb === 2 * ul.startRb + ul.numRb || said.has(`${dl.id} ${ul.id}`)) return;
        said.add(`${dl.id} ${ul.id}`);
        const whose = kind.rnti !== undefined ? `the device with RNTI ${kind.rnti}` : kind.redCap ? "RedCap devices" : "normal devices";
        report(
          "locationAndBandwidth",
          `BWP "${dl.label}" (${spanOf(dl)}) and BWP "${ul.label}" (${spanOf(ul)}) are both number ${id} of ${whose}. In TDD they need the same centre frequency (TS 38.213 §${kind.redCap && id === 0 ? "17.1" : "12"}).`,
        );
      });
    }
  }

  if (redCap && wf.ssb.enabled) out.push(...validateRedCapSsb(wf));
  out.push(...validateOwnSsbs(wf));
  return out;
}

/** The SSBs of RedCap devices alone, by NonCellDefiningSSB of TS 38.331. */
function validateOwnSsbs(wf: Waveform): Finding[] {
  const { config, bwps, ssb } = wf;
  const { redCap } = config;
  if (!redCap?.ssbs?.length) return [];
  const out: Finding[] = [];
  const report = (field: string, message: string) => out.push({ severity: "error", pdu: "DL_TTI.request/SSB", field, message });
  if (!ssb.enabled) {
    report("nonCellDefiningSSB", "A bandwidth part of RedCap devices has an SSB of its own, and the cell has none. Theirs is described by how it differs from the cell's (TS 38.331).");
    return out;
  }
  const theirs = redCapDownlinkBwps(config, bwps, redCap);
  for (const [i, own] of redCap.ssbs.entries()) {
    const bwp = bwps.find((b) => b.id === own.bwpId);
    if (!bwp || !theirs.includes(bwp)) {
      report("nonCellDefiningSSB", `An SSB for RedCap devices is in ${bwp ? `BWP "${bwp.label}"` : "a bandwidth part that is not there"}, which none of them has.`);
      continue;
    }
    const name = `The SSB of BWP "${bwp.label}"`;
    if (redCap.ssbs.slice(0, i).some((x) => x.bwpId === own.bwpId)) report("nonCellDefiningSSB", `BWP "${bwp.label}" has several SSBs of its own, and can have one (TS 38.331).`);
    const placed = { ...ssb, startRb: own.startRb, kSsb: own.kSsb };
    out.push(...ssbPlaceProblems(config, placed, name));
    const blocks = ssbBlockedRbs(config, placed);
    if (!isWithin(blocks, bwp)) report("absoluteFrequencySSB", `${name} takes ${spanOf(blocks)}, and has to be inside ${spanOf(bwp)} (TS 38.331).`);
    if (own.periodicityMs !== undefined && !(SSB_PERIODICITIES.includes(own.periodicityMs) && own.periodicityMs > ssb.periodicityMs)) {
      report("ssb-Periodicity", `${name} is sent every ${own.periodicityMs} ms. It can have the period of the cell's, ${ssb.periodicityMs} ms, or a longer one of up to ${SSB_PERIODICITIES.at(-1)} ms (TS 38.331).`);
    }
    if (own.timeOffsetMs) {
      if (!SSB_TIME_OFFSETS.includes(own.timeOffsetMs)) {
        report("ssb-TimeOffset", `${name} can be ${SSB_TIME_OFFSETS.join(", ")} ms later than the cell's, not ${own.timeOffsetMs} (TS 38.331).`);
      } else if (config.duplexMode === "TDD" && own.timeOffsetMs % ssb.periodicityMs) {
        report("ssb-TimeOffset", `${name} is ${own.timeOffsetMs} ms later than the cell's. In TDD that is a multiple of the period of the cell's, ${ssb.periodicityMs} ms (TS 38.331).`);
      }
    }
  }
  return out;
}

/** Whether each device can have been given the CORESETs its PDCCHs are in. It could have been given others in between, so these are warnings. */
function validateCoresets(wf: Waveform): Finding[] {
  return deviceCoresetProblems(wf).map(({ slot, pdcch, message }) => ({
    severity: "warning", pdu: "DL_TTI.request/PDCCH", slotIndex: slot.index, allocationId: pdcch.id, field: "controlResourceSetId", message,
  }));
}

/** A RedCap device needs an SSB in the bandwidth part it is in, and with the cell's own also CORESET#0 (TS 38.213 §17.1). */
function validateRedCapSsb(wf: Waveform): Finding[] {
  const { config, bwps } = wf;
  const active = new Set(
    wf.slots.flatMap((slot) => slot.allocations.filter((a) => a.type === "PDSCH" && isDedicated(a) && isForRedCap(config.redCap, bwps, a)).map((a) => bwpForAllocation(bwps, a.bwpId, "DL"))),
  );
  const coreset0 = wf.si.sib1.enabled && wf.si.sib1.coreset0.muxPattern === 1 ? coreset0Bwp(config, wf.si.sib1, wf.ssb) : null;
  const out: Finding[] = [];
  for (const b of active) {
    if (!b) continue;
    const base = { pdu: "CONFIG.request", field: "locationAndBandwidth" } as const;
    if (!isWithin(ssbBlockedRbs(config, wf.ssb), b)) {
      if (config.redCap?.ssbs?.some((own) => own.bwpId === b.id)) continue;
      out.push({ ...base, severity: "warning", message: `BWP "${b.label}" has no SSB, and RedCap devices are in it. Only those that say they can do without one work there (TS 38.213 §17.1). Give it one under “RedCap devices”.` });
    } else if (coreset0 && !isWithin(coreset0, b)) {
      out.push({ ...base, severity: "error", message: `BWP "${b.label}" has the cell's SSB but not all of CORESET#0 (${spanOf(coreset0)}), which a RedCap device in it expects (TS 38.213 §17.1).` });
    }
  }
  return out;
}

/** Whether a device was given the bandwidth part it is served in, and the one its PDCCH is in. */
function validateItsBwp(wf: Waveform, slot: Slot, a: ChannelAllocation): Finding[] {
  const { config, bwps } = wf;
  if (!isDedicated(a) || (!config.redCap && !bwps.some((b) => b.devices))) return [];
  const rnti = Number(a.params.rnti ?? 1);
  const redCap = isForRedCap(config.redCap, bwps, a);
  const own = new Set(bwpsOfDevice(config, bwps, { redCap, rnti }).map((b) => b.id));
  const pdcch = schedulerOf(wf.slots, slot, a);
  const used = [bwpForAllocation(bwps, a.bwpId, channelDef(a.type).link), pdcch && bwpForAllocation(bwps, pdcch.bwpId, "DL")];
  return [...new Set(used)].flatMap((b) => {
    if (!b || own.has(b.id)) return [];
    const why = redCap && b.numRb > redCapMaxRbs(config)
      ? `It is a RedCap device, with ${redCapBandwidthMHz(config)} MHz at most (TS 38.306 §4.2.21.1).`
      : isOnlyForRedCap(b) ? "That one is for RedCap devices." : redCap && b.isInitial ? "RedCap devices have an initial one of their own." : "It was given to other devices.";
    return [{ severity: "error" as const, pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id, field: "BWP", message: `The device with RNTI ${rnti} does not have BWP "${b.label}". ${why}` }];
  });
}

// ---- Blocks reserved for others ----

/** What each device can have been told to keep free: TS 38.214 §5.1.4.1. */
export function validateRateMatch(wf: Waveform): Finding[] {
  const { config, bwps } = wf;
  const patterns = config.rateMatchPatterns ?? [];
  const out: Finding[] = [];
  const report = (field: string, message: string) => out.push({ severity: "error", pdu: "CONFIG.request", field, message });
  for (const [i, p] of patterns.entries()) {
    for (const { field, message } of patternProblems(config, bwps, coresetChoices(wf), p)) report(field, `Reserved blocks ${i + 1}: ${message}`);
  }
  const listed = [...new Set(patterns.flatMap((p) => (Array.isArray(p.devices) ? p.devices : [])))];
  const has = ({ devices }: RateMatchPattern, { redCap, rnti }: DeviceKind) =>
    devices === undefined || (typeof devices === "string" ? (devices === "redcap") === redCap : rnti !== undefined && devices.includes(rnti));
  const kinds: DeviceKind[] = [{ redCap: false }, { redCap: true }, ...listed.map((rnti) => ({ redCap: config.redCap?.rntis.includes(rnti) ?? false, rnti }))];
  for (const bwpId of new Set(patterns.map((p) => p.bwpId))) {
    const most = Math.max(...kinds.map((kind) => patterns.filter((p) => p.bwpId === bwpId && has(p, kind)).length));
    if (most > MAX_RATE_MATCH_PATTERNS) {
      const where = bwpId === undefined ? "for the whole cell" : `for BWP "${bwps.find((b) => b.id === bwpId)?.label}"`;
      report("rateMatchPatternToAddModList", `One device has ${most} sets of reserved blocks ${where}, and can have ${MAX_RATE_MATCH_PATTERNS} (TS 38.214 §5.1.4.1).`);
    }
  }
  return out;
}

// ---- LTE on the same frequencies ----

function validateLteCarriers({ config }: Waveform): Finding[] {
  const patterns = config.lteCrs ?? [];
  if (patterns.length === 0) return [];
  const out: Finding[] = [];
  const report = (field: string, message: string, severity: Severity = "error") => out.push({ severity, pdu: "CONFIG.request", field, message });
  if (config.mu !== 0) {
    report("lte-CRS-ToMatchAround", `Only a PDSCH at 15 kHz is mapped around LTE's reference signals (TS 38.214 §5.1.4.2), and this carrier has ${scsKhz(config.mu)} kHz.`);
    return out;
  }
  if (patterns.length > MAX_LTE_CRS_PATTERNS) {
    report("lte-CRS-PatternList1", `A UE can be told of ${MAX_LTE_CRS_PATTERNS} LTE carriers at most (TS 38.331); there are ${patterns.length}.`);
  }
  const name = (i: number) => (patterns.length > 1 ? `LTE carrier ${i + 1}` : "LTE carrier");
  for (const [i, p] of patterns.entries()) {
    const problems = lteCrsProblems(config, p);
    for (const { field, message } of problems) report(field, `${name(i)}: ${message}`);
    if (problems.length) continue;
    const [first, last] = lteCarrierSpan(p);
    const from = 12 * config.offsetToCarrier;
    if (last < from || first >= from + 12 * config.nRB) {
      report("carrierFreqDL", `${name(i)} lies wholly outside this carrier, so it changes nothing.`, "warning");
    }
    for (const [j, q] of patterns.entries()) {
      const [start, end] = lteCarrierSpan(q);
      if (j > i && start <= last && first <= end) {
        report("lte-CRS-PatternList1", `LTE carriers ${i + 1} and ${j + 1} overlap in frequency, which the list does not allow (TS 38.331).`);
      }
    }
  }
  return out;
}

// ---- SSB ----

// ---- Shared spectrum ----

/** RB sets of the carrier and its bandwidth parts, and that all of a cell's uplink is interlaced or none (TS 38.214 §7, TS 38.213 §9.2.1). */
function validateSharedSpectrum(wf: Waveform): Finding[] {
  const { config } = wf;
  if (!config.sharedSpectrum) return [];
  const out: Finding[] = [];
  const report = (field: string, message: string, severity: Severity = "error") => out.push({ severity, pdu: "CONFIG.request", field, message });
  const [low, high] = SHARED_SPECTRUM_MHZ;
  const { cpExtensionC2, cpExtensionC3, timingAdvanceTc } = config.sharedSpectrum;
  const range = frequencyRange(config.carrierFreqMHz);
  if (range === "FR2-1") {
    report("sharedSpectrum", "There is no shared spectrum from 24.25 to 52.6 GHz (TS 38.213 §4.1). Turn it off for this carrier.");
    return out;
  }
  // Above 52.6 GHz it has neither RB sets nor an extended cyclic prefix.
  if (range === "FR2-2") return out;
  for (const [field, symbols, min] of [
    ["cp-ExtensionC2", cpExtensionC2, EXTENSION_SYMBOLS.minC2[config.mu]],
    ["cp-ExtensionC3", cpExtensionC3, EXTENSION_SYMBOLS.minC3[config.mu]],
  ] as const) {
    if (symbols !== undefined && !(Number.isInteger(symbols) && symbols >= min && symbols <= EXTENSION_SYMBOLS.max)) {
      report(field, `${field} is ${min} to ${EXTENSION_SYMBOLS.max} symbols at ${scsKhz(config.mu)} kHz, not ${symbols} (TS 38.331).`);
    }
  }
  if (timingAdvanceTc !== undefined && !(Number.isInteger(timingAdvanceTc) && timingAdvanceTc >= 0)) {
    report("T_TA", `A timing advance is a whole number of T_c from 0 up, not ${timingAdvanceTc} (TS 38.211 §4.3.1).`);
  }
  if (config.carrierFreqMHz < low || config.carrierFreqMHz > high || config.duplexMode !== "TDD") {
    report("sharedSpectrum", `The bands for shared spectrum are n46, n96 and n102: TDD, from ${low} to ${high} MHz (TS 38.101-1 Table 5.2-1).`, "warning");
  }
  const problems = rbSetProblems(config);
  for (const message of problems) report("intraCellGuardBandsUL-List", message);
  if (problems.length) return out;
  const sets = uplinkRbSets(config);
  for (const b of wf.bwps.filter((x) => x.link === "UL")) {
    if (!sets.some((s) => s.start === b.startRb) || !sets.some((s) => s.start + s.size === b.startRb + b.numRb)) {
      const list = sets.map((s) => `${s.start}–${s.start + s.size - 1}`).join(", ");
      report("locationAndBandwidth", `BWP "${b.label}" (RB ${b.startRb}–${b.startRb + b.numRb - 1}) does not start and end with an RB set (TS 38.214 §7). They are RB ${list}.`);
    }
  }
  // useInterlacePUCCH-PUSCH is configured for a cell. Only DCI format 0_2 does not know of it.
  const all = wf.slots.flatMap((slot) => slot.allocations.filter((a) => a.type === "PUSCH" || a.type === "PUCCH").map((a) => ({ slot, a })));
  const interlaced = all.find(({ a }) => isInterlaced(a));
  const other = all.find(({ slot, a }) => {
    if (isInterlaced(a)) return false;
    const pdcch = a.type === "PUSCH" ? schedulerOf(wf.slots, slot, a) : undefined;
    return !pdcch || dciFormat(pdcch) !== "0_2";
  });
  if (interlaced && other) {
    out.push({
      severity: "error",
      pdu: pduFor(other.a),
      slotIndex: other.slot.index,
      allocationId: other.a.id,
      field: "useInterlacePUCCH-PUSCH",
      message: `This ${other.a.type} is not interlaced, but the ${interlaced.a.type} in slot #${interlaced.slot.index} is. A cell has interlaces for all PUSCHs and PUCCHs or for none (TS 38.213 §9.2.1).`,
    });
  }
  return out;
}

/** What rules out the interlaces of a PUSCH or PUCCH, or its hops in shared spectrum. */
function interlaceProblems(wf: Waveform, a: ChannelAllocation): GrantFinding[] {
  const { config } = wf;
  const bwp = bwpForAllocation(wf.bwps, a.bwpId, "UL");
  const sets = rbSetsInBwp(config, bwp);
  if (!isInterlaced(a)) {
    if (!isSharedFr1(config) || !a.params.freqHopping) return [];
    const count = allocatedPrbs(a, undefined, wf.bwps, { offsetToCarrier: config.offsetToCarrier }).length;
    const ends = [a.startRb, Number(a.params.secondHopPrb ?? 0)].flatMap((first) => [first, first + count - 1]);
    const together = sets.some((s) => ends.every((rb) => rb >= s.start && rb < s.start + s.size));
    return together ? [] : [{ field: "secondHopPRB", message: "In shared spectrum both hops are in the same RB set (TS 38.214 §6.3, TS 38.213 §9.2.1)." }];
  }
  const M = interlaceCount(bwp?.mu ?? config.mu);
  if (!isSharedFr1(config)) {
    return [{ field: "interlaces", message: "Interlaces are for shared spectrum below 7.125 GHz, which this carrier is not in. Turn it on under “Shared spectrum”." }];
  }
  if (M === null) return [{ field: "interlaces", message: "There are interlaces at 15 and 30 kHz only (TS 38.211 Table 4.4.4.6-1)." }];
  const bits = String(a.params.interlaces ?? "1").replace(/\s+/g, "");
  if (/[^01]/.test(bits) || bits.length > M) {
    return [{ field: "interlaces", message: `The interlaces are ${M} bits of 0 and 1 at most, one for each at ${scsKhz(bwp?.mu ?? config.mu)} kHz.` }];
  }
  if ((bwp?.numRb ?? config.nRB) < 10 * M) {
    return [{ field: "interlaces", message: `An interlace has at least 10 RBs in its bandwidth part (TS 38.211 §4.4.4.6), and this one has room for ${Math.floor((bwp?.numRb ?? config.nRB) / M)}.` }];
  }
  return [];
}

/** What is in the way of the extended cyclic prefix of an uplink channel (TS 38.211 §5.3.1). */
function extensionProblems(wf: Waveform, slot: Slot, a: ChannelAllocation): GrantFinding[] {
  const { config } = wf;
  const field = "cpExtension";
  if (a.type === "PUSCH" && canExtendPrefix(config)) {
    const granted = schedulerOf(wf.slots, slot, a) !== undefined;
    if (granted && Number(a.params.cgStartingOffset ?? 6) < 6) {
      return [{ field, message: "The starting offset is not used: a DCI schedules this PUSCH, and its “Channel access” says how early it begins (TS 38.211 §5.3.1).", severity: "warning" }];
    }
    if (!granted && grantAccess(config, a.params)?.extension) {
      return [{ field, message: "The extension in “Channel access” is not used: no DCI schedules this PUSCH, so its starting offset says how early it begins (TS 38.211 §5.3.1).", severity: "warning" }];
    }
  }
  const { asked, length } = prefixExtension(config, wf.slots, slot, a);
  if (!asked) return [];
  if (length === 0) {
    return [{ field, message: "Nothing is left of the extended cyclic prefix: the gap and the timing advance take all the symbols it could use (TS 38.211 §5.3.1).", severity: "warning" }];
  }
  // Which symbols it reaches into, counted from the slot's first one. It is never longer than half a millisecond.
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const perSubframe = slotsPerSubframe(config.mu as Mu);
  const start = (symbol: number) => {
    const l = (slot.index % perSubframe) * nSym + symbol + perSubframe * nSym;
    return symbolStartKappa(config.mu, l, config.cyclicPrefix) * 64;
  };
  let from = a.startSymbol - 1;
  while (start(from) > start(a.startSymbol) - length) from--;
  if (from < 0 && !wf.slots.some((s) => s.index === slot.index - 1)) {
    return [{ field, message: "The extended cyclic prefix begins before the waveform does, so its samples are cut short. Leave a slot before it.", severity: "warning" }];
  }
  for (const [other, shift] of [[slot, 0], [wf.slots.find((s) => s.index === slot.index - 1), -nSym]] as const) {
    const busy = other?.allocations.find(
      (b) => b.id !== a.id && channelDef(b.type).link === "UL" && b.startSymbol + shift < a.startSymbol && b.startSymbol + b.numSymbols + shift > from,
    );
    if (busy) {
      return [{ field, message: `The extended cyclic prefix begins in symbol ${(from + nSym) % nSym}, where the ${busy.type} in slot #${other!.index} is still sent. The channel has to be free before it.`, severity: "warning" }];
    }
  }
  return [];
}

/** Whether an SSB is where one can be in frequency. */
function ssbPlaceProblems(config: Waveform["config"], ssb: SsbConfig, name: string): Finding[] {
  const out: Finding[] = [];
  const push = (field: string, message: string) => out.push({ severity: "error", pdu: "DL_TTI.request/SSB", field, message });
  const kRange = kSsbRange(config, ssb.ssbCase);
  if (ssb.kSsb < kRange.min || ssb.kSsb > kRange.max) {
    push("ssb-SubcarrierOffset", `k_SSB ${ssb.kSsb} is outside the valid range ${kRange.min}–${kRange.max} (TS 38.211 §7.4.3.1).`);
  } else if (ssb.kSsb % kRange.step) {
    push("ssb-SubcarrierOffset", `k_SSB is even in shared spectrum, not ${ssb.kSsb}: its lowest bit in the MIB is taken for ssb-PositionQCL (TS 38.211 §7.4.3.1).`);
  }
  const step = ssbStartStep(config, ssb.ssbCase);
  if (!Number.isInteger((config.offsetToCarrier + ssb.startRb) / step)) {
    const khz = scsKhz(config.mu) * step;
    push(
      "ssbOffsetPointA",
      `${name} has to be counted from a common resource block of ${khz} kHz subcarriers (TS 38.211 §7.4.3.1). On this carrier, there is one every ${step} RB from common RB 0, and none at ${config.offsetToCarrier + ssb.startRb}.`,
    );
  }
  const { first, count } = ssbExtent(config, ssb);
  if (first < 0 || first + count > 12 * config.nRB) {
    push(
      "ssbOffsetPointA",
      `${name} takes ${count / 12} RB of the carrier from RB ${Number((first / 12).toFixed(2))} on, more than its ${config.nRB} RB have room for.`,
    );
  }
  return out;
}

function validateSsb(wf: Waveform): Finding[] {
  const out: Finding[] = [];
  const { config, ssb } = wf;
  if (!ssb.enabled) return out;

  const push = (field: string, message: string, severity: Severity = "error") =>
    out.push({ severity, pdu: "DL_TTI.request/SSB", field, message });

  const cases = ssbCases(config);
  if (!cases.includes(ssb.ssbCase)) {
    push(
      "ssbSubcarrierSpacing",
      `SSB case ${ssb.ssbCase} does not exist in ${isSharedFr1(config) ? "shared spectrum" : frequencyRange(config.carrierFreqMHz)}. There, it is ${cases.join(", ").replace(/, ([^,]*)$/, " or $1")} (TS 38.213 §4.1).`,
    );
    return out;
  }

  out.push(...ssbPlaceProblems(config, ssb, "The SSB"));
  for (const { field, message } of ssbPlacesProblems(config, ssb)) push(field, message);

  if (wf.si.sib1.enabled) {
    // SIB1 is pointed to by the MIB, which rides on the SSB.
    const nSsb = ssbOccurrencesForSlot(config, ssb, 0).length;
    if (nSsb === 0 && ssbCountPerBurst(config, ssb) === 0) {
      push("ssb-PositionsInBurst", "SIB1 is enabled but no SSB position is transmitted — the MIB never goes out.");
    }
    const spacings = { ssb: scsKhz(ssbCaseMu(ssb.ssbCase)), pdcch: scsKhz(config.mu) };
    const table = coreset0Table(config, ssb);
    const { coreset0, searchSpace0: space } = wf.si.sib1;
    if (!table) {
      push(
        "controlResourceSetZero",
        `The MIB cannot point to SIB1 at ${spacings.pdcch} kHz from an SSB of ${spacings.ssb} kHz here: no table for CORESET#0 has the two together (TS 38.213 §13).`,
      );
    } else if (coreset0Index(config, ssb, coreset0) < 0) {
      push(
        "controlResourceSetZero",
        `The MIB cannot point to this CORESET#0: Table ${table} has none with multiplexing pattern ${coreset0.muxPattern}, ${coreset0.nRb} RB, ${coreset0.nSymb} symbol(s) and offset ${coreset0.rbOffset} (TS 38.213 §13).`,
      );
    } else if (!coreset0Bwp(config, wf.si.sib1, ssb)) {
      const first = coreset0StartCrb(wf.si.sib1, ssb);
      push(
        "controlResourceSetZero",
        `SIB1 is not sent: CORESET#0 would take RB ${first} to ${first + coreset0.nRb - 1}, and the carrier has 0 to ${config.nRB - 1}.`,
      );
    }
    if (isSharedFr1(config) && ssbPositionQcl(config, ssb) === 1 && space.M !== 1) {
      push("searchSpaceZero", `With one SSB (ssb-PositionQCL 1), no UE expects searchSpaceZero to have M = ${space.M} (TS 38.213 §13).`);
    }
    if (coreset0.muxPattern === 1 && searchSpaceZeroIndex(config, wf.si.sib1) < 0) {
      push(
        "searchSpaceZero",
        `The MIB cannot say where SIB1 is: O = ${space.O} ms, M = ${space.M} and first symbol ${space.firstSymbol} are not together in the table for this carrier (TS 38.213 §13).`,
      );
    }
  }

  return out;
}

// ---- PRACH (UL_TTI.request/PRACH) ----

/** The random access settings of the cell, and those that RedCap devices have of their own. */
export function validatePrach(wf: Waveform, onlyRedCap = false): Finding[] {
  const setups = prachSetups(wf);
  return [
    ...setups.filter(({ isRedCap }) => isRedCap || !onlyRedCap).flatMap((setup) => validatePrachSetup({ ...wf, prach: setup.prach }, setup)),
    ...(setups[1]?.bwp ? validatePreamblesTogether(wf, setups[0], setups[1]) : []),
  ];
}

/** The preambles of RedCap devices and those of others, which can be in the same occasions. */
function validatePreamblesTogether(wf: Waveform, cells: PrachSetup, own: PrachSetup): Finding[] {
  const { config } = wf;
  const sent = ({ prach, bwp }: PrachSetup, slot: number) => {
    const blocks = resolvePrach(config, prach)?.blocks;
    if (!blocks) return [];
    return prachSpansForSlot({ ...wf, prach }, slot).map((span) => ({ ...span, first: prachFirstRb(config, { prach, bwp }, span.occasion.fdmIndex) ?? NaN, blocks }));
  };
  const setting = ({ prach }: PrachSetup) => [prach.rootSequenceIndex, prach.zeroCorrelationZoneConfig, prach.restrictedSetConfig].join();
  for (const { index } of wf.slots) {
    const others = sent(cells, index);
    for (const one of sent(own, index)) {
      const met = others.filter((o) => o.from < one.to && one.from < o.to && o.first < one.first + one.blocks && one.first < o.first + o.blocks);
      if (!met.length) continue;
      const finding = { severity: "warning", pdu: "UL_TTI.request/PRACH", slotIndex: index } as const;
      const isSame = (o: (typeof met)[number]) =>
        o.first === one.first && o.blocks === one.blocks && o.continued === one.continued && o.occasion.format === one.occasion.format &&
        o.occasion.start === one.occasion.start && o.occasion.end === one.occasion.end;
      if (!met.every(isSame)) {
        return [{ ...finding, field: "msg1-FrequencyStart", message: "A preamble of a RedCap device shares resource blocks with one of another device, in another occasion, so the two disturb each other." }];
      }
      const preamble = preambleOf(own.prach, one.slot, one.occasion);
      if (setting(cells) === setting(own) && met.some((o) => preambleOf(cells.prach, o.slot, o.occasion) === preamble)) {
        return [{ ...finding, field: "preambleIndex", message: `A RedCap device and another send the same preamble ${preamble} in the same occasion. The base station tells RedCap devices by their preambles where they share occasions (TS 38.331, FeatureCombinationPreambles).` }];
      }
    }
  }
  return [];
}

function validatePrachSetup(wf: Waveform, { bwp: ulBwp, isRedCap }: PrachSetup): Finding[] {
  const out: Finding[] = [];
  const { config, prach } = wf;
  if (!prach.enabled) return out;
  const push = (field: string, message: string, more: Partial<Finding> = {}) =>
    out.push({ severity: "error", pdu: "UL_TTI.request/PRACH", field, message: isRedCap ? `RedCap devices' random access: ${message}` : message, ...more });

  const resolved = resolvePrach(config, prach);
  if (!resolved) {
    push("prach-ConfigurationIndex", `There is no configuration ${prach.configurationIndex} for this carrier: its table ends at ${prachTable(config).length - 1} (TS 38.211 §6.3.3.2).`);
    return out;
  }
  const { long, spacing, sequenceLength, blocks, format } = resolved;
  if (!long) {
    const spacings = shortSpacings(config, prach.sequenceLength);
    if (!spacings.includes(spacing)) {
      const allowed = spacings.length ? `can have ${spacings.join(" or ")} kHz` : "do not exist";
      push("msg1-SubcarrierSpacing", `Short preambles of ${sequenceLength} elements ${allowed} in this frequency range, not ${spacing} kHz.`);
    }
  }
  if (blocks === undefined) {
    push("msg1-SubcarrierSpacing", `A preamble at ${spacing} kHz does not go with a carrier at ${scsKhz(config.mu as Mu)} kHz (TS 38.211 Table 6.3.3.2-1).`);
    return out;
  }

  if (!Number.isInteger(prach.rootSequenceIndex) || prach.rootSequenceIndex < 0 || prach.rootSequenceIndex > sequenceLength - 2) {
    push("prach-RootSequenceIndex", `A preamble of ${sequenceLength} elements has root sequence indices 0 to ${sequenceLength - 2}, not ${prach.rootSequenceIndex}.`);
  }
  const strange = [prach.preambleIndex, ...Object.values(prach.preambles ?? {})].find((index) => !Number.isInteger(index) || index < 0 || index > 63);
  if (strange !== undefined) push("preambleIndex", `A cell has preambles 0 to 63, not ${strange}.`);
  if (!long && prach.restrictedSetConfig !== "unrestricted") {
    push("restrictedSetConfig", "Short preambles have no restricted sets (TS 38.211 §6.3.3.1).");
  }
  const maxZone = long ? maxZeroCorrelationZone(prach, format) : 15;
  if (prach.zeroCorrelationZoneConfig < 0 || prach.zeroCorrelationZoneConfig > maxZone) {
    push("zeroCorrelationZoneConfig", `This set of cyclic shifts has configurations 0 to ${maxZone}, not ${prach.zeroCorrelationZoneConfig} (TS 38.211 §6.3.3.1).`);
  }

  // The preambles must fit inside the uplink bandwidth part.
  const total = blocks * prach.msg1Fdm;
  const spread = onePerRbSet(config, resolved);
  const starts = Array.from({ length: prach.msg1Fdm }, (_, i) => prachFirstRb(config, { prach, bwp: ulBwp }, i));
  if (isSharedFr1(config) || spread) {
    const sets = nominalRbSets(config);
    const outside = starts.findIndex((first) => first === undefined || !sets.some((s) => first >= s.start && first + blocks <= s.start + s.size));
    if (outside >= 0) {
      const why = starts[outside] === undefined ? `there is no RB set for it: this carrier has ${sets.length}` : `RBs ${starts[outside]} to ${starts[outside]! + blocks - 1} are not in one`;
      push("msg1-FrequencyStart", `Every preamble is within an RB set, and for occasion ${outside} ${why} (TS 38.211 §5.3.2, TS 38.213 §8.1).`);
      return out;
    }
  }
  if (!ulBwp) {
    push("msg1-FrequencyStart", isRedCap ? "settings of their own are for an initial uplink bandwidth part of their own, and they have none (TS 38.213 §17.1)." : "PRACH is enabled but there is no uplink bandwidth part.");
  } else if (spread) {
    if (starts.some((first) => first! < ulBwp.startRb || first! + blocks > ulBwp.startRb + ulBwp.numRb)) {
      push("msg1-FrequencyStart", `${prach.msg1Fdm} preambles in ${prach.msg1Fdm} RB sets reach outside the uplink bandwidth part.`);
    }
  } else if (prach.msg1FrequencyStart < 0 || prach.msg1FrequencyStart + total > ulBwp.numRb) {
    push(
      "msg1-FrequencyStart",
      `${prach.msg1Fdm} × ${blocks} RB from RB ${prach.msg1FrequencyStart} need ${prach.msg1FrequencyStart + total} RB, but the uplink bandwidth part has ${ulBwp.numRb}.`,
    );
  }

  // The rest is about where the occasions fall in this waveform.
  if (wf.slots.length === 0) return out;
  const first = wf.slots[0].index;
  const last = wf.slots[wf.slots.length - 1].index;
  const occasions = wf.slots.map(({ index }) => ({ index, occasions: prachOccasionsForSlot(wf, index) })).filter((s) => s.occasions.length > 0);
  if (occasions.length === 0) {
    const lost = wf.slots.reduce((n, { index }) => n + unusablePrachOccasions(wf, index), 0);
    push(
      "prach-ConfigurationIndex",
      lost > 0
        ? `No preamble is sent: all ${lost} occasions of configuration ${prach.configurationIndex} meet downlink symbols or an SSB, so devices may not use them (TS 38.213 §8.1).`
        : `No preamble is sent: configuration ${prach.configurationIndex} has no occasion in slots ${first} to ${last}.`,
      { severity: "warning" },
    );
  }
  const cut = occasions.find((s) => s.occasions.some((o) => s.index + prachSlotCount(config, o) - 1 > last));
  if (cut) {
    push(
      "prach-ConfigurationIndex",
      `The waveform ends before the preamble that starts in slot ${cut.index} does, so its samples are cut short. Add slots.`,
      { severity: "warning", slotIndex: cut.index },
    );
  }
  return out;
}

// ---- Per-allocation parameter ranges ----

function validateParams(config: WaveformConfig, slot: Slot, a: ChannelAllocation): Finding[] {
  const out: Finding[] = [];
  const specs = CHANNEL_PARAMS[a.type] ?? [];
  const ofRedCap = (key: string) => redCapMaxLayers(config.redCap, a) !== undefined && ["numLayers", "maxMimoLayers", "numAntennaPorts", "numPorts"].includes(key);
  for (const spec of specs) {
    const { min, max, options, visible } = resolveSpec(spec, a.params, config);
    if (!visible) continue;
    const value = a.params[spec.key] ?? spec.default;
    const base = { severity: "error" as const, pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id };
    if (options && !options.some((o) => String(o.value) === String(value))) {
      out.push({
        ...base,
        field: spec.key,
        message: `${spec.label} = ${value} is not valid here (allowed: ${options.map((o) => o.value).join(", ")}).${ofRedCap(spec.key) ? ` RNTI ${a.params.rnti ?? 1} is a RedCap device (TS 38.306 §4.2.21.1).` : ""}`,
      });
    } else if (spec.kind === "number" && !(spec.blank && value === "")) {
      const n = Number(value);
      if ((min != null && n < min) || (max != null && n > max)) {
        out.push({
          ...base,
          field: spec.key,
          message: `${spec.label} = ${n} is outside the valid range ${min ?? "−∞"}–${max ?? "∞"}.`,
        });
      }
    }
  }
  return out;
}

/** What SIB1 cannot say of this waveform, where it is written from it. */
const validateSib1 = (wf: Waveform): Finding[] =>
  (builtSib1(wf)?.problems ?? []).map(({ field, message, severity }) => ({ severity, pdu: "TX_Data.request", field, message: `SIB1: ${message}` }));

/** The PDSCHs with SIB1 and SI messages, which follow from the settings of system information and not from the slot. */
function validateSi(wf: Waveform, slot: Slot): Finding[] {
  const { config, si, ssb } = wf;
  const coreset0 = coreset0Bwp(config, si.sib1, ssb);
  if (!coreset0) return [];
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  return siInstancesForSlot(config, si, ssb, slot.index).filter(({ inSlot }) => inSlot.pdsch).flatMap(({ kind, label, pdcch, pdsch }) => {
    const { tbs } = computeTbs(pdsch, 0, pdsch.numRb, nSym);
    const data = String(pdsch.params.data ?? "");
    const [tooLong] = payloadFindings(slot, pdsch, data, tbs);
    const cure = kind === "sib1" && si.sib1.settings
      ? `CORESET 0 has no room for more with ${coreset0.numRb} resource blocks, so choose a larger one`
      : "Give it a higher MCS (up to 9) or more resource blocks";
    return [
      ...(tooLong ? [{ ...tooLong, message: `${label}: ${tooLong.message}${/holds/.test(tooLong.message) ? ` ${cure}.` : ""}` }] : []),
      ...validatePdschGrant(wf, pdsch, pdcch, tbs).map((f) => ({
        severity: "error" as const, pdu: "DL_TTI.request/PDSCH" as const, slotIndex: slot.index, allocationId: pdsch.id, ...f, message: `${label}: ${f.message}`,
      })),
    ];
  });
}

/** Whether explicit payload is hex and fits its transport block. */
function payloadFindings(slot: Slot, a: ChannelAllocation, data: string, tbs: number): Finding[] {
  const hex = data.replace(/\s+/g, "");
  const base = {
    severity: "error" as const,
    pdu: "TX_Data.request" as const,
    slotIndex: slot.index,
    allocationId: a.id,
    field: "TLV payload",
  };
  if (hex && !/^[0-9a-fA-F]+$/.test(hex)) return [{ ...base, message: "Payload is not valid hex." }];
  if (hex.length * 4 <= tbs) return [];
  return [
    { ...base, message: `Payload is ${Math.floor(hex.length / 2)} bytes but the transport block holds ${Math.floor(tbs / 8)}.` },
  ];
}

// ---- PDCCH and what it schedules ----

/** What a PDCCH's format allows, and its bits if they are written out. */
function validateDciFormat(wf: Waveform, pdcch: ChannelAllocation): GrantFinding[] {
  const out: GrantFinding[] = [];
  const format = dciFormat(pdcch);
  const space = String(pdcch.params.searchSpaceType ?? "ue-Specific");
  const common = isCommonSearchSpace(space);
  // Format 4_0 is in a Type3 one on a secondary cell only.
  const wanted = GROUP_FORMATS[format]
    ? [GROUP_FORMATS[format].space ?? "common-Type3"]
    : format === "4_0" ? ["common-Type0", "common-Type0B", "common-Type3"] : format.startsWith("4_") ? ["common-Type3"] : null;
  if (wanted) {
    if (!wanted.includes(space)) {
      const where = wanted[0] === "ue-Specific" ? "UE-specific" : `${wanted.map((x) => x.slice(7)).join(" or ")} common`;
      out.push({ field: "searchSpaceType", message: `DCI format ${format} is monitored in a ${where} search space (TS 38.213 §10.1).` });
    }
  } else if (common && !["0_0", "1_0"].includes(format)) {
    out.push({ field: "searchSpaceType", message: `DCI format ${format} is only monitored in a UE-specific search space (TS 38.331, SearchSpace).` });
  }
  if (hasOwnBits(pdcch)) out.push(...dciFromBits(wf.config, pdcch, wf.bwps, grantContext(wf.config, wf.si, wf.ssb, wf.slots)).problems);
  return out;
}

/** N2 of TS 38.214 Table 6.4-1, for a device with the usual processing capability. */
const PREPARATION_SYMBOLS: Record<number, number> = { 0: 10, 1: 12, 2: 23, 3: 36, 5: 144, 6: 288 };

/** Whether a PUSCH leaves the device the time it needs after the PDCCH (TS 38.214 §6.4), without timing advance. */
function leavesTimeToPrepare(config: WaveformConfig, { pdcch, data, k }: Grant, dmrsSymbols: number[]): boolean {
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const between = k * nSym + data.startSymbol - (pdcch.startSymbol + pdcch.numSymbols);
  const dmrsOnly = dmrsSymbols.includes(data.startSymbol) && Number(puschDmrs(data.params).cdmGroups) === (Number(data.params.dmrsType ?? 1) === 2 ? 3 : 2);
  const needed = PREPARATION_SYMBOLS[config.mu] + (dmrsOnly ? 0 : 1);
  // The time is counted in symbols with a normal cyclic prefix.
  return between * (config.cyclicPrefix === "extended" ? 2048 + 512 : 2048 + 144) >= needed * (2048 + 144);
}

/**
 * A format 0_0 in a common search space does not say which RB set it means. It is
 * the lowest one that has a part of the PDCCH's first CCE, or the first of the
 * bandwidth part; for Msg3 it is that of the preamble (TS 38.214 §6.1.2.2.3).
 */
function rbSetOfCommonGrant(wf: Waveform, slot: Slot, a: ChannelAllocation, pdcch: ChannelAllocation): GrantFinding[] {
  const { config } = wf;
  const start = bwpForAllocation(wf.bwps, a.bwpId, "UL")?.startRb ?? 0;
  const sets = rbSetsInBwp(config, bwpForAllocation(wf.bwps, a.bwpId, "UL"));
  const own = sets.findIndex((s) => s.start === a.startRb && s.size === a.numRb);
  const where = "(TS 38.214 §6.1.2.2.3)";
  if (own < 0) return [{ field: "rbStart/rbSize", message: `A DCI format 0_0 in a common search space gives a PUSCH a single RB set ${where}.` }];
  if (String(pdcch.params.searchSpaceType) === "common-Type1") {
    const setups = prachSetups(wf).filter(({ prach }) => prach.enabled);
    if (!setups.length) return [];
    const preambles = setups.flatMap((setup) => Array.from({ length: setup.prach.msg1Fdm }, (_, i) => prachFirstRb(config, setup, i)));
    const [from, to] = [start + a.startRb, start + a.startRb + a.numRb];
    if (preambles.some((first) => first !== undefined && first >= from && first < to)) return [];
    return [{ field: "rbStart/rbSize", message: `A PUSCH for the TC-RNTI is in the RB set of its preamble ${where}, and none is in this one.` }];
  }
  const source = grantLinks(wf.slots).of(slot, a);
  const index = source ? grantLinks(wf.slots).by(source.pdcchSlot, pdcch).findIndex((g) => g.data === a) : 0;
  const level = Number(pdcch.params.aggregationLevel ?? 4);
  const first = Number(pdcch.params.cceStart ?? 0) + Math.max(0, index) * level;
  const rbs = cceRegs(pdcch, wf.bwps, config.offsetToCarrier, first, 1).map((reg) => reg.rb - start);
  const meant = Math.max(0, sets.findIndex((s) => rbs.some((rb) => rb >= s.start && rb < s.start + s.size)));
  if (own === meant) return [];
  return [{ field: "rbStart/rbSize", message: `The first CCE of this PUSCH's PDCCH means RB set ${meant}, and the PUSCH is in RB set ${own} ${where}.` }];
}

/** What the DCI format and search space rule out for a PUSCH. */
function validatePuschGrant(wf: Waveform, slot: Slot, a: ChannelAllocation, pdcch: ChannelAllocation): GrantFinding[] {
  const out: GrantFinding[] = [];
  const p = a.params;
  const format = dciFormat(pdcch);
  const table = String(p.mcsTable ?? "64QAM");
  const common = isCommonSearchSpace(String(pdcch.params.searchSpaceType ?? "ue-Specific"));
  if (isInterlaced(a)) {
    if (format === "0_2") {
      out.push({ field: "resourceAllocation", message: "DCI format 0_2 has resource allocation types 0 and 1 only (TS 38.214 §6.1.2.2)." });
    } else if (format === "0_0" && common) {
      out.push(...rbSetOfCommonGrant(wf, slot, a, pdcch));
    }
  }
  if (format === "0_0") {
    const times = repetitionCount(transmissionsOf(wf.slots, a, slot), symbolsPerSlot(wf.config.cyclicPrefix)) ?? Infinity;
    if (isRepetitionB(p) || slotsPerBlock(p) > 1) {
      out.push({ field: "TimeDomainAllocationList", message: "Only DCI formats 0_1 and 0_2 schedule repetition type B or a transport block over several slots (TS 38.214 §6.1.2.1)." });
    } else if (times > 1 && pdcch.params.searchSpaceType !== "common-Type1") {
      out.push({ field: "occasion", message: "DCI format 0_0 schedules one transmission, except with the TC-RNTI in the search space of random access (TS 38.214 §6.1.2.1)." });
    } else if (times > 1 && (times > 4 || Number(p.mcs ?? 0) > 7)) {
      out.push({ field: "occasion", message: "DCI format 0_0 repeats Msg3 up to four times, with MCS 0 to 7 (TS 38.214 Tables 6.1.2.1-1A and 6.1.4.1-4)." });
    }
    const dmrs = puschDmrs(p);
    const short = a.numSymbols <= 2 && !p.transformPrecoding;
    const assumed: [string, unknown, unknown][] = [
      ["numLayers", Number(p.numLayers ?? 1), 1],
      ["numAntennaPorts", puschAntennaPorts(p), 1],
      ["dmrsType", dmrs.type, 1],
      ["dmrsMaxLength", dmrs.maxLength, 1],
      ["dmrsPorts", dmrs.ports.join(), "0"],
      ["dmrsCdmGroups", dmrs.cdmGroups, short ? 1 : 2],
      ["dmrsAddPos", Number(p.dmrsAddPos ?? 0), p.freqHopping ? 1 : 2],
      ["nSCID", puschDmrsIsScrambled(p) ? Number(p.nSCID ?? 0) : 0, 0],
      ["resourceAllocation", isType0(a) ? 0 : 1, 1],
      ["ulSch", puschCarriesData(p) ? 1 : 0, 1],
    ];
    for (const [field, got, want] of assumed) {
      if (got !== want) out.push({ field, message: `DCI format 0_0 cannot signal this: the device assumes ${want}, but it is ${got} (TS 38.214 §6.1, §6.2.2).` });
    }
    if (table === "256QAM") out.push({ field: "mcsTable", message: "The 256QAM MCS table does not apply to DCI format 0_0 (TS 38.214 §6.1.4.1)." });
    if (table === "low-SE" && common) {
      out.push({ field: "mcsTable", message: "The low-SE MCS table does not apply to a grant from a common search space (TS 38.214 §6.1.4.1)." });
    }
    if (common && p.transformPrecoding && puschLowPaprDmrs(p)) {
      out.push({ field: "lowPaprDmrs", message: "A transform-precoded PUSCH that DCI format 0_0 schedules from a common search space has the DMRS of Release 15 (TS 38.211 §6.4.1.1.1.2)." });
    }
    if (common && isConfigured(p.nIdPusch) && Number(p.nIdPusch) !== wf.config.pci) {
      out.push({ field: "nIdPusch", message: "A PUSCH that DCI format 0_0 schedules from a common search space is scrambled with the cell ID (TS 38.211 §6.3.1.1)." });
    }
  }
  return out;
}

/** What goes for a PDSCH or PUSCH and the PDCCH it names. */
function validateGrant(wf: Waveform, slot: Slot, a: ChannelAllocation): GrantFinding[] {
  const { config } = wf;
  const link = grantLinks(wf.slots).of(slot, a);
  if (!link) {
    const at = wf.slots.find((s) => s.allocations.some((x) => x.id === a.scheduledBy));
    const pdcch = at?.allocations.find((x) => x.id === a.scheduledBy);
    if (!at || !pdcch) return [{ field: "PDCCH", message: `The PDCCH that scheduled this ${a.type} no longer exists.` }];
    if (!canSchedule(pdcch, a.type)) {
      const why = hasOwnBits(pdcch) ? "carries bits that are written out" : `has DCI format ${dciFormat(pdcch)}`;
      return [{ field: "PDCCH", message: `The PDCCH that this ${a.type} names in slot #${at.index} ${why}, so it does not schedule it.` }];
    }
    return [{ field: "PDCCH", message: `The PDCCH that this ${a.type} names is in slot #${at.index}. A PDCCH only schedules its own slot and later ones.` }];
  }
  const out: GrantFinding[] = [];
  const { pdcch, k } = link;
  const context = grantContext(config, wf.si, wf.ssb, wf.slots);
  const uplink = a.type === "PUSCH";
  const offset = uplink ? "K2" : "K0";
  if (k > maxSlotOffset(config.mu)) {
    out.push({ field: offset, message: `${offset} is at most ${maxSlotOffset(config.mu)} slots, and the PDCCH is ${k} slots before this ${a.type} (TS 38.331).` });
  }
  if (k === 0 && !uplink) {
    const typeA = String(a.params.mappingType ?? "A") === "A";
    if (typeA && pdcch.startSymbol + pdcch.numSymbols > 3) {
      out.push({ field: "startSymbol", message: "A PDSCH with mapping type A needs its PDCCH in the first three symbols of the slot (TS 38.214 §5.1.2.1)." });
    } else if (!typeA && a.startSymbol < pdcch.startSymbol) {
      out.push({ field: "startSymbol", message: "A PDSCH does not start before the PDCCH that schedules it (TS 38.214 §5.1.2.1)." });
    }
  }
  if (uplink) {
    out.push(...validatePuschGrant(wf, slot, a, pdcch));
    if (!leavesTimeToPrepare(config, link, dmrsSymbolsFor(a, symbolsPerSlot(config.cyclicPrefix)))) {
      out.push({
        severity: "warning",
        field: "K2",
        message: `The PDCCH ends too shortly before this PUSCH: a device needs ${PREPARATION_SYMBOLS[config.mu]} to ${PREPARATION_SYMBOLS[config.mu] + 1} symbols to prepare it, and may ignore the grant (TS 38.214 §6.4).`,
      });
    }
  }
  const dci = dciForGrant(config, pdcch, link.data, wf.bwps, context, k);
  out.push(...dci.problems);
  // Every DCI field value must fit the width it is encoded in.
  for (const f of dci.fields) {
    if (f.bits && f.raw != null && f.raw >= 2 ** f.bits && !dci.problems.length) {
      out.push({ field: f.field, message: `DCI field "${f.field}" carries ${f.raw}, which does not fit in its ${f.bits}-bit encoding.` });
    }
  }
  const same = confusedFormats(config, wf.bwps, context, { data: link.data, pdcch, k });
  if (same.length) {
    out.push({
      severity: "warning",
      field: "dciFormat",
      message: `DCI format ${dciFormat(pdcch)} has the same size as ${same.join(" and ")} for RNTI ${a.params.rnti ?? 1}, so this device cannot tell them apart (TS 38.212 §7.3.1.0).`,
    });
  }
  return out;
}

// ---- PDSCH grant rules ----

type GrantFinding = Pick<Finding, "field" | "message"> & Partial<Finding>;

/** What goes for a PDSCH of a multicast or broadcast service, and its CFR (TS 38.211 §4.4.6). */
function validateMbs(wf: Waveform, a: ChannelAllocation, pdcch: ChannelAllocation, service: MbsService, grant: ReturnType<typeof grantContext>): GrantFinding[] {
  const out: GrantFinding[] = [];
  const p = a.params;
  const table = String(p.mcsTable ?? "64QAM");
  if (table === "1024QAM") {
    out.push({ field: "mcsTable", message: "No PDSCH of a multicast or broadcast service has the 1024QAM MCS table (TS 38.214 §5.1.3.1)." });
  } else if (service === "broadcast" && table === "low-SE") {
    out.push({ field: "mcsTable", severity: "warning", message: "RRC can configure the low-SE MCS table for broadcast (TS 38.331), but TS 38.214 §5.1.3.1 says for multicast only that a device uses it." });
  }
  if (service === "broadcast" && p.ptrsEnabled) {
    out.push({ field: "phaseTrackingRS", message: "A PDSCH that DCI format 4_0 schedules has no PT-RS (TS 38.214 §5.1.6.3)." });
  }

  const cfr = cfrOf(wf.bwps, a, grant);
  const bwp = bwpForAllocation(wf.bwps, a.bwpId, "DL");
  if (!cfr || !bwp) return out;
  const field = "locationAndBandwidth";
  const end = (b: { startRb: number; numRb: number }) => b.startRb + b.numRb;
  const within = (inner: { startRb: number; numRb: number }, outer: { startRb: number; numRb: number }) => inner.startRb >= outer.startRb && end(inner) <= end(outer);
  const where = `RB ${cfr.startRb} to ${end(cfr) - 1} of the carrier`;
  if (!within(cfr, bwp)) {
    out.push({ field, message: `The common frequency resource, ${where}, is not within the bandwidth part (TS 38.211 §4.4.6).` });
    return out;
  }
  const { startRb } = allocationCarrierRb(wf.bwps, a, "DL");
  if (!isType0(a) && !within({ startRb, numRb: a.numRb }, cfr)) {
    const why = hasOwnCfr(p) || cfr.numRb === bwp.numRb ? "" : " It is CORESET#0, because no other one is configured.";
    out.push({ field: "rbStart/rbSize", message: `This PDSCH is not within its common frequency resource, ${where} (TS 38.211 §4.4.6).${why}` });
  }
  if (coresetRbs(pdcch, wf.bwps, wf.config.offsetToCarrier).some((rb) => rb < cfr.startRb || rb >= end(cfr))) {
    out.push({ field: "FreqDomainResource", message: `The CORESET of this PDSCH's PDCCH is not within the common frequency resource, ${where} (TS 38.211 §4.4.6).` });
  }
  const { coreset0Start, coreset0Size } = grant;
  if (service === "broadcast" && hasOwnCfr(p)) {
    const coreset0 = coreset0Start !== undefined && coreset0Size ? { startRb: coreset0Start, numRb: coreset0Size } : null;
    const initial = wf.bwps.find((b) => b.link === "DL" && b.isInitial);
    const same = coreset0 !== null && cfr.startRb === coreset0.startRb && cfr.numRb === coreset0.numRb;
    if (!same && [coreset0, initial].some((part) => part && !within(part, cfr))) {
      out.push({ field, message: "The common frequency resource of broadcast is CORESET#0, or has all of it and of the initial bandwidth part (TS 38.331, CFR-ConfigMCCH-MTCH)." });
    }
  }
  // One CFR for all of broadcast, and one for the multicast of each bandwidth part.
  const other = wf.slots.flatMap((s) => s.allocations).find((x) => {
    if (x.type !== "PDSCH" || mbsService(x.params) !== service || (service === "multicast" && x.bwpId !== a.bwpId)) return false;
    const theirs = cfrOf(wf.bwps, x, grant);
    return theirs?.startRb !== cfr.startRb || theirs.numRb !== cfr.numRb;
  });
  if (other) {
    out.push({ field, message: `Another ${service} PDSCH has a different common frequency resource. There is one for ${service === "broadcast" ? "all broadcast" : "the multicast of a bandwidth part"} (TS 38.331).` });
  }
  return out;
}

/** What the scheduling DCI's format, RNTI and search space rule out for a PDSCH. */
function validatePdschGrant(
  wf: Waveform,
  a: ChannelAllocation,
  pdcch: ChannelAllocation | undefined,
  tbs: number,
): GrantFinding[] {
  const out: GrantFinding[] = [];
  const p = a.params;
  const layers = Number(p.numLayers ?? 1);
  const dmrs = pdschDmrs(p);
  const grant = grantContext(wf.config, wf.si, wf.ssb, wf.slots);

  if (!dmrs.row) {
    out.push({
      field: "dmrsPorts",
      message: `No antenna-port row in TS 38.212 §7.3.1.2.2 gives ${layers} layer(s) with DMRS type ${dmrs.type}, ${dmrs.frontLoad} front-load symbol(s), ${dmrs.cdmGroups} CDM group(s) without data${String(p.dmrsPorts ?? "") ? ` and port(s) ${dmrs.ports.map((q) => 1000 + q).join(", ")}` : ""}.`,
    });
  }
  const { ptrsEnabled } = p;
  if (ptrsEnabled && (Math.min(...dmrs.ports) > (dmrs.type === 2 ? 5 : 3) || layers > 6)) {
    out.push({
      field: "phaseTrackingRS",
      message: "PT-RS is defined for DMRS ports 1000–1003 (type 1) or 1000–1005 (type 2) and up to 6 layers (TS 38.211 Table 7.4.1.2.2-1, TS 38.214 Table 4.1-2).",
    });
  }
  if (ptrsEnabled && !ptrsSent(p, a.numSymbols)) {
    out.push({
      field: "phaseTrackingRS",
      severity: "warning",
      message: `No PT-RS is sent: ${a.numSymbols} symbols are too few for a time density of ${p.ptrsTimeDensity} (TS 38.214 §5.1.6.3).`,
    });
  }
  if (!pdcch) return out;

  const kind = rntiType(p);
  const broadcast = ["SI-RNTI", "P-RNTI", "RA-RNTI", "MsgB-RNTI"].includes(kind);
  const format = String(pdcch.params.dciFormat ?? "1_1");
  const { qm } = mcsInfo(Number(p.mcs ?? 0), String(p.mcsTable ?? "64QAM"));
  const service = mbsService(p);
  if (service ? !MBS_FORMATS[service].includes(format) : format.startsWith("4_")) {
    const message = service
      ? `${kind} is only used with DCI format ${MBS_FORMATS[service].join(" or ")} (TS 38.212 §7.3.1.5).`
      : `DCI format ${format} schedules a PDSCH for ${format === "4_0" ? "the MCCH-RNTI or a G-RNTI of broadcast" : "a G-RNTI or G-CS-RNTI of multicast"}, not for a ${kind} (TS 38.212 §7.3.1.5).`;
    out.push({ field: "dciFormat", message });
  } else if (!service && format !== "1_0" && kind !== "C-RNTI") {
    out.push({ field: "dciFormat", message: `${kind} is only used with DCI format 1_0 (TS 38.212 §7.3.1.2.1).` });
  }
  if (service) out.push(...validateMbs(wf, a, pdcch, service, grant));
  if (format === "1_0" && broadcast && !isCommonGrant(pdcch)) {
    out.push({ field: "searchSpaceType", message: `${kind} is only monitored in a common search space (TS 38.213 §10.1).` });
  }
  if (broadcast) {
    if (qm > 2) {
      out.push({ field: "mcs", message: `A UE does not decode a PDSCH with ${kind} above QPSK (TS 38.214 §5.1.3.1).` });
    }
    if (String(p.mcsTable ?? "64QAM") !== "64QAM") {
      out.push({ field: "mcsTable", message: `${kind} always uses the 64QAM MCS table (TS 38.214 §5.1.3.1).` });
    }
    if (isConfigured(p.dmrsScramblingId0) && Number(p.dmrsScramblingId0) !== wf.config.pci) {
      out.push({ field: "dlDmrsScramblingId", message: `The DMRS of a PDSCH with ${kind} always uses the cell ID (TS 38.211 §7.4.1.1.1).` });
    }
    if (ptrsEnabled) out.push({ field: "phaseTrackingRS", message: `PT-RS is never present with ${kind} (TS 38.214 §5.1.6.3).` });
    if (kind === "SI-RNTI" && tbs > MAX_SI_BITS) {
      out.push({ field: "TBSize", message: `System information is limited to ${MAX_SI_BITS} bits (TS 38.214 §5.1.3.2); this is ${tbs}.` });
    }
  }
  if (["1_0", "4_0", "4_1"].includes(format)) {
    // These cannot say any of this, so the UE assumes it (TS 38.214 §5.1.6.2).
    const short = String(p.mappingType ?? "A") === "B" && a.numSymbols === 2;
    const assumed: [string, unknown, unknown][] = [
      ["numLayers", layers, 1],
      ["dmrsType", dmrs.type, 1],
      ["dmrsMaxLength", dmrs.maxLength, 1],
      ["dmrsPorts", dmrs.ports.join(), "0"],
      ["dmrsCdmGroups", dmrs.cdmGroups, short ? 1 : 2],
      ["dmrsAddPos", Number(p.dmrsAddPos ?? 0), 2],
      ["nSCID", Number(p.nSCID ?? 0), 0],
      ["resourceAllocation", isType0(a) ? 0 : 1, 1],
      ["zpCsiRsTrigger", zpCsiRsTrigger(p), 0],
    ];
    for (const [field, got, want] of assumed) {
      if (got !== want) {
        out.push({ field, message: `DCI format ${format} cannot signal this: the UE assumes ${want}, but it is ${got} (TS 38.214 §5.1.6.2).` });
      }
    }
  }
  const table = String(p.mcsTable ?? "64QAM");
  if (!broadcast && (table === "256QAM" || table === "1024QAM") && format === "1_0") {
    out.push({ field: "mcsTable", message: `The ${table} MCS table does not apply to DCI format 1_0 (TS 38.214 §5.1.3.1).` });
  }
  if (!broadcast && table === "low-SE" && isCommonGrant(pdcch)) {
    out.push({ field: "mcsTable", message: "The low-SE MCS table does not apply to a grant from a common search space (TS 38.214 §5.1.3.1)." });
  }
  if ((broadcast || kind === "TC-RNTI" || isCommonGrant(pdcch)) && isConfigured(p.nIdPdsch) && Number(p.nIdPdsch) !== wf.config.pci) {
    out.push({ field: "nIdPdsch", message: "A PDSCH from a common search space, or for anything but a C-RNTI, is always scrambled with the cell ID (TS 38.211 §7.3.1.1)." });
  }
  if (isCommonGrant(pdcch)) {
    const m = pdschMapping(a, pdcch, wf.bwps, grant);
    const first = a.startRb - m.coresetStart;
    if (first < 0 || first + a.numRb > m.initialSize) {
      out.push({
        field: "rbStart/rbSize",
        message: `A grant from a common search space reaches ${m.initialSize} RBs from its CORESET's first one (TS 38.214 §5.1.2.2.2); this PDSCH takes ${first} to ${first + a.numRb - 1}.`,
      });
    }
  }
  const dlBwp = bwpForAllocation(wf.bwps, a.bwpId, "DL");
  const outside = allocatedPrbs(a, pdcch, wf.bwps, grant).filter((rb) => dlBwp && (rb < dlBwp.startRb || rb >= dlBwp.startRb + dlBwp.numRb));
  if (outside.length > 0) {
    out.push({
      field: "VRBtoPRBMapping",
      message: `Interleaving puts ${outside.length} of this PDSCH's RBs outside its bandwidth part, the first at RB ${outside[0]} (TS 38.211 §7.3.1.6). Start the CORESET lower or turn interleaving off.`,
    });
  }
  if (isType0(a) && !String(p.rbgBitmap ?? "")) {
    const bwp = bwpForAllocation(wf.bwps, a.bwpId, "DL");
    const covered = allocatedVrbs(a, wf.config.offsetToCarrier + (bwp?.startRb ?? 0), bwp?.numRb ?? 0).length;
    if (covered !== a.numRb) {
      out.push({
        field: "rbgBitmap",
        message: `Type 0 allocates whole resource block groups: ${covered} of the ${a.numRb} RBs drawn are in groups the rectangle covers completely.`,
      });
    }
  }
  return out;
}

/**
 * Whether the start and length of a PDSCH or PUSCH are ones its mapping type has
 * (TS 38.214 Tables 5.1.2.1-1 and 6.1.2.1-1). No DCI can schedule any other.
 */
function timeAllocationProblem(a: ChannelAllocation, extendedCp: boolean): string | null {
  const [S, L] = [a.startSymbol, a.numSymbols];
  const nSym = extendedCp ? 12 : 14;
  const typeB = String(a.params.mappingType ?? "A") === "B";
  if (a.type === "PUSCH") {
    if (typeB) return null; // any symbols of the slot
    if (S === 0 && L >= 4) return null;
    return `A type A PUSCH starts on symbol 0 and is 4 to ${nSym} symbols long (TS 38.214 Table 6.1.2.1-1); this one starts on ${S} and has ${L}. Mapping type B can start later.`;
  }
  const table = "TS 38.214 Table 5.1.2.1-1";
  if (typeB) {
    const lengths = extendedCp ? [2, 4, 6] : null;
    if (lengths ? lengths.includes(L) : L >= 2 && L <= 13) return null;
    return `A type B PDSCH is ${lengths ? "2, 4 or 6" : "2 to 13"} symbols long (${table}); this one has ${L}.`;
  }
  const latest = Number(a.params.dmrsTypeAPosition ?? 2) === 3 ? 3 : 2;
  if (S <= latest && L >= 3) return null;
  return `A type A PDSCH starts on symbol 0 to ${latest} and is at least 3 symbols long (${table}); this one starts on ${S} and has ${L}. Mapping type B can start later.`;
}

function piecesOverlap(x: Piece[], y: Piece[]): boolean {
  return x.some((p) =>
    y.some(
      (q) =>
        p.startSymbol < q.startSymbol + q.numSymbols &&
        q.startSymbol < p.startSymbol + p.numSymbols &&
        p.rbs.some((rb) => q.rbs.includes(rb)),
    ),
  );
}

// ---- PUCCH ----

/** What the specification rules out for a PUCCH by itself. */
function validatePucch(wf: Waveform, a: ChannelAllocation): GrantFinding[] {
  const out: GrantFinding[] = [];
  const p = a.params;
  const format = pucchFormat(p);
  const bwp = bwpForAllocation(wf.bwps, a.bwpId, "UL");

  // Extent
  const [fewest, most] = pucchSymbolRange(format);
  if (a.numSymbols < fewest || a.numSymbols > most) {
    out.push({ field: "NrOfSymbols", message: `PUCCH format ${format} has ${fewest} to ${most} symbols, not ${a.numSymbols} (TS 38.211 Table 6.3.2.1-1).` });
    return out;
  }
  const sizes = pucchRbSizes(format, wf.config.carrierFreqMHz);
  const interlaced = isInterlaced(a);
  const chosen = interlacesOf(p);
  out.push(...interlaceProblems(wf, a));
  if (out.length) return out;
  if (interlaced) {
    if (chosen.length === 0 || chosen.length > (format >= 2 ? 2 : 1)) {
      out.push({ field: "interlaces", message: `PUCCH format ${format} has ${format >= 2 ? "one or two interlaces" : "one interlace"}, not ${chosen.length} (TS 38.213 §9.2.1).` });
    }
  } else if (!sizes.includes(a.numRb)) {
    out.push({
      field: "prbSize",
      message:
        sizes.length === 1
          ? `PUCCH format ${format} has one RB below 52.6 GHz, not ${a.numRb} (TS 38.213 §9.2.1).`
          : `PUCCH format ${format} has ${sizes.join(", ")} RBs, not ${a.numRb} (TS 38.213 §9.2.1${format === 3 ? ", TS 38.211 §6.3.2.6.3" : ""}).`,
    });
  }
  if (pucchHopping(p, a.numSymbols) && bwp && Number(p.secondHopPrb ?? 0) + a.numRb > bwp.numRb) {
    out.push({ field: "secondHopPRB", message: `The second hop ends ${Number(p.secondHopPrb ?? 0) + a.numRb - bwp.numRb} RB(s) outside the bandwidth part.` });
  }
  if (format === 4 && a.numRb > 1 && p.pi2Bpsk && !pucchLowPaprDmrs(p)) {
    out.push({ field: "lowPaprDmrs", message: "PUCCH format 4 with several RBs and π/2-BPSK only has low-PAPR DMRS (TS 38.211 §6.4.1.3.3.1)." });
  }
  if (format === 1) {
    const codes = pucchTimeDomainCodes(p, a.numSymbols);
    if (Number(p.timeDomainOCC ?? 0) >= codes) {
      out.push({
        field: "TimeDomainOccIdx",
        message: `${a.numSymbols} symbols${pucchHopping(p, a.numSymbols) ? " in two hops" : ""} have ${codes} orthogonal sequence${codes === 1 ? "" : "s"}, so timeDomainOCC goes up to ${codes - 1} (TS 38.211 Tables 6.3.2.4.1-1, -2).`,
      });
    }
  }

  // Control information
  const { harqAck, harqAckLow, sr, csiPart1, csiPart2 } = pucchUci(p);
  const total = harqAck + harqAckLow + sr + csiPart1 + csiPart2;
  if (total === 0) {
    out.push({ field: "UCI", message: "The PUCCH carries nothing: set HARQ-ACK bits, a scheduling request or CSI." });
    return out;
  }
  const inHex = format >= 2 ? total : harqAck + harqAckLow;
  const hex = String(p.uciPayload ?? "").replace(/\s+/g, "");
  if (hex && !/^[0-9a-fA-F]+$/.test(hex)) {
    out.push({ field: "uciPayload", message: "The UCI bits are not valid hex." });
  } else if (hex && Math.ceil(inHex / 4) !== hex.length) {
    out.push({ field: "uciPayload", message: `${inHex} UCI bits take ${Math.ceil(inHex / 4)} hex digits, not ${hex.length}.` });
  }
  if (harqAckLow && !harqAck) {
    out.push({ field: "BitLenLowPriorityHarq", message: "HARQ-ACK of priority 0 goes on a PUCCH of priority 1 only next to HARQ-ACK of priority 1 (TS 38.213 §9)." });
  }
  if (harqAckLow && (csiPart1 || csiPart2)) {
    out.push({ field: "BitLenCsiPart1", message: "A PUCCH with HARQ-ACK of two priorities carries no CSI (TS 38.212 §6.3.1.1.4)." });
    return out;
  }
  if (format <= 1) {
    if (harqAckLow && harqAck + harqAckLow > 2) {
      out.push({ field: "FormatType", message: `PUCCH format ${format} carries one HARQ-ACK bit of each priority (TS 38.213 §9.2.5.3).` });
    } else if (harqAck > 2) {
      out.push({ field: "FormatType", message: `PUCCH format ${format} carries 1 or 2 HARQ-ACK bits, not ${harqAck}; formats 2, 3 and 4 carry more (TS 38.213 §9.2.2).` });
    }
    return out;
  }
  if (total <= 2) {
    out.push({ field: "FormatType", message: `PUCCH format ${format} is for more than 2 bits of UCI; ${total} go on format 0 or 1 (TS 38.213 §9.2.2).` });
  }
  if (total > MAX_PUCCH_BITS) {
    out.push({ field: "UCI", message: `A PUCCH carries at most ${MAX_PUCCH_BITS} bits of UCI, not ${total} (TS 38.213 §9.2.1).` });
  }
  if (csiPart2 > 0 && csiPart1 === 0) {
    out.push({ field: "BitLenCsiPart2", message: "CSI part 2 is never sent without part 1, which says how long it is (TS 38.214 §5.2.3)." });
  }

  // Room for it
  const taken = interlaced ? { ...a, numRb: allocatedPrbs(a, undefined, wf.bwps, { offsetToCarrier: wf.config.offsetToCarrier }).length } : a;
  const { bits, coded } = pucchSizes(taken);
  const rate = Number(p.maxCodeRate ?? 0.25);
  const parts: [string, number, number][] = [
    [harqAckLow ? "The UCI of priority 1" : csiPart2 ? "UCI up to CSI part 1" : "The UCI", bits[0], coded[0]],
    [harqAckLow ? "HARQ-ACK of priority 0" : "CSI part 2", bits[1], coded[1]],
  ];
  for (const [name, needed, room] of parts) {
    if (needed > room) {
      out.push({ field: "prbSize", message: `${name} is ${needed} bits with its CRC and gets ${room} coded bits (TS 38.212 §6.3.1.4). Use more RBs or symbols.` });
    }
  }
  if (out.length) return out;
  const configured = pucchRbsNeeded(taken);
  if (interlaced && chosen.length === 2 && configured <= taken.numRb / 2) {
    out.push({
      severity: "warning",
      field: "interlaces",
      message: `At a code rate of ${rate} these ${total} bits fit in the first interlace, and a device then leaves out the second (TS 38.213 §9.2.3, §9.2.5).`,
    });
  } else if ((csiPart1 || csiPart2) && configured > taken.numRb) {
    out.push({
      severity: "warning",
      field: "maxCodeRate",
      message: `At a code rate of ${rate} this UCI needs ${configured} RBs. A device would leave out CSI until the rest fits (TS 38.213 §9.2.5.2).`,
    });
  } else if (harqAck && format !== 4 && !interlaced && configured < a.numRb) {
    out.push({
      severity: "warning",
      field: "prbSize",
      message: `At a code rate of ${rate} a device sends these ${total} bits on ${configured} RB${configured === 1 ? "" : "s"}, whatever number is configured (TS 38.213 §9.2.3).`,
    });
  }
  return out;
}

// ---- SRS ----

/** What the specification rules out for an SRS by itself, beyond the values of its parameters. */
function validateSrs(wf: Waveform, slot: Slot, a: ChannelAllocation): GrantFinding[] {
  const out: GrantFinding[] = [];
  const s = srsSettings(a.params);
  const bwp = bwpForAllocation(wf.bwps, a.bwpId, "UL");
  if (s.symbols !== a.numSymbols) {
    out.push({ field: "numSymbols", message: `The SRS has ${s.symbols} symbols, and this slot has room for ${a.numSymbols}.` });
    return out;
  }
  const pieces = srsPieces(wf.config, a, a.startRb, slot.index);
  const end = Math.max(...pieces.map((piece) => piece.rbs[piece.rbs.length - 1] + 1));
  if (bwp && end > bwp.numRb) {
    out.push({ field: "configIndex", message: `The SRS reaches ${end - bwp.numRb} RB(s) outside its bandwidth part. Choose a smaller C-SRS or another n_RRC.` });
  }
  const bwpStart = wf.config.offsetToCarrier + (bwp?.startRb ?? 0);
  if (srsFrequencyShift(bwpStart + a.startRb, bwpStart) === null) {
    out.push({
      field: "frequencyShift",
      message: `No freqDomainShift, which goes up to 268, puts an SRS at RB ${a.startRb} of this bandwidth part (TS 38.211 §6.4.1.4.3).`,
    });
  }
  const hops = srsHopCount(a.params);
  const sounded = s.symbols / s.repetition;
  if (s.period === 0 && sounded % hops !== 0) {
    out.push({
      severity: "warning",
      field: "frequencyHopping",
      message: `An aperiodic SRS starts its hops anew in every slot, and it takes ${hops} to cover the bandwidth it hops over. This one makes ${sounded}, so part of it is not sounded as often as the rest (TS 38.214 §6.2.1.1).`,
    });
  }
  return out;
}

/** What a device does when an SRS is in the way of another channel of its own (TS 38.214 §6.2.1), or null. */
function ownSrsConflict(srs: ChannelAllocation, other: ChannelAllocation): string | null {
  const end = other.startSymbol + other.numSymbols;
  const together = srs.startSymbol < end && other.startSymbol < srs.startSymbol + srs.numSymbols;
  const onAir = `This SRS and a ${other.type} of the same device are on the air together.`;
  if (other.type === "PUCCH") {
    return together ? `${onAir} A device leaves out the SRS on those symbols, or a PUCCH with periodic CSI if the SRS is aperiodic (TS 38.214 §6.2.1).` : null;
  }
  if (isPositioning(srs.params)) {
    return together ? `${onAir} A device leaves out an SRS for positioning on those symbols (TS 38.214 §6.2.1.4).` : null;
  }
  return srs.startSymbol < end ? "A device sends its SRS after its PUSCH in the same slot, not before or during it (TS 38.214 §6.2.1)." : null;
}

// ---- PUSCH ----

/**
 * What may differ between the transmissions of one transport block. All else is from
 * one grant and one configuration. UCI and power are each transmission's own.
 */
const OWN_TO_A_REPETITION = new Set(["rv", "occasion", "data", "nominalSymbols"]);

/** Transport blocks sent more than once or over several slots (TS 38.214 §6.1.2.1). */
function validateRepetition(wf: Waveform, slot: Slot, a: ChannelAllocation, nSym: number): GrantFinding[] {
  const out: GrantFinding[] = [];
  const p = a.params;
  const [n, N, typeB] = [occasion(p), slotsPerBlock(p), isRepetitionB(p)];
  const at = "(TS 38.214 §6.1.2.1)";
  if (typeB) {
    const L = nominalSymbols(a);
    if (String(p.mappingType ?? "A") !== "B") out.push({ field: "mappingType", message: `Repetition type B has mapping type B ${at}.` });
    if (p.freqHopping) out.push({ field: "frequencyHopping", message: "Repetition type B hops from one repetition or slot to the next, not within one (TS 38.214 §6.3.2). Place its pieces where they hop to." });
    if (a.numSymbols > L || L > nSym) out.push({ field: "nominalSymbols", message: `A piece of ${a.numSymbols} symbols is not cut from a repetition of ${L}: L is at most ${nSym}, and at least as long as every piece ${at}.` });
    if (a.numSymbols === 1 && L > 1) out.push({ field: "NrOfSymbols", message: `A device leaves out a piece of one symbol unless the whole repetition has one ${at}.` });
    if (!puschCarriesData(p) && a.numSymbols !== L) out.push({ field: "ulSchPresent", message: `Without a transport block the repetition cannot be cut ${at}.` });
    if (n > 0 && p.uciOnPusch && Number(p.csiPart1BitLen ?? 0) > 0) out.push({ field: "csiPart1BitLength", message: `Only the first repetition carries CSI ${at}.` });
  }
  if (!puschCarriesData(p)) {
    if (n > 0 || N > 1) out.push({ field: "ulSchPresent", message: "Without a transport block there is nothing to repeat or to spread over slots." });
    return out;
  }
  const prbs = (x: ChannelAllocation) => allocatedPrbs(x, undefined, wf.bwps, { offsetToCarrier: wf.config.offsetToCarrier }).length;
  const { tbs, codeRate } = computeTbs(a, 0, prbs(a), nSym);
  if (N > 1) {
    const most = codeRate <= 0.25 ? 3840 : 8448;
    if (tbs + (tbs > 3824 ? 24 : 16) > most) {
      out.push({ field: "TBSize", message: `A transport block over ${N} slots is one code block of at most ${most} bits, and this one has ${tbs} and its CRC (TS 38.212 §6.2.3). Use fewer resource blocks or a lower MCS.` });
    }
  }

  const sent = transmissionsOf(wf.slots, a, slot);
  if (sent.length === 0) return out;
  if ((N > 1 || (!typeB && sent.length > 1)) && Number(p.numLayers ?? 1) > 1) {
    out.push({ field: "numLayers", message: `A PUSCH that is repeated slot by slot or spread over slots has one layer ${at}.` });
  }
  const [first] = sent;
  if (first.data.id === a.id && first.slot.index === slot.index) {
    if (n > 0) {
      out.push({ severity: "warning", field: "occasion", message: `The waveform has no earlier transmission of this transport block: no PUSCH before it has RNTI ${p.rnti ?? 1}, HARQ process ${p.harqProcess ?? 0} and a lower n. It is sent with content of its own.` });
    }
    if (repetitionCount(sent, nSym) === null) out.push({ field: "occasion", message: `This transport block is sent more often than numberOfRepetitions can say (TS 38.331).` });
    if (N > 1 && N * (repetitionCount(sent, nSym) ?? 0) > 32) out.push({ field: "occasion", message: `A transport block takes 32 slots at most, repetitions included ${at}.` });
    if (hopsBetween(sent, nSym) === "neither") {
      out.push({ field: "rbStart", message: `The transmissions of a transport block stay on their resource blocks or hop between two places, by slot${typeB ? " or by repetition" : ""} (TS 38.214 §6.3).` });
    }
    return out;
  }

  // A later transmission: everything follows from the first.
  if (a.scheduledBy) out.push({ field: "PDCCH", message: "The DCI of the first transmission schedules this one too. Leave its scheduler empty." });
  const specs = CHANNEL_PARAMS.PUSCH;
  const value = (x: ChannelAllocation, key: string) => String(x.params[key] ?? specs.find((s) => s.key === key)?.default ?? "");
  const differs = specs
    .filter((spec) => !["UCI", "Power", "Channel access"].includes(spec.group ?? "") && !OWN_TO_A_REPETITION.has(spec.key))
    .filter((spec) => value(a, spec.key) !== value(first.data, spec.key) && [a, first.data].some((x) => resolveSpec(spec, x.params).visible))
    .map((spec) => spec.label);
  if (prbs(a) !== prbs(first.data)) differs.push("number of resource blocks");
  if (nominalSymbols(a) !== nominalSymbols(first.data)) differs.push(typeB ? "Nominal length (L)" : "number of symbols");
  if (!typeB && a.startSymbol !== first.data.startSymbol) differs.push("first symbol");
  if (differs.length > 0) {
    out.push({ field: "occasion", message: `This PUSCH carries the transport block of the one in slot #${first.slot.index}, but differs in: ${differs.join(", ")} ${at}.` });
  }
  const m = occasion(first.data.params);
  const rv = rvAfter(codewordParams(first.data, 0).rv, Math.floor(n / N) - Math.floor(m / N));
  if (codewordParams(a, 0).rv !== rv) {
    out.push({ field: "rvIndex", message: `Transmission ${n} has redundancy version ${rv} after one that started with ${codewordParams(first.data, 0).rv} (TS 38.214 Table 6.1.2.1-2).` });
  }
  if (!typeB) {
    const slots = slot.index - first.slot.index;
    if (slots < n - m || (wf.config.duplexMode === "FDD" && slots !== n - m)) {
      out.push({ field: "occasion", message: `Transmission ${n} is ${slots} slot(s) after transmission ${m}. ${wf.config.duplexMode === "FDD" ? "They are in consecutive slots" : "There is one per slot"} ${at}.` });
    }
  }
  return out;
}

/** What the specification rules out for a PUSCH by itself. */
function validatePusch(wf: Waveform, a: ChannelAllocation, nSym: number): GrantFinding[] {
  const out: GrantFinding[] = [];
  const p = a.params;
  const layers = Number(p.numLayers ?? 1);
  const transform = Boolean(p.transformPrecoding);
  const dmrs = puschDmrs(p);
  const bwp = bwpForAllocation(wf.bwps, a.bwpId, "UL");
  const prbs = allocatedPrbs(a, undefined, wf.bwps, { offsetToCarrier: wf.config.offsetToCarrier });
  const dmrsSymbols = new Set(dmrsSymbolsFor(a, nSym));

  // Frequency
  out.push(...interlaceProblems(wf, a));
  if (out.length) return out;
  if (isInterlaced(a) && prbs.length === 0) {
    out.push({ field: "interlaces", message: "The PUSCH has no interlace, so it has no resource blocks." });
    return out;
  }
  if (transform && !isTransformPrecodingSize(prbs.length)) {
    out.push({
      field: "rbStart/rbSize",
      message: `With transform precoding a PUSCH takes a number of RBs with no prime factor above 5 (TS 38.211 §6.3.1.4); ${prbs.length} is not one.`,
    });
  }
  if (p.freqHopping && bwp && Number(p.secondHopPrb ?? 0) + a.numRb > bwp.numRb) {
    out.push({ field: "secondHopPRB", message: `The second hop ends ${Number(p.secondHopPrb ?? 0) + a.numRb - bwp.numRb} RB(s) outside the bandwidth part.` });
  }
  if (isType0(a) && !String(p.rbgBitmap ?? "") && prbs.length !== a.numRb) {
    out.push({
      field: "rbgBitmap",
      message: `Type 0 allocates whole resource block groups: ${prbs.length} of the ${a.numRb} RBs drawn are in groups the rectangle covers completely.`,
    });
  }

  // DM-RS
  if (transform && layers > 1) {
    out.push({ field: "transformPrecoding", message: "DFT-s-OFDM (transform precoding) is single-layer only." });
  } else if (!dmrs.row) {
    out.push({
      field: "dmrsPorts",
      message: `No antenna-port row in TS 38.212 §7.3.1.1.2 gives ${layers} layer(s) with DMRS type ${dmrs.type}, ${dmrs.frontLoad} front-load symbol(s), ${dmrs.cdmGroups} CDM group(s) without data${String(p.dmrsPorts ?? "") ? ` and port(s) ${dmrs.ports.join(", ")}` : ""}.`,
    });
  }
  const typeA = String(p.mappingType ?? "A") === "A";
  const pos3 = Number(p.dmrsTypeAPosition ?? 2) === 3;
  const where = "TS 38.211 §6.4.1.1.3";
  if (p.freqHopping && dmrs.frontLoad === 2) {
    out.push({ field: "ulDmrsSymbPos", message: `Hopping within the slot is defined for single-symbol DM-RS only (${where}, Table 6.4.1.1.3-6).` });
  } else if (typeA && pos3 && !p.freqHopping && Number(p.dmrsAddPos ?? 0) === 3) {
    out.push({ field: "ulDmrsSymbPos", message: `Three additional DM-RS positions need dmrs-TypeA-Position pos2 (${where}).` });
  } else if (typeA && pos3 && dmrs.frontLoad === 2 && a.startSymbol + a.numSymbols === 4) {
    out.push({ field: "ulDmrsSymbPos", message: `Four symbols have no room for a double-symbol DM-RS with dmrs-TypeA-Position pos3 (${where}).` });
  } else if (slotHops(p, a.numSymbols).some((h) => ![...dmrsSymbols].some((l) => l >= a.startSymbol + h.offset && l < a.startSymbol + h.offset + h.length))) {
    out.push({
      field: "ulDmrsSymbPos",
      message: `No DM-RS position is defined for ${p.freqHopping ? "each hop of " : ""}a type ${typeA ? "A" : "B"} PUSCH of ${a.numSymbols} symbols (${where}).`,
    });
  }

  // PT-RS
  if (p.ptrsEnabled && !transform) {
    const ports = puschPtrsPorts(p, dmrs.ports);
    if (ports.some((x) => ptrsSubcarrier(dmrs.type, x.dmrsPort, 0) == null)) {
      out.push({ field: "phaseTrackingRS", message: `PT-RS goes with DMRS ports 0–${dmrs.type === 2 ? 5 : 3} only for type ${dmrs.type} (TS 38.211 Table 6.4.1.2.2.1-1).` });
    }
    if (Number(p.ptrsPorts ?? 1) === 2 && puschCoherence(p) === "full") {
      out.push({ field: "ptrsPorts", message: "A UE that sends its layers coherently has one PT-RS port, and this precoder combines all antenna ports (TS 38.214 §6.2.3.1)." });
    }
    if (!ptrsSent(p, a.numSymbols)) {
      out.push({
        field: "phaseTrackingRS",
        severity: "warning",
        message: `No PT-RS is sent: ${a.numSymbols} symbols are too few for a time density of ${p.ptrsTimeDensity} (TS 38.214 §6.2.3.1).`,
      });
    }
    if (Number(p.ptrsPower ?? 0) === 1 && String(p.txScheme ?? "nonCodebook") !== "codebook") {
      out.push({ field: "ptrsPower", message: "Without a codebook ptrs-Power is always p00 (TS 38.214 §6.2.3.1)." });
    }
  }
  const [groups, samples] = PTRS_GROUPS[String(p.ptrsGroups ?? "2x2")] ?? [0, 0];
  if (p.ptrsEnabled && transform) {
    const at = transformPtrsPositions(groups, samples, 12 * prbs.length);
    if (new Set(at).size !== at.length) {
      out.push({ field: "phaseTrackingRS", message: `${groups} × ${samples} PT-RS samples do not fit in ${prbs.length} RB(s) (TS 38.211 Table 6.4.1.2.2.2-1).` });
    }
  }

  // Transport block and UCI
  const { tbs, qm, codeRate } = computeTbs(a, 0, prbs.length, nSym);
  const carriesData = puschCarriesData(p);
  if (carriesData && tbs === 0) {
    out.push({ field: "TBSize", message: "Transport block size resolves to 0 — the allocation carries no data." });
  }
  if (codeRate > 0.95) {
    out.push({ severity: "warning", field: "targetCodeRate", message: `Target code rate ${codeRate.toFixed(3)} is above 0.95.` });
  }
  if (!p.uciOnPusch) return out;
  const [ackBits, csi1Bits, csi2Bits] = [p.harqAckBitLen, p.csiPart1BitLen, p.csiPart2BitLen].map((n) => Number(n ?? 0));
  const otherBits = otherHarqAckBits(p);
  const cg = cgUciBits(p);
  const written = ackBits + otherBits + csi1Bits + csi2Bits;
  if (written + cg.length === 0) {
    out.push({ field: "uci", message: "UCI is on, but no part of it has any bits." });
    return out;
  }
  if (csi2Bits > 0 && csi1Bits === 0) {
    out.push({ field: "csiPart2BitLength", message: "CSI part 2 is never sent without part 1, which says how long it is (TS 38.214 §5.2.3)." });
  }
  if (cg) {
    if (a.scheduledBy) {
      out.push({ field: "cgUci", message: "Only a PUSCH with a configured grant has CG-UCI. The DCI of this one says what it would (TS 38.212 §6.3.2.1.3)." });
    }
    if (!wf.config.sharedSpectrum) {
      out.push({ field: "cgUci", message: "CG-UCI comes with cg-RetransmissionTimer, which is never configured in licensed spectrum (TS 38.331)." });
    }
    if (!carriesData) {
      out.push({ field: "cgUci", message: "CG-UCI goes with a transport block: a configured grant is always for one (TS 38.212 §6.3.2.4.1.4)." });
    }
    if (isRepetitionB(p)) {
      out.push({ field: "cgUci", message: "A configured grant with cg-RetransmissionTimer has no repetition type B (TS 38.331, pusch-RepTypeIndicator)." });
    }
    if (Number(p.harqProcess ?? 0) > 15 && Number(p.cgHarqProcesses ?? 16) <= 16) {
      out.push({ field: "cgHarqProcesses", message: `HARQ process ${p.harqProcess} takes a configured grant with more than 16 processes (TS 38.212 Table 6.3.2.1.3-1).` });
    }
  }
  const { places, leftOut } = uciPlaces(p);
  if (leftOut > 0) {
    const high = Number(p.priorityIndex ?? 0) === 1;
    const lost = high ? "its HARQ-ACK of priority 0" : "CSI part 2";
    out.push({ field: "csiPart2BitLength", message: `CSI part 2 has no place next to HARQ-ACK of ${high ? "priority 0 on a PUSCH of priority 1" : "both priorities, or CG-UCI and HARQ-ACK of priority 1"}. A device leaves out ${lost} (TS 38.213 §9).` });
    return out;
  }
  if (!carriesData && csi1Bits === 0) {
    out.push({ field: "ulSchPresent", message: "A PUSCH without a transport block carries CSI (TS 38.212 §7.3.1.1.2); set CSI part 1 bits." });
    return out;
  }
  const hex = String(p.uciPayload ?? "").replace(/\s+/g, "");
  if (hex && !/^[0-9a-fA-F]+$/.test(hex)) {
    out.push({ field: "uciPayload", message: "The UCI bits are not valid hex." });
  } else if (hex && Math.ceil(written / 4) !== hex.length) {
    out.push({ field: "uciPayload", message: `${written} UCI bits take ${Math.ceil(written / 4)} hex digits, not ${hex.length}.` });
  }
  if (tbs === 0) return out;

  const perSymbol = uciElements(a, prbs.length, nSym);
  const inDmrs = (12 - dmrsRePerSymbol({ dmrsType: dmrs.type, dmrsCdmGroups: dmrs.cdmGroups })) * prbs.length * dmrsSymbols.size;
  const sizes = uciSizes({
    bits: [places[0].bits, places[1].bits, places[2].bits],
    beta: [places[0].beta, places[1].beta, places[2].beta],
    alpha: Number(p.alphaScaling ?? 1),
    qm,
    codeRate,
    perSymbol,
    total: perSymbol.reduce((sum, n) => sum + n, 0) + inDmrs,
    sentBits: carriesData ? codeBlockBits(tbs, codeRate) : null,
    slots: slotsPerBlock(p),
    nominal: isRepetitionB(p) && carriesData ? uciElements(nominalRepetition(a), prbs.length, nSym).reduce((sum, n) => sum + n, 0) : undefined,
  });
  const elementsOf = [sizes.harqAck, sizes.csiPart1, sizes.csiPart2];
  for (const [i, { name, bits: n }] of places.entries()) {
    const elements = elementsOf[i];
    if (n > 0 && elements * layers * qm < n + uciCrcBits(n)) {
      out.push({
        field: "uci",
        message: `${name} gets ${Math.max(0, elements) * layers * qm} coded bits, too few for its ${n + uciCrcBits(n)} (TS 38.212 §6.3.2.4). Raise its offset or the scaling, or give the PUSCH more resources.`,
      });
    }
  }
  if (isRepetitionB(p) || occasion(p) > 0) {
    // One of several transmissions can hold less than the whole transport block, or nothing of it.
    if (carriesData && sizes.data <= 0) {
      out.push({ severity: "warning", field: "uci", message: "The UCI takes this whole transmission and leaves nothing for the transport block." });
    }
  } else if (carriesData && sizes.data * layers * qm * slotsPerBlock(p) < tbs) {
    out.push({ field: "uci", message: `The UCI leaves ${Math.max(0, sizes.data) * layers * qm} coded bits for a transport block of ${tbs}. Lower the offsets or the scaling.` });
  }
  return out;
}

// ---- Resources claimed twice ----

/** Collisions between everything in the slot, authored or derived, on the carrier grid. */
/**
 * SSB and system information follow their own timing, not the slot the user
 * picks, so nothing stops them from landing on uplink symbols — where no UE
 * receives them (TS 38.213 §11.1).
 */
function validateBroadcastDirection(wf: Waveform, slot: Slot): Finding[] {
  const { config } = wf;
  if (config.duplexMode !== "TDD") return [];
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const firstUplink =
    slot.direction === "U" ? 0 : slot.direction === "S" ? nSym - slotFormat(config, slot.index).uplink : nSym;
  const out: Finding[] = [];
  const check = (name: string, pdu: FapiPdu, field: string, end: number) => {
    if (end <= firstUplink) return;
    out.push({
      severity: "error",
      pdu,
      slotIndex: slot.index,
      field,
      message:
        `${name} falls on uplink symbols of slot #${slot.index}, where no UE receives it (TS 38.213 §11.1). ` +
        "Transmit fewer SSB positions, or change searchSpaceZero or the TDD pattern.",
    });
  };
  for (const { ssbIndex, to } of ssbSpansForSlot(config, wf.ssb, slot.index)) {
    check(`SSB #${ssbIndex}`, "DL_TTI.request/SSB", "ssb-PositionsInBurst", to);
  }
  for (const inst of siInstancesForSlot(config, wf.si, wf.ssb, slot.index)) {
    const ends = siAllocationsInSlot([inst]).map((a) => a.startSymbol + a.numSymbols);
    check(inst.label, pduFor(inst.pdsch), "searchSpaceZero", Math.max(...ends));
  }
  return out;
}

/** Whole resource blocks on some symbols. */
interface Region {
  name: string;
  symbols: number[];
  rbs: Set<number>;
}

interface SharedSlot {
  ssb: Region[];
  coresets: Region[];
  pdschs: { a: ChannelAllocation; name: string; sib1: boolean; prbs: number[] }[];
  nSym: number;
  /** Tells which blocks and symbols a PDSCH does not keep off because of a pattern. */
  isFree: (pdsch: ChannelAllocation) => (rb: number, l: number) => boolean;
}

/** What CSI-RS and PRS may share resource elements with. */
function validateReferenceSignals(wf: Waveform, slot: Slot, { ssb, coresets, pdschs, nSym, isFree }: SharedSlot): Finding[] {
  const signals = slot.allocations.filter((a) => a.type === "CSI-RS" || a.type === "PRS");
  if (signals.length === 0) return [];
  const out: Finding[] = [];
  const { config } = wf;
  const ssbSymbols = cellSsbSymbolsInSlot(config, wf.ssb, slot.index);
  const key = (rb: number, l: number, k: number) => (12 * rb + k) * 14 + l;
  const report = (a: ChannelAllocation, message: string, severity: Severity = "error") =>
    out.push({ pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id, field: "rbStart/rbSize", severity, message });

  const elementsOf = (a: ChannelAllocation): Set<number> => {
    if (a.type === "CSI-RS") return new Set(patternElements(csiRsPattern(config, wf.bwps, a)).map(([rb, l, k]) => key(rb, l, k)));
    const { startRb } = allocationCarrierRb(wf.bwps, a, "DL");
    const out = new Set<number>();
    for (const l of prsSymbols(a, ssbSymbols)) {
      for (const k of prsSubcarriers(a.params, l - a.startSymbol)) {
        for (let rb = startRb; rb < startRb + a.numRb; rb++) out.add(key(rb, l, k));
      }
    }
    return out;
  };
  const sent = signals.map((a) => {
    const { startRb, numRb } = allocationCarrierRb(wf.bwps, a, "DL");
    return {
      a,
      name: a.type === "PRS" ? "PRS" : isZeroPower(a.params) ? "ZP CSI-RS" : "CSI-RS",
      silent: a.type === "CSI-RS" && isZeroPower(a.params),
      elements: elementsOf(a),
      symbols: a.type === "PRS" ? prsSymbols(a, ssbSymbols) : csiRsSymbols(a),
      meets: (rbs: ReadonlySet<number>) => {
        for (let rb = startRb; rb < startRb + numRb; rb++) if (rbs.has(rb)) return true;
        return false;
      },
    };
  });

  for (const [i, x] of sent.entries()) {
    if (x.silent) continue;
    const onSymbols = (r: Region) => r.symbols.some((l) => x.symbols.includes(l)) && x.meets(r.rbs);
    if (x.a.type === "PRS") {
      if (wf.config.mu > 3) report(x.a, `There is no PRS at ${scsKhz(wf.config.mu)} kHz (TS 38.214 §5.1.6.5).`);
      const lost = x.a.numSymbols - x.symbols.length;
      if (lost > 0) {
        report(x.a, `${lost} of the ${x.a.numSymbols} PRS symbols are not sent: an SSB of the cell uses them (TS 38.211 §7.4.1.7.3).`, "warning");
      }
    }
    for (const r of x.a.type === "CSI-RS" ? ssb.filter(onSymbols) : []) {
      report(x.a, `CSI-RS shares resource blocks and symbols with ${r.name}, which no UE expects (TS 38.214 §5.1.6.1.2).`);
    }
    for (const r of coresets.filter(onSymbols)) {
      report(x.a, x.a.type === "PRS" ? `PRS overlaps ${r.name} in this slot.` : `CSI-RS shares resource blocks and symbols with ${r.name}, which no UE expects (TS 38.214 §5.1.6.1).`);
    }
    for (const y of sent.slice(i + 1)) {
      if (!y.silent && [...x.elements].some((e) => y.elements.has(e))) {
        report(x.a, `${x.name} overlaps ${y.a.type === "PRS" ? "PRS" : "another CSI-RS"} in this slot — both claim the same resource elements.`);
      }
    }
  }

  for (const { a: pdsch, name, sib1, prbs } of pdschs) {
    const blocks = new Set(prbs);
    const symbols = Array.from({ length: pdsch.numSymbols }, (_, i) => pdsch.startSymbol + i);
    const free = isFree(pdsch);
    /** Whether an element is in the PDSCH's blocks, and not in some it keeps off. */
    const within = (e: number) => {
      const [rb, l] = [Math.floor(e / 14 / 12), e % 14];
      return blocks.has(rb) && symbols.includes(l) && free(rb, l);
    };
    const near = sent.filter((x) => x.symbols.some((l) => symbols.includes(l)) && x.meets(blocks) && [...x.elements].some(within));
    if (near.length === 0) continue;

    const { type, ports } = pdschDmrs(pdsch.params);
    const dmrsK = cdmGroupsOf(type, ports).flatMap((g) => dmrsSubcarriers(type, g));
    const dmrs = new Set(dmrsSymbolsFor(pdsch, nSym).flatMap((l) => prbs.flatMap((rb) => dmrsK.map((k) => key(rb, l, k)))));
    const dedicated = knowsCsiRs(pdsch.params);
    const avoids = (x: (typeof sent)[number]) => csiRsAvoidedBy(pdsch, dedicated, x.a);
    const avoided = near.filter(avoids);

    for (const x of near) {
      if (x.a.type === "PRS") {
        report(x.a, `PRS overlaps ${name}: no UE maps a PDSCH around PRS by itself, so both claim the same resource elements. Keep it off with “Reserved blocks”, or put it elsewhere.`);
      } else if (sib1 && !x.silent) {
        report(x.a, `CSI-RS shares resource blocks and symbols with ${name}, which no UE expects (TS 38.214 §5.1.6.1).`);
      } else if ((avoids(x) || !x.silent) && [...x.elements].some((e) => dmrs.has(e))) {
        report(x.a, `${x.name} is on the DMRS of ${name}. No UE expects that (TS 38.211 §7.4.1.5.3, TS 38.214 §5.1.4).`);
      } else if (!x.silent && !avoids(x)) {
        // A zero-power resource over it keeps the PDSCH away all the same.
        if ([...x.elements].some((e) => within(e) && !avoided.some((y) => y.elements.has(e)))) {
          const why = dedicated ? `is ${x.a.params.mobility ? "for mobility" : "aperiodic"}` : "is unknown to a UE without a dedicated configuration";
          report(x.a, `CSI-RS overlaps ${name}, which is not mapped around it because it ${why} (TS 38.211 §7.3.1.5).${dedicated ? " Place a ZP CSI-RS over it." : ""}`);
        }
      }
    }
  }
  return out;
}

/** What LTE's reference signals mean for the slot's PDCCHs and PDSCHs. */
function validateLteCrs(
  wf: Waveform,
  slot: Slot,
  { coresets, pdschs, nSym }: Pick<SharedSlot, "pdschs" | "nSym"> & { coresets: (Region & { a: ChannelAllocation; regs: Set<number>; derived: boolean })[] },
): Finding[] {
  const { config } = wf;
  const patterns = config.mu === 0 ? (config.lteCrs ?? []) : [];
  const key = (rb: number, l: number, k: number) => (12 * rb + k) * 14 + l;
  const crs = new Set(patterns.flatMap((p) => lteCrsRegions(config, p, slot.index)).flatMap(patternElements).map(([rb, l, k]) => key(rb, l, k)));
  if (crs.size === 0) return [];
  const out: Finding[] = [];
  const report = (a: ChannelAllocation, field: string, severity: Severity, message: string) =>
    out.push({ pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id, field, severity, message });
  const every = Array.from({ length: 12 }, (_, k) => k);

  for (const { a, name, symbols, rbs, regs, derived } of coresets) {
    const onCrs = (rb: number, l: number) => every.some((k) => crs.has(key(rb, l, k)));
    if (hasWideDmrs(a) && symbols.some((l) => [...rbs].some((rb) => onCrs(rb, l)))) {
      report(a, "precoderGranularity", "error", "With allContiguousRBs no element of a CORESET may be one of LTE's reference signals (TS 38.213 §10.1).");
    } else if ([...regs].some((reg) => onCrs(reg % 1000, Math.floor(reg / 1000)))) {
      report(
        a, "StartSymbolIndex", "warning",
        derived
          ? `LTE's reference signals disturb ${name}.`
          : "The PDCCH shares elements with LTE's reference signals, so a UE need not look for it (TS 38.213 §10.1). They are on symbols " +
            `${[...new Set([...crs].map((e) => e % 14))].sort((x, y) => x - y).join(", ")} of this slot.`,
      );
    }
  }

  for (const { a, name, prbs } of pdschs) {
    const dedicated = knowsReservedResources(a.params);
    if (lteCrsKnownTo(config, a, dedicated).length) {
      const { type, ports } = pdschDmrs(a.params);
      const used = cdmGroupsOf(type, ports).flatMap((g) => dmrsSubcarriers(type, g));
      const hit = dmrsSymbolsFor(a, nSym).filter((l) => prbs.some((rb) => used.some((k) => crs.has(key(rb, l, k)))));
      if (hit.length) {
        report(
          a, "dlDmrsSymbPos", "error",
          `${name} has DMRS where LTE has its reference signals, on symbol${hit.length > 1 ? "s" : ""} ${hit.join(", ")}. No UE expects that (TS 38.214 §5.1.4).`,
        );
      }
    } else if (!dedicated) {
      const lost = prbs.flatMap((rb) => symbolsOf(a).flatMap((l) => every.filter((k) => crs.has(key(rb, l, k))))).length;
      if (lost) {
        report(
          a, "rateMatchPattern", "warning",
          `LTE's reference signals disturb ${lost} elements of ${name}. It is not mapped around them, because a UE without a dedicated configuration does not know of LTE (TS 38.214 §5.1.4).`,
        );
      }
    }
  }
  return out;
}

const symbolsOf = (a: ChannelAllocation) => Array.from({ length: a.numSymbols }, (_, i) => a.startSymbol + i);

function validateSharedResources(wf: Waveform, slot: Slot, rects: { a: ChannelAllocation; rect: Rect }[]): Finding[] {
  const out: Finding[] = [];
  const { config } = wf;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const grant = grantContext(config, wf.si, wf.ssb, wf.slots);
  const coreset0 = coreset0Bwp(config, wf.si.sib1, wf.ssb);
  const siBwps = coreset0 ? [...wf.bwps, coreset0] : wf.bwps;
  const si = siInstancesForSlot(config, wf.si, wf.ssb, slot.index);
  const at = (a: ChannelAllocation) => ({ pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id, field: "rbStart/rbSize" });
  const range = (start: number, n: number) => Array.from({ length: n }, (_, i) => start + i);
  const coreset = (a: ChannelAllocation, bwps: typeof wf.bwps, name: string): Region => ({
    name,
    symbols: symbolsOf(a),
    rbs: new Set(coresetRbs(a, bwps, config.offsetToCarrier)),
  });

  const ssb: (Region & { sent: boolean; bwpId?: string })[] = [];
  for (const one of cellSsbs(config, wf.ssb)) {
    const span = ssbBlockedRbs(config, one);
    const sent = new Set(ssbSpansForSlot(config, one, slot.index).map(({ ssbIndex }) => ssbIndex));
    const nameOf = (index: number) => (one.bwpId === undefined ? `SSB #${index}` : `SSB #${index} of BWP "${wf.bwps.find((b) => b.id === one.bwpId)?.label}"`);
    for (const { ssbIndex, symbols } of ssbSpansForSlot(config, one, slot.index, "assumed")) {
      ssb.push({ sent: sent.has(ssbIndex), bwpId: one.bwpId, name: sent.has(ssbIndex) ? nameOf(ssbIndex) : `a place where a device may expect an SSB (candidate ${ssbIndex})`, symbols, rbs: new Set(range(span.startRb, span.numRb)) });
    }
  }
  const siPdcchs = si.filter((inst) => inst.inSlot.pdcch);
  const siCoresets = siPdcchs.map((inst) => coreset(inst.pdcch, siBwps, `the ${inst.label} CORESET`));
  // A device can be told by its DCI that it need not keep off CORESET#0, and for system information it never does.
  // What is sent there is in its way then, except for the PDCCH that schedules it (TS 38.214 §5.1.4).
  const siCoresetsFor = (pdsch: ChannelAllocation): (Region & { own?: true; met?: true })[] =>
    siPdcchs.map((inst, i) =>
      !si.some((other) => other.pdsch.id === pdsch.id) && avoidsCoreset(config, wf.bwps, inst.pdcch, pdsch, formatOf(wf.slots, slot, pdsch))
        ? siCoresets[i]
        : {
            ...siCoresets[i],
            name: `the ${inst.label} PDCCH`,
            rbs: new Set(pdcchRbs(inst.pdcch, siBwps, config.offsetToCarrier, 1)),
            ...(inst.pdsch.id === pdsch.id ? { own: true } : { met: true }),
          },
    );
  const coresets = [
    ...slot.allocations.filter((a) => a.type === "PDCCH").map((a) => coreset(a, wf.bwps, "a CORESET")),
    ...siCoresets,
  ];

  const pdschs = [
    ...slot.allocations
      .filter((a) => a.type === "PDSCH")
      .map((a) => ({
        a,
        name: "PDSCH",
        sib1: false,
        prbs: allocatedPrbs(a, schedulerOf(wf.slots, slot, a), wf.bwps, grant),
      })),
    ...si.filter((inst) => inst.inSlot.pdsch).map((inst) => ({
      a: inst.pdsch,
      name: `${inst.label} PDSCH`,
      sib1: inst.kind === "sib1",
      prbs: allocatedPrbs(inst.pdsch, inst.pdcch, siBwps, grant),
    })),
  ];

  const shared = ({ a, prbs }: (typeof pdschs)[number]): SharedGrant => ({
    a,
    crbs: new Set(prbs.map((rb) => config.offsetToCarrier + rb)),
    dmrsSymbols: dmrsSymbolsFor(a, nSym),
    format: String(schedulerOf(wf.slots, slot, a)?.params.dciFormat ?? "1_1"),
  });

  // What each PDSCH leaves to the PDCCHs, and those it is not mapped around and must not meet.
  const pdcchsFor = (pdsch: ChannelAllocation): (Region & { own?: true; met?: true })[] =>
    slot.allocations.filter((a) => a.type === "PDCCH").flatMap((a) => {
      const whole = coreset(a, wf.bwps, "a CORESET");
      if (avoidsCoreset(config, wf.bwps, a, pdsch, formatOf(wf.slots, slot, pdsch))) return [whole];
      const left = rbsLeftToPdcch(config, wf.slots, slot, a, pdsch, wf.bwps);
      const others = pdcchRbs(a, wf.bwps, config.offsetToCarrier, dciCount(wf.slots, slot, a)).filter((rb) => !left.includes(rb));
      return [
        { ...whole, name: "its PDCCH", rbs: new Set(left), own: true },
        { ...whole, name: "a PDCCH that does not schedule it", rbs: new Set(others), met: true },
      ];
    });

  // Blocks that a PDSCH keeps off because its device was told to (TS 38.214 §5.1.4.1). Whatever is there is not in its way.
  const keepsOff = new Map(pdschs.map(({ a }) => {
    const blocks = reservedBlocks(config, wf.bwps, slot.index, a, formatOf(wf.slots, slot, a));
    return [a, blocks.map(({ runs, symbols }): Region => ({ name: "blocks reserved for others", symbols, rbs: new Set(runs.flatMap(([first, n]) => range(first, n))) }))] as const;
  }));
  const isFree = (a: ChannelAllocation) => {
    const regions = keepsOff.get(a) ?? [];
    return (rb: number, l: number) => !regions.some((r) => r.symbols.includes(l) && r.rbs.has(rb));
  };

  for (const [i, x] of pdschs.entries()) {
    const symbols = symbolsOf(x.a);
    const dmrs = dmrsSymbolsFor(x.a, nSym);
    const mine = isFree(x.a);
    const hits = (r: Region, theirs: (rb: number, l: number) => boolean = () => true) =>
      r.symbols.some((l) => symbols.includes(l) && x.prbs.some((rb) => r.rbs.has(rb) && mine(rb, l) && theirs(rb, l)));
    for (const r of keepsOff.get(x.a) ?? []) {
      const lost = dmrs.filter((l) => r.symbols.includes(l));
      if (lost.length && x.prbs.some((rb) => r.rbs.has(rb))) {
        out.push({
          ...at(x.a), severity: "error", field: "RateMatchPattern",
          message: `${x.name} has DMRS on symbol${lost.length > 1 ? "s" : ""} ${lost.join(", ")}, in blocks that its device was told to keep free (“Reserved blocks”). No device expects that (TS 38.214 §5.1.4).`,
        });
      }
    }

    // A device has to receive its own PDSCH next to one of a service, but no two for many (TS 38.214 §5.1).
    const forMany = (a: ChannelAllocation) => mbsService(a.params) !== null || ["SI-RNTI", "P-RNTI"].includes(rntiType(a.params));
    const atOnce = pdschs.slice(i + 1).find(
      (y) => forMany(x.a) && forMany(y.a) && (mbsService(x.a.params) || mbsService(y.a.params)) && symbolsOf(y.a).some((l) => symbols.includes(l)),
    );
    if (atOnce) {
      out.push({
        ...at(x.a),
        severity: "warning",
        message: `${x.name} (${rntiType(x.a.params)}) is sent at the same time as ${atOnce.name} (${rntiType(atOnce.a.params)}). No device is expected to receive both (TS 38.214 §5.1).`,
      });
    }

    for (const y of pdschs.slice(i + 1)) {
      if (!hits({ name: y.name, symbols: symbolsOf(y.a), rbs: new Set(y.prbs) }, isFree(y.a))) continue;
      if (si.some((inst) => inst.pdsch === x.a || inst.pdsch === y.a)) {
        out.push({ ...at(x.a), severity: "error", message: `${x.name} overlaps ${y.name} in this slot — both claim the same resource elements.` });
        continue;
      }
      out.push(...sharingProblems(shared(x), shared(y), config.pci).map((f) => ({ ...at(x.a), ...f })));
    }
    // A PDSCH is mapped around the SSB and configured CORESETs (TS 38.214
    // §5.1.4), so sharing blocks with them is normal — for *data*. DMRS cannot
    // be mapped around anything, and only a grant for a C-RNTI or a service avoids CORESETs:
    // SI, paging, random access and Msg4 (TC-RNTI) avoid the SSB alone, and SIB1 not even that.
    const dedicated = knowsReservedResources(x.a.params);
    const known = new Set(ssbsKnownTo(config, siBwps, wf.ssb, x.a).map(({ bwpId }: CellSsb) => bwpId));
    for (const r of [...ssb, ...pdcchsFor(x.a), ...siCoresetsFor(x.a)]) {
      if (!hits(r)) continue;
      const isSsb = "sent" in r;
      if ("met" in r) {
        out.push({ ...at(x.a), severity: "error", message: `${x.name} overlaps ${r.name}, and is not told to keep off its CORESET (TS 38.214 §5.1.4.1). Both claim the same resource elements.` });
        continue;
      }
      if (isSsb && !x.sib1 && !known.has((r as { bwpId?: string }).bwpId)) {
        out.push({ ...at(x.a), severity: "error", message: `${x.name} overlaps ${r.name}. Only RedCap devices in that bandwidth part are told of it, so this one is not mapped around it (TS 38.213 §17.1). Put it elsewhere, or keep it off with “Reserved blocks”.` });
        continue;
      }
      // A place without an SSB is as good as any for SIB1, whose UE takes none to be there.
      if (isSsb && x.sib1 && !r.sent) continue;
      if (isSsb ? x.sib1 : !dedicated && !("own" in r)) {
        out.push({
          ...at(x.a),
          severity: "error",
          message: `${x.name} overlaps ${r.name}, and a UE receiving it does not rate match around that (TS 38.214 §5.1.4).`,
        });
        continue;
      }
      const shared = dmrs.filter((l) => r.symbols.includes(l));
      if (shared.length) {
        out.push({
          ...at(x.a),
          severity: "error",
          message: `${x.name} DMRS on symbol${shared.length > 1 ? "s" : ""} ${shared.join(", ")} is overwritten by ${r.name}. DMRS cannot be rate-matched around, so this transport block could not be decoded — move the PDSCH clear of it in frequency, or change its DMRS positions.`,
        });
      }
    }
  }

  out.push(...validateReferenceSignals(wf, slot, { ssb, coresets, pdschs, nSym, isFree }));

  // SSBs of the cell among themselves, and those of RedCap devices with the PDCCHs of system information.
  const met = (x: Region, y: Region) => x.symbols.some((l) => y.symbols.includes(l)) && [...x.rbs].some((rb) => y.rbs.has(rb));
  for (const [i, own] of ssb.entries()) {
    if (own.bwpId === undefined) continue;
    for (const r of [...ssb.slice(0, i).filter((other) => other.bwpId !== own.bwpId), ...siCoresets].filter((r) => met(own, r))) {
      out.push({ severity: "error", pdu: "DL_TTI.request/SSB", slotIndex: slot.index, field: "absoluteFrequencySSB", message: `${own.name} is on the same resource blocks and symbols as ${r.name}.` });
    }
  }

  // Everything that is not mapped around the SSB or system information.
  for (const { a, rect } of rects) {
    if (channelDef(a.type).link !== "DL" || ["PDSCH", "CSI-RS", "PRS"].includes(a.type)) continue;
    const own: Region =
      a.type === "PDCCH"
        ? coreset(a, wf.bwps, a.type)
        : { name: a.type, symbols: symbolsOf(a), rbs: new Set(range(rect.startRb, rect.numRb)) };
    const meets = (r: Region) => r.symbols.some((l) => own.symbols.includes(l)) && [...r.rbs].some((rb) => own.rbs.has(rb));
    for (const r of ssb.filter(meets)) {
      out.push({ ...at(a), severity: "error", message: `${a.type} collides with ${r.name}.` });
    }
    for (const r of a.type === "PDCCH" ? [] : siCoresets.filter(meets)) {
      out.push({ ...at(a), severity: "warning", message: `${a.type} overlaps ${r.name} in this slot.` });
    }
  }

  const pdcchs = [
    ...slot.allocations
      .filter((a) => a.type === "PDCCH")
      .map((a) => ({ name: "another PDCCH", ...pdcchPlaceOf(a, wf.bwps, config.offsetToCarrier, dciCount(wf.slots, slot, a)) })),
    ...siPdcchs.map((inst) => ({ name: `the ${inst.label} PDCCH`, ...pdcchPlaceOf(inst.pdcch, siBwps, config.offsetToCarrier, 1) })),
  ];
  for (const [i, x] of pdcchs.entries()) {
    for (const y of pdcchs.slice(i + 1)) {
      if (pdcchsCollide(x, y)) {
        out.push({
          ...at(x.a),
          severity: "error",
          field: "CceIndex",
          message: `PDCCH overlaps ${y.name} in this slot — both use the same resource element groups. Move the CORESET or its CCE index.`,
        });
      }
    }
  }
  const authored = pdcchs.length - si.length;
  const withRegs = pdcchs.map((x, i) => ({ ...coreset(x.a, i < authored ? wf.bwps : siBwps, x.name), ...x, derived: i >= authored }));
  out.push(...validateLteCrs(wf, slot, { coresets: withRegs, pdschs, nSym }));
  return out;
}

// ---- Per-slot structural rules ----

/** At 480 and 960 kHz a device gets one PDSCH of its own and one PUSCH per slot (TS 38.214 §5.1.2.1, §6.1.2.1). */
function validateOnePerSlot(slot: Slot): Finding[] {
  const out: Finding[] = [];
  const taken = new Set<string>();
  for (const a of slot.allocations) {
    if ((a.type !== "PDSCH" && a.type !== "PUSCH") || rntiType(a.params) !== "C-RNTI") continue;
    const rnti = Number(a.params.rnti ?? 1);
    if (taken.has(`${a.type} ${rnti}`)) {
      out.push({
        severity: "error", pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id, field: "rnti",
        message: `The device with RNTI ${rnti} has another ${a.type} in this slot. At 480 and 960 kHz it can have one (TS 38.214 §${a.type === "PDSCH" ? "5.1.2.1" : "6.1.2.1"}).`,
      });
    }
    taken.add(`${a.type} ${rnti}`);
  }
  return out;
}

function validateSlot(wf: Waveform, authored: Slot): Finding[] {
  const out: Finding[] = [];
  const { config } = wf;
  const slot = withDmrsPlaced(config, wf.bwps, authored, wf.si, wf.ssb, wf.slots);
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const grant = grantContext(config, wf.si, wf.ssb, wf.slots);
  const typeAPosition = cellDmrsTypeAPosition(wf);
  out.push(...validateSi(wf, slot));

  for (const a of slot.allocations) {
    const link = channelDef(a.type).link;
    const bwp = bwpForAllocation(wf.bwps, a.bwpId, link);
    const base = { pdu: pduFor(a), slotIndex: slot.index, allocationId: a.id };

    out.push(...validateParams(config, slot, a));
    out.push(...validateItsBwp(wf, slot, a));
    out.push(...extensionProblems(wf, slot, a).map((f) => ({ ...base, severity: "error" as const, ...f })));

    // Direction
    const win = symbolWindow(config, slot, a.type);
    if (!win) {
      out.push({
        ...base,
        severity: "error",
        field: "slotDirection",
        message: `${a.type} is a ${link} channel but slot #${slot.index} is ${slot.direction}.`,
      });
    } else if (a.startSymbol < win[0] || a.startSymbol + a.numSymbols > win[1]) {
      out.push({
        ...base,
        severity: "error",
        field: "StartSymbolIndex",
        message:
          `Symbols ${a.startSymbol}–${a.startSymbol + a.numSymbols - 1} reach into the ${link === "DL" ? "uplink" : "downlink"} symbols ` +
          `of this slot: ${link} channels can use ${win[0]}–${win[1] - 1} (TS 38.213 §11.1).`,
      });
    }

    if (a.startSymbol + a.numSymbols > nSym) {
      out.push({
        ...base,
        severity: "error",
        field: "NrOfSymbols",
        message: `Allocation ends at symbol ${a.startSymbol + a.numSymbols - 1}, past the ${nSym}-symbol slot.`,
      });
    }

    // Frequency vs BWP
    if (!bwp) {
      out.push({
        ...base,
        severity: "error",
        field: "BWPSize",
        message: `No ${link} bandwidth part to place this ${a.type} in.`,
      });
    } else if (a.startRb + a.numRb > bwp.numRb) {
      out.push({
        ...base,
        severity: "error",
        field: "rbStart/rbSize",
        message: `RB ${a.startRb}+${a.numRb} overruns the ${bwp.numRb}-RB BWP "${bwp.label}".`,
      });
    }

    // Granularity
    const c = constraintFor(a.type);
    const origin = rbGridOrigin(config, a.type, bwp?.startRb ?? 0);
    // CORESET#0 is where the MIB has it.
    const free = a.type === "PDCCH" && isCoreset0(a);
    if (!free && (a.numRb % c.rbStep !== 0 || (a.startRb - origin) % c.rbStep !== 0)) {
      out.push({
        ...base,
        severity: "error",
        field: "rbStart/rbSize",
        message: `${a.type} takes whole groups of ${c.rbStep} RB${origin % c.rbStep ? `, counted from RB ${origin} here` : ""} (got start ${a.startRb}, size ${a.numRb}).`,
      });
    }

    if (a.type === "PDSCH" || a.type === "PUSCH") {
      const problem = timeAllocationProblem(a, config.cyclicPrefix === "extended");
      if (problem) {
        out.push({ ...base, severity: "error", field: "startSymbol/numSymbols", message: problem });
      } else if (a.type === "PDSCH") {
        const misplaced = pdschDmrsProblem({
          mappingType: String(a.params.mappingType ?? "A"),
          startSymbol: a.startSymbol,
          numSymbols: a.numSymbols,
          typeAPosition: Number(a.params.dmrsTypeAPosition ?? 2),
          addPos: Number(a.params.dmrsAddPos ?? 0),
          frontLoad: pdschDmrs(a.params).frontLoad,
          extendedCp: config.cyclicPrefix === "extended",
          symbols: dmrsSymbolsFor(a, nSym),
        });
        if (misplaced) out.push({ ...base, severity: "error", field: "dlDmrsSymbPos", message: misplaced });
      }
    }

    if (
      (a.type === "PDSCH" || a.type === "PUSCH") &&
      String(a.params.mappingType ?? "A") === "A" &&
      Number(a.params.dmrsTypeAPosition ?? 2) !== typeAPosition
    ) {
      out.push({
        ...base,
        severity: "error",
        field: "dmrsTypeAPosition",
        message: `dmrs-TypeA-Position is one value for the whole cell, announced in the MIB: pos${typeAPosition} here, but this channel uses pos${Number(a.params.dmrsTypeAPosition ?? 2)}.`,
      });
    }

    // PDCCH-specific
    if (a.type === "PDCCH") {
      const al = Number(a.params.aggregationLevel ?? 4);
      const duration = a.numSymbols;
      const nCoresetRb = coresetRbs(a, wf.bwps, config.offsetToCarrier).length;
      const availableCces = Math.floor((nCoresetRb * duration) / 6);
      const cceStart = Number(a.params.cceStart ?? 0);
      const testBits = sendsTestBits(a.params);
      const rntis = dciRntis(wf.slots, slot, a);
      const cceEnd = cceStart + al * Math.max(1, rntis.length);

      out.push(...validateDciFormat(wf, a).map((f) => ({ ...base, severity: "error" as const, ...f })));
      if (rntis.length === 0) {
        out.push({
          ...base,
          severity: "warning",
          field: "dci",
          message: "This PDCCH schedules nothing, so it carries no DCI and transmits nothing.",
        });
      }
      if (a.coresetId === CORESET_0 && !coreset0In(wf).some((c) => c.bwpId === a.bwpId)) {
        const why = coreset0Bwp(config, wf.si.sib1, wf.ssb) ? "No downlink bandwidth part has all of it" : "There is none without the SSB and SIB1";
        out.push({ ...base, severity: "error", field: "controlResourceSetId", message: `This PDCCH is in CORESET 0. ${why} (TS 38.213 §10, §13).` });
      }
      if (duration === 3 && typeAPosition !== 3 && !isCoreset0(a)) {
        out.push({
          ...base,
          severity: "error",
          field: "coresetDuration",
          message: "A three-symbol CORESET needs dmrs-TypeA-Position pos3 (TS 38.211 §7.3.2.2).",
        });
      }
      out.push(...coresetProblems(a, wf.bwps, config.offsetToCarrier).map((f) => ({ ...base, severity: "error" as const, ...f })));
      if (nCoresetRb > 0 && cceEnd > availableCces) {
        out.push({
          ...base,
          severity: "error",
          field: "CceIndex",
          message: `${Math.max(1, rntis.length)} DCI(s) at AL${al} from CCE ${cceStart} need ${cceEnd} CCEs; this CORESET (${nCoresetRb} RB × ${duration} sym) has ${availableCces}.`,
        });
      }
      if (cceStart % al !== 0) {
        out.push({
          ...base,
          severity: "warning",
          field: "CceIndex",
          message: `CCE index ${cceStart} is not a multiple of the aggregation level ${al}; candidates normally start on an AL boundary.`,
        });
      }
      if (!testBits) out.push(...monitoringProblems(a, slot.index, symbolsPerSlot(config.cyclicPrefix)).map((f) => ({ ...base, severity: "warning" as const, ...f })));
      // In a UE-specific search space the monitored CCE locations are a function
      // of the RNTI (TS 38.213 §10.1), so a DCI whose CCE index is not one this
      // RNTI hashes to is not blind-decodable at that location.
      const ssType = String(a.params.searchSpaceType ?? "ue-Specific");
      if (!testBits && !isCommonSearchSpace(ssType) && availableCces >= al) {
        rntis.forEach((rnti, i) => {
          const cce = cceStart + i * al;
          const cands = monitoredCces(a.params, availableCces, al, rnti, slot.index % slotsPerFrame(config.mu));
          if (cands.length === 0 || cands.includes(cce)) return;
          out.push({
            ...base,
            severity: "warning",
            field: "CceIndex",
            message: `CCE index ${cce} is not a monitored candidate for RNTI 0x${rnti
              .toString(16)
              .padStart(4, "0")} at AL${al} in this UE-specific search space (candidates: ${cands.join(
              ", ",
            )}). A blind receiver keys the location off the RNTI (TS 38.213 §10.1).`,
          });
        });
      }
    }

    // PDSCH-specific
    if (a.type === "PDSCH") {
      const pdcch = schedulerOf(wf.slots, slot, a);
      const cap = pdschCapacity(config, slot, wf.ssb, a, wf.bwps, grant);
      const layers = Number(a.params.numLayers ?? 1);
      const prbs = allocatedPrbs(a, pdcch, wf.bwps, grant);
      // Test bits are no transport block, and no device expects them.
      const testBits = sendsTestBits(a.params);
      const tbs = testBits ? [] : Array.from({ length: codewordsForLayers(layers) }, (_, cw) => computeTbs(a, cw, prbs.length, nSym));
      tbs.forEach((t, cw) => {
        const rate = (t.tbs + 24) / (cap.availableRe * t.qm * layersPerCodeword(layers)[cw]);
        const which = tbs.length > 1 ? ` of codeword ${cw}` : "";
        if (t.tbs === 0) {
          out.push({
            ...base,
            severity: "error",
            field: "TBSize",
            message: `Transport block size${which} resolves to 0 — the allocation carries no data.`,
          });
        } else if (cap.availableRe > 0 && rate > 0.95) {
          out.push({
            ...base,
            severity: "error",
            field: "targetCodeRate",
            message: `Effective code rate ${rate.toFixed(3)}${which} exceeds 0.95; a UE is not required to decode this (TS 38.214 §5.1.3).`,
          });
        }
      });
      out.push(...validatePdschGrant(wf, a, pdcch, tbs[0]?.tbs ?? 0).map((f) => ({ ...base, severity: "error" as const, ...f })));
      if (cap.availableRe === 0) {
        out.push({
          ...base,
          severity: "error",
          field: "rbStart/rbSize",
          message: "All resource elements are rate-matched away by higher-priority channels.",
        });
      }
      if (a.scheduledBy) {
        out.push(...validateGrant(wf, slot, a).map((f) => ({ ...base, severity: "error" as const, ...f })));
      } else if (!testBits) {
        out.push({
          ...base,
          severity: "warning",
          field: "PDCCH",
          message: "No PDCCH schedules this PDSCH. Only a device with semi-persistent scheduling expects one like that (TS 38.214 §5.1.2).",
        });
      }

      // Payload fit
      tbs.forEach((t, cw) => out.push(...payloadFindings(slot, a, codewordParams(a, cw).data, t.tbs)));
    }

    if (a.type === "PUCCH") {
      out.push(...validatePucch(wf, a).map((f) => ({ ...base, severity: "error" as const, ...f })));
    }

    // PUSCH-specific
    if (a.type === "PUSCH") {
      out.push(...validatePusch(wf, a, nSym).map((f) => ({ ...base, severity: "error" as const, ...f })));
      out.push(...validateRepetition(wf, slot, a, nSym).map((f) => ({ ...base, severity: "error" as const, ...f })));
      if (a.scheduledBy) out.push(...validateGrant(wf, slot, a).map((f) => ({ ...base, severity: "error" as const, ...f })));
      if (puschCarriesData(a.params) && occasion(a.params) === 0) {
        const nPrb = allocatedPrbs(a, undefined, wf.bwps, { offsetToCarrier: config.offsetToCarrier }).length;
        out.push(...payloadFindings(slot, a, codewordParams(a, 0).data, computeTbs(a, 0, nPrb, nSym).tbs));
      }
    }

    if (a.type === "SRS") {
      out.push(...validateSrs(wf, slot, a).map((f) => ({ ...base, severity: "error" as const, ...f })));
    }

    if (a.type === "PRS" || a.type === "CSI-RS") {
      const problems = a.type === "PRS" ? prsProblems(a) : csiRsProblems(config, wf.bwps, a, nSym);
      out.push(...problems.map((problem) => ({ ...base, severity: "error" as const, ...problem })));
    }
  }

  // Overlap between allocations, on the carrier grid.
  const rects = slot.allocations.map((a) => ({
    a,
    rect: {
      startSymbol: a.startSymbol,
      numSymbols: a.numSymbols,
      startRb: allocationCarrierRb(wf.bwps, a, channelDef(a.type).link).startRb,
      numRb: a.numRb,
    },
  }));
  const occupancy = slotOccupancy(config, wf.bwps, slot, wf.si, wf.ssb, wf.slots);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const x = rects[i];
      const y = rects[j];
      // PDSCH is rate-matched around control and reference signals by design,
      // so those pairings are expected rather than a collision.
      const isRateMatched =
        (x.a.type === "PDSCH" || y.a.type === "PDSCH") && x.a.type !== y.a.type;
      // Two PDSCHs, two PDCCHs, and CSI-RS and PRS with anything are compared by
      // the resources they really use below: none has to be a rectangle.
      const sparse = [x.a.type, y.a.type].some((t) => t === "CSI-RS" || t === "PRS");
      const compared = sparse || (x.a.type === y.a.type && (x.a.type === "PDSCH" || x.a.type === "PDCCH"));
      if (isRateMatched || compared) continue;
      if (channelDef(x.a.type).link !== channelDef(y.a.type).link) continue;
      const uplink = channelDef(x.a.type).link === "UL";
      const pair = [x.a, y.a].map((a) => a.type).sort().join("+");
      const together = x.a.startSymbol < y.a.startSymbol + y.a.numSymbols && y.a.startSymbol < x.a.startSymbol + x.a.numSymbols;
      if (pair === "PUCCH+PUSCH" && together && Number(x.a.params.rnti ?? 1) === Number(y.a.params.rnti ?? 1)) {
        out.push({
          severity: "warning",
          pdu: "UL_TTI.request/PUCCH",
          slotIndex: slot.index,
          allocationId: (x.a.type === "PUCCH" ? x.a : y.a).id,
          field: "RNTI",
          message: "This PUCCH and a PUSCH of the same device are on the air together. A device puts the UCI on the PUSCH instead (TS 38.213 §9).",
        });
      }
      if (pair === "PUCCH+PUCCH" && pucchsAreOrthogonal(x.a, y.a, wf.config.pci)) continue;
      if (x.a.type === "SRS" && y.a.type === "SRS") {
        const lines = [x, y].map(({ a, rect }) => srsLines(config, a, rect.startRb, slot.index));
        if (srsAreOrthogonal(x.a, y.a, lines[0], lines[1])) continue;
      } else if (pair === "PUCCH+SRS" || pair === "PUSCH+SRS") {
        const [srs, other] = x.a.type === "SRS" ? [x.a, y.a] : [y.a, x.a];
        const conflict = Number(srs.params.rnti ?? 1) === Number(other.params.rnti ?? 1) ? ownSrsConflict(srs, other) : null;
        if (conflict) {
          out.push({ severity: "warning", pdu: "UL_TTI.request/SRS", slotIndex: slot.index, allocationId: srs.id, field: "RNTI", message: conflict });
        }
      }
      if (uplink ? piecesOverlap(occupancy.piecesOf(x.a), occupancy.piecesOf(y.a)) : overlaps(x.rect, y.rect)) {
        if (pair === "PUSCH+PUSCH") {
          const [one, other] = [x.a, y.a].map((a) => ({ a, crbs: new Set<number>(), dmrsSymbols: dmrsSymbolsFor(a, nSym) }));
          const found = sharingProblems(one, other, config.pci);
          out.push(...found.map((f) => ({ pdu: pduFor(x.a), slotIndex: slot.index, allocationId: x.a.id, ...f })));
          continue;
        }
        out.push({
          severity: "error",
          pdu: pduFor(x.a),
          slotIndex: slot.index,
          allocationId: x.a.id,
          field: "rbStart/rbSize",
          message: `${x.a.type} overlaps ${y.a.type} in this slot — both claim the same resource elements.`,
        });
      }
    }
  }

  // Whether to leave the blocks of a PRACH occasion free is the base station's choice.
  const prachPieces = prachSetups(wf).flatMap((setup) => {
    const preambles = prachSpansForSlot({ ...wf, prach: setup.prach }, slot.index);
    const width = preambles.length ? (resolvePrach(config, setup.prach)?.blocks ?? 0) : 0;
    return preambles.map(({ occasion, from, to }) => ({
      startSymbol: Math.floor(from),
      numSymbols: Math.ceil(to) - Math.floor(from),
      rbs: Array.from({ length: width }, (_, i) => (prachFirstRb(config, setup, occasion.fdmIndex) ?? NaN) + i),
    }));
  });
  for (const { a } of prachPieces.length ? rects : []) {
    if (channelDef(a.type).link === "UL" && piecesOverlap(occupancy.piecesOf(a), prachPieces)) {
      out.push({
        severity: "warning",
        pdu: pduFor(a),
        slotIndex: slot.index,
        allocationId: a.id,
        field: "rbStart/rbSize",
        message: `${a.type} shares resource blocks with a preamble, so the two disturb each other.`,
      });
    }
  }

  if (config.mu > 4) out.push(...validateOnePerSlot(slot));
  out.push(...validateBroadcastDirection(wf, slot), ...validateTurnaround(wf, slot), ...validateSharedResources(wf, slot, rects));
  return out;
}

export interface ValidationReport {
  findings: Finding[];
  errors: number;
  warnings: number;
  /** True when nothing would stop a generator consuming this configuration. */
  generatable: boolean;
}

/** Validate a whole waveform. */
export function validateWaveform(authored: Waveform): ValidationReport {
  const wf = withBuiltSib1(authored);
  const findings = [...validateSib1(authored), ...validateCarrier(wf), ...validateDevices(wf), ...validateLteCarriers(wf), ...validateRateMatch(wf), ...validateSharedSpectrum(wf), ...validateSsb(wf), ...validatePrach(wf), ...validateCoresets(wf)];
  for (const slot of wf.slots) findings.push(...validateSlot(wf, slot));

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.length - errors;
  return { findings, errors, warnings, generatable: errors === 0 };
}

/** What is wrong with the PDSCHs of system information, once SIB1 has what room there is. For the dialog that sets them up. */
export function siProblems(authored: Waveform): string[] {
  const wf = withBuiltSib1(withRoomForSib1(authored));
  return [...new Set(wf.slots.flatMap((slot) => validateSi(wf, slot).map((f) => f.message)))];
}

/** Findings scoped to one slot, for the inspector. */
export function validateSlotOnly(wf: Waveform, slot: Slot): Finding[] {
  return validateSlot(withBuiltSib1(wf), slot);
}
