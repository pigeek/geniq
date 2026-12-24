/** What to show before anything is generated. */

import { prachSetups, resolvePrach } from "../domain/prach";
import { cellSsbs, ssbCaseMu, ssbExtent } from "../domain/ssb";
import type { Waveform } from "../domain/types";
import { isModulationCompression, type About, type GeneratorOptions } from "./wasm";

/**
 * The most a fronthaul capture can take: every block of every symbol on every port. What is empty is
 * not sent, so most captures are smaller. PRACH counts as one port more, and that of RedCap devices as another: its
 * symbols are the grid's or longer, and so have no more elements than the blocks they take. So does an SSB that is not on the grid, on every
 * port: with symbols a quarter as long there are more messages, but it is sent less than a quarter of the time.
 */
export function captureBytesAtMost(about: About, blocks: number, symbolsPerSlot: number, options: GeneratorOptions): number {
  // A parameter or a mask of up to 2 octets, then 24 values.
  let perBlock = (options.compression === "none" ? 0 : options.compression.endsWith("-selective") ? 2 : 1) + 3 * options.iqWidth;
  let control = 60;
  if (isModulationCompression(options.compression)) {
    // Points have 5 bits at most. With PT-RS, every block can be a section of its own, with a header of up to
    // 12 octets, and one of up to 24 in the C-plane.
    perBlock = Math.max(perBlock, 3 * 5 + 2 + 12);
    control += blocks * 24;
  }
  const messages = Math.ceil((blocks * perBlock) / (options.mtu - 16));
  // pcap record, Ethernet with VLAN, eCPRI, and the headers of the message and its section.
  const headers = 16 + 18 + 8 + 4 + 12;
  const userPlane = symbolsPerSlot * (blocks * perBlock + messages * headers);
  const controlPlane = 16 + control;
  const flows = about.ports * (about.ssbEaxcId === null ? 1 : 2) + [about.prachEaxcId, about.redCapPrachEaxcId].filter((id) => id !== null).length;
  return 24 + about.slots * flows * (userPlane + controlPlane);
}

/**
 * Why there can be no fronthaul capture. O-RAN's messages have no code for the two widest spacings, 480 and 960 kHz,
 * and place an SSB that is not on the carrier's grid in steps of half a subcarrier.
 */
export function whyNoCapture(waveform: Waveform): string | undefined {
  const { config, ssb } = waveform;
  const carrier = 15 * 2 ** config.mu;
  const ofSsb = ssb.enabled ? 15 * 2 ** ssbCaseMu(ssb.ssbCase) : 0;
  const ofPreambles = prachSetups(waveform).map(({ prach }) => (prach.enabled && resolvePrach(config, prach)?.spacing) || 0);
  const spacings = [carrier, ...ofPreambles, ofSsb];
  const tooWide = spacings.find((khz) => khz > 240);
  if (tooWide !== undefined) return `Not possible here: O-RAN's fronthaul specification has no subcarrier spacing of ${tooWide} kHz.`;
  const offsets = cellSsbs(config, ssb).map((one) => ((ssbExtent(config, one).first - 6 * config.nRB) * carrier) / ofSsb);
  const offset = offsets.find((o) => !Number.isInteger(2 * o));
  if (offset === undefined) return undefined;
  return `Not possible here: O-RAN's fronthaul specification places an SSB in steps of half a subcarrier, and this one is ${Math.abs(offset % 1)} of its ${ofSsb} kHz off.`;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit++;
  }
  return `${unit === 0 || bytes >= 100 ? Math.round(bytes) : bytes.toFixed(1)} ${units[unit]}`;
}
