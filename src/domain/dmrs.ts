// PDSCH demodulation reference signals: which ports a grant can be given, which
// CDM groups that reserves, and which symbols carry them.
//
// Everything here is a table lookup, transcribed from TS 38.212 v17.5.0
// (antenna ports) and TS 38.211 v17.5.0 (positions). The DCI signals a *row* of
// the antenna-port table, so a combination the tables do not hold cannot be
// scheduled at all, however reasonable it looks.

/** One row of TS 38.212 Tables 7.3.1.2.2-1 to -4. */
export interface AntennaPortRow {
  /** The value the DCI's "Antenna port(s)" field carries. */
  value: number;
  /** Number of DMRS CDM groups without data. */
  cdmGroups: number;
  /** DMRS ports p, for antenna ports 1000 + p, in layer order. */
  ports: number[];
  /** Number of front-load DMRS symbols. */
  frontLoad: 1 | 2;
  /** n_SCID, where the row says it rather than a field of its own. */
  nScid?: 0 | 1;
}

type Row = [cdmGroups: number, ports: number[], frontLoad?: 1 | 2];

const rows = (list: Row[]): AntennaPortRow[] =>
  list.map(([cdmGroups, ports, frontLoad = 1], value) => ({ value, cdmGroups, ports, frontLoad }));

/** Table 7.3.1.2.2-1: type 1, maxLength 1, one codeword. */
const TYPE1_LEN1 = rows([
  [1, [0]], [1, [1]], [1, [0, 1]],
  [2, [0]], [2, [1]], [2, [2]], [2, [3]], [2, [0, 1]], [2, [2, 3]], [2, [0, 1, 2]], [2, [0, 1, 2, 3]], [2, [0, 2]],
]);

/** Table 7.3.1.2.2-2: type 1, maxLength 2, one codeword. */
const TYPE1_LEN2 = rows([
  [1, [0]], [1, [1]], [1, [0, 1]],
  [2, [0]], [2, [1]], [2, [2]], [2, [3]], [2, [0, 1]], [2, [2, 3]], [2, [0, 1, 2]], [2, [0, 1, 2, 3]], [2, [0, 2]],
  [2, [0], 2], [2, [1], 2], [2, [2], 2], [2, [3], 2], [2, [4], 2], [2, [5], 2], [2, [6], 2], [2, [7], 2],
  [2, [0, 1], 2], [2, [2, 3], 2], [2, [4, 5], 2], [2, [6, 7], 2], [2, [0, 4], 2], [2, [2, 6], 2],
  [2, [0, 1, 4], 2], [2, [2, 3, 6], 2], [2, [0, 1, 4, 5], 2], [2, [2, 3, 6, 7], 2], [2, [0, 2, 4, 6], 2],
]);

/** Table 7.3.1.2.2-2, two codewords. */
const TYPE1_LEN2_2CW = rows([
  [2, [0, 1, 2, 3, 4], 2],
  [2, [0, 1, 2, 3, 4, 6], 2],
  [2, [0, 1, 2, 3, 4, 5, 6], 2],
  [2, [0, 1, 2, 3, 4, 5, 6, 7], 2],
]);

const TYPE2_SINGLE: Row[] = [
  [1, [0]], [1, [1]], [1, [0, 1]],
  [2, [0]], [2, [1]], [2, [2]], [2, [3]], [2, [0, 1]], [2, [2, 3]], [2, [0, 1, 2]], [2, [0, 1, 2, 3]],
  [3, [0]], [3, [1]], [3, [2]], [3, [3]], [3, [4]], [3, [5]], [3, [0, 1]], [3, [2, 3]], [3, [4, 5]],
  [3, [0, 1, 2]], [3, [3, 4, 5]], [3, [0, 1, 2, 3]],
  [2, [0, 2]],
];

/** Table 7.3.1.2.2-3: type 2, maxLength 1. */
const TYPE2_LEN1 = rows(TYPE2_SINGLE);
const TYPE2_LEN1_2CW = rows([
  [3, [0, 1, 2, 3, 4]],
  [3, [0, 1, 2, 3, 4, 5]],
]);

