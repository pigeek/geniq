/** What the generator needs of a browser, and what to say where it is missing. */

import { deleteLeftovers, Downloads, PrivateFolder } from "./downloads";
import { formatBytes } from "./estimate";
import { LESS_ROOM, privateRoot } from "./files";
import { run, type Job, type Outcome, type Progress, type WorkerLike } from "./run";
import wasmUrl from "./geniq_tx.wasm?url";
import { GeneratorSession, sessionRequest, type About, type GeneratorOptions } from "./wasm";

declare global {
  interface Window {
    showDirectoryPicker?: (options?: { id?: string; mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
  }
}

/** How a browser gives the user the files: into a folder they pick, as downloads, or not at all. */
export type Saving = { to: "folder" } | { to: "downloads" } | { to: "nowhere"; because: string };

/** A function with one 128-bit vector instruction, which the generator is built with. */
const VECTOR_MODULE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

async function findSaving(): Promise<Saving> {
  const nowhere = (because: string): Saving => ({ to: "nowhere", because });
  if (!window.isSecureContext) {
    return nowhere("Browsers only let a page write files when it comes over HTTPS or from localhost, and this one does not.");
  }
  if (typeof WebAssembly === "undefined" || typeof Worker === "undefined") {
    return nowhere("This browser has WebAssembly or web workers turned off, and the generator needs both.");
  }
  const tooOld = "This browser is too old to generate signals. A current Chrome, Edge, Firefox or Safari can.";
  if (!WebAssembly.validate(VECTOR_MODULE)) return nowhere(tooOld);
  if (window.showDirectoryPicker) return { to: "folder" };
  if (!navigator.storage?.getDirectory || !navigator.locks) return nowhere(tooOld);
  try {
    await privateRoot();
  } catch {
    return nowhere(
      "This browser gives the page no room on the disk, and the signals are too large to hold in memory. " +
        "Private windows are the usual reason: open this page in a normal one.",
    );
  }
  void deleteLeftovers().catch(() => {});
  return { to: "downloads" };
}

let saving: Promise<Saving> | null = null;

/** Asked of features, not of names, and once per visit. */
export function howToSave(): Promise<Saving> {
  return (saving ??= findSaving());
}

let compiled: Promise<WebAssembly.Module> | null = null;

function generatorModule(): Promise<WebAssembly.Module> {
  compiled ??= WebAssembly.compileStreaming(fetch(wasmUrl)).catch((error: unknown) => {
    compiled = null;
    throw error;
  });
  return compiled;
}

/** What these options would produce. */
export async function describeSession(document: string, options: GeneratorOptions): Promise<About> {
  return (await GeneratorSession.open(await generatorModule(), sessionRequest(document, options))).about;
}

interface Run {
  document: string;
  options: GeneratorOptions;
  signal: AbortSignal;
  onProgress: (progress: Progress) => void;
}

async function runInWorkers(asked: Run, files: Pick<Job, "openFiles" | "discardFiles">): Promise<Outcome> {
  return run({
    ...asked,
    ...files,
    module: await generatorModule(),
    // One thread is left for the page and one for writing.
    makers: Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 2)),
    startWorker: () =>
      new Worker(new URL("./generator.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike,
  });
}

/** Generate into a folder the user picked. */
export async function generateInto(directory: FileSystemDirectoryHandle, asked: Run): Promise<Outcome> {
  const existed = new Set<string>();
  return runInWorkers(asked, {
    openFiles: (names) =>
      Promise.all(
        names.map(async (name) => {
          if (await directory.getFileHandle(name).then(() => true, () => false)) existed.add(name);
          return directory.getFileHandle(name, { create: true });
        }),
      ),
    // A file that was there before keeps its old content: nothing reaches it until it is closed.
    discardFiles: async (names) => {
      await Promise.allSettled(names.filter((name) => !existed.has(name)).map((name) => directory.removeEntry(name)));
    },
  });
}

/** Generate into private storage, for the user to download from. */
export async function generateForDownload(asked: Run): Promise<{ outcome: Outcome; downloads: Downloads }> {
  await deleteLeftovers();
  // The size of a capture is only known afterwards, but samples take the most by far.
  const needed = asked.options.iq ? (await describeSession(asked.document, asked.options)).sampleBytes : 0;
  // What is in use does not count here: WebKit goes on reporting files for a while after they are deleted.
  const { quota } = (await navigator.storage.estimate?.()) ?? {};
  if (quota !== undefined && needed > quota) {
    throw new Error(`The samples take ${formatBytes(needed)}, and this browser gives the site room for ${formatBytes(quota)}. ${LESS_ROOM}`);
  }
  const folder = await PrivateFolder.create();
  try {
    const outcome = await runInWorkers(asked, {
      openFiles: async (names) => folder.files(names),
      discardFiles: async () => {}, // with the folder, below
    });
    const files = await folder.read(outcome.files.map(({ name }) => name));
    asked.signal.throwIfAborted();
    return { outcome, downloads: new Downloads(folder, files) };
  } catch (error) {
    await folder.delete();
    throw error;
  }
}
