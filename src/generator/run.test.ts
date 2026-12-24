/// <reference types="node" />
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { parseWaveformDocument } from "../domain/serialize";
import { WorkerCore } from "./core";
import type { FromWorker } from "./messages";
import { captureBytesAtMost, whyNoCapture } from "./estimate";
import { run, type Job, type Progress, type WorkerLike } from "./run";
import { COMPRESSIONS, GeneratorSession, sessionRequest, type Compression, type GeneratorOptions } from "./wasm";

const OPTIONS: GeneratorOptions = {
  name: "w",
  seed: 11,
  fapi: true,
  fronthaul: true,
  iq: true,
  sampleFormat: "complex64",
  phaseCompensation: false,
  eaxcId: 0,
  vlanId: 1,
  compression: "bfp",
  iqWidth: 9,
  compressionHeader: false,
  mtu: 9000,
};
const documentOf = (fixture: string) =>
  readFileSync(new URL(`../../backend/tests/fixtures/${fixture}.json`, import.meta.url), "utf8");

let module: WebAssembly.Module;
beforeAll(async () => {
  module = await WebAssembly.compile(readFileSync(new URL("./geniq_tx.wasm", import.meta.url)));
});

/** A folder in memory. What is written shows up when the stream is closed, as on disk. */
class Folder {
  readonly files = new Map<string, Uint8Array>();
  failOnWrite = false;

  handle(name: string): FileSystemFileHandle {
    let parts: Uint8Array[] = [];
    const stream = {
      write: async (data: Blob) => {
        if (this.failOnWrite) throw new Error("The disk is full.");
        parts.push(new Uint8Array(await data.arrayBuffer()));
      },
      close: async () => void this.files.set(name, new Uint8Array(Buffer.concat(parts))),
      abort: async () => void (parts = []),
    };
    this.files.set(name, new Uint8Array());
    return { createWritable: async () => stream } as unknown as FileSystemFileHandle;
  }
}

/** A worker on this thread, answering later as a real one does. */
class FakeWorker implements WorkerLike {
  static running = 0;
  static slotsMade = 0;
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  private alive = true;
  private readonly core = new WorkerCore((message: FromWorker) => {
    if (message.type === "made") FakeWorker.slotsMade++;
    // Uneven delays make the slots arrive out of order.
    setTimeout(() => this.alive && this.onmessage?.({ data: message } as MessageEvent<FromWorker>), Math.random() * 4);
  });

  constructor() {
    FakeWorker.running++;
  }

  postMessage: WorkerLike["postMessage"] = (message) => this.core.receive(message);

  terminate() {
    this.alive = false;
    FakeWorker.running--;
  }
}

function job(folder: Folder, fixture: string, changes: Partial<Job> = {}): Job {
  FakeWorker.running = 0;
  FakeWorker.slotsMade = 0;
  return {
    module,
    document: documentOf(fixture),
    options: OPTIONS,
    openFiles: async (names) => names.map((name) => folder.handle(name)),
    discardFiles: async (names) => names.forEach((name) => folder.files.delete(name)),
    startWorker: () => new FakeWorker(),
    makers: 4,
    signal: new AbortController().signal,
    onProgress: () => {},
    ...changes,
  };
}

