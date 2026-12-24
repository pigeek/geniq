import { useMemo, useState } from "react";
import {
  KNOWN_SIBS,
  SI_PERIODICITY_FRAMES,
  defaultSiMessage,
  searchSpaceZeroIndex,
  searchSpaceZeroRows,
  sib1MonitoringGap,
  sib1SlotInPeriod,
  siIsOn,
  siWindowSlots,
  withCoreset0,
  type SiConfig,
  type SearchSpace0,
  type SiMessage,
} from "../domain/si";
import { coreset0Index, coreset0Rows, type Coreset0 } from "../domain/coreset0";
import { slotsPerFrame } from "../domain/nr";
import { siProblems } from "../domain/validate";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";
import { Sib1Contents } from "./Sib1Contents";
import { uid } from "../state/ids";

function describeSpace({ O, M, firstSymbol }: SearchSpace0): string {
  const beams = M === 0.5 ? `two SSBs per slot, symbols 0 and ${firstSymbol}` : `${M === 1 ? "one SSB per slot" : "one SSB every two slots"}, symbol ${firstSymbol}`;
  return `from ${O} ms, ${beams}`;
}

function describeCoreset({ muxPattern, nRb, nSymb, rbOffset }: Coreset0): string {
  const where = muxPattern === 1 ? "" : rbOffset < 0 ? ", above the SSB" : ", below the SSB";
  return `pattern ${muxPattern}, ${nRb} RB × ${nSymb} symbol${nSymb > 1 ? "s" : ""}, offset ${rbOffset}${where}`;
}

