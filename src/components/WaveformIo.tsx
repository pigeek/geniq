import { useRef } from "react";
import { countPdus, fapiProjection } from "../domain/fapi";
import { fileSlug, parseWaveformDocument, serializeWaveformJson, type DeserializeResult } from "../domain/serialize";
import { useStore } from "../state/store";
import { Dialog } from "./Dialog";

/** A document that was read, to be opened. */
export interface ReadDocument extends DeserializeResult {
  /** The file, or the name it is saved under in this browser. */
  from: string;
  isSaved?: boolean;
}

/**
 * Writes the waveform document. The file is both the shareable project (it can be imported) and the generator's input
 * (it carries the derived FAPI projection).
 */
export function ExportButton() {
  const { waveform, dispatch } = useStore();
  if (!waveform) return null;

  function exportDocument() {
    if (!waveform) return;
    const json = serializeWaveformJson(waveform, { exportedAt: new Date().toISOString() });
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${fileSlug(waveform.config.name)}.waveform.json`;
    a.click();
    URL.revokeObjectURL(url);
    dispatch({ type: "EXPORTED", waveform });
  }

  const counts = countPdus(fapiProjection(waveform));
  return (
    <button
      className="btn ghost sm"
      onClick={exportDocument}
      title={`Export the waveform document — ${counts.dl} DL + ${counts.ul} UL PDUs, ${counts.txData} transport blocks`}
    >
      Export
    </button>
  );
}

export function ImportButton({ onRead }: { onRead: (read: ReadDocument) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-importing the same file
    if (file) onRead({ ...parseWaveformDocument(await file.text()), from: file.name });
  }

  return (
    <>
      <button className="btn ghost lg" onClick={() => fileRef.current?.click()} title="Open a waveform document that was exported">
        Import
      </button>
      <input ref={fileRef} type="file" accept="application/json,.json" style={{ display: "none" }} onChange={onFile} />
    </>
  );
}

/** What there is to say about a document before it is opened, or why it cannot be. */
export function ReadReport({ read, onOpen, onClose }: { read: ReadDocument; onOpen: () => void; onClose: () => void }) {
  return (
    <Dialog
      title={read.waveform ? "Before it opens" : "It cannot be opened"}
      onClose={onClose}
      footer={
        read.waveform ? (
          <>
            <button className="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" onClick={onOpen}>
              Open
            </button>
          </>
        ) : (
          <button className="btn primary" onClick={onClose}>
            Close
          </button>
        )
      }
    >
      <div className="hint">{read.from}</div>
      {[...read.errors, ...read.warnings].map((message, i) => (
        <div key={i} className="hint warn-hint">
          {message}
        </div>
      ))}
    </Dialog>
  );
}
