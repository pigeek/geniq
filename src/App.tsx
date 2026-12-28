import { useState } from "react";
import { NewWaveformDialog } from "./components/NewWaveformDialog";
import { PresetPicker } from "./components/PresetPicker";
import { SavedWaveforms } from "./components/SavedWaveforms";
import { ImportButton, ReadReport, type ReadDocument } from "./components/WaveformIo";
import { WaveformEditor } from "./components/WaveformEditor";
import { useSaving } from "./components/useSaving";
import { useIsHandheld } from "./handheld";
import { StoreProvider, useStore } from "./state/store";
import "./App.css";

function Shell() {
  const { waveform } = useStore();
  const [showDialog, setShowDialog] = useState(false);
  const handheld = useIsHandheld();

  // Not while a waveform is open: a laptop that loses its keyboard must not lose the work too.
  if (handheld && !waveform) return <NeedsComputer />;

  return (
    <div className="app">
      {!waveform ? (
        <Landing onNew={() => setShowDialog(true)} />
      ) : (
        <WaveformEditor />
      )}
      {showDialog && <NewWaveformDialog onClose={() => setShowDialog(false)} />}
    </div>
  );
}

function Landing({ onNew }: { onNew: () => void }) {
  const saving = useSaving();
  const { dispatch } = useStore();
  const [read, setRead] = useState<ReadDocument | null>(null);
  const open = ({ waveform, isSaved }: ReadDocument) => waveform && dispatch({ type: "LOAD_WAVEFORM", waveform, isSaved });
  const onRead = (document: ReadDocument) => (document.waveform && !document.warnings.length ? open(document) : setRead(document));
  return (
    <div className="landing">
      <div className="landing-inner">
        <h1>5G NR Signal Generator</h1>
        <p className="muted">Design a 5G NR waveform slot by slot, then generate it.</p>
        {saving?.to === "nowhere" && (
          <div className="hint warn-hint landing-warning">You can design waveforms here, but not generate them. {saving.because}</div>
        )}
        <div className="landing-actions">
          <button className="btn primary lg" onClick={onNew}>
            + New waveform
          </button>
          <ImportButton onRead={onRead} />
        </div>
        <SavedWaveforms onRead={onRead} />
        <PresetPicker />
        <Legal />
      </div>
      {read && <ReadReport read={read} onOpen={() => open(read)} onClose={() => setRead(null)} />}
    </div>
  );
}

/** What a phone or tablet gets in place of the start page. */
function NeedsComputer() {
  return (
    <div className="app">
      <div className="landing">
        <div className="landing-inner">
          <h1>5G NR Signal Generator</h1>
          <p className="muted">Design a 5G NR waveform slot by slot, then generate it.</p>
          <section className="needs-computer">
            <h2>Please open this on a computer</h2>
            <p>The editor needs a mouse and a large screen, so it does not work on phones and tablets.</p>
            <p>On a desktop or laptop, open this address in Chrome or Edge:</p>
            <strong>{location.host}</strong>
          </section>
          <Legal />
        </div>
      </div>
    </div>
  );
}

function Legal() {
  return (
    <p className="landing-legal">
      {import.meta.env.VITE_WEB_ANALYTICS_TOKEN && "Visits are counted, without cookies. Your waveforms stay in this browser. "}
      <a href="/third-party-licenses.txt">Third-party licences</a>
    </p>
  );
}

export default function App() {
  return (
    <StoreProvider>
      <Shell />
    </StoreProvider>
  );
}
