import { useEffect, useMemo, useRef, useState } from "react";
import { bwpInUse } from "../domain/carrier";
import { scsKhz, slotLabel } from "../domain/nr";
import { validateWaveform } from "../domain/validate";
import { saveWaveform, whyNotSaved } from "../state/saved";
import { useStore } from "../state/store";
import { ChannelTree } from "./ChannelTree";
import { ResourceGrid } from "./ResourceGrid";
import { SlotInspector } from "./SlotInspector";
import { SlotTimeline } from "./SlotTimeline";
import { SsbDialog } from "./SsbDialog";
import { SiDialog } from "./SiDialog";
import { BwpDialog } from "./BwpDialog";
import { CoresetDialog } from "./CoresetDialog";
import { FrequencyDialog } from "./FrequencyDialog";
import { GenerateDialog } from "./GenerateDialog";
import { LteCrsDialog } from "./LteCrsDialog";
import { RateMatchDialog } from "./RateMatchDialog";
import { RedCapDialog } from "./RedCapDialog";
import { SharedSpectrumDialog } from "./SharedSpectrumDialog";
import { PrachDialog } from "./PrachDialog";
import { ValidationPanel } from "./ValidationPanel";
import { SaveDialog } from "./SaveDialog";
import { ExportButton } from "./WaveformIo";

