// The frequencies of a carrier as they are typed.

import { defaultUplinkMHz } from "../domain/defaults";
import type { Frequencies } from "../domain/retune";
import type { WaveformConfig } from "../domain/types";

export type Grid = Pick<WaveformConfig, "duplexMode" | "bandwidthMHz">;

/** What is typed. An empty uplink means where the band has it. */
export interface FrequencyInput {
  carrier: string;
  uplink: string;
}

export const usualUplink = (grid: Grid, carrier: string) => defaultUplinkMHz({ ...grid, carrierFreqMHz: Number(carrier) });

export function frequenciesOf(grid: Grid, { carrier, uplink }: FrequencyInput): Frequencies {
  const uplinkFreqMHz = Number(uplink) > 0 ? Number(uplink) : usualUplink(grid, carrier);
  return { carrierFreqMHz: Number(carrier), ...(grid.duplexMode === "FDD" && uplinkFreqMHz ? { uplinkFreqMHz } : {}) };
}

/** What these fields show for a waveform. */
export function inputOf(config: WaveformConfig): FrequencyInput {
  const carrier = String(config.carrierFreqMHz);
  const isUsual = config.uplinkFreqMHz === usualUplink(config, carrier);
  return { carrier, uplink: isUsual ? "" : String(config.uplinkFreqMHz ?? config.carrierFreqMHz) };
}
