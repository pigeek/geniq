/// <reference types="node" />
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerCore } from "./core";
import { deleteLeftovers, Downloads, downloadTimeMs, PrivateFolder } from "./downloads";
import type { FromWorker } from "./messages";
import { run, type Job, type WorkerLike } from "./run";
import { GeneratorSession, sessionRequest, type GeneratorOptions } from "./wasm";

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

/** Private storage in memory, with what matters here of the real one: open files cannot be deleted. */
class Directory {
  readonly entries = new Map<string, Directory | StoredFile>();
  private readonly disk: { room: number };

  constructor(disk: { room: number }) {
    this.disk = disk;
  }

  private find<T>(name: string, make: () => T, create = false): T {
    if (!this.entries.has(name)) {
      if (!create) throw new DOMException(name, "NotFoundError");
      this.entries.set(name, make() as Directory | StoredFile);
    }
    return this.entries.get(name) as T;
  }
  getDirectoryHandle = async (name: string, options?: { create?: boolean }) =>
    this.find(name, () => new Directory(this.disk), options?.create);
  getFileHandle = async (name: string, options?: { create?: boolean }) =>
    this.find(name, () => new StoredFile(name, this.disk), options?.create);
  removeEntry = async (name: string) => {
    if (this.isOpen(this.find(name, () => null as never))) throw new DOMException(name, "NoModificationAllowedError");
    this.entries.delete(name);
  };
  private isOpen(entry: Directory | StoredFile): boolean {
    return entry instanceof StoredFile ? entry.open : [...entry.entries.values()].some((inner) => this.isOpen(inner));
  }
  async *keys() {
    yield* [...this.entries.keys()];
  }
}

class StoredFile {
  open = false;
  private parts: Uint8Array[] = [];
  private readonly name: string;
  private readonly disk: { room: number };

  constructor(name: string, disk: { room: number }) {
    this.name = name;
    this.disk = disk;
  }

  createSyncAccessHandle = async () => {
    this.open = true;
    let size = 0;
    return {
      write: (data: Uint8Array, { at }: { at: number }) => {
        expect(at).toBe(size);
        if (data.length > this.disk.room) throw new DOMException("quota", "QuotaExceededError");
        this.disk.room -= data.length;
        this.parts.push(data.slice());
        size += data.length;
        return data.length;
      },
      close: () => void (this.open = false),
    };
  };
  getFile = async () => new File(this.parts as Uint8Array<ArrayBuffer>[], this.name);
}

/** Web Locks as far as they are used: held until the callback is done. */
class Locks {
  readonly held = new Set<string>();
  request = async (name: string, ...rest: unknown[]) => {
    const callback = rest.at(-1) as (lock: object | null) => Promise<void>;
    if (this.held.has(name)) return callback(null);
    this.held.add(name);
    try {
      return await callback({ name });
    } finally {
      this.held.delete(name);
    }
  };
}

class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  private readonly core = new WorkerCore((message: FromWorker) => {
    setTimeout(() => this.onmessage?.({ data: message } as MessageEvent<FromWorker>), Math.random() * 4);
  });
  postMessage: WorkerLike["postMessage"] = (message) => this.core.receive(message);
  terminate() {}
}

let module: WebAssembly.Module;
let disk: { room: number };
let storage: Directory;
let locks: Locks;
beforeAll(async () => {
  module = await WebAssembly.compile(readFileSync(new URL("./geniq_tx.wasm", import.meta.url)));
});
beforeEach(() => {
  disk = { room: Infinity };
  storage = new Directory(disk);
  locks = new Locks();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => storage }, locks });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const folders = () => [...((storage.entries.get("generated") as Directory | undefined)?.entries.keys() ?? [])];
const job = (folder: PrivateFolder, changes: Partial<Job> = {}): Job => ({
  module,
  document: documentOf("pdsch-layers"),
  options: OPTIONS,
  openFiles: async (names) => folder.files(names),
  discardFiles: async () => {},
  startWorker: () => new FakeWorker(),
  makers: 3,
  signal: new AbortController().signal,
  onProgress: () => {},
  ...changes,
});

describe("generating into private storage", () => {
  it("writes what a session makes, to the last byte", async () => {
    const folder = await PrivateFolder.create();
    const outcome = await run(job(folder));
    const files = await folder.read(outcome.files.map(({ name }) => name));

    const alone = await GeneratorSession.open(module, sessionRequest(documentOf("pdsch-layers"), OPTIONS));
    const expected = alone.about.files.map(() => [] as Uint8Array[]);
    const keep = (chunks: { file: number; bytes: Uint8Array }[]) => chunks.forEach(({ file, bytes }) => expected[file].push(bytes));
    keep(alone.begin());
    for (let i = 0; i < alone.about.slots; i++) keep(alone.write(alone.slot(i)));
    keep(alone.end());

    expect(files.map((file) => file.name)).toEqual(alone.about.files);
    for (const [i, file] of files.entries()) {
      expect(Buffer.concat(expected[i]).equals(new Uint8Array(await file.arrayBuffer())), file.name).toBe(true);
      expect(outcome.files[i].bytes).toBe(file.size);
    }
  });

  it("can be deleted after a run that was stopped", async () => {
    const folder = await PrivateFolder.create();
    const cancel = new AbortController();
    await expect(run(job(folder, { signal: cancel.signal, onProgress: () => cancel.abort() }))).rejects.toThrow(/abort/i);
    await folder.delete();
    expect(folders()).toEqual([]);
    expect(locks.held.size).toBe(0);
  });

  it("says so when there is no more room, and closes the files", async () => {
    disk.room = 100_000;
    const folder = await PrivateFolder.create();
    await expect(run(job(folder))).rejects.toThrow(/no more room on the disk/);
    await folder.delete();
    expect(folders()).toEqual([]);
  });
});

describe("what stays in private storage", () => {
  it("is deleted once its page is gone, and not while another tab has it", async () => {
    await PrivateFolder.create();
    await PrivateFolder.create();
    const [closed, open] = folders();
    locks.held.delete(`generated/${closed}`); // as when that tab closes
    await deleteLeftovers();
    expect(folders()).toEqual([open]);
  });

  it("stays as long as a download can take, and no time without one", async () => {
    expect(downloadTimeMs(0)).toBe(0);
    expect(downloadTimeMs(1)).toBeGreaterThanOrEqual(60_000);
    expect(downloadTimeMs(10e9)).toBe(60_000 + 200_000);

    vi.useFakeTimers();
    const clicked: string[] = [];
    vi.stubGlobal("document", { createElement: () => ({ href: "", download: "", click(this: { download: string }) { clicked.push(this.download); } }) });
    const finished = async () => {
      const folder = await PrivateFolder.create();
      return new Downloads(folder, [new File(["abc"], "a.iq"), new File(["defg"], "b.pcap")]);
    };

    (await finished()).letGo();
    await vi.advanceTimersByTimeAsync(0);
    expect(folders()).toEqual([]);

    // Closing the dialog right away does not cut off the second one.
    const downloads = await finished();
    const started: string[] = [];
    void downloads.start(["a.iq", "b.pcap"], (name) => started.push(name));
    downloads.letGo();
    expect(clicked).toEqual(["a.iq"]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(clicked).toEqual(["a.iq", "b.pcap"]);
    expect(started).toEqual(clicked);
    expect(folders()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(folders()).toEqual([]);
    expect(locks.held.size).toBe(0);
  });
});