export function WaveformEditor() {
  const { waveform, saved, kept, selectedSlot, activeBrush, activeBwps, dispatch } = useStore();
  const [showSsb, setShowSsb] = useState(false);
  const [showSi, setShowSi] = useState(false);
  const [showFrequency, setShowFrequency] = useState(false);
  const [showBwp, setShowBwp] = useState(false);
  /** The CORESET in its dialog, or null in there for a new one. */
  const [coreset, setCoreset] = useState<{ id: string | null } | null>(null);
  const [showPrach, setShowPrach] = useState(false);
  const [showLteCrs, setShowLteCrs] = useState(false);
  const [showRateMatch, setShowRateMatch] = useState(false);
  const [showSharedSpectrum, setShowSharedSpectrum] = useState(false);
  const [showRedCap, setShowRedCap] = useState(false);
  const [showGenerate, setShowGenerate] = useState(false);
  const [saving, setSaving] = useState<{ closing: boolean; failure?: string } | null>(null);
  const [leftW, setLeftW] = useState(244);
  const [rightW, setRightW] = useState(340);
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const report = useMemo(() => (waveform ? validateWaveform(waveform) : null), [waveform]);
  const unsaved = waveform !== kept;
  useEffect(() => {
    if (!unsaved) return;
    // The browser asks before it reloads or leaves the page.
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [unsaved]);
  if (!waveform || !report) return null;
  const { config } = waveform;
  /** The links with more than one bandwidth part to choose from. */
  const choices = (["DL", "UL"] as const).filter((link) => waveform.bwps.filter((b) => b.link === link).length > 1);

  /** Under the name it has. The first time, that is asked for. */
  async function save() {
    if (!waveform || !saved) return setSaving({ closing: false });
    try {
      await saveWaveform(waveform);
      dispatch({ type: "SAVED", from: waveform, saved: waveform });
    } catch (error) {
      setSaving({ closing: false, failure: whyNotSaved(error) });
    }
  }

  return (
    <div className="editor">
      <header className="editor-topbar">
        <div className="topbar-left">
          <button
            className={"toggle-btn" + (leftOpen ? " on" : "")}
            title="Toggle palette"
            onClick={() => setLeftOpen((v) => !v)}
          >
            ☰ Palette
          </button>
          <strong className="wf-name" title={config.name}>{config.name}</strong>
          <span className="chip">{config.duplexMode}</span>
          <span className="chip">
            µ={config.mu} · {scsKhz(config.mu)} kHz
          </span>
          <span className="chip">{config.bandwidthMHz} MHz</span>
          <span className="chip">{config.nRB} RB</span>
          {choices.length > 0 && (
            <div className="bwp-select" title="The bandwidth part that new channels go into">
              Add channels to
              {choices.map((link) => (
                <select
                  key={link}
                  aria-label={`Bandwidth part for new ${link} channels`}
                  value={bwpInUse(waveform.bwps, activeBwps, link)?.id}
                  onChange={(e) => dispatch({ type: "SELECT_BWP", link, bwpId: e.target.value })}
                >
                  {waveform.bwps
                    .filter((b) => b.link === link)
                    .map((b) => (
                      <option key={b.id} value={b.id}>
                        {link} · {b.label} ({b.numRb} RB)
                      </option>
                    ))}
                </select>
              ))}
            </div>
          )}
        </div>
        <div className="topbar-right">
          <ValidationPanel report={report} />
          <button
            className="btn ghost sm"
            disabled={saved === waveform}
            title={saved === waveform ? `Saved in this browser as “${config.name}”` : "Save in this browser"}
            onClick={save}
          >
            {saved === waveform ? "Saved" : "Save"}
          </button>
          {saved && (
            <button className="btn ghost sm" title="Save under another name" onClick={() => setSaving({ closing: false })}>
              Save as
            </button>
          )}
          <ExportButton />
          <button
            className="btn primary sm"
            disabled={!report.generatable}
            title={report.generatable ? undefined : `Fix the ${report.errors === 1 ? "error" : `${report.errors} errors`} first`}
            onClick={() => setShowGenerate(true)}
          >
            Generate
          </button>
          <button
            className={"toggle-btn" + (rightOpen ? " on" : "")}
            title="Toggle slot contents"
            onClick={() => setRightOpen((v) => !v)}
          >
            Contents ▤
          </button>
          <button className="btn ghost sm" onClick={() => (unsaved ? setSaving({ closing: true }) : dispatch({ type: "CLOSE_WAVEFORM" }))}>
            Close
          </button>
        </div>
      </header>

      <div className="editor-body">
        {leftOpen && (
          <>
            <aside className="left-pane" style={{ width: leftW }}>
              <ChannelTree
                onConfigureFrequency={() => setShowFrequency(true)}
                onConfigureBwps={() => setShowBwp(true)}
                onConfigureSsb={() => setShowSsb(true)}
                onConfigureSi={() => setShowSi(true)}
                onOpenCoreset={(id) => setCoreset({ id })}
                onConfigurePrach={() => setShowPrach(true)}
                onConfigureLteCrs={() => setShowLteCrs(true)}
                onConfigureRateMatch={() => setShowRateMatch(true)}
                onConfigureSharedSpectrum={() => setShowSharedSpectrum(true)}
                onConfigureRedCap={() => setShowRedCap(true)}
              />
            </aside>
            <Resizer onDelta={(dx) => setLeftW((w) => clamp(w + dx, 160, 360))} />
          </>
        )}

        <section className="center-pane">
          <div className="grid-pane-header">
            {selectedSlot ? (
              <span>
                Slot #{selectedSlot.index} · {slotLabel(waveform.config, selectedSlot.direction)} ·{" "}
                <span className="muted">{selectedSlot.allocations.length} channels</span>
              </span>
            ) : (
              <span className="muted">No slot selected — add one from the timeline below.</span>
            )}
            {activeBrush && <span className="brush-chip">Placing {activeBrush} — click/drag on grid · Esc to cancel</span>}
          </div>
          <div className="grid-pane-body">
            {selectedSlot ? (
              <ResourceGrid slot={selectedSlot} />
            ) : (
              <div className="placeholder">
                <p>Add a slot in the timeline to see its resource grid.</p>
              </div>
            )}
          </div>
          <div className="timeline-pane">
            <SlotTimeline />
          </div>
        </section>

        {rightOpen && (
          <>
            <Resizer onDelta={(dx) => setRightW((w) => clamp(w - dx, 240, 560))} />
            <aside className="right-pane" style={{ width: rightW }}>
              <SlotInspector
                onOpenCoreset={(id) => setCoreset({ id })}
                onConfigurePrach={() => setShowPrach(true)}
                onConfigureRedCap={() => setShowRedCap(true)}
              />
            </aside>
          </>
        )}
      </div>

      {showSsb && <SsbDialog onClose={() => setShowSsb(false)} />}
      {showSi && <SiDialog onClose={() => setShowSi(false)} />}
      {showFrequency && <FrequencyDialog onClose={() => setShowFrequency(false)} />}
      {showBwp && <BwpDialog onClose={() => setShowBwp(false)} />}
      {coreset && (
        <CoresetDialog
          {...coreset}
          onClose={() => setCoreset(null)}
          onConfigureSi={() => {
            setCoreset(null);
            setShowSi(true);
          }}
        />
      )}
      {showPrach && <PrachDialog onClose={() => setShowPrach(false)} />}
      {showLteCrs && <LteCrsDialog onClose={() => setShowLteCrs(false)} />}
      {showRateMatch && <RateMatchDialog onClose={() => setShowRateMatch(false)} />}
      {showSharedSpectrum && <SharedSpectrumDialog onClose={() => setShowSharedSpectrum(false)} />}
      {showRedCap && <RedCapDialog onClose={() => setShowRedCap(false)} />}
      {saving && <SaveDialog {...saving} onClose={() => setSaving(null)} />}
      {showGenerate && <GenerateDialog onClose={() => setShowGenerate(false)} />}
    </div>
  );
}

/** Draggable vertical divider that reports horizontal movement. */
function Resizer({ onDelta }: { onDelta: (dx: number) => void }) {
  const dragging = useRef(false);
  const lastX = useRef(0);

  useEffect(() => {
    function onMove(e: PointerEvent) {
      if (!dragging.current) return;
      onDelta(e.clientX - lastX.current);
      lastX.current = e.clientX;
    }
    function onUp() {
      dragging.current = false;
      document.body.style.cursor = "";
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [onDelta]);

  return (
    <div
      className="resizer"
      onPointerDown={(e) => {
        dragging.current = true;
        lastX.current = e.clientX;
        document.body.style.cursor = "col-resize";
      }}
    />
  );
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}
