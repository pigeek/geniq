/**
 * The Rust generator (`tx/`) as a WebAssembly module, behind the C interface of `tx/src/wasm.rs`.
 * One instance holds one session.
 */

/** Compression of samples on the fronthaul, in the order of `udCompMeth` (ETSI TS 103 859 Table 8.3.3.13-3). */
export const COMPRESSIONS = {
  none: "None",
  bfp: "Block floating point",
  "block-scaling": "Block scaling",
  "mu-law": "µ-law",
  modulation: "Modulation compression",
  "bfp-selective": "Block floating point, only used elements",
  "modulation-selective": "Modulation compression, only used elements",
  "bfp-selective-header": "Block floating point, only used elements, masks in the section header",
  "modulation-selective-header": "Modulation compression, only used elements, masks in the section header",
} as const;

export type Compression = keyof typeof COMPRESSIONS;

export const isModulationCompression = (compression: Compression): boolean => compression.startsWith("modulation");

/** What to write. Everything is optional in Rust; see `Options::parse` in `tx/src/session.rs`. */
export interface GeneratorOptions {
  /** Start of every file name. */
  name: string;
  /** Fills the transport blocks that carry no payload of their own. */
  seed: number;
  fapi: boolean;
  fronthaul: boolean;
  iq: boolean;
  sampleFormat: "complex64" | "int16";
  /** The per-symbol phase of TS 38.211 §5.4, for a mixer at the carrier frequency. */
  phaseCompensation: boolean;
  eaxcId: number;
  /** PRACH's, or else the one after those of the ports. The next one is for RedCap devices with settings of their own. */
  prachEaxcId?: number;
  /** Port 0's of an SSB that is not on the carrier's grid, or else the one after PRACH's. */
  ssbEaxcId?: number;
  vlanId: number;
  compression: Compression;
  /** Bits of each I and Q. Modulation compression chooses its own; the uplink then has block floating point of this width. */
  iqWidth: number;
  /** Whether each section says how it is compressed. With modulation compression it always does. */
  compressionHeader: boolean;
  mtu: number;
  /** Round as ocudu does. For tests. */
  likeOcudu?: boolean;
}

/** What a session is going to produce. */
export interface About {
  slots: number;
  ports: number;
  /** The eAxC PRACH gets, or null if there is none. */
  prachEaxcId: number | null;
  /** The same of preambles that RedCap devices have settings of their own for. */
  redCapPrachEaxcId: number | null;
  /** The first eAxC of an SSB that is not on the carrier's grid, or null if there is none. */
  ssbEaxcId: number | null;
  /** Names of the output files; chunks refer to them by position. */
  files: string[];
  /** Exact size of all sample files together. */
  sampleBytes: number;
  warnings: string[];
}

/** Bytes to append to one output file. */
export interface Chunk {
  file: number;
  bytes: Uint8Array<ArrayBuffer>;
}

interface Exports {
  memory: WebAssembly.Memory;
  geniq_alloc(length: number): number;
  geniq_open(pointer: number, length: number): number;
  geniq_begin(): number;
  geniq_slot(index: number): number;
  geniq_write(pointer: number, length: number): number;
  geniq_end(): number;
}

/** What `open` takes. `document` is an exported waveform document, as text. */
export function sessionRequest(document: string, options: GeneratorOptions): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`{"document":${document},"options":${JSON.stringify(options)}}`);
}

/** The warnings a slot was made with, read out of its packed form. */
export function slotWarnings(slot: Uint8Array): string[] {
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength);
  const warnings: string[] = [];
  let at = 4;
  for (let left = view.getUint32(0, true); left > 0; left--) {
    const length = view.getUint32(at, true);
    warnings.push(new TextDecoder().decode(slot.subarray(at + 4, at + 4 + length)));
    at += 4 + length;
  }
  return warnings;
}

export class GeneratorSession {
  private readonly wasm: Exports;
  readonly about: About;

  private constructor(wasm: Exports, request: Uint8Array) {
    this.wasm = wasm;
    this.about = JSON.parse(new TextDecoder().decode(this.reply(wasm.geniq_open(...this.give(request)))));
  }

  static async open(module: WebAssembly.Module, request: Uint8Array): Promise<GeneratorSession> {
    const instance = await WebAssembly.instantiate(module);
    return new GeneratorSession(instance.exports as unknown as Exports, request);
  }

  /** Chunks that come before the first slot. */
  begin(): Chunk[] {
    return this.chunks(this.wasm.geniq_begin());
  }

  /** Generate one slot, in any order, packed for `write` on this or another instance. */
  slot(index: number): Uint8Array<ArrayBuffer> {
    return this.reply(this.wasm.geniq_slot(index)).slice();
  }

  /** Take the next slot in order; returns what can be written now. */
  write(slot: Uint8Array): Chunk[] {
    return this.chunks(this.wasm.geniq_write(...this.give(slot)));
  }

  /** Chunks that come after the last slot. */
  end(): Chunk[] {
    return this.chunks(this.wasm.geniq_end());
  }

  /** Copies bytes in. The module frees them. */
  private give(bytes: Uint8Array): [number, number] {
    const pointer = this.wasm.geniq_alloc(bytes.length);
    new Uint8Array(this.wasm.memory.buffer).set(bytes, pointer);
    return [pointer, bytes.length];
  }

  /** The bytes of a reply, valid until the next call. Throws the module's error message. */
  private reply(pointer: number): Uint8Array<ArrayBuffer> {
    const memory = this.wasm.memory.buffer;
    // Above 2 GiB an address comes back negative.
    const start = pointer >>> 0;
    const [ok, length] = new Uint32Array(memory.slice(start, start + 8));
    const bytes = new Uint8Array(memory as ArrayBuffer, start + 8, length);
    if (!ok) throw new Error(new TextDecoder().decode(bytes));
    return bytes;
  }

  private chunks(pointer: number): Chunk[] {
    const bytes = this.reply(pointer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunks: Chunk[] = [];
    let at = 4;
    for (let left = view.getUint32(0, true); left > 0; left--) {
      const length = view.getUint32(at + 4, true);
      // Copied, because writing to disk outlives the next call.
      chunks.push({ file: view.getUint32(at, true), bytes: bytes.slice(at + 8, at + 8 + length) });
      at += 8 + length;
    }
    return chunks;
  }
}
