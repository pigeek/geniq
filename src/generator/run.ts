/** Runs a generation across workers: slots are made in parallel and written in order. */

import type { OutputFiles } from "./files";
import type { FromWorker, ToWorker } from "./messages";
import { GeneratorSession, sessionRequest, slotWarnings, type GeneratorOptions } from "./wasm";

export interface Progress {
  slotsWritten: number;
  slots: number;
  bytes: number;
}

export interface Outcome {
  files: { name: string; bytes: number }[];
  warnings: string[];
  seconds: number;
}

/** The parts of `Worker` this needs, so that a test can stand in for it. */
export interface WorkerLike {
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: ToWorker, transfer: Transferable[]): void;
  terminate(): void;
}

export interface Job {
  module: WebAssembly.Module;
  /** An exported waveform document. */
  document: string;
  options: GeneratorOptions;
  /** Creates or empties the output files, in the order given. */
  openFiles: (names: string[]) => Promise<OutputFiles>;
  /** Called when nothing was completed, with the names `openFiles` was given. */
  discardFiles: (names: string[]) => Promise<void>;
  startWorker: () => WorkerLike;
  /** Workers that make slots; one more writes. */
  makers: number;
  signal: AbortSignal;
  onProgress: (progress: Progress) => void;
}

/** Slots that may exist at once, per maker: being made, or waiting for an earlier one. */
const SLOTS_IN_MEMORY_PER_MAKER = 3;

export async function run(job: Job): Promise<Outcome> {
  const started = performance.now();
  const request = sessionRequest(job.document, job.options);
  // Opening a session here finds a bad document before any file is touched.
  const { about } = await GeneratorSession.open(job.module, request);
  job.signal.throwIfAborted();
  const files = await job.openFiles(about.files);

  const workers: WorkerLike[] = [];
  const warnings = new Set(about.warnings);
  let writer: WorkerLike | null = null;
  try {
    const sizes = await new Promise<number[]>((resolve, reject) => {
      const abort = () => reject(job.signal.reason);
      if (job.signal.aborted) return abort();
      job.signal.addEventListener("abort", abort, { once: true });

      const waiting = new Map<number, Uint8Array<ArrayBuffer>>();
      const makers = Math.max(1, Math.min(job.makers, about.slots));
      const idle: WorkerLike[] = [];
      let [nextToMake, nextToWrite, written] = [0, 0, 0];

      const start = (onMessage: (worker: WorkerLike, message: FromWorker) => void): WorkerLike => {
        const worker = job.startWorker();
        workers.push(worker);
        worker.onmessage = ({ data }) => {
          if (data.type === "failed") reject(new Error(data.message));
          else onMessage(worker, data);
        };
        worker.onerror = (event) => reject(new Error(event.message || "A generator worker stopped."));
        return worker;
      };

      // Making stops while the disk is behind, which is what bounds the memory.
      const makeMore = () => {
        while (idle.length > 0 && nextToMake < Math.min(about.slots, written + makers * SLOTS_IN_MEMORY_PER_MAKER)) {
          idle.pop()!.postMessage({ type: "make", index: nextToMake++ }, []);
        }
      };

      writer = start((worker, message) => {
        if (message.type === "opened") {
          for (let i = 0; i < makers; i++) {
            const maker = start((self, reply) => {
              if (reply.type === "made") {
                slotWarnings(reply.slot).forEach((warning) => warnings.add(warning));
                waiting.set(reply.index, reply.slot);
                for (let slot = waiting.get(nextToWrite); slot; slot = waiting.get(nextToWrite)) {
                  waiting.delete(nextToWrite++);
                  worker.postMessage({ type: "write", slot }, [slot.buffer]);
                }
              }
              idle.push(self);
              makeMore();
            });
            maker.postMessage({ type: "open", module: job.module, request }, []);
          }
          if (about.slots === 0) worker.postMessage({ type: "finish" }, []);
        } else if (message.type === "written") {
          written++;
          const bytes = message.sizes.reduce((sum, size) => sum + size, 0);
          job.onProgress({ slotsWritten: written, slots: about.slots, bytes });
          if (written === about.slots) worker.postMessage({ type: "finish" }, []);
          else makeMore();
        } else if (message.type === "finished") {
          resolve(message.sizes);
        }
      });
      writer.postMessage({ type: "open", module: job.module, request, files }, []);
    });
    return {
      files: about.files.map((name, i) => ({ name, bytes: sizes[i] })),
      warnings: [...warnings],
      seconds: (performance.now() - started) / 1000,
    };
  } catch (error) {
    if (writer) await aborted(writer);
    await job.discardFiles(about.files);
    throw error;
  } finally {
    workers.forEach((worker) => worker.terminate());
  }
}

/** Lets the writer drop its temporary files before it is terminated. */
function aborted(writer: WorkerLike): Promise<void> {
  return new Promise((resolve) => {
    const giveUp = setTimeout(resolve, 5000);
    writer.onmessage = ({ data }) => {
      if (data.type !== "aborted") return;
      clearTimeout(giveUp);
      resolve();
    };
    writer.postMessage({ type: "abort" }, []);
  });
}