/** Table 7.3.1.2.2-4: type 2, maxLength 2, one codeword. */
const TYPE2_LEN2 = rows([
  ...TYPE2_SINGLE,
  ...Array.from({ length: 12 }, (_, p): Row => [3, [p], 2]),
  [3, [0, 1], 2], [3, [2, 3], 2], [3, [4, 5], 2], [3, [6, 7], 2], [3, [8, 9], 2], [3, [10, 11], 2],
  [3, [0, 1, 6], 2], [3, [2, 3, 8], 2], [3, [4, 5, 10], 2],
  [3, [0, 1, 6, 7], 2], [3, [2, 3, 8, 9], 2], [3, [4, 5, 10, 11], 2],
  [1, [0], 2], [1, [1], 2], [1, [6], 2], [1, [7], 2], [1, [0, 1], 2], [1, [6, 7], 2],
  [2, [0, 1], 2], [2, [2, 3], 2], [2, [6, 7], 2], [2, [8, 9], 2],
]);
const TYPE2_LEN2_2CW = rows([
  [3, [0, 1, 2, 3, 4]],
  [3, [0, 1, 2, 3, 4, 5]],
  [2, [0, 1, 2, 3, 6], 2],
  [2, [0, 1, 2, 3, 6, 8], 2],
  [2, [0, 1, 2, 3, 6, 7, 8], 2],
  [2, [0, 1, 2, 3, 6, 7, 8, 9], 2],
]);

/** Codewords a PDSCH of this many layers carries (TS 38.211 Table 7.3.1.3-1). */
export function codewordsForLayers(layers: number): 1 | 2 {
  return layers > 4 ? 2 : 1;
}

/**
 * Layers of each codeword (TS 38.211 Table 7.3.1.3-1): codeword 0 takes the
 * floor of half when there are two, so five layers split 2 + 3.
 */
export function layersPerCodeword(layers: number): number[] {
  return layers > 4 ? [Math.floor(layers / 2), Math.ceil(layers / 2)] : [layers];
}

/** The antenna-port table a DCI format 1_1 grant indexes. */
export function antennaPortTable(dmrsType: number, maxLength: number, codewords: number): AntennaPortRow[] {
  if (dmrsType === 2) {
    if (codewords === 2) return maxLength === 2 ? TYPE2_LEN2_2CW : TYPE2_LEN1_2CW;
    return maxLength === 2 ? TYPE2_LEN2 : TYPE2_LEN1;
  }
  if (codewords === 2) return maxLength === 2 ? TYPE1_LEN2_2CW : []; // no five-layer row without a second symbol
  return maxLength === 2 ? TYPE1_LEN2 : TYPE1_LEN1;
}

/** Width of the "Antenna port(s)" field (TS 38.212 §7.3.1.2.2). */
export function antennaPortFieldBits(dmrsType: number, maxLength: number): number {
  return (dmrsType === 2 ? 5 : 4) + (maxLength === 2 ? 1 : 0);
}

export interface DmrsRequest {
  dmrsType: number;
  /** dmrs `maxLength`: 1 or 2. */
  maxLength: number;
  layers: number;
  /** Front-load symbols in use; only 1 is possible when maxLength is 1. */
  frontLoad?: number;
  cdmGroups?: number;
  /** An explicit port choice; omitted to take the table's first match. */
  ports?: number[];
}

/** Table rows for this many layers, narrowed by whatever else is fixed. */
export function antennaPortRows(r: DmrsRequest): AntennaPortRow[] {
  return antennaPortTable(r.dmrsType, r.maxLength, codewordsForLayers(r.layers)).filter(
    (row) =>
      row.ports.length === r.layers &&
      (r.frontLoad == null || row.frontLoad === r.frontLoad) &&
      (r.cdmGroups == null || row.cdmGroups === r.cdmGroups) &&
      (!r.ports || r.ports.length === 0 || row.ports.join() === [...r.ports].sort((a, b) => a - b).join()),
  );
}

// ---- Symbol positions ----

