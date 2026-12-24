import { useMemo } from "react";
import { bandsOf } from "../domain/bands";
import { dciFormat } from "../domain/grants";
import { DEFAULT_EARLY_PAGING, DEFAULT_SIB1_SETTINGS, type EarlyPaging, type Sib1Config, type Sib1Settings } from "../domain/si";
import { builtSib1, defaultBand, EARLY_PAGING_NUMBERS, SIB1_NUMBERS, type NumberField } from "../domain/sib1";
import type { Waveform } from "../domain/types";

/** What SIB1 says: written from the waveform, or bytes that the author gives. */
export function Sib1Contents({ waveform, onChange }: { waveform: Waveform; onChange: (p: Partial<Sib1Config>) => void }) {
  const { config, si } = waveform;
  const { settings, content } = si.sib1;
  const built = useMemo(() => builtSib1(waveform), [waveform]);
  const hasEarlyPaging = waveform.slots.some((s) => s.allocations.some((a) => a.type === "PDCCH" && dciFormat(a) === "2_7"));
  const early = settings?.earlyPaging ?? DEFAULT_EARLY_PAGING;
  const set = (p: Partial<Sib1Settings>) => settings && onChange({ settings: { ...settings, ...p } });

  return (
    <>
      <div className="prop-group-title">What it says (TS 38.331)</div>
      <label className="field"><span>Contents</span>
        <select
          value={settings ? "waveform" : "bytes"}
          onChange={(e) =>
            e.target.value === "waveform"
              ? onChange({ settings: DEFAULT_SIB1_SETTINGS })
              : onChange({ settings: undefined, content: { ...content, dataHex: built?.hex || content.dataHex } })
          }
        >
          <option value="waveform">Written from this waveform</option>
          <option value="bytes">Bytes of your own (hex)</option>
        </select>
      </label>
      {!settings ? (
        <label className="field"><span>SIB1 payload (hex)</span>
          <textarea className="hex-input" spellCheck={false} value={content.dataHex} onChange={(e) => onChange({ content: { ...content, dataHex: e.target.value } })} />
          {content.dataHex.trim() === "" && <span className="field-note">Empty: test bits, which no device can read.</span>}
        </label>
      ) : (
        <>
          <div className="hint">
            The carrier, bandwidth parts, search spaces, SSBs, random access{config.duplexMode === "TDD" ? ", TDD pattern" : ""}
            {config.redCap ? ", RedCap settings" : ""} and SI messages come from the waveform. The rest is here.
          </div>
          <div className="field-row">
            <Text label="MCC" value={settings.mcc} pattern={/^\d{0,3}$/} bad={settings.mcc.length !== 3} onChange={(mcc) => set({ mcc })} />
            <Text label="MNC" value={settings.mnc} pattern={/^\d{0,3}$/} bad={settings.mnc.length < 2} onChange={(mnc) => set({ mnc })} />
            <Num {...SIB1_NUMBERS.trackingAreaCode} value={settings.trackingAreaCode} onChange={(trackingAreaCode) => set({ trackingAreaCode })} />
            <Num {...SIB1_NUMBERS.cellIdentity} value={settings.cellIdentity} onChange={(cellIdentity) => set({ cellIdentity })} />
          </div>
          <div className="field-row">
            <label className="field"><span>Band</span>
              <select value={settings.band ?? ""} onChange={(e) => set({ band: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">{defaultBand(config) ? `n${defaultBand(config)}, by the frequency` : "none at this frequency"}</option>
                {[...new Set([...bandsOf(config).map((b) => b.band), ...(settings.band ? [settings.band] : [])])].map((b) => <option key={b} value={b}>n{b}</option>)}
              </select>
            </label>
            <Num {...SIB1_NUMBERS.minLevelDbm} value={settings.minLevelDbm} onChange={(minLevelDbm) => set({ minLevelDbm })} />
            <Num {...SIB1_NUMBERS.preamblePowerDbm} value={settings.preamblePowerDbm} onChange={(preamblePowerDbm) => set({ preamblePowerDbm })} />
            <Num {...SIB1_NUMBERS.pucchResource} value={settings.pucchResource} onChange={(pucchResource) => set({ pucchResource })} />
          </div>
          <div className="field-row">
            <Choice label="Paging cycle" value={settings.pagingCycle} options={[32, 64, 128, 256].map((n) => [n, `${n} frames`])} onChange={(v) => set({ pagingCycle: Number(v) as Sib1Settings["pagingCycle"] })} />
            <Choice
              label="Paging frames" value={settings.pagingFrames} onChange={(v) => set({ pagingFrames: v as Sib1Settings["pagingFrames"] })}
              options={[["oneT", "every frame"], ["halfT", "every 2nd"], ["quarterT", "every 4th"], ["oneEighthT", "every 8th"], ["oneSixteenthT", "every 16th"]]}
            />
            <Choice label="Occasions in each" value={settings.pagingOccasions} options={[1, 2, 4].map((n) => [n, String(n)])} onChange={(v) => set({ pagingOccasions: Number(v) as Sib1Settings["pagingOccasions"] })} />
            {config.sharedSpectrum?.semiStatic && (
              <Choice label="Channel access period" value={settings.semiStaticPeriodMs} options={[1, 2, 2.5, 4, 5, 10].map((n) => [n, `${n} ms`])} onChange={(v) => set({ semiStaticPeriodMs: Number(v) as Sib1Settings["semiStaticPeriodMs"] })} />
            )}
          </div>
          {hasEarlyPaging && (
            <>
              <div className="prop-group-title">Early paging indications (DCI format 2_7)</div>
              <div className="field-row">
                <Choice label="Occasions for each" value={early.occasions} options={[1, 2, 4, 8].map((n) => [n, String(n)])} onChange={(v) => set({ earlyPaging: { ...early, occasions: Number(v) as EarlyPaging["occasions"] } })} />
                <Num {...EARLY_PAGING_NUMBERS.groups} value={early.groups} onChange={(groups) => set({ earlyPaging: { ...early, groups } })} />
                <Num {...EARLY_PAGING_NUMBERS.framesAhead} value={early.framesAhead} onChange={(framesAhead) => set({ earlyPaging: { ...early, framesAhead } })} />
              </div>
            </>
          )}
          {config.redCap && (
            <>
              <div className="prop-group-title">Keeps out RedCap devices</div>
              <div className="field-row">
                <Check label="with one receive antenna" on={settings.bars1Rx} onChange={(bars1Rx) => set({ bars1Rx })} />
                <Check label="with two" on={settings.bars2Rx} onChange={(bars2Rx) => set({ bars2Rx })} />
                <Check label="from all cells on this frequency" on={settings.barsFrequency} onChange={(barsFrequency) => set({ barsFrequency })} />
              </div>
            </>
          )}
          {built?.problems.map((p) => <div key={p.message} className="hint warn-hint">{p.message}</div>)}
          {!waveform.prach.enabled && <div className="hint">PRACH is off, so SIB1 has no random access settings, and devices can find this cell but not connect to it.</div>}
          {built && (
            <details className="preset-notes">
              <summary>{built.hex ? `The whole message, ${built.hex.length / 2} bytes` : "The message as far as it goes"}</summary>
              <pre className="message-text">{built.text}</pre>
              {built.hex && <textarea className="hex-input" readOnly value={built.hex} aria-label="SIB1 as hex" />}
            </details>
          )}
        </>
      )}
    </>
  );
}

function Num({ label, value, onChange, ...limits }: NumberField & { value: number; onChange: (v: number) => void }) {
  return (
    <label className="field"><span>{label}</span>
      <input type="number" value={value} {...limits} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function Text({ label, value, pattern, bad, onChange }: { label: string; value: string; pattern: RegExp; bad: boolean; onChange: (v: string) => void }) {
  return (
    <label className="field"><span>{label}</span>
      <input value={value} inputMode="numeric" aria-invalid={bad} onChange={(e) => pattern.test(e.target.value) && onChange(e.target.value)} />
    </label>
  );
}

function Choice({ label, value, options, onChange }: { label: string; value: string | number; options: [string | number, string][]; onChange: (v: string) => void }) {
  return (
    <label className="field"><span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  );
}

function Check({ label, on, onChange }: { label: string; on?: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="inline-check">
      <input type="checkbox" checked={Boolean(on)} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
