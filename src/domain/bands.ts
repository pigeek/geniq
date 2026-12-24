// NR operating bands: TS 38.101-1 Table 5.2-1 and TS 38.101-2 Table 5.2-1. Those without a downlink or an uplink of
// their own are not here, since no cell can be in one alone, and neither are those of satellites.

import type { WaveformConfig } from "./types";

type Range = [fromMHz: number, toMHz: number];
interface Band {
  band: number;
  dl: Range;
  /** The downlink's in TDD. */
  ul: Range;
  tdd: boolean;
}

const FDD: [band: number, ulFrom: number, ulTo: number, dlFrom: number, dlTo: number][] = [
  [1, 1920, 1980, 2110, 2170], [2, 1850, 1910, 1930, 1990], [3, 1710, 1785, 1805, 1880], [5, 824, 849, 869, 894],
  [7, 2500, 2570, 2620, 2690], [8, 880, 915, 925, 960], [12, 699, 716, 729, 746], [13, 777, 787, 746, 756],
  [14, 788, 798, 758, 768], [18, 815, 830, 860, 875], [20, 832, 862, 791, 821], [24, 1626.5, 1660.5, 1525, 1559],
  [25, 1850, 1915, 1930, 1995], [26, 814, 849, 859, 894], [28, 703, 748, 758, 803], [30, 2305, 2315, 2350, 2360],
  [65, 1920, 2010, 2110, 2200], [66, 1710, 1780, 2110, 2200], [70, 1695, 1710, 1995, 2020], [71, 663, 698, 617, 652],
  [74, 1427, 1470, 1475, 1518], [85, 698, 716, 728, 746], [91, 832, 862, 1427, 1432], [92, 832, 862, 1432, 1517],
  [93, 880, 915, 1427, 1432], [94, 880, 915, 1432, 1517], [100, 874.4, 880, 919.4, 925],
];
const TDD: [band: number, from: number, to: number][] = [
  [34, 2010, 2025], [38, 2570, 2620], [39, 1880, 1920], [40, 2300, 2400], [41, 2496, 2690], [46, 5150, 5925],
  [48, 3550, 3700], [50, 1432, 1517], [51, 1427, 1432], [53, 2483.5, 2495], [77, 3300, 4200], [78, 3300, 3800],
  [79, 4400, 5000], [90, 2496, 2690], [96, 5925, 7125], [101, 1900, 1910], [102, 5925, 6425], [104, 6425, 7125],
  [257, 26500, 29500], [258, 24250, 27500], [259, 39500, 43500], [260, 37000, 40000], [261, 27500, 28350],
  [262, 47200, 48200], [263, 57000, 71000],
];
export const BANDS: Band[] = [
  ...FDD.map(([band, ulFrom, ulTo, dlFrom, dlTo]): Band => ({ band, ul: [ulFrom, ulTo], dl: [dlFrom, dlTo], tdd: false })),
  ...TDD.map(([band, from, to]): Band => ({ band, ul: [from, to], dl: [from, to], tdd: true })),
];
/** Below 7 GHz, the bands that are shared with others. */
const SHARED = [46, 96, 102];

/** The bands a carrier can be in, the narrowest first, since a cell in a part of a wider band is usually meant to be in the part. */
export function bandsOf(config: Pick<WaveformConfig, "duplexMode" | "carrierFreqMHz" | "uplinkFreqMHz" | "bandwidthMHz" | "sharedSpectrum">): Band[] {
  const { duplexMode, carrierFreqMHz, uplinkFreqMHz, bandwidthMHz, sharedSpectrum } = config;
  const holds = ([from, to]: Range, centre: number) => from <= centre - bandwidthMHz / 2 && centre + bandwidthMHz / 2 <= to;
  const width = ({ dl }: Band) => dl[1] - dl[0];
  const inFr1 = carrierFreqMHz < 7125;
  return BANDS
    .filter(({ tdd, band }) => tdd === (duplexMode === "TDD") && (!inFr1 || SHARED.includes(band) === Boolean(sharedSpectrum)))
    .filter(({ dl, ul, tdd }) => holds(dl, carrierFreqMHz) && (tdd || !uplinkFreqMHz || holds(ul, uplinkFreqMHz)))
    .sort((a, b) => width(a) - width(b) || a.band - b.band);
}

/** A band at the downlink's frequency for a carrier that no band is meant for, such as an FDD one where all are TDD. */
export const bandNear = ({ carrierFreqMHz }: Pick<WaveformConfig, "carrierFreqMHz">): Band | undefined =>
  BANDS.filter(({ dl }) => dl[0] <= carrierFreqMHz && carrierFreqMHz <= dl[1]).sort((a, b) => a.dl[1] - a.dl[0] - (b.dl[1] - b.dl[0]))[0];

/** Bands whose uplink is much narrower than their downlink, so that no distance between the two is given. */
const UNPAIRED = [91, 92, 93, 94];

/** Where a band's uplink is for a downlink at some frequency (TS 38.101-1 Table 5.4.4-1), if the band says. */
export function pairedUplinkMHz(band: number | undefined, carrierFreqMHz: number): number | undefined {
  const own = BANDS.find((b) => b.band === band);
  return own && !own.tdd && !UNPAIRED.includes(own.band) ? carrierFreqMHz + own.ul[0] - own.dl[0] : undefined;
}

/** NR-ARFCN of a frequency (TS 38.104 Table 5.4.2.1-1), and how far off in kHz the frequency is that it stands for. */
export function arfcnOf(mhz: number): { arfcn: number; offKhz: number } {
  const [stepKhz, fromMHz, first] = mhz < 3000 ? [5, 0, 0] : mhz < 24250 ? [15, 3000, 600000] : [60, 24250.08, 2016667];
  const steps = Math.round(((mhz - fromMHz) * 1000) / stepKhz);
  return { arfcn: first + steps, offKhz: Math.abs((mhz - fromMHz) * 1000 - steps * stepKhz) };
}