/**
 * TS 38.211 Table 7.4.1.1.2-3, mapping type A: positions for each duration `ld`,
 * by dmrs-AdditionalPosition. -1 stands for l0. `ld` counts from the start of
 * the slot to the end of the PDSCH.
 */
const SINGLE_A: Record<number, number[][]> = {
  8: [[-1], [-1, 7], [-1, 7], [-1, 7]],
  9: [[-1], [-1, 7], [-1, 7], [-1, 7]],
  10: [[-1], [-1, 9], [-1, 6, 9], [-1, 6, 9]],
  11: [[-1], [-1, 9], [-1, 6, 9], [-1, 6, 9]],
  12: [[-1], [-1, 9], [-1, 6, 9], [-1, 5, 8, 11]],
  13: [[-1], [-1, 11], [-1, 7, 11], [-1, 5, 8, 11]],
  14: [[-1], [-1, 11], [-1, 7, 11], [-1, 5, 8, 11]],
};

/** The same table's mapping type B columns, relative to the start of the PDSCH (l0 = 0). */
const SINGLE_B: Record<number, number[][]> = {
  5: [[0], [0, 4], [0, 4], [0, 4]],
  6: [[0], [0, 4], [0, 4], [0, 4]],
  7: [[0], [0, 4], [0, 4], [0, 4]],
  8: [[0], [0, 6], [0, 3, 6], [0, 3, 6]],
  9: [[0], [0, 7], [0, 4, 7], [0, 4, 7]],
  10: [[0], [0, 7], [0, 4, 7], [0, 4, 7]],
  11: [[0], [0, 8], [0, 4, 8], [0, 3, 6, 9]],
  12: [[0], [0, 9], [0, 5, 9], [0, 3, 6, 9]],
  13: [[0], [0, 9], [0, 5, 9], [0, 3, 6, 9]],
};

/**
 * First symbol of each PDSCH DMRS occasion, relative to the slot for mapping
 * type A and to the allocation for type B. Empty when the tables hold no entry
 * for this duration, which means the allocation is not one the spec defines.
 */
export function pdschDmrsPositions(
  mappingType: string,
  ld: number,
  l0: number,
  addPos: number,
  frontLoad: number,
  /** The table's l1, a type A PDSCH's one additional position: 11, or 12 next to LTE. */
  l1 = 11,
): number[] {
  const pos = Math.min(3, Math.max(0, addPos));
  if (frontLoad === 2) {
    // Table 7.4.1.1.2-4. Only pos0 and pos1 exist for double-symbol DMRS.
    const more = pos >= 1;
    if (mappingType === "B") {
      if (ld < 5 || ld > 13) return [];
      const second = ld >= 12 ? 8 : ld >= 10 ? 7 : ld >= 8 ? 5 : null;
      return more && second != null ? [0, second] : [0];
    }
    if (ld < 4 || ld > 14) return [];
    const second = ld >= 13 ? 10 : ld >= 10 ? 8 : null;
    return more && second != null ? [l0, second] : [l0];
  }
  if (mappingType === "B") {
    if (ld < 2 || ld > 13) return [];
    return SINGLE_B[ld]?.[pos] ?? [0];
  }
  if (ld < 3 || ld > 14) return [];
  return (SINGLE_A[ld]?.[pos] ?? [-1]).map((l) => (l < 0 ? l0 : pos === 1 && l === 11 ? l1 : l));
}

/** Whether l1 can be 12: one additional single-symbol DM-RS, with the first on symbol 3 (TS 38.211 §7.4.1.1.2). */
export function hasLateDmrsChoice(p: Record<string, number | string | boolean>): boolean {
  return (
    String(p.mappingType ?? "A") === "A" &&
    Number(p.dmrsTypeAPosition ?? 2) === 3 &&
    Number(p.dmrsAddPos ?? 0) === 1 &&
    pdschDmrs(p).frontLoad === 1
  );
}

/**
 * Type B positions when the first DM-RS has moved `shift` symbols to clear a
 * CORESET or LTE's reference signals. All of them move, but a PDSCH of 5 or 7 symbols (6 with extended
 * cyclic prefix) has no room for the additional one after a longer move, and
 * the UE expects it to be left out (TS 38.211 §7.4.1.1.2).
 */
