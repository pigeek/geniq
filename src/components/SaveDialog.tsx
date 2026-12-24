import { useEffect, useState } from "react";
import { saveWaveform, savedWaveforms, savedWhen, whyNotSaved, type SavedWaveform } from "../state/saved";
import { useStore } from "../state/store";
import { Dialog } from "./Dialog";

/** Asks under which name to save the waveform in this browser. `closing`: it is about to be closed, with changes that are nowhere else. */
export function SaveDialog({ closing, failure, onClose }: { closing: boolean; failure?: string; onClose: () => void }) {
  const { waveform, saved, dispatch } = useStore();
  const [name, setName] = useState(waveform?.config.name ?? "");
  const [list, setList] = useState<SavedWaveform[] | null>(null);
  const [problem, setProblem] = useState(failure);
  useEffect(() => void savedWaveforms().then(setList, () => setList([])), []);
  if (!waveform) return null;

  const wanted = name.trim();
  const replaced = list?.find((other) => other.name === wanted && other.name !== saved?.config.name);
  const possible = wanted !== "" && list !== null;

  async function save() {
    if (!waveform || !possible) return;
    const named = wanted === waveform.config.name ? waveform : { ...waveform, config: { ...waveform.config, name: wanted } };
    try {
      await saveWaveform(named);
    } catch (error) {
      setProblem(whyNotSaved(error));
      return;
    }
    dispatch({ type: "SAVED", from: waveform, saved: named });
    if (closing) dispatch({ type: "CLOSE_WAVEFORM" });
    onClose();
  }

  return (
    <Dialog
      title={closing ? "Save before closing?" : "Save waveform"}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          {closing && (
            <button
              className="btn ghost"
              onClick={() => {
                dispatch({ type: "CLOSE_WAVEFORM" });
                onClose();
              }}
            >
              Don’t save
            </button>
          )}
          <button className="btn primary" disabled={!possible} onClick={save}>
            {replaced ? "Replace" : "Save"}
          </button>
        </>
      }
    >
      {closing && <div className="hint">Changes to this waveform are not saved yet.</div>}
      <label className="field">
        <span>Name</span>
        <input
          autoFocus
          value={name}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && save()}
        />
      </label>
      {replaced && <div className="hint warn-hint">There is a waveform with this name, saved on {savedWhen(replaced)}. It will be replaced.</div>}
      {problem && <div className="hint warn-hint">{problem}</div>}
      <div className="hint">It is saved in this browser and listed on the start page. Clearing the browser’s data deletes it: export what you want to keep for good.</div>
    </Dialog>
  );
}