export function SiDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [cfg, setCfg] = useState<SiConfig>(() => {
    const { si } = waveform!;
    return siIsOn(si) ? si : { ...si, sib1: { ...si.sib1, enabled: true } };
  });
  const preview = useMemo(() => waveform && { ...waveform, si: cfg }, [waveform, cfg]);
  const problems = useMemo(() => (preview ? siProblems(preview) : []), [preview]);
  if (!waveform || !preview) return null;
  const on = siIsOn(waveform.si);
  const config = waveform.config;
  const N = slotsPerFrame(config.mu);

  function save(si: SiConfig) {
    dispatch({ type: "SET_SI", si });
    onClose();
  }
  function patchSib1(p: Partial<SiConfig["sib1"]>) {
    setCfg((c) => ({ ...c, sib1: { ...c.sib1, ...p } }));
  }
  function updateMessage(i: number, p: Partial<SiMessage>) {
    setCfg((c) => ({ ...c, messages: c.messages.map((m, j) => (j === i ? { ...m, ...p } : m)) }));
  }
  function addMessage() {
    setCfg((c) => ({ ...c, messages: [...c.messages, defaultSiMessage(config, uid("si")) ] }));
  }
  function removeMessage(i: number) {
    setCfg((c) => ({ ...c, messages: c.messages.filter((_, j) => j !== i) }));
  }
  function toggleSib(i: number, sib: string) {
    setCfg((c) => ({
      ...c,
      messages: c.messages.map((m, j) => {
        if (j !== i) return m;
        const has = m.sibs.includes(sib);
        return { ...m, sibs: has ? m.sibs.filter((s) => s !== sib) : [...m.sibs, sib] };
      }),
    }));
  }

  const n0 = sib1SlotInPeriod(config, cfg.sib1.searchSpace0, 0);
  const gap = sib1MonitoringGap(config.mu);
  const spaces = searchSpaceZeroRows(config, cfg.sib1.coreset0.nSymb);
  const space = searchSpaceZeroIndex(config, cfg.sib1);
  const coresets = coreset0Rows(config, waveform.ssb);
  const coreset = coreset0Index(config, waveform.ssb, cfg.sib1.coreset0);

  return (
    <Dialog
      title="System information"
      wide
      onClose={onClose}
      footer={
        <OnOffButtons on={on} canTurnOn={siIsOn(cfg)} onTurnOff={() => save({ ...waveform.si, sib1: { ...waveform.si.sib1, enabled: false }, messages: [] })} onCancel={onClose} onSave={() => save(cfg)} />
      }
    >
      {!waveform.ssb.enabled && (
        <div className="hint warn-hint">SSB is off. SIB1 is pointed to by the MIB in the SSB — turn on SSB for a valid configuration.</div>
      )}

      {/* SIB1 */}
      <fieldset className="tdd-block">
        <legend>
          <label className="inline-check">
            <input type="checkbox" checked={cfg.sib1.enabled} onChange={(e) => patchSib1({ enabled: e.target.checked })} />
            SIB1 (Type0-PDCCH)
          </label>
        </legend>

        <div className="prop-group-title">CORESET#0 (TS 38.213 §13)</div>
        {coresets.length === 0 ? (
          <div className="hint warn-hint">There is no CORESET#0 for the spacings of this carrier and its SSB, so no device can find SIB1.</div>
        ) : (
          <label className="field"><span>controlResourceSetZero</span>
            <select value={coreset} onChange={(e) => setCfg((c) => ({ ...c, sib1: withCoreset0(config, c.sib1, coresets[Number(e.target.value)]) }))}>
              {coreset < 0 && <option value={-1}>None: {describeCoreset(cfg.sib1.coreset0)}</option>}
              {coresets.map((row, i) => <option key={i} value={i}>{i} · {describeCoreset(row)}</option>)}
            </select>
          </label>
        )}

        <div className="prop-group-title">SearchSpace#0</div>
        {cfg.sib1.coreset0.muxPattern === 1 ? (
          <>
            <label className="field"><span>searchSpaceZero</span>
              <select value={space} onChange={(e) => patchSib1({ searchSpace0: spaces[Number(e.target.value)] })}>
                {space < 0 && <option value={-1}>None: no device can find SIB1</option>}
                {spaces.map((row, i) => <option key={i} value={i}>{i} · {describeSpace(row)}</option>)}
              </select>
            </label>
            <div className="hint">
              For SSB 0, devices look for SIB1 in slots n0 = {n0} and {n0 + gap} of every 20 ms. It is sent in the second.
            </div>
          </>
        ) : (
          <div className="hint">SIB1 is sent at the same time as its SSB, on other resource blocks.</div>
        )}

        <Sib1Contents waveform={preview} onChange={patchSib1} />
      </fieldset>

      {problems.slice(0, 3).map((message) => <div key={message} className="hint warn-hint">{message}</div>)}

      {/* SI messages */}
      <fieldset className="tdd-block">
        <legend>SI messages (other SIBs)</legend>
        {cfg.messages.length === 0 && <p className="empty-hint">No SI messages. Add one to schedule SIB2+.</p>}
        {cfg.messages.map((m, i) => {
          const N_period = m.siPeriodicityFrames * N;
          const windowStart = i * m.siWindowLengthSlots;
          const fits = windowStart + m.siWindowLengthSlots <= N_period;
          return (
            <div key={m.id} className="si-msg">
              <div className="si-msg-head">
                <strong>SI#{i + 1}</strong>
                <button className="btn ghost sm" onClick={() => removeMessage(i)}>Remove</button>
              </div>
              <div className="sib-checks">
                {KNOWN_SIBS.map((s) => (
                  <label key={s} className={"sib-chip" + (m.sibs.includes(s) ? " on" : "")}>
                    <input type="checkbox" checked={m.sibs.includes(s)} onChange={() => toggleSib(i, s)} />
                    {s}
                  </label>
                ))}
              </div>
              <div className="field-row">
                <label className="field"><span>si-Periodicity (frames)</span>
                  <select value={m.siPeriodicityFrames} onChange={(e) => updateMessage(i, { siPeriodicityFrames: Number(e.target.value) })}>
                    {SI_PERIODICITY_FRAMES.map((t) => <option key={t} value={t}>{t} ({t * 10} ms)</option>)}
                  </select>
                </label>
                <label className="field"><span>si-WindowLength (slots)</span>
                  <select value={m.siWindowLengthSlots} onChange={(e) => updateMessage(i, { siWindowLengthSlots: Number(e.target.value) })}>
                    {siWindowSlots(config.mu).map((w) => <option key={w} value={w}>{w}</option>)}
                  </select>
                </label>
                <label className="field"><span>Slot offset in window</span>
                  <input type="number" min={0} max={m.siWindowLengthSlots - 1} value={m.template.slotOffsetInWindow}
                    onChange={(e) => updateMessage(i, { template: { ...m.template, slotOffsetInWindow: Number(e.target.value) } })} />
                </label>
              </div>
              {!fits && <div className="hint warn-hint">Window doesn't fit in the SI period — reduce window length or message count.</div>}
              <label className="field"><span>Payload (hex)</span>
                <textarea className="hex-input" spellCheck={false} value={m.dataHex} onChange={(e) => updateMessage(i, { dataHex: e.target.value })} />
              </label>
            </div>
          );
        })}
        <button className="btn ghost sm" onClick={addMessage}>+ Add SI message</button>
      </fieldset>
    </Dialog>
  );
}
