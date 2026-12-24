import { describe, expect, it } from "vitest";
import { rbgs, rbgSize, rbRuns, vrbToPrb } from "./vrb";

describe("VRB-to-PRB interleaving (TS 38.211 §7.3.1.6)", () => {
  const map = (size: number, bundleSize: number, bundleOffset: number) =>
    vrbToPrb({ startRb: 0, size, bundleSize, bundleOffset, interleaved: true });

  it("is always a permutation of the region", () => {
    for (const size of [24, 25, 48, 51, 96, 273]) {
      for (const L of [2, 4]) {
        for (let offset = 0; offset < L; offset++) {
          expect([...map(size, L, offset)].sort((a, b) => a - b)).toEqual(Array.from({ length: size }, (_, i) => i));
        }
      }
    }
  });

  it("writes rows and reads columns, two rows deep", () => {
    // 24 RBs, L = 2: 12 bundles, C = 6, so bundles 0, 1, 2 land on 0, 6, 1.
    expect(map(24, 2, 0).slice(0, 6)).toEqual([0, 1, 12, 13, 2, 3]);
  });

  it("starts with a short bundle when the region is off the bundle grid", () => {
    // One RB, then pairs: 13 bundles, C = 6, and bundle 6 starts at RB 11.
    expect(map(24, 2, 1).slice(0, 5)).toEqual([0, 11, 12, 1, 2]);
  });

  it("leaves the last bundle where it is", () => {
    for (const [size, L, offset] of [[24, 2, 0], [51, 2, 0], [51, 4, 3]]) expect(map(size, L, offset)[size - 1]).toBe(size - 1);
  });
});

describe("resource block groups (TS 38.214 §5.1.2.2.1)", () => {
  it("takes the nominal size from the bandwidth part's", () => {
    expect([36, 37, 72, 73, 144, 145, 273].map((n) => rbgSize(n, 1))).toEqual([2, 4, 4, 8, 8, 16, 16]);
    expect([36, 37, 73, 145].map((n) => rbgSize(n, 2))).toEqual([4, 8, 16, 16]);
  });

  it("aligns groups to the common grid", () => {
    expect(rbgs(0, 10, 1)).toEqual([[0, 2], [2, 2], [4, 2], [6, 2], [8, 2]]);
    expect(rbgs(3, 6, 1)).toEqual([[0, 1], [1, 2], [3, 2], [5, 1]]);
  });
});

it("merges resource blocks into runs", () => {
  expect(rbRuns([5, 1, 2, 3, 9])).toEqual([[1, 3], [5, 1], [9, 1]]);
});
