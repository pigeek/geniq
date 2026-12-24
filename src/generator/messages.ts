/** What the page and its generator workers say to each other. */

import type { OutputFiles } from "./files";

export type ToWorker =
  /** Open a session. With `files`, this worker writes them; otherwise it makes slots. */
  | { type: "open"; module: WebAssembly.Module; request: Uint8Array<ArrayBuffer>; files?: OutputFiles }
  /** Make slot `index`. */
  | { type: "make"; index: number }
  /** Write the next slot in order. */
  | { type: "write"; slot: Uint8Array<ArrayBuffer> }
  /** Write what comes last and close the files. */
  | { type: "finish" }
  /** Give up, leaving nothing behind in the files. */
  | { type: "abort" };

export type FromWorker =
  | { type: "opened" }
  | { type: "made"; index: number; slot: Uint8Array<ArrayBuffer> }
  /** Bytes accepted so far, per file; the last few may still be on their way to disk. */
  | { type: "written"; sizes: number[] }
  | { type: "finished"; sizes: number[] }
  | { type: "aborted" }
  | { type: "failed"; message: string };
