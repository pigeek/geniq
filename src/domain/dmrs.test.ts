import { describe, expect, it } from "vitest";
import {
  antennaPortFieldBits,
  antennaPortRows,
  antennaPortTable,
  codewordsForLayers,
  layersPerCodeword,
  pdschDmrs,
  pdschDmrsPositions,
  ptrsPort,
  ptrsSent,
  puschDmrsPositions,
  puschHoppingDmrsPositions,
  shiftedTypeBPositions,
} from "./dmrs";

describe("antenna-port tables (TS 38.212 Tables 7.3.1.2.2-1..-4)", () => {
  const tables = [1, 2].flatMap((type) => [1, 2].flatMap((len) => [1, 2].map((cw) => ({ type, len, cw }))));

  it("fits every value in the field that carries it", () => {
    for (const { type, len, cw } of tables) {
      for (const row of antennaPortTable(type, len, cw)) {
        expect(row.value).toBeLessThan(2 ** antennaPortFieldBits(type, len));
      }
    }
  });

  it("lists ports in ascending order, which is the order layers take them", () => {
    for (const { type, len, cw } of tables) {
      for (const row of antennaPortTable(type, len, cw)) {
        expect(row.ports).toEqual([...row.ports].sort((a, b) => a - b));
      }
    }
  });

  it("only offers ports whose CDM group is kept free of data", () => {
    for (const { type, len, cw } of tables) {
      for (const row of antennaPortTable(type, len, cw)) {
        const perGroup = 2; // consecutive pairs, repeating every 4 (type 1) or 6 (type 2) ports
        const groups = row.ports.map((p) => Math.floor((p % (type === 2 ? 6 : 4)) / perGroup));
        expect(Math.max(...groups)).toBeLessThan(row.cdmGroups);
      }
    }
  });

  it("reproduces rows read from the specification", () => {
    const row = (type: number, len: number, layers: number, ports: number[]) =>
      antennaPortRows({ dmrsType: type, maxLength: len, layers, ports }).map((r) => [r.value, r.cdmGroups, r.frontLoad]);
    expect(row(1, 1, 1, [0])).toEqual([[0, 1, 1], [3, 2, 1]]);
    expect(row(1, 1, 2, [0, 2])).toEqual([[11, 2, 1]]);
    expect(row(1, 1, 4, [0, 1, 2, 3])).toEqual([[10, 2, 1]]);
    expect(row(1, 2, 5, [0, 1, 2, 3, 4])).toEqual([[0, 2, 2]]);
  });

  it("uses two codewords above four layers (TS 38.211 Table 7.3.1.3-1)", () => {
    expect([1, 4, 5, 8].map(codewordsForLayers)).toEqual([1, 1, 2, 2]);
    expect([4, 5, 6, 7, 8].map(layersPerCodeword)).toEqual([[4], [2, 3], [3, 3], [3, 4], [4, 4]]);
  });
});

describe("resolving an allocation's DMRS", () => {
  it("takes the first row that fits when no ports are named", () => {
    expect(pdschDmrs({ numLayers: 2, dmrsCdmGroups: 2 })).toMatchObject({ ports: [0, 1], row: { value: 7 } });
  });

  it("honours named ports, and reports when no row grants them", () => {
    expect(pdschDmrs({ numLayers: 1, dmrsCdmGroups: 2, dmrsPorts: "4" })).toMatchObject({ ports: [2], row: { value: 5 } });
    expect(pdschDmrs({ numLayers: 1, dmrsCdmGroups: 1, dmrsPorts: "4" }).row).toBeNull();
  });

  it("sends no PT-RS on a PDSCH too short for its time density (TS 38.214 §5.1.6.3)", () => {
    const sent = (numSymbols: number, ptrsTimeDensity: number) => ptrsSent({ ptrsEnabled: true, ptrsTimeDensity }, numSymbols);
    expect([1, 2, 4].map((l) => sent(2, l))).toEqual([true, false, false]);
    expect([1, 2, 4].map((l) => sent(4, l))).toEqual([true, true, false]);
    expect(sent(5, 4)).toBe(true);
    expect(ptrsSent({ ptrsEnabled: false }, 12)).toBe(false);
  });

  it("puts PT-RS on the codeword with the higher MCS (TS 38.214 §5.1.6.3)", () => {
    const eight = { numLayers: 8, dmrsMaxLength: 2, dmrsCdmGroups: 2 };
    expect(ptrsPort({ ...eight, mcs: 10, mcsCw1: 10 })).toBe(0);
    expect(ptrsPort({ ...eight, mcs: 10, mcsCw1: 11 })).toBe(4);
    expect(ptrsPort({ numLayers: 1, dmrsCdmGroups: 2, dmrsPorts: "4" })).toBe(2);
  });
});