export function shiftedTypeBPositions(
  positions: number[],
  ld: number,
  shift: number,
  frontLoad: number,
  extendedCp: boolean,
): number[] {
  const latest = ld === 5 ? 0 : ld === (extendedCp ? 6 : 7) ? 1 : Infinity;
  const kept = frontLoad === 1 && shift > latest ? positions.slice(0, 1) : positions;
  return kept.map((l) => l + shift);
}

/**
 * What TS 38.211 §7.4.1.1.2 forbids about the DM-RS of a PDSCH, or null. The
 * position tables have entries for some of these; the text around them does not.
 */
export function pdschDmrsProblem(r: {
  mappingType: string;
  startSymbol: number;
  numSymbols: number;
  typeAPosition: number;
  addPos: number;
  frontLoad: number;
  extendedCp: boolean;
  /** The DM-RS symbols, from the start of the slot. */
  symbols: number[];
}): string | null {
  const { startSymbol, numSymbols, frontLoad, symbols } = r;
  const where = "TS 38.211 §7.4.1.1.2";
  if (r.mappingType !== "B") {
    const ld = startSymbol + numSymbols;
    if (r.addPos === 3 && r.typeAPosition === 3) return `Three additional DM-RS positions need dmrs-TypeA-Position pos2 (${where}).`;
    if (ld === (frontLoad === 2 ? 4 : 3) && r.typeAPosition === 3) {
      return `A PDSCH ending on symbol ${ld - 1} has no room for its DM-RS with dmrs-TypeA-Position pos3 (${where}).`;
    }
    return symbols.length === 0 ? `No DM-RS position is defined for a type A PDSCH ending on symbol ${ld - 1} (Tables 7.4.1.1.2-3 and -4).` : null;
  }
  if (frontLoad === 2 && numSymbols <= 4) return `A type B PDSCH of ${numSymbols} symbols has single-symbol DM-RS only (${where}).`;
  if (symbols.length === 0) return `No DM-RS position is defined for a type B PDSCH of ${numSymbols} symbols (Tables 7.4.1.1.2-3 and -4).`;
  const first = symbols[0] - startSymbol;
  const last = symbols[symbols.length - 1];
  const moved = first > 0 ? ` It moved ${first} symbol${first > 1 ? "s" : ""} to clear a CORESET or LTE's reference signals.` : "";
  if (numSymbols >= 5 && first > 3) return `The first DM-RS may be on the PDSCH's 4th symbol at the latest, and this is its ${first + 1}th (${where}).${moved}`;
  if (numSymbols >= 12 && last >= 12) return `DM-RS of a ${numSymbols}-symbol PDSCH may not reach symbol 12 of the slot (${where}).${moved}`;
  // For these lengths the additional position has its own rule, which shiftedTypeBPositions applies.
  if (numSymbols === 5 || numSymbols === (r.extendedCp ? 6 : 7)) return null;
  const limit = numSymbols === 2 ? 2 : numSymbols - 1;
  if (last - startSymbol >= limit) return `DM-RS of a ${numSymbols}-symbol PDSCH may not go beyond its symbol ${limit} (${where}).${moved}`;
  return null;
}

/** CDM groups that ports (counted from 1000) are in (TS 38.211 Tables 7.4.1.1.2-1 and -2). */
export function cdmGroupsOf(type: number, ports: number[]): number[] {
  const groups = type === 2 ? 3 : 2;
  return [...new Set(ports.map((p) => Math.floor(p / 2) % groups))].sort();
}

/** PDSCH-to-DMRS EPRE ratio in dB (TS 38.214 Table 4.1-1). DMRS is that much stronger than data. */
export function dmrsPowerBoostDb(cdmGroupsWithoutData: number): number {
  return cdmGroupsWithoutData >= 3 ? 4.77 : cdmGroupsWithoutData === 2 ? 3 : 0;
}

// ---- PUSCH positions (TS 38.211 §6.4.1.1.3) ----

