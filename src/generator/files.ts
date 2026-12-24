/** Where the output of a run goes, as its writing worker sees it. */

/** Files in a folder the user picked, or in the browser's private storage for this site. */
export type OutputFiles = FileSystemFileHandle[] | PrivateFiles;

/** Named, not handed over: a worker finds private storage by itself. */
export interface PrivateFiles {
  folder: string;
  names: string[];
}

/** One file being written, front to back. */
export interface Sink {
  write(parts: Uint8Array<ArrayBuffer>[]): Promise<void>;
  close(): Promise<void>;
  /** Stop writing. What was there before stays in a picked folder; in private storage the page deletes the folder. */
  abort(): Promise<void>;
}

/** Holds the folders of all runs in private storage. */
const PRIVATE_ROOT = "generated";

export async function privateRoot(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(PRIVATE_ROOT, { create: true });
}

export const LESS_ROOM =
  "Choose fewer slots or 16-bit samples, or generate in Chrome or Edge, which write straight to a folder.";
const NO_ROOM = `The browser gives this site no more room on the disk. ${LESS_ROOM}`;

/** The part of FileSystemSyncAccessHandle used here. Only workers have it, so the page's types do not. */
interface SyncAccessHandle {
  write(data: Uint8Array<ArrayBuffer>, options: { at: number }): number;
  /** The first browsers that had it answer with a promise. */
  close(): void | Promise<void>;
}

async function pickedFile(file: FileSystemFileHandle): Promise<Sink> {
  const stream = await file.createWritable();
  return {
    write: (parts) => stream.write(new Blob(parts)),
    close: () => stream.close(),
    // Until it is closed, a stream writes to a temporary file, which the browser then discards.
    abort: () => stream.abort(),
  };
}

/** Safari has had this way of writing for longer than streams, and Firefox has both. */
async function privateFile(folder: FileSystemDirectoryHandle, name: string): Promise<Sink> {
  const file = (await folder.getFileHandle(name, { create: true })) as FileSystemFileHandle & {
    createSyncAccessHandle(): Promise<SyncAccessHandle>;
  };
  const handle = await file.createSyncAccessHandle();
  let at = 0;
  return {
    write: async (parts) => {
      for (const part of parts) {
        let written = 0;
        try {
          written = handle.write(part, { at });
        } catch (error) {
          throw (error as Error).name === "QuotaExceededError" ? new Error(NO_ROOM) : error;
        }
        if (written < part.length) throw new Error(NO_ROOM);
        at += written;
      }
    },
    close: async () => handle.close(),
    abort: async () => handle.close(),
  };
}

/** Opens the files one by one into `sinks`, so that those already open can be closed if one fails. */
export async function openSinks(files: OutputFiles, sinks: Sink[]): Promise<void> {
  if (Array.isArray(files)) {
    for (const file of files) sinks.push(await pickedFile(file));
    return;
  }
  const folder = await (await privateRoot()).getDirectoryHandle(files.folder);
  for (const name of files.names) sinks.push(await privateFile(folder, name));
}
