/**
 * For browsers that cannot write to a folder the user picks: files are made in the browser's private storage for
 * this site, which is on disk, and downloaded from there.
 */

import { privateRoot, type PrivateFiles } from "./files";

/** Between two downloads, so that a browser does not take the next one as replacing the one before. */
const PAUSE_MS = 400;

/** Each folder has a lock, held while it is in use. Closing the page gives it up, so that is how to find leftovers. */
const lockOf = (folder: string) => `generated/${folder}`;

function hold(lock: string): Promise<() => void> {
  return new Promise((held, refused) => {
    navigator.locks.request(lock, () => new Promise<void>((release) => held(release))).catch(refused);
  });
}

/** Deletes what pages that are gone have left. Those of other tabs that are still open stay. */
export async function deleteLeftovers(): Promise<void> {
  const root = await privateRoot();
  const folders: string[] = [];
  for await (const folder of root.keys()) folders.push(folder);
  await Promise.allSettled(
    folders.map((folder) =>
      navigator.locks.request(lockOf(folder), { ifAvailable: true }, async (lock) => {
        if (lock) await root.removeEntry(folder, { recursive: true });
      }),
    ),
  );
}

/** The folder of one run in private storage. */
export class PrivateFolder {
  private readonly name: string;
  private readonly unlock: () => void;

  private constructor(name: string, unlock: () => void) {
    this.name = name;
    this.unlock = unlock;
  }

  static async create(): Promise<PrivateFolder> {
    const name = crypto.randomUUID();
    // Before the folder is there, or another tab could take it for a leftover.
    const folder = new PrivateFolder(name, await hold(lockOf(name)));
    try {
      await (await privateRoot()).getDirectoryHandle(name, { create: true });
    } catch (error) {
      folder.unlock();
      throw error;
    }
    return folder;
  }

  files(names: string[]): PrivateFiles {
    return { folder: this.name, names };
  }

  async read(names: string[]): Promise<File[]> {
    const folder = await (await privateRoot()).getDirectoryHandle(this.name);
    return Promise.all(names.map(async (name) => (await folder.getFileHandle(name)).getFile()));
  }

  async delete(): Promise<void> {
    try {
      await (await privateRoot()).removeEntry(this.name, { recursive: true });
    } catch {
      // Still open somewhere. Without its lock it is a leftover, for the next time.
    }
    this.unlock();
  }
}

/** How long to leave files for downloads to finish, which no browser reports: a minute, and 50 MB/s. */
export const downloadTimeMs = (bytes: number) => (bytes === 0 ? 0 : 60_000 + bytes / 50_000);

/** Finished files, for the user to download until they are let go. */
export class Downloads {
  private readonly folder: PrivateFolder;
  private readonly files: Map<string, { url: string; bytes: number }>;
  private bytesAskedFor = 0;

  constructor(folder: PrivateFolder, files: File[]) {
    this.folder = folder;
    // A URL only points to the file. Nothing of it is read into memory.
    this.files = new Map(files.map((file) => [file.name, { url: URL.createObjectURL(file), bytes: file.size }]));
  }

  async start(names: string[], onStarted: (name: string) => void): Promise<void> {
    // All at once, so that letting go in between does not cut off the later ones.
    for (const name of names) this.bytesAskedFor += this.files.get(name)!.bytes;
    for (const [i, name] of names.entries()) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      const link = document.createElement("a");
      link.href = this.files.get(name)!.url;
      link.download = name;
      link.click();
      onStarted(name);
    }
  }

  /** Deletes the files, once the downloads that were started have had their time. */
  letGo(): void {
    setTimeout(() => {
      for (const { url } of this.files.values()) URL.revokeObjectURL(url);
      void this.folder.delete();
    }, downloadTimeMs(this.bytesAskedFor));
  }
}