/** Table 6.4.1.1.3-3, mapping type B. Type A shares the PDSCH values above. */
const PUSCH_SINGLE_B: Record<number, number[][]> = {
  5: [[0], [0, 4], [0, 4], [0, 4]],
  6: [[0], [0, 4], [0, 4], [0, 4]],
  7: [[0], [0, 4], [0, 4], [0, 4]],
  8: [[0], [0, 6], [0, 3, 6], [0, 3, 6]],
  9: [[0], [0, 6], [0, 3, 6], [0, 3, 6]],
  10: [[0], [0, 8], [0, 4, 8], [0, 3, 6, 9]],
  11: [[0], [0, 8], [0, 4, 8], [0, 3, 6, 9]],
  12: [[0], [0, 10], [0, 5, 10], [0, 3, 6, 9]],
  13: [[0], [0, 10], [0, 5, 10], [0, 3, 6, 9]],
  14: [[0], [0, 10], [0, 5, 10], [0, 3, 6, 9]],
};

/** As {@link pdschDmrsPositions}, for PUSCH without intra-slot hopping (Tables 6.4.1.1.3-3 and -4). */
export function puschDmrsPositions(
  mappingType: string,
  ld: number,
  l0: number,
  addPos: number,
  frontLoad: number,
): number[] {
  if (mappingType !== "B") return ld < 4 ? [] : pdschDmrsPositions("A", ld, l0, addPos, frontLoad);
  const pos = Math.min(3, Math.max(0, addPos));
  if (frontLoad === 2) {
    if (ld < 5 || ld > 14) return [];
    const second = ld >= 12 ? 9 : ld >= 10 ? 7 : ld >= 8 ? 5 : null;
    return pos >= 1 && second != null ? [0, second] : [0];
  }
  if (ld < 1 || ld > 14) return [];
  return PUSCH_SINGLE_B[ld]?.[pos] ?? [0];
}

/**
 * PUSCH positions with intra-slot frequency hopping (Table 6.4.1.1.3-6), one
 * list per hop, each relative to the start of that hop. `ld` is the hop's own
 * duration. Only single-symbol DMRS is defined, and any additional position
 * counts as pos1.
 */
export function puschHoppingDmrsPositions(
  mappingType: string,
  hop: 0 | 1,
  ld: number,
  l0: number,
  addPos: number,
): number[] {
  const more = addPos >= 1;
  if (mappingType === "B") return ld >= 5 && more ? [0, 4] : [0];
  if (ld < 4) return [];
  if (hop === 0) return ld >= 7 && more && l0 === 2 ? [2, 6] : [l0];
  return ld >= 5 && more ? [0, 4] : [0];
}

// ---- What an allocation's parameters resolve to ----

export interface DmrsConfig {
  type: 1 | 2;
  /** The RRC `maxLength`. */
  maxLength: 1 | 2;
  /** Symbols each DMRS occasion actually spans in this grant. */
  frontLoad: 1 | 2;
  cdmGroups: number;
  /** DMRS ports in layer order. */
  ports: number[];
  /** The table row this is, or null when no row describes it. */
  row: AntennaPortRow | null;
}

/** Bitmap in hex (LSB = port 1000) to a port list. */
export function portsFromHex(hex: string): number[] {
  const clean = hex.replace(/\s+/g, "");
  if (!/^[0-9a-fA-F]+$/.test(clean)) return [];
  const value = parseInt(clean, 16);
  return Array.from({ length: 12 }, (_, p) => p).filter((p) => (value >> p) & 1);
}

/**
 * Resolve a PDSCH's DMRS from its parameters. Leaving the ports empty takes the
 * first row of the antenna-port table that fits; naming them pins the row.
 */
export function pdschDmrs(params: Record<string, number | string | boolean>): DmrsConfig {
  const type = Number(params.dmrsType ?? 1) === 2 ? 2 : 1;
  const maxLength = Number(params.dmrsMaxLength ?? 1) === 2 ? 2 : 1;
  const frontLoad = maxLength === 2 && Number(params.dmrsFrontLoad ?? 2) === 2 ? 2 : 1;
  const cdmGroups = Number(params.dmrsCdmGroups ?? 2);
  const layers = Number(params.numLayers ?? 1);
  const wanted = portsFromHex(String(params.dmrsPorts ?? ""));
  const [row] = antennaPortRows({ dmrsType: type, maxLength, layers, frontLoad, cdmGroups, ports: wanted });
  const ports = row?.ports ?? (wanted.length ? wanted : Array.from({ length: layers }, (_, i) => i));
  return { type, maxLength, frontLoad, cdmGroups, ports, row: row ?? null };
}

