import { describe, expect, it } from "vitest";

import {
  firstCandidateCce,
  isCommonSearchSpace,
  searchSpaceCandidates,
  searchSpaceY,
} from "./searchSpace";

describe("search-space hashing (TS 38.213 §10.1)", () => {
  it("a common search space is RNTI-independent (Y=0)", () => {
    expect(searchSpaceY(0x4601, 3, 1, "common-Type3")).toBe(0);
    expect(isCommonSearchSpace("common-Type0")).toBe(true);
    expect(isCommonSearchSpace("ue-Specific")).toBe(false);
  });

  it("candidates are AL-aligned and inside the CORESET", () => {
    const nCce = 90;
    for (const al of [1, 2, 4, 8, 16]) {
      const y = searchSpaceY(0x1234, 5, 1, "ue-Specific");
      const cands = searchSpaceCandidates(nCce, al, 3, y);
      for (const c of cands) {
        expect(c % al).toBe(0);
        expect(c + al).toBeLessThanOrEqual(nCce);
      }
    }
  });

  it("the location depends on the RNTI in a UE-specific search space", () => {
    const a = firstCandidateCce(0x3c85, 0, 90, 4, 1, 1, "ue-Specific");
    const b = firstCandidateCce(0x5e82, 0, 90, 4, 1, 1, "ue-Specific");
    expect(a).not.toBe(b);
  });

  it("Y advances deterministically across slots", () => {
    const y0 = searchSpaceY(0x3c85, 0, 1, "ue-Specific");
    const y1 = searchSpaceY(0x3c85, 1, 1, "ue-Specific");
    // Y_{p,1} = (A · Y_{p,0}) mod D.
    expect(y1).toBe((39829 * y0) % 65537);
  });
});
