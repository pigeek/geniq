/**
 * One generator instance in a thread of its own. Several of these make slots; one more puts the
 * slots in order and streams them to disk, so that no file ever has to fit in memory.
 */

import { WorkerCore } from "./core";
import type { FromWorker, ToWorker } from "./messages";

const page = self as unknown as {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer: Transferable[]): void;
};

const core = new WorkerCore((message, transfer) => page.postMessage(message, transfer));
page.onmessage = ({ data }) => core.receive(data);
