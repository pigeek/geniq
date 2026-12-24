import { useState } from "react";
import {
  DEFAULT_TDD_PATTERN,
  TDD_PERIODICITIES,
  carrierBandwidths,
  fillTddPeriod,
  scsKhz,
  suggestNrb,
  tddDirections,
  tddPeriodIsValid,
  tddPeriodsFit,
  DIRECTION_COLOR,
  DUPLEX_MODES,
  type DuplexMode,
  type Mu,
  type TddConfig,
  type TddPattern,
} from "../domain/nr";
import { pointAForCentre } from "../domain/carrier";
import { spacingsIn, usualFrequencyMHz } from "../domain/defaults";
import type { WaveformConfig } from "../domain/types";
import { useStore } from "../state/store";
import { uid } from "../state/ids";
import { Dialog } from "./Dialog";
import { frequenciesOf } from "./frequencyInput";
import { Choice } from "./PresetPicker";
import { TddPatternFields } from "./TddPatternFields";

export function NewWaveformDialog({ onClose }: { onClose: () => void }) {
  const { dispatch } = useStore();

  const [name, setName] = useState("Untitled waveform");
  const [duplexMode, setDuplexMode] = useState<DuplexMode>("TDD");
  const [range, setRange] = useState<"FR1" | "FR2">("FR1");
  const [wantedMu, setMu] = useState<Mu>(1);
  const [wantedBandwidthMHz, setBandwidthMHz] = useState(20);
  const [touchedNrb, setTouchedNrb] = useState<number | null>(null);
  const [offsetToCarrier, setOffsetToCarrier] = useState(0);
  const [wantedPeriodMs, setPeriodMs] = useState(DEFAULT_TDD_PATTERN.periodicityMs);
  /** What the user has set of the pattern; the rest fills the period. */
  const [touchedTdd, setTouchedTdd] = useState<Partial<TddPattern>>({});
  const [twoPatterns, setTwoPatterns] = useState(false);
  const [wantedPeriod2Ms, setPeriod2Ms] = useState(DEFAULT_TDD_PATTERN.periodicityMs);
  const [touchedTdd2, setTouchedTdd2] = useState<Partial<TddPattern>>({});

  // Each choice limits the next: the range which spacings there are, and both together the bandwidths.
  const mus = spacingsIn(range);
  const mu = mus.includes(wantedMu) ? wantedMu : range === "FR1" ? 1 : 3;
  const carrierFreqMHz = usualFrequencyMHz(range, duplexMode, mu);
  const bandwidths = carrierBandwidths(carrierFreqMHz, mu);
  const bandwidthMHz = bandwidths.includes(wantedBandwidthMHz) ? wantedBandwidthMHz : bandwidths[0];
  const effectiveNrb = touchedNrb ?? suggestNrb(bandwidthMHz, mu, carrierFreqMHz);
  // What repeats has to start with an even frame: one period, or the two together.
  const valid = TDD_PERIODICITIES.filter((p) => tddPeriodIsValid(p, mu));
  const partners = (first: number) => valid.filter((p) => tddPeriodsFit(first, p));
  const periods = valid.filter((p) => (twoPatterns ? partners(p).length > 0 : tddPeriodsFit(p)));
  const periodicityMs = periods.includes(wantedPeriodMs) ? wantedPeriodMs : periods[0];
  const periods2 = partners(periodicityMs);
  const periodicity2Ms = periods2.includes(wantedPeriod2Ms) ? wantedPeriod2Ms : periods2[0];
  const tdd = { ...fillTddPeriod(periodicityMs, mu), ...touchedTdd };
  const tdd2 = twoPatterns ? { ...fillTddPeriod(periodicity2Ms, mu), ...touchedTdd2 } : undefined;
  const tddConfig: TddConfig = { duplexMode: "TDD", mu, cyclicPrefix: "normal", tddPattern: tdd, tddPattern2: tdd2 };
  const periodSlots = tddDirections(tddConfig);

  function create() {
    const config: WaveformConfig = {
      id: uid("wf"),
      name: name.trim() || "Untitled waveform",
      duplexMode,
      mu,
      cyclicPrefix: "normal",
      bandwidthMHz,
      nRB: effectiveNrb,
      // Set where the SSB is.
      pci: 0,
      ssbPowerDbm: 20,
      ...frequenciesOf({ duplexMode, bandwidthMHz }, { carrier: String(carrierFreqMHz), uplink: "" }),
      offsetToCarrier,
      pointAMHz: pointAForCentre(carrierFreqMHz, effectiveNrb, mu, offsetToCarrier),
      tddPattern: tdd,
      ...(tdd2 ? { tddPattern2: tdd2 } : {}),
    };
    dispatch({ type: "CREATE_WAVEFORM", config });
    onClose();
  }

  return (
    <Dialog
      title="New waveform"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={create}>
            Create waveform
          </button>
        </>
      }
    >
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>

      <div className="field-row">
        <div className="field">
          <span>Duplex mode</span>
          <Choice options={DUPLEX_MODES} value={duplexMode} onChange={setDuplexMode} />
        </div>

        <div className="field" title="FR1 is up to 7.125 GHz, FR2 from 24.25 to 71 GHz (TS 38.104 §5.1)">
          <span>Frequency range</span>
          <Choice options={["FR1", "FR2"]} value={range} onChange={setRange} />
        </div>
      </div>

      <div className="field-row">
        <label className="field">
          <span>Subcarrier spacing</span>
          <select value={mu} onChange={(e) => setMu(Number(e.target.value) as Mu)}>
            {mus.map((m) => (
              <option key={m} value={m}>
                {scsKhz(m)} kHz (µ={m})
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Channel bandwidth</span>
          <select value={bandwidthMHz} onChange={(e) => setBandwidthMHz(Number(e.target.value))}>
            {bandwidths.map((b) => (
              <option key={b} value={b}>
                {b} MHz
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="field-row">
        <label className="field">
          <span>
            N<sub>RB</sub> (resource blocks)
          </span>
          <input
            type="number"
            min={1}
            value={effectiveNrb}
            onChange={(e) => setTouchedNrb(Math.max(1, Number(e.target.value)))}
          />
        </label>

        <label className="field">
          <span>offsetToCarrier (RB from Point A)</span>
          <input type="number" min={0} value={offsetToCarrier} onChange={(e) => setOffsetToCarrier(Math.max(0, Number(e.target.value)))} />
        </label>
      </div>

      <div className="hint">
        {effectiveNrb * 12} subcarriers of {scsKhz(mu)} kHz, centred on {carrierFreqMHz} MHz until you set another frequency under “Frequency”,
        or for one run under “Generate”.
      </div>

      {duplexMode === "TDD" && (
        <fieldset className="tdd-block">
          <legend>TDD pattern</legend>
          <TddPatternFields
            pattern={tdd}
            periods={periods}
            onPeriod={setPeriodMs}
            onChange={(patch) => setTouchedTdd((t) => ({ ...t, ...patch }))}
          />
          <label className="inline-check">
            <input type="checkbox" checked={twoPatterns} onChange={(e) => setTwoPatterns(e.target.checked)} />
            Take turns with a second pattern
          </label>
          {tdd2 && (
            <TddPatternFields
              pattern={tdd2}
              periods={periods2}
              onPeriod={setPeriod2Ms}
              onChange={(patch) => setTouchedTdd2((t) => ({ ...t, ...patch }))}
            />
          )}

          <div className="pattern-preview">
            <span className="pattern-label">
              {periodSlots.length} slots / period:
            </span>
            <div className="pattern-slots">
              {periodSlots.map((d, i) => (
                <span
                  key={i}
                  className="pattern-slot"
                  style={{ background: DIRECTION_COLOR[d] }}
                  title={d}
                >
                  {d}
                </span>
              ))}
            </div>
          </div>
        </fieldset>
      )}
    </Dialog>
  );
}
