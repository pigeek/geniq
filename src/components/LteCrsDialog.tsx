import { useState } from "react";
import {
  defaultLteCrsPattern, lteCarrierSpan, lteCrsProblems, lteCrsSymbols, LTE_BANDWIDTHS, LTE_CRS_PORTS, MAX_LTE_CARRIER_FREQ,
  MAX_LTE_CRS_PATTERNS, MAX_MBSFN_ALLOCATIONS, MBSFN_PERIODS, type LteCrsPattern, type MbsfnSubframes,
} from "../domain/lteCrs";
import { scsKhz } from "../domain/nr";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";

/** LTE carriers on the same frequencies, whose reference signals a PDSCH is mapped around. */
export function LteCrsDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const config = waveform?.config;
  const [patterns, setPatterns] = useState<LteCrsPattern[]>(() =>
    config!.lteCrs?.length ? config!.lteCrs : config!.mu === 0 ? [defaultLteCrsPattern(config!)] : [],
  );
  if (!config) return null;

  const patch = (i: number, p: Partial<LteCrsPattern>) => setPatterns((all) => all.map((x, n) => (n === i ? { ...x, ...p } : x)));
  const patchMbsfn = (i: number, m: number, p: Partial<MbsfnSubframes>) =>
    patch(i, { mbsfn: patterns[i].mbsfn.map((x, n) => (n === m ? { ...x, ...p } : x)) });
  const save = (next: LteCrsPattern[]) => {
    dispatch({ type: "SET_LTE_CRS", lteCrs: next });
    onClose();
  };
  const fdd = config.duplexMode === "FDD";

  return (
    <Dialog
      title="LTE CRS"
      wide
      onClose={onClose}
      footer={
        <OnOffButtons on={Boolean(config.lteCrs?.length)} canTurnOn={patterns.length > 0} onTurnOff={() => save([])} onCancel={onClose} onSave={() => save(patterns)} />
      }
    >
      <div className="hint">
        An LTE cell sends its cell-specific reference signals (CRS) all the time. A PDSCH with a C-RNTI is mapped around those
        of the carriers listed here (lte-CRS-ToMatchAround, TS 38.214 §5.1.4.2). geniq leaves the elements empty; it does not
        send LTE.
      </div>
      {config.mu !== 0 && (
        <div className="hint warn-hint">This needs a carrier at 15 kHz, and this one has {scsKhz(config.mu)} kHz.</div>
      )}

      {patterns.map((p, i) => {
        const problems = lteCrsProblems(config, p);
        const [first, last] = lteCarrierSpan(p);
        const mhz = (subcarrier: number) => (config.pointAMHz + subcarrier * 0.015).toFixed(3);
        const rb = (subcarrier: number) => Math.floor(subcarrier / 12) - config.offsetToCarrier;
        return (
          <fieldset key={i} className="tdd-block">
            <legend>LTE carrier {patterns.length > 1 ? i + 1 : ""}</legend>
            <div className="field-row">
              <label className="field">
                <span>carrierFreqDL (15 kHz from Point A)</span>
                <input type="number" min={0} max={MAX_LTE_CARRIER_FREQ} value={p.carrierFreqDL} onChange={(e) => patch(i, { carrierFreqDL: Number(e.target.value) })} />
              </label>
              <label className="field">
                <span>Bandwidth</span>
                <select value={p.carrierBandwidthDL} onChange={(e) => patch(i, { carrierBandwidthDL: Number(e.target.value) })}>
                  {LTE_BANDWIDTHS.map((n) => (
                    <option key={n} value={n}>
                      {n} RB
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>CRS ports</span>
                <select value={p.nrofCrsPorts} onChange={(e) => patch(i, { nrofCrsPorts: Number(e.target.value) })}>
                  {LTE_CRS_PORTS.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" title="The LTE cell identity mod 6">
                <span>v-Shift</span>
                <select value={p.vShift} onChange={(e) => patch(i, { vShift: Number(e.target.value) })}>
                  {[0, 1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn ghost sm" type="button" onClick={() => setPatterns((all) => all.filter((_, n) => n !== i))}>
                Remove
              </button>
            </div>
            <div className="hint">
              Centre {mhz(p.carrierFreqDL)} MHz · RB {rb(first)}–{rb(last)} of this carrier · CRS on symbols{" "}
              {[...lteCrsSymbols(config, [p])].sort((a, b) => a - b).join(", ")}
            </div>

            {p.mbsfn.map((m, n) => (
              <div key={n} className="field-row">
                <label className="field">
                  <span>MBSFN period (frames)</span>
                  <select value={m.period} onChange={(e) => patchMbsfn(i, n, { period: Number(e.target.value) })}>
                    {MBSFN_PERIODS.map((x) => (
                      <option key={x} value={x}>
                        {x}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Offset</span>
                  <input type="number" min={0} max={7} value={m.offset} onChange={(e) => patchMbsfn(i, n, { offset: Number(e.target.value) })} />
                </label>
                <label className="field" title="6 bits for one frame, or 24 for four in a row">
                  <span>Subframes {fdd ? "1, 2, 3, 6, 7, 8" : "3, 4, 7, 8, 9, –"}</span>
                  <input value={m.allocation1} onChange={(e) => patchMbsfn(i, n, { allocation1: e.target.value.trim() })} />
                </label>
                {fdd && (
                  <label className="field" title="2 bits for one frame, or 8 for four. May be left empty.">
                    <span>Subframes 4, 9</span>
                    <input value={m.allocation2 ?? ""} onChange={(e) => patchMbsfn(i, n, { allocation2: e.target.value.trim() || undefined })} />
                  </label>
                )}
                <button className="btn ghost sm" type="button" onClick={() => patch(i, { mbsfn: p.mbsfn.filter((_, x) => x !== n) })}>
                  Remove
                </button>
              </div>
            ))}
            {p.mbsfn.length < MAX_MBSFN_ALLOCATIONS && (
              <button
                className="btn ghost sm"
               
                type="button"
                title="In these subframes LTE has CRS at the start only"
                onClick={() => patch(i, { mbsfn: [...p.mbsfn, { period: 1, offset: 0, allocation1: "100000" }] })}
              >
                + MBSFN subframes
              </button>
            )}
            {problems.map(({ message }) => (
              <div key={message} className="hint warn-hint">
                {message}
              </div>
            ))}
          </fieldset>
        );
      })}

      {patterns.length < MAX_LTE_CRS_PATTERNS && config.mu === 0 && (
        <button className="btn ghost sm" type="button" onClick={() => setPatterns((all) => [...all, defaultLteCrsPattern(config)])}>
          + LTE carrier
        </button>
      )}
    </Dialog>
  );
}