describe("generating across workers", () => {
  it("writes the same files as one session does in sequence", async () => {
    const folder = new Folder();
    const progress: Progress[] = [];
    const outcome = await run(job(folder, "pdsch-layers", { onProgress: (p) => progress.push(p) }));

    const alone = await GeneratorSession.open(module, sessionRequest(documentOf("pdsch-layers"), OPTIONS));
    const expected = alone.about.files.map(() => [] as Uint8Array[]);
    const keep = (chunks: { file: number; bytes: Uint8Array }[]) =>
      chunks.forEach(({ file, bytes }) => expected[file].push(bytes));
    keep(alone.begin());
    for (let i = 0; i < alone.about.slots; i++) keep(alone.write(alone.slot(i)));
    keep(alone.end());

    expect(outcome.files.map((f) => f.name)).toEqual([
      "w.fapi",
      "w.pcap",
      ...[0, 1, 2, 3].map((port) => `w.port${port}.iq`),
      ...[0, 1, 2, 3].map((port) => `w.port${port}.iq.json`),
    ]);
    outcome.files.forEach(({ name, bytes }, i) => {
      const whole = Buffer.concat(expected[i]);
      expect(whole.equals(folder.files.get(name)!), name).toBe(true);
      expect(bytes).toBe(whole.length);
    });
    const samples = outcome.files.filter((f) => f.name.endsWith(".iq"));
    expect(samples.reduce((sum, f) => sum + f.bytes, 0)).toBe(alone.about.sampleBytes);
    expect(progress.map((p) => p.slotsWritten)).toEqual([1, 2, 3, 4]);
    expect(FakeWorker.running).toBe(0);
  });

  it("reports a document it cannot use before touching any file", async () => {
    const folder = new Folder();
    const document = documentOf("fdd-qpsk").replace('"physCellId": 0', '"physCellId": "none"');
    await expect(run(job(folder, "fdd-qpsk", { document }))).rejects.toThrow("physCellId");
    expect(folder.files.size).toBe(0);
  });

  it("leaves nothing behind when it is cancelled", async () => {
    const folder = new Folder();
    const cancel = new AbortController();
    const running = run(job(folder, "full-band-qpsk", { signal: cancel.signal, onProgress: () => cancel.abort() }));
    await expect(running).rejects.toThrow(/abort/i);
    expect(folder.files.size).toBe(0);
    expect(FakeWorker.running).toBe(0);
  });

  it("leaves nothing behind when the disk fails", async () => {
    const folder = new Folder();
    folder.failOnWrite = true;
    await expect(run(job(folder, "fdd-qpsk"))).rejects.toThrow("The disk is full.");
    expect(folder.files.size).toBe(0);
  });

  it("does not run ahead of a slow disk", async () => {
    const folder = new Folder();
    let furthestAhead = 0;
    const onProgress = ({ slotsWritten }: Progress) => {
      furthestAhead = Math.max(furthestAhead, FakeWorker.slotsMade - slotsWritten);
    };
    await run(job(folder, "blind-corpus", { makers: 2, onProgress }));
    expect(FakeWorker.slotsMade).toBeGreaterThan(8);
    expect(furthestAhead).toBeLessThanOrEqual(6);
  });
});

