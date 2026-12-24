// From the virtual resource blocks a DCI assigns to the physical ones on air.
//
// TS 38.211 §7.3.1.6 defines the interleaving three ways, depending on who the
// PDSCH is for. They differ only in which resource blocks are interleaved and
// where the bundle grid is anchored, so the region is resolved once, here, and
// everything downstream applies a single rule to it.

export interface VrbRegion {
  /** First physical RB of the region, relative to the carrier. VRB 0 maps into it. */
  startRb: number;
  /** Resource blocks in the region. */
  size: number;
  /** Bundle size L: 2, or 4 for a UE-specific PDSCH configured with n4. */
  bundleSize: number;
  /** How far the region's first RB sits into a bundle, i.e. RBs missing from bundle 0. */
  bundleOffset: number;
  interleaved: boolean;
}

/** `prb[vrb]`, both relative to the region (TS 38.211 §7.3.1.6). */
export function vrbToPrb(region: VrbRegion): number[] {
  const { size, bundleSize: L, bundleOffset } = region;
  const identity = Array.from({ length: size }, (_, i) => i);
  if (!region.interleaved) return identity;

  // Bundles as [start, length] over the region: a short first one, a short last.
  const bundles: [number, number][] = [];
  for (let start = 0, len = Math.min(size, L - bundleOffset); start < size; start += len, len = Math.min(L, size - start)) {
    bundles.push([start, len]);
  }
  const n = bundles.length;
  const R = 2;
  const C = Math.floor(n / R);
  const target = Array.from({ length: n }, (_, j) => j);
  for (let c = 0; c < C; c++) for (let r = 0; r < R; r++) if (c * R + r < n - 1) target[c * R + r] = r * C + c;
  // The last bundle always stays put; it may be the short one.
  const out = identity.slice();
  for (let j = 0; j < n; j++) for (let i = 0; i < bundles[j][1]; i++) out[bundles[j][0] + i] = bundles[target[j]][0] + i;
  return out;
}

/** Nominal RBG size P (TS 38.214 Table 5.1.2.2.1-1, and 6.1.2.2.1-1 for the uplink). */
export function rbgSize(bwpSize: number, configuration: number): number {
  const row = bwpSize <= 36 ? [2, 4] : bwpSize <= 72 ? [4, 8] : bwpSize <= 144 ? [8, 16] : [16, 16];
  return row[configuration === 2 ? 1 : 0];
}

/**
 * Resource block groups of a bandwidth part as [start, length], relative to it.
 * The groups are aligned to the common grid, so the first can be short.
 */
export function rbgs(bwpStartCrb: number, bwpSize: number, configuration: number): [number, number][] {
  const P = rbgSize(bwpSize, configuration);
  const out: [number, number][] = [];
  for (let start = 0, len = Math.min(bwpSize, P - (bwpStartCrb % P)); start < bwpSize; start += len, len = Math.min(P, bwpSize - start)) {
    out.push([start, len]);
  }
  return out;
}

/** Merge a list of RB indices into [start, length] runs. */
export function rbRuns(rbs: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const rb of [...rbs].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && rb === last[0] + last[1]) last[1]++;
    else if (!last || rb > last[0] + last[1]) out.push([rb, 1]);
  }
  return out;
}
