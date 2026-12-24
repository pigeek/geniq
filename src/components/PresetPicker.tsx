import { useState } from "react";
import { PRESETS, PRESET_NUMEROLOGIES, presetBandwidths, type PresetCarrier } from "../domain/presets";
import { DUPLEX_MODES, scsKhz, type Mu } from "../domain/nr";
import { useStore } from "../state/store";

/** Start from a TS 38.141-1 test model or a TS 38.101-1 reference channel, on a carrier of your choice. */
export function PresetPicker() {
  const { dispatch } = useStore();
  const [presetId, setPresetId] = useState(PRESETS[0].id);
  const [carrier, setCarrier] = useState<PresetCarrier>({ duplexMode: "TDD", mu: 1, bandwidthMHz: 100 });
  const preset = PRESETS.find((p) => p.id === presetId)!;
  const standards = [...new Set(PRESETS.map((p) => p.standard))];

  // Not every bandwidth exists at every spacing. Then the nearest one takes its place.
  const change = (part: Partial<PresetCarrier>) => {
    const next = { ...carrier, ...part };
    const distance = (mhz: number) => Math.abs(mhz - next.bandwidthMHz);
    setCarrier({ ...next, bandwidthMHz: presetBandwidths(next).reduce((best, mhz) => (distance(mhz) < distance(best) ? mhz : best)) });
  };

  return (
    <section className="presets">
      <h2>Start from a standard signal</h2>
      <label className="field">
        <span>Signal</span>
        <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
          {standards.map((standard) => (
            <optgroup key={standard} label={standard}>
              {PRESETS.filter((p) => p.standard === standard).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <div className="field-row">
        <div className="field">
          <span>Duplex mode</span>
          <Choice options={DUPLEX_MODES} value={carrier.duplexMode} onChange={(duplexMode) => change({ duplexMode })} />
        </div>
        <label className="field">
          <span>Subcarrier spacing</span>
          <select value={carrier.mu} onChange={(e) => change({ mu: Number(e.target.value) as Mu })}>
            {PRESET_NUMEROLOGIES.map((mu) => (
              <option key={mu} value={mu}>
                {scsKhz(mu)} kHz
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Channel bandwidth</span>
          <select value={carrier.bandwidthMHz} onChange={(e) => change({ bandwidthMHz: Number(e.target.value) })}>
            {presetBandwidths(carrier).map((mhz) => (
              <option key={mhz} value={mhz}>
                {mhz} MHz
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="hint">{preset.description}</div>
      <details className="preset-notes">
        <summary>What the standard leaves open, and how it is settled here</summary>
        <ul>
          {preset.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
          <li>This is not a certified signal source: the accuracy of what you transmit depends on your equipment too.</li>
        </ul>
      </details>
      <button className="btn primary" onClick={() => dispatch({ type: "LOAD_PRESET", presetId, carrier })}>
        Create waveform
      </button>
    </section>
  );
}

/** A choice of a few, side by side. */
export function Choice<T extends string>({ options, value, onChange }: { options: readonly T[]; value: T; onChange: (option: T) => void }) {
  return (
    <div className="segmented">
      {options.map((option) => (
        <button key={option} type="button" className={"seg" + (value === option ? " active" : "")} aria-pressed={value === option} onClick={() => onChange(option)}>
          {option}
        </button>
      ))}
    </div>
  );
}