describe("what is said before generating", () => {
  const captureOf = async (fixture: string, options: GeneratorOptions) => {
    const session = await GeneratorSession.open(module, sessionRequest(documentOf(fixture), options));
    const chunks = session.begin();
    for (let i = 0; i < session.about.slots; i++) chunks.push(...session.write(session.slot(i)));
    return { about: session.about, bytes: chunks.reduce((sum, { bytes }) => sum + bytes.length, 0) };
  };

  it.each(["prach/format-0", "prach/format-2", "prach/format-a1-b1", "prach/format-b4-fr2", "prach/l1151", "pdsch-layers", "uplink/pusch"])(
    "at least as much as a capture has: %s",
    async (fixture) => {
      const options = { ...OPTIONS, fapi: false, iq: false };
      const { about, bytes } = await captureOf(fixture, options);
      const { carrierBandwidthRb } = JSON.parse(documentOf(fixture)).fapi.cellConfig;
      expect(bytes).toBeGreaterThan(1000);
      expect(bytes).toBeLessThanOrEqual(captureBytesAtMost(about, carrierBandwidthRb, 14, options));
    },
  );

  it.each(Object.keys(COMPRESSIONS) as Compression[])("and with every compression: %s", async (compression) => {
    for (const fixture of ["prach/format-a1-b1", "prach/redcap-shared", "ssb/redcap-between", "ssb/240-on-120khz", "pdsch-layers", "beyond-ocudu/pdsch", "beyond-ocudu/csi-rs", "uplink/pusch"]) {
      const options = { ...OPTIONS, fapi: false, iq: false, compression, iqWidth: 5, compressionHeader: true };
      const { about, bytes } = await captureOf(fixture, options);
      const { carrierBandwidthRb } = JSON.parse(documentOf(fixture)).fapi.cellConfig;
      expect(bytes).toBeGreaterThan(1000);
      expect(bytes, fixture).toBeLessThanOrEqual(captureBytesAtMost(about, carrierBandwidthRb, 14, options));
    }
  });

  it("names the eAxC of PRACH", async () => {
    const prachEaxc = async (fixture: string, options: Partial<GeneratorOptions>) =>
      (await GeneratorSession.open(module, sessionRequest(documentOf(fixture), { ...OPTIONS, ...options }))).about.prachEaxcId;
    expect(await prachEaxc("prach/format-0", { eaxcId: 8 })).toBe(9);
    expect(await prachEaxc("prach/format-0", { prachEaxcId: 77 })).toBe(77);
    expect(await prachEaxc("pdsch-layers", {})).toBeNull();
    // Settings of RedCap devices' own have the next one.
    const both = async (fixture: string, options: Partial<GeneratorOptions> = {}) => {
      const { about } = await GeneratorSession.open(module, sessionRequest(documentOf(fixture), { ...OPTIONS, ...options }));
      return [about.prachEaxcId, about.redCapPrachEaxcId];
    };
    expect(await both("prach/redcap")).toEqual([1, 2]);
    expect(await both("prach/redcap", { prachEaxcId: 40 })).toEqual([40, 41]);
    expect(await both("prach/format-0")).toEqual([1, null]);
  });

  it("names the eAxC of an SSB on subcarriers of its own", async () => {
    const ssbEaxc = async (fixture: string, options: Partial<GeneratorOptions>) =>
      (await GeneratorSession.open(module, sessionRequest(documentOf(fixture), { ...OPTIONS, ...options }))).about.ssbEaxcId;
    // After two ports and PRACH.
    expect(await ssbEaxc("ssb/30khz-between", { eaxcId: 8 })).toBe(11);
    expect(await ssbEaxc("ssb/30khz-between", { ssbEaxcId: 77 })).toBe(77);
    expect(await ssbEaxc("fdd-qpsk-ssb-si", {})).toBeNull();
  });

  it("says why there is no capture before it is asked for", () => {
    const why = (fixture: string) => whyNoCapture(parseWaveformDocument(documentOf(fixture)).waveform!);
    expect(["30-on-15khz", "15-on-30khz", "30khz-between", "240-on-120khz", "15-on-60khz"].map((name) => why(`ssb/${name}`))).toEqual(Array(5).fill(undefined));
    expect(why("ssb/480-on-120khz")).toContain("480 kHz");
    expect(why("ssb/240-on-60khz-extended")).toMatch(/0\.[27]5 of its 240 kHz/);
    expect(why("ssb/redcap-between")).toBeUndefined();
    // k_SSB counts 60 kHz here, a quarter of a subcarrier of the SSB: every other one is fine, for each SSB.
    const { waveform } = parseWaveformDocument(documentOf("ssb/240-on-60khz-extended"));
    const { ssb, config } = waveform!;
    const at = (kSsb: number, own?: number) =>
      whyNoCapture({ ...waveform!, ssb: { ...ssb, kSsb }, config: { ...config, redCap: own === undefined ? undefined : { rntis: [2], ssbs: [{ bwpId: "x", startRb: ssb.startRb, kSsb: own }] } } });
    const fine = [0, 1, 2, 3].filter((k) => at(k) === undefined);
    expect(fine).toHaveLength(2);
    expect(at(fine[0], fine[1])).toBeUndefined();
    expect(at(fine[0], fine[0] + 1)).toMatch(/0\.[27]5 of its 240 kHz/);
  });
});