/**
 * Whether a PDSCH or PUSCH of this length has PT-RS at all (TS 38.214 §5.1.6.3,
 * §6.2.3.1). With transform precoding the length does not matter (§6.2.3.2).
 */
export function ptrsSent(params: Record<string, number | string | boolean>, numSymbols: number): boolean {
  const density = Number(params.ptrsTimeDensity ?? 1);
  if (params.transformPrecoding) return Boolean(params.ptrsEnabled);
  const tooSparse = (numSymbols === 2 && density > 1) || (numSymbols === 4 && density > 2);
  return Boolean(params.ptrsEnabled) && !tooSparse;
}

/** The DMRS port PT-RS shares: the lowest of the codeword with the higher MCS (TS 38.214 §5.1.6.3). */
export function ptrsPort(params: Record<string, number | string | boolean>): number {
  const { ports } = pdschDmrs(params);
  const [first] = layersPerCodeword(ports.length);
  const second = ports.length > 4 && Number(params.mcsCw1 ?? params.mcs ?? 0) > Number(params.mcs ?? 0);
  return Math.min(...(second ? ports.slice(first) : ports.slice(0, first)));
}

/** PT-RS EPRE over PDSCH EPRE per layer, in dB (TS 38.214 Table 4.1-2). */
export function ptrsEpreRatioDb(layers: number, state: number): number {
  return state === 0 ? [0, 3, 4.77, 6, 7, 7.78][Math.min(layers, 6) - 1] : 0;
}

/** k_ref^RE by DM-RS port and resourceElementOffset (TS 38.211 Table 7.4.1.2.2-1; Table 6.4.1.2.2.1-1 is the same). */
const PTRS_SUBCARRIER: Record<1 | 2, number[][]> = {
  1: [[0, 2, 6, 8], [2, 4, 8, 10], [1, 3, 7, 9], [3, 5, 9, 11]],
  2: [[0, 1, 6, 7], [1, 6, 7, 0], [2, 3, 8, 9], [3, 8, 9, 2], [4, 5, 10, 11], [5, 10, 11, 4]],
};

/** Subcarrier within its resource block of the PT-RS that goes with a DM-RS port, or null when it can have none. */
export function ptrsSubcarrier(dmrsType: 1 | 2, dmrsPort: number, reOffset: number): number | null {
  return PTRS_SUBCARRIER[dmrsType][dmrsPort]?.[reOffset] ?? null;
}

/** Which of an allocation's `n` blocks carry PT-RS, one in `density` (TS 38.211 §7.4.1.2.2). */
export function ptrsBlocks(n: number, density: number, rnti: number): number[] {
  const first = rnti % (n % density === 0 ? density : n % density);
  return Array.from({ length: Math.ceil((n - first) / density) }, (_, i) => first + i * density);
}

/**
 * Symbols with PT-RS among `start` to `start + length - 1`: every `density`-th,
 * counted anew from each DM-RS (TS 38.211 §7.4.1.2.2, §6.4.1.2.2.1).
 */
export function ptrsSymbols(start: number, length: number, density: number, dmrs: ReadonlySet<number>): number[] {
  const out: number[] = [];
  let ref = start;
  let i = 0;
  while (ref + i * density < start + length) {
    const from = Math.max(ref + (i - 1) * density + 1, ref);
    const to = ref + i * density;
    let last = -1;
    for (let l = from; l <= to; l++) if (dmrs.has(l)) last = l;
    if (last < 0) {
      out.push(to);
      i += 1;
      continue;
    }
    // A double-symbol DM-RS counts from its second symbol.
    while (dmrs.has(last + 1)) last += 1;
    ref = last;
    i = 1;
  }
  return out;
}
