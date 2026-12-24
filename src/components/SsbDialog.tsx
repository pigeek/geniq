import { useState } from "react";
import {
  SSB_CASE_LABEL,
  SSB_NUM_RB,
  SSB_PERIODICITIES,
  kSsbRange,
  ssbCandidateFirstSymbols,
  ssbCaseMu,
  ssbIsOnCarrierGrid,
  ssbStartStep,
  ssbCases,
  ssbForCarrier,
  ssbPlacesProblems,
  ssbPositionQcl,
  transmittedSsbs,
  sharedPlaces,
  ssbLMax,
  ssbLowestSubcarrierMHz,
  ssbToDataScale,
  type SsbCase,
  type SsbConfig,
  type SsbPositionQcl,
} from "../domain/ssb";
import { scsKhz } from "../domain/nr";
import { SSB_POWER_MAX_DBM, SSB_POWER_MIN_DBM } from "../domain/power";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";

export function SsbDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [cfg, setCfg] = useState<SsbConfig>(() => waveform!.ssb);
  const [cell, setCell] = useState(() => ({ pci: waveform!.config.pci, ssbPowerDbm: waveform!.config.ssbPowerDbm }));
  if (!waveform) return null;

  const config = waveform.config;
  const lMax = ssbLMax(config, cfg.ssbCase);
  const candidates = ssbCandidateFirstSymbols(cfg.ssbCase, lMax);
  const scale = ssbToDataScale(config, cfg);
  const ssbSpanRb = SSB_NUM_RB * scale; // 20 SSB RB expressed in data RB
  const maxStartRb = Math.max(0, config.nRB - ssbSpanRb);
  const kRange = kSsbRange(config, cfg.ssbCase);
  const cases = [...new Set([...ssbCases(config), cfg.ssbCase])];
  const shared = sharedPlaces(config);
  const qcl = ssbPositionQcl(config, cfg);
  const sent = transmittedSsbs(config, cfg);
  const ssbLowMHz = ssbLowestSubcarrierMHz(config, cfg, config.pointAMHz, config.offsetToCarrier);

  function patch(p: Partial<SsbConfig>) {
    setCfg((c) => ssbForCarrier(config, { ...c, ...p }));
  }

  function save(enabled: boolean) {
    dispatch({ type: "SET_SSB", ssb: { ...cfg, enabled }, cell });
    onClose();
  }

  return (
    <Dialog
      title="SSB"
      onClose={onClose}
      footer={
        <OnOffButtons on={waveform.ssb.enabled} onTurnOff={() => save(false)} onSaveOff={() => save(false)} onCancel={onClose} onSave={() => save(true)} />
      }
    >
      <div className="hint">
        SSB is placed automatically on the correct slots/symbols within the first half-frame of
        each period.{" "}
        {shared
          ? `In shared spectrum a half-frame has ${lMax} places for up to ${qcl} SSB${qcl === 1 ? "" : "s"}: a cell takes the first where the channel is free.`
          : `There are ${lMax} candidate beams at ${config.carrierFreqMHz} MHz.`}
      </div>

      <div className="field-row">
        <CellNumber label="Physical cell ID" unit="PCI, " min={0} max={1007} value={cell.pci} onChange={(pci) => setCell((c) => ({ ...c, pci: Math.round(pci) }))} />
        <CellNumber
          label="SSB power"
          unit="dBm, "
          title="ss-PBCH-BlockPower: the power of each resource element of the SSS"
          min={SSB_POWER_MIN_DBM}
          max={SSB_POWER_MAX_DBM}
          value={cell.ssbPowerDbm}
          onChange={(ssbPowerDbm) => setCell((c) => ({ ...c, ssbPowerDbm }))}
        />
      </div>
      <div className="hint">
        Both count while the SSB is off too: a channel without a scrambling identity of its own uses the PCI, and the power of every
        channel is given relative to the SSB’s.
      </div>

      <div className="field-row">
        <label className="field">
          <span>Periodicity</span>
          <select value={cfg.periodicityMs} onChange={(e) => patch({ periodicityMs: Number(e.target.value) })}>
            {SSB_PERIODICITIES.map((p) => (
              <option key={p} value={p}>
                {p} ms
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>SSB case</span>
          <select value={cfg.ssbCase} onChange={(e) => patch({ ssbCase: e.target.value as SsbCase })}>
            {cases.map((c) => (
              <option key={c} value={c}>
                {SSB_CASE_LABEL[c]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>β-PSS (dB)</span>
          <select value={cfg.betaPssDb} onChange={(e) => patch({ betaPssDb: Number(e.target.value) as 0 | 3 })}>
            <option value={0}>0 dB</option>
            <option value={3}>3 dB</option>
          </select>
        </label>
      </div>
      <div className="field-row">
        <label className="field">
          <span>
            Start RB ({ssbSpanRb}-RB span, 0–{maxStartRb})
          </span>
          <input
            type="number"
            min={0}
            max={maxStartRb}
            step={ssbStartStep(config, cfg.ssbCase)}
            value={cfg.startRb}
            onChange={(e) => patch({ startRb: Number(e.target.value) })}
          />
        </label>
        <label className="field">
          <span>
            k<sub>SSB</sub> ({kRange.min}–{kRange.max}, {kRange.unitKhz} kHz)
          </span>
          <input
            type="number"
            min={kRange.min}
            max={kRange.max}
            step={kRange.step}
            value={cfg.kSsb}
            onChange={(e) => patch({ kSsb: Number(e.target.value) })}
          />
        </label>
        {shared && (
          <>
            <label className="field">
              <span>ssb-PositionQCL (SSBs of the cell)</span>
              <select value={qcl} onChange={(e) => patch({ positionQcl: Number(e.target.value) as SsbPositionQcl, positionsInBurst: undefined })}>
                {shared.qcl.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Discovery burst window</span>
              <select value={cfg.discoveryWindowMs ?? 5} onChange={(e) => patch({ discoveryWindowMs: Number(e.target.value) })}>
                {!shared.windows.includes(5) && <option value={5}>half frame</option>}
                {shared.windows.map((ms) => (
                  <option key={ms} value={ms}>
                    {ms} ms
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </div>

      <div className="hint">
        SSB lowest subcarrier at {ssbLowMHz.toFixed(4)} MHz (Point A {config.pointAMHz.toFixed(3)} MHz)
        {cfg.kSsb !== 0 && " · k_SSB ≠ 0 — SSB is offset from the common RB grid"}
      </div>

      <div className="hint">
        {sent.filter(Boolean).length} of {candidates.length} candidates sent · candidate first symbols (in
        half-frame, SSB numerology): {candidates.join(", ")}
      </div>

      {!ssbIsOnCarrierGrid(config, cfg) && (
        <div className="hint">
          {scale === 1
            ? "The SSB's subcarriers lie between the carrier's, so it is a signal of its own beside the carrier's grid."
            : `The SSB has ${scsKhz(ssbCaseMu(cfg.ssbCase))} kHz subcarriers on a ${scsKhz(config.mu)} kHz carrier. It is a signal of its own that takes ${ssbSpanRb} RB and ${4 / scale} symbols of the carrier's grid.`}
        </div>
      )}

      <div>
        <div className="prop-group-title">Positions in burst (ssb-PositionsInBurst)</div>
        <div className="sib-checks">
          {candidates.map((sym, i) => {
            const on = sent[i];
            return (
              <label
                key={i}
                className={"sib-chip" + (on ? " on" : "")}
                title={`SSB symbol ${sym} in half-frame → data slot ${Math.floor(sym / scale / 14)}`}
              >
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => {
                    // One place for each SSB: a new one takes over from the others.
                    const other = (j: number) => shared !== null && !on && j % qcl === i % qcl;
                    patch({ positionsInBurst: sent.map((was, j) => (j === i ? !on : was && !other(j))) });
                  }}
                />
                #{i}
                {shared && ` · SSB ${i % qcl}`}
              </label>
            );
          })}
        </div>
        {ssbPlacesProblems(config, cfg).map(({ message }) => (
          <div key={message} className="hint warn-hint">
            {message}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

/** A number of the cell, kept in its range. While it is typed it can be empty, or a minus sign. */
function CellNumber({ label, unit, title, min, max, value, onChange }: { label: string; unit: string; title?: string; min: number; max: number; value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <label className="field">
      <span>
        {label} ({unit}
        {min} to {max})
      </span>
      <input
        type="number"
        min={min}
        max={max}
        title={title}
        value={text ?? value}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value !== "") onChange(Math.min(max, Math.max(min, Number(e.target.value))));
        }}
        onBlur={() => setText(null)}
      />
    </label>
  );
}
