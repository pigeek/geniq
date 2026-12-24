/** What a generator worker does with each message, apart from the thread it runs in. */

import { openSinks, type Sink } from "./files";
import type { FromWorker, ToWorker } from "./messages";
import { GeneratorSession, type Chunk } from "./wasm";

/** Bytes gathered per file before they go to disk. Every write costs a round trip to the browser. */
const WRITE_BYTES = 4 << 20;

export class WorkerCore {
  private readonly post: (message: FromWorker, transfer: Transferable[]) => void;
  private session: GeneratorSession | null = null;
  private sinks: Sink[] = [];
  private sizes: number[] = [];
  /** Per file, what has not gone to disk yet. */
  private pending: Uint8Array<ArrayBuffer>[][] = [];
  private pendingBytes: number[] = [];
  /** Writing is asynchronous, so messages queue behind each other instead of overlapping. */
  private queue: Promise<void> = Promise.resolve();

  constructor(post: (message: FromWorker, transfer: Transferable[]) => void) {
    this.post = post;
  }

  receive(message: ToWorker): void {
    this.queue = this.queue
      .then(() => this.handle(message))
      .catch((error: unknown) => {
        this.post({ type: "failed", message: error instanceof Error ? error.message : String(error) }, []);
      });
  }

  private async append(chunks: Chunk[]): Promise<void> {
    for (const { file, bytes } of chunks) {
      this.pending[file].push(bytes);
      this.pendingBytes[file] += bytes.length;
      this.sizes[file] += bytes.length;
    }
    await Promise.all(this.sinks.map((_, file) => this.pendingBytes[file] >= WRITE_BYTES && this.flush(file)));
  }

  private async flush(file: number): Promise<void> {
    const parts = this.pending[file];
    this.pending[file] = [];
    this.pendingBytes[file] = 0;
    if (parts.length > 0) await this.sinks[file].write(parts);
  }

  private async handle(message: ToWorker): Promise<void> {
    if (message.type === "open") {
      this.session = await GeneratorSession.open(message.module, message.request);
      if (message.files) await openSinks(message.files, this.sinks);
      this.sizes = this.sinks.map(() => 0);
      this.pending = this.sinks.map(() => []);
      this.pendingBytes = this.sinks.map(() => 0);
      if (message.files) await this.append(this.session.begin());
      this.post({ type: "opened" }, []);
      return;
    }
    if (message.type === "abort") {
      await Promise.allSettled(this.sinks.map((sink) => sink.abort()));
      this.sinks = [];
      this.post({ type: "aborted" }, []);
      return;
    }
    if (!this.session) throw new Error("The generator is not open.");
    switch (message.type) {
      case "make": {
        const slot = this.session.slot(message.index);
        this.post({ type: "made", index: message.index, slot }, [slot.buffer]);
        return;
      }
      case "write":
        await this.append(this.session.write(message.slot));
        this.post({ type: "written", sizes: this.sizes }, []);
        return;
      case "finish":
        await this.append(this.session.end());
        await Promise.all(this.sinks.map((_, file) => this.flush(file)));
        for (const sink of this.sinks) await sink.close();
        this.sinks = [];
        this.post({ type: "finished", sizes: this.sizes }, []);
    }
  }
}
