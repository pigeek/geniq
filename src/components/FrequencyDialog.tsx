import { useState } from "react";
import { carrierFrequencyRangeMHz } from "../domain/carrier";
import { scsKhz } from "../domain/nr";
import { retuned, ssbsWithoutPlace, whyNotAt } from "../domain/retune";
import type { Waveform } from "../domain/types";
import { useStore } from "../state/store";
import { Dialog } from "./Dialog";
import { FrequencyFields } from "./FrequencyFields";
import { frequenciesOf, inputOf } from "./frequencyInput";

/** What a waveform loses on the way to another frequency. */
export function RetuneNotes({ from, to }: { from: Waveform; to: Waveform }) {
  const lost = ssbsWithoutPlace(from, to);
  const which = lost.length > 1 && lost.at(-1)! - lost[0] === lost.length - 1 ? `${lost[0]} to ${lost.at(-1)}` : lost.join(", ");
  return (
    <>
      {lost.length > 0 && (
        <div className="hint warn-hint">
          At {to.config.carrierFreqMHz} MHz there are fewer places for SSBs (TS 38.213 §4.1), so SSB {which} {lost.length > 1 ? "are" : "is"} not sent.
        </div>
      )}
      {from !== to && to.si.sib1.enabled && !to.si.sib1.settings && (
        <div className="hint warn-hint">SIB1 is given as hex, so what it says about the band and the frequency stays as it is.</div>
      )}
    </>
  );
}

export function FrequencyDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [input, setInput] = useState(() => inputOf(waveform!.config));
  const [touched, setTouched] = useState(false);
  /** Point A as typed. Until it is, or once the carrier's frequency is, it follows from that. */
  const [pointA, setPointA] = useState<string | null>(null);
  if (!waveform) return null;
  const { config } = waveform;
  const frequencies = frequenciesOf(config, input);
  const refusal = touched ? whyNotAt(config, frequencies.carrierFreqMHz) : null;
  const next = touched && !refusal ? retuned(waveform, frequencies) : waveform;
  const range = carrierFrequencyRangeMHz(next.config, config.nRB, config.mu);

  function save() {
    if (touched) dispatch({ type: "SET_FREQUENCY", frequencies });
    onClose();
  }

  return (
    <Dialog
      title="Frequency"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={refusal !== null} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="field-row">
        <FrequencyFields
          grid={config}
          value={input}
          onChange={(value) => {
            setTouched(true);
            setInput(value);
            if (value.carrier !== input.carrier) setPointA(null);
          }}
        />
        <label className="field">
          <span>Point A (MHz)</span>
          <input
            type="number"
            step="any"
            value={pointA ?? (refusal ? "" : Number(next.config.pointAMHz.toFixed(6)))}
            title={`Where common resource block 0 starts. The carrier starts ${config.offsetToCarrier} blocks above it. Typing it moves the carrier along`}
            onChange={(e) => {
              setTouched(true);
              setPointA(e.target.value);
              const centre = e.target.value === "" ? "" : String(Number(carrierFrequencyRangeMHz({ ...config, pointAMHz: Number(e.target.value) }, config.nRB, config.mu).centreMHz.toFixed(6)));
              setInput({ carrier: centre, uplink: input.uplink === input.carrier ? "" : input.uplink });
            }}
          />
        </label>
      </div>
      {refusal ? (
        <div className="hint warn-hint">{refusal}</div>
      ) : (
        <div className="hint">
          Carrier spans {range.lowMHz.toFixed(3)} – {range.highMHz.toFixed(3)} MHz · {config.nRB} RB of{" "}
          {scsKhz(config.mu)} kHz
        </div>
      )}
      <RetuneNotes from={waveform} to={next} />
      <div className="hint">
        Every channel stays where it is on the grid. SIB1, if geniq writes it, and the tables that depend on the band follow the frequency. To generate this
        waveform at another frequency once, set that under “Generate” instead.
      </div>
    </Dialog>
  );
}
