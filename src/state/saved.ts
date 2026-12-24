/**
 * The waveforms that were saved in this browser, by name. In IndexedDB, because one long waveform alone can fill the 5 MB that
 * localStorage has. The list is apart from the documents, so that showing it does not read them all.
 */

import { scsKhz } from "../domain/nr";
import { authoredDocument } from "../domain/serialize";
import type { Waveform } from "../domain/types";

export interface SavedWaveform {
  name: string;
  /** ISO timestamp. */
  savedAt: string;
  about: string;
}

const LIST = "list";
const DOCUMENTS = "documents";

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // The name the app had first. Under another one, nobody would find the waveforms they saved.
    const request = indexedDB.open("siggen", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(LIST, { keyPath: "name" });
      request.result.createObjectStore(DOCUMENTS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** One transaction. It is done when all of it is written. */
async function transaction<T>(mode: IDBTransactionMode, run: (list: IDBObjectStore, documents: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([LIST, DOCUMENTS], mode);
      const request = run(tx.objectStore(LIST), tx.objectStore(DOCUMENTS));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

/** The last one saved comes first. */
export async function savedWaveforms(): Promise<SavedWaveform[]> {
  const all = await transaction<SavedWaveform[]>("readonly", (list) => list.getAll());
  return all.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

/** Takes the place of the one that is saved under the same name. */
export async function saveWaveform(waveform: Waveform): Promise<void> {
  const { name, duplexMode, mu, bandwidthMHz } = waveform.config;
  const savedAt = new Date().toISOString();
  const slots = waveform.slots.length;
  const about = `${duplexMode} · ${scsKhz(mu)} kHz · ${bandwidthMHz} MHz · ${slots} ${slots === 1 ? "slot" : "slots"}`;
  await transaction("readwrite", (list, documents) => {
    list.put({ name, savedAt, about } satisfies SavedWaveform);
    return documents.put(authoredDocument(waveform, { exportedAt: savedAt }), name);
  });
}

/** What `deserializeWaveform` reads; undefined if it is gone, as when another tab deleted it. */
export const savedDocument = (name: string): Promise<unknown> => transaction<unknown>("readonly", (_, documents) => documents.get(name));

export async function deleteSaved(name: string): Promise<void> {
  await transaction("readwrite", (list, documents) => {
    list.delete(name);
    return documents.delete(name);
  });
}

export const savedWhen = ({ savedAt }: SavedWaveform) => new Date(savedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function whyNotSaved(error: unknown): string {
  const full = error instanceof DOMException && error.name === "QuotaExceededError";
  const why = full ? "There is no more room for it." : error instanceof Error ? error.message : String(error);
  return `It could not be saved in this browser. ${why} Export it instead.`;
}
