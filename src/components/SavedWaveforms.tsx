import { useEffect, useState } from "react";
import { deserializeWaveform } from "../domain/serialize";
import { deleteSaved, savedDocument, savedWaveforms, savedWhen, type SavedWaveform } from "../state/saved";
import { Dialog } from "./Dialog";
import type { ReadDocument } from "./WaveformIo";

/** The waveforms saved in this browser, to go on with. Nothing if there are none. */
export function SavedWaveforms({ onRead }: { onRead: (read: ReadDocument) => void }) {
  const [list, setList] = useState<SavedWaveform[]>([]);
  const [deleting, setDeleting] = useState<string | null>(null);
  // A browser that does not let the page store anything has none saved; saving says so.
  const refresh = () => savedWaveforms().then(setList, () => setList([]));
  useEffect(() => void refresh(), []);

  async function open(name: string) {
    const document = await savedDocument(name);
    if (document === undefined) await refresh();
    else onRead({ ...deserializeWaveform(document), from: name, isSaved: true });
  }

  if (!list.length) return null;
  return (
    <section className="presets">
      <h2>Saved waveforms</h2>
      <ul className="saved-list">
        {list.map((saved) => (
          <li key={saved.name}>
            <button className="saved-open" onClick={() => open(saved.name)} title={`Open “${saved.name}”`}>
              <strong>{saved.name}</strong>
              <span className="muted">{saved.about}</span>
            </button>
            <span className="muted">{savedWhen(saved)}</span>
            <button className="icon-btn" onClick={() => setDeleting(saved.name)} title="Delete" aria-label={`Delete “${saved.name}”`}>
              ✕
            </button>
          </li>
        ))}
      </ul>
      {deleting !== null && (
        <Dialog
          title="Delete saved waveform"
          onClose={() => setDeleting(null)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setDeleting(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={async () => {
                  await deleteSaved(deleting);
                  setDeleting(null);
                  await refresh();
                }}
              >
                Delete
              </button>
            </>
          }
        >
          <div className="hint">“{deleting}” is deleted from this browser for good.</div>
        </Dialog>
      )}
    </section>
  );
}
