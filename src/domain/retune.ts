// The same waveform at another carrier frequency. Its channels stay where they are on the grid. What the specification
// ties to the frequency follows: Point A, how many SSBs there can be, the tables for CORESET#0 and random access, and
// what SIB1 says about the band.

import { bandsOf } from "./bands";
import { pointAForCentre } from "./carrier";
import { resolveAllocation } from "./constraints";
import { settled } from "./coresets";
import { defaultCell } from "./defaults";
import { carrierBandwidths, carrierMus, frequencyRange, scsKhz, suggestNrb, type Mu } from "./nr";
import { prachTable, resolvePrach, shortSpacings, type PrachConfig } from "./prach";
import { defaultRedCapPrach } from "./redcap";
import { withRoomForSib1 } from "./sib1";
import { siForCell, type SiConfig } from "./si";
import { ssbForCarrier, transmittedSsbs, type SsbConfig } from "./ssb";
import type { Waveform, WaveformConfig } from "./types";

/** Centres of the carrier. With FDD the first is the downlink's, and the uplink is taken to be there too if it has none. */
export type Frequencies = Pick<WaveformConfig, "carrierFreqMHz" | "uplinkFreqMHz">;

const list = (values: number[], unit: string) => `${values.join(", ").replace(/, ([^,]*)$/, " or $1")} ${unit}`;

/** Why a carrier with this grid cannot be at a frequency (TS 38.104 §5.3.2), or null if it can. */
export function whyNotAt(config: WaveformConfig, carrierFreqMHz: number): string | null {
  if (!(carrierFreqMHz > 0) || !Number.isFinite(carrierFreqMHz)) return "A carrier needs a frequency above 0 MHz.";
  const mu = config.mu as Mu;
  const range = frequencyRange(carrierFreqMHz);
  const spacings = carrierMus(carrierFreqMHz);
  const where = `at ${carrierFreqMHz} MHz (${range})`;
  if (!spacings.includes(mu)) {
    return `This waveform has a subcarrier spacing of ${scsKhz(mu)} kHz, and a carrier ${where} can have ${list(spacings.map((m) => scsKhz(m)), "kHz")} (TS 38.104 §5.3.2).`;
  }
  const widths = carrierBandwidths(carrierFreqMHz, mu);
  if (range === frequencyRange(config.carrierFreqMHz)) return null;
  if (!widths.includes(config.bandwidthMHz)) {
    return `This waveform is ${config.bandwidthMHz} MHz wide, and with ${scsKhz(mu)} kHz a carrier ${where} can have ${list(widths, "MHz")} (TS 38.104 §5.3.2).`;
  }
  const most = suggestNrb(config.bandwidthMHz, mu, carrierFreqMHz);
  return config.nRB <= most ? null : `This waveform has ${config.nRB} resource blocks, and a carrier of ${config.bandwidthMHz} MHz ${where} has ${most} (TS 38.104 §5.3.2).`;
}

/**
 * The SSBs of the cell. Up to 3 GHz there are places for four and above that for eight (TS 38.213 §4.1), and new places
 * stay empty. Those that are gone are remembered, for a way back.
 */
function ssbAt(before: WaveformConfig, config: WaveformConfig, ssb: SsbConfig): SsbConfig {
  const fitted = ssbForCarrier(config, ssb);
  const sent = transmittedSsbs(before, ssb);
  const places = transmittedSsbs(config, fitted).length;
  if (places === sent.length) return fitted;
  const known = ssb.positionsInBurst ?? sent;
  return { ...fitted, positionsInBurst: Array.from({ length: Math.max(places, known.length) }, (_, i) => known[i] ?? false) };
}

/** Random access settings, or the usual ones where these are not possible any more. */
function prachAt(before: WaveformConfig, config: WaveformConfig, prach: PrachConfig, usual: () => PrachConfig): PrachConfig {
  const resolved = prachTable(before) === prachTable(config) ? resolvePrach(config, prach) : undefined;
  const fits = resolved && (resolved.long || shortSpacings(config, prach.sequenceLength).includes(prach.scsKhz));
  return fits ? prach : { ...usual(), enabled: prach.enabled };
}

/** SIB1 names the band. One that was chosen for the old frequency goes when others have the new one and it does not. */
function bandAt(config: WaveformConfig, si: SiConfig): SiConfig {
  const { band, ...settings } = si.sib1.settings ?? {};
  const there = bandsOf(config);
  if (band === undefined || there.length === 0 || there.some((b) => b.band === band)) return si;
  return { ...si, sib1: { ...si.sib1, settings: settings as SiConfig["sib1"]["settings"] } };
}

/** The waveform at other frequencies. Ask `whyNotAt` first whether its carrier can be there. */
export function retuned(wf: Waveform, { carrierFreqMHz, uplinkFreqMHz }: Frequencies): Waveform {
  const { uplinkFreqMHz: _, ...rest } = wf.config;
  let config: WaveformConfig = {
    ...rest,
    carrierFreqMHz,
    ...(rest.duplexMode === "FDD" && uplinkFreqMHz ? { uplinkFreqMHz } : {}),
    pointAMHz: pointAForCentre(carrierFreqMHz, rest.nRB, rest.mu as Mu, rest.offsetToCarrier),
  };
  const [from, to] = [frequencyRange(wf.config.carrierFreqMHz), frequencyRange(carrierFreqMHz)];
  let { ssb, si, slots } = wf;
  if ((from === "FR1") !== (to === "FR1")) {
    // Everything that leads a device to the cell is another there: SSB cases, search spaces and tables.
    const usual = defaultCell(config);
    ssb = { ...usual.ssb, enabled: ssb.enabled, periodicityMs: ssb.periodicityMs, betaPssDb: ssb.betaPssDb };
    const { coreset0, searchSpace0 } = usual.si.sib1;
    si = { ...si, sib1: { ...si.sib1, coreset0, searchSpace0 } };
  } else {
    ssb = ssbAt(wf.config, config, ssb);
    si = siForCell(si, wf, { config, ssb });
  }
  const prach = prachAt(wf.config, config, wf.prach, () => defaultCell(config).prach);
  const { redCap } = config;
  const part = wf.bwps.find((b) => b.link === "UL" && b.isRedCapInitial);
  if (redCap?.prach && part) {
    config = { ...config, redCap: { ...redCap, prach: prachAt(wf.config, config, redCap.prach, () => defaultRedCapPrach(config, prach, part)) } };
  }
  // Above 52.6 GHz a PUCCH can have more blocks than below (TS 38.213 §9.2.1).
  if (from !== to) slots = slots.map((s) => ({ ...s, allocations: s.allocations.map((a) => resolveAllocation(config, s, a, wf.bwps)) }));
  return withRoomForSib1(settled({ ...wf, config, ssb, si: bandAt(config, si), prach, slots }));
}

/** SSBs that a waveform sends and that have no place at another frequency. */
export function ssbsWithoutPlace(wf: Waveform, at: Waveform): number[] {
  if (!wf.ssb.enabled) return [];
  const after = transmittedSsbs(at.config, at.ssb);
  return transmittedSsbs(wf.config, wf.ssb).flatMap((on, i) => (on && !after[i] ? [i] : []));
}
