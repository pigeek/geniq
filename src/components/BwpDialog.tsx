import { useState } from "react";
import {
  bwpFitsCarrier,
  bwpLocationAndBandwidth,
  bwpStartCrb,
  crbToFrequencyMHz,
  type Bwp,
} from "../domain/carrier";
import { carrierMus, scsKhz, type Mu } from "../domain/nr";
import type { Link } from "../domain/types";
import { useStore } from "../state/store";
import { RntiList } from "./RntiList";
import { uid } from "../state/ids";
import { Dialog } from "./Dialog";

export function BwpDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [bwps, setBwps] = useState<Bwp[]>(() => waveform!.bwps.map((b) => ({ ...b })));
  if (!waveform) return null;

  const config = waveform.config;

  function patch(id: string, p: Partial<Bwp>) {
    setBwps((list) => list.map((b) => (b.id === id ? { ...b, ...p } : b)));
  }

  function configureFor(id: string, who: string) {
    setBwps((list) =>
      list.map((b) => {
        if (b.id !== id) return b;
        const { devices: _, ...rest } = b;
        return who === "all" ? rest : { ...rest, devices: who === "normal" || who === "redcap" ? who : [config.redCap?.rntis[0] ?? 1] };
      }),
    );
  }

  function add(link: Link) {
    setBwps((list) => [
      ...list,
      {
        id: uid("bwp"),
        label: `${link} BWP ${list.filter((b) => b.link === link && !b.isRedCapInitial).length}`,
        link,
        startRb: 0,
        numRb: Math.min(config.nRB, 24),
        mu: config.mu,
        cyclicPrefix: config.cyclicPrefix,
        isInitial: false,
      },
    ]);
  }

  function remove(id: string) {
    setBwps((list) => list.filter((b) => b.id !== id));
  }

  const anyInvalid = bwps.some((b) => !bwpFitsCarrier(b, config.nRB));
  const linksCovered = new Set(bwps.map((b) => b.link));
  const missingLink = config.duplexMode === "TDD" || config.duplexMode === "FDD"
    ? (["DL", "UL"] as Link[]).filter((l) => !linksCovered.has(l))
    : [];

  function save() {
    dispatch({ type: "SET_BWPS", bwps });
    onClose();
  }

  return (
    <Dialog
      title="Bandwidth parts"
      wide
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={anyInvalid}>
            Save
          </button>
        </>
      }
    >
      <div className="hint">
        Allocations address frequency relative to their bandwidth part, and DCI encodes the
        frequency assignment over N<sub>BWP</sub><sup>size</sup>. Narrowing a BWP re-clamps the
        allocations inside it.
      </div>

      {bwps.map((b) => {
        const fits = bwpFitsCarrier(b, config.nRB);
        const startCrb = bwpStartCrb(config, b);
        const lowMHz = crbToFrequencyMHz(config.pointAMHz, startCrb, b.mu);
        const highMHz = crbToFrequencyMHz(config.pointAMHz, startCrb + b.numRb, b.mu);
        return (
          <fieldset key={b.id} className="tdd-block">
            <legend>
              {b.label}
              {b.isInitial && <span className="chip sm"> initial</span>}
              {b.isRedCapInitial && <span className="chip sm"> initial for RedCap</span>}
            </legend>
            <div className="field-row">
              <label className="field">
                <span>Label</span>
                <input value={b.label} onChange={(e) => patch(b.id, { label: e.target.value })} />
              </label>
              <label className="field">
                <span>Link</span>
                <select value={b.link} onChange={(e) => patch(b.id, { link: e.target.value as Link })}>
                  <option value="DL">DL</option>
                  <option value="UL">UL</option>
                </select>
              </label>
              {!b.isInitial && !b.isRedCapInitial && (
                <label className="field" title="A DCI has room for the bandwidth parts of its own device only">
                  <span>Configured for</span>
                  <select value={Array.isArray(b.devices) ? "rntis" : (b.devices ?? "all")} onChange={(e) => configureFor(b.id, e.target.value)}>
                    <option value="all">All devices</option>
                    {(config.redCap || b.devices === "normal") && <option value="normal">Normal devices</option>}
                    {(config.redCap || b.devices === "redcap") && <option value="redcap">RedCap devices</option>}
                    <option value="rntis">Some RNTIs</option>
                  </select>
                </label>
              )}
              {Array.isArray(b.devices) && (
                <label className="field">
                  <span>RNTIs</span>
                  <RntiList rntis={b.devices} onChange={(devices) => patch(b.id, { devices })} />
                </label>
              )}
              {!b.isInitial && (
                <button className="btn ghost sm" type="button" onClick={() => remove(b.id)}>
                  Remove
                </button>
              )}
            </div>
            <div className="field-row">
              <label className="field">
                <span>Start RB (in carrier)</span>
                <input
                  type="number"
                  min={0}
                  max={config.nRB - 1}
                  value={b.startRb}
                  onChange={(e) => patch(b.id, { startRb: Math.max(0, Number(e.target.value)) })}
                />
              </label>
              <label className="field">
                <span>
                  N<sub>RB</sub>
                </span>
                <input
                  type="number"
                  min={1}
                  max={config.nRB}
                  value={b.numRb}
                  onChange={(e) => patch(b.id, { numRb: Math.max(1, Number(e.target.value)) })}
                />
              </label>
              <label className="field">
                <span>Subcarrier spacing</span>
                <select value={b.mu} onChange={(e) => patch(b.id, { mu: Number(e.target.value) as Mu })}>
                  {[...new Set([...carrierMus(config.carrierFreqMHz), b.mu])].map((m) => (
                    <option key={m} value={m}>
                      {scsKhz(m)} kHz
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className={"hint" + (fits ? "" : " warn-hint")}>
              {fits ? (
                <>
                  CRB {startCrb}–{startCrb + b.numRb - 1} · {lowMHz.toFixed(3)}–{highMHz.toFixed(3)} MHz ·
                  locationAndBandwidth {bwpLocationAndBandwidth(b)}
                </>
              ) : (
                <>Does not fit the {config.nRB}-RB carrier.</>
              )}
            </div>
            {b.mu !== config.mu && (
              <div className="hint warn-hint">
                The carrier has {scsKhz(config.mu)} kHz. A device can have a part like this one, and its DCIs count it, but
                geniq cannot send channels in it yet.
              </div>
            )}
          </fieldset>
        );
      })}

      <div className="field-row">
        <button className="btn ghost sm" type="button" onClick={() => add("DL")}>
          + DL BWP
        </button>
        <button className="btn ghost sm" type="button" onClick={() => add("UL")}>
          + UL BWP
        </button>
      </div>

      {missingLink.length > 0 && (
        <div className="hint warn-hint">
          No {missingLink.join(" or ")} bandwidth part — channels on that link cannot be placed.
        </div>
      )}
    </Dialog>
  );
}