describe("PDSCH DMRS positions (TS 38.211 Tables 7.4.1.1.2-3 and -4)", () => {
  it("mapping type A, single symbol", () => {
    expect(pdschDmrsPositions("A", 7, 2, 3, 1)).toEqual([2]);
    expect(pdschDmrsPositions("A", 7, 3, 0, 1)).toEqual([3]);
    expect(pdschDmrsPositions("A", 9, 2, 1, 1)).toEqual([2, 7]);
    expect(pdschDmrsPositions("A", 11, 2, 2, 1)).toEqual([2, 6, 9]);
    expect(pdschDmrsPositions("A", 12, 2, 3, 1)).toEqual([2, 5, 8, 11]);
    expect(pdschDmrsPositions("A", 14, 2, 1, 1)).toEqual([2, 11]);
    expect(pdschDmrsPositions("A", 14, 2, 2, 1)).toEqual([2, 7, 11]);
  });

  it("mapping type B, single symbol", () => {
    expect(pdschDmrsPositions("B", 2, 0, 3, 1)).toEqual([0]);
    expect(pdschDmrsPositions("B", 7, 0, 1, 1)).toEqual([0, 4]);
    expect(pdschDmrsPositions("B", 10, 0, 2, 1)).toEqual([0, 4, 7]);
    expect(pdschDmrsPositions("B", 12, 0, 2, 1)).toEqual([0, 5, 9]);
    expect(pdschDmrsPositions("B", 13, 0, 3, 1)).toEqual([0, 3, 6, 9]);
  });

  it("double symbol, where only pos0 and pos1 exist", () => {
    expect(pdschDmrsPositions("A", 9, 2, 1, 2)).toEqual([2]);
    expect(pdschDmrsPositions("A", 12, 2, 1, 2)).toEqual([2, 8]);
    expect(pdschDmrsPositions("A", 14, 2, 1, 2)).toEqual([2, 10]);
    expect(pdschDmrsPositions("B", 7, 0, 1, 2)).toEqual([0]);
    expect(pdschDmrsPositions("B", 9, 0, 1, 2)).toEqual([0, 5]);
    expect(pdschDmrsPositions("B", 13, 0, 1, 2)).toEqual([0, 8]);
  });

  it("has no entry outside the tables", () => {
    expect(pdschDmrsPositions("B", 14, 0, 0, 1)).toEqual([]);
    expect(pdschDmrsPositions("B", 4, 0, 0, 2)).toEqual([]);
  });
});

describe("PUSCH DMRS positions (TS 38.211 Tables 6.4.1.1.3-3, -4 and -6)", () => {
  it("differs from PDSCH for mapping type B", () => {
    expect(puschDmrsPositions("B", 10, 0, 2, 1)).toEqual([0, 4, 8]);
    expect(puschDmrsPositions("B", 14, 0, 1, 1)).toEqual([0, 10]);
    expect(puschDmrsPositions("B", 14, 0, 1, 2)).toEqual([0, 9]);
  });

  it("restarts in each hop", () => {
    expect(puschHoppingDmrsPositions("A", 0, 7, 2, 1)).toEqual([2, 6]);
    expect(puschHoppingDmrsPositions("A", 1, 7, 2, 1)).toEqual([0, 4]);
    expect(puschHoppingDmrsPositions("A", 0, 7, 3, 1)).toEqual([3]);
    expect(puschHoppingDmrsPositions("B", 1, 4, 0, 1)).toEqual([0]);
  });
});

describe("type B DM-RS that has to wait for a CORESET (TS 38.211 §7.4.1.1.2)", () => {
  const moved = (ld: number, addPos: number, shift: number, frontLoad = 1, extended = false) =>
    shiftedTypeBPositions(pdschDmrsPositions("B", ld, 0, addPos, frontLoad), ld, shift, frontLoad, extended);

  it("moves every position", () => {
    expect(moved(10, 2, 1)).toEqual([1, 5, 8]);
    expect(moved(10, 1, 2, 2)).toEqual([2, 9]);
  });

  it("drops the additional one where the PDSCH is too short", () => {
    expect(moved(5, 1, 0)).toEqual([0, 4]);
    expect(moved(5, 1, 1)).toEqual([1]);
    expect(moved(7, 1, 1)).toEqual([1, 5]); // the 6th symbol
    expect(moved(7, 1, 2)).toEqual([2]);
    expect(moved(6, 1, 1, 1, true)).toEqual([1, 5]);
    expect(moved(6, 1, 2, 1, true)).toEqual([2]);
  });
});
