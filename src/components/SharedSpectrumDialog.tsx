import { useState } from "react";
import { interlaceCount, nominalGuardBands, rbSetProblems, SHARED_SPECTRUM_MHZ, uplinkRbSets, type SharedSpectrum } from "../domain/rbSets";
import { DEFAULT_TIMING_ADVANCE, EXTENSION_SYMBOLS } from "../domain/channelAccess";
import { frequencyRange, scsKhz } from "../domain/nr";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";

/** A carrier in shared (unlicensed) spectrum: its RB sets, on which the uplink goes interlaced, and how devices access the channel. */
export function SharedSpectrumDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const config = waveform?.config;
  const [bands, setBands] = useState<[number, number][] | undefined>(() => config!.sharedSpectrum?.guardBandsUl);
  const [access, setAccess] = useState<Omit<SharedSpectrum, "guardBandsUl">>(() => {
    const { guardBandsUl: _, ...rest } = config!.sharedSpectrum ?? {};
    return rest;
  });
  if (!config) return null;

  const range = frequencyRange(config.carrierFreqMHz);
  const { accessMode2, ...below7GHz } = access;
  const sharedSpectrum: SharedSpectrum = range === "FR1" ? { ...below7GHz, ...(bands ? { guardBandsUl: bands } : {}) } : accessMode2 ? { accessMode2 } : {};
  const cell = { ...config, sharedSpectrum };
  const sets = uplinkRbSets(cell);
  const interlaces = interlaceCount(config.mu);
  const patch = (i: number, n: 0 | 1, value: number) =>
    setBands((all) => all?.map((band, x) => (x === i ? (n ? [band[0], value] : [value, band[1]]) : band)));
  const save = (next: SharedSpectrum | undefined) => {
    dispatch({ type: "SET_SHARED_SPECTRUM", sharedSpectrum: next });
    onClose();
  };
  const [low, high] = SHARED_SPECTRUM_MHZ;
  /** A number that may be left blank. */
  const set = (key: "cpExtensionC2" | "cpExtensionC3" | "timingAdvanceTc", text: string) =>
    setAccess(({ [key]: _, ...rest }) => (text === "" ? rest : { ...rest, [key]: Number(text) }));

  return (
    <Dialog
      title="Shared spectrum"
      onClose={onClose}
      footer={
        <OnOffButtons on={Boolean(config.sharedSpectrum)} canTurnOn={range !== "FR2-1"} onTurnOff={() => save(undefined)} onCancel={onClose} onSave={() => save(sharedSpectrum)} />
      }
    >
      {range === "FR1" ? (
        <div className="hint">
          In the unlicensed bands from {low} to {high} MHz devices listen on 20 MHz at a time before they send. The uplink of the
          carrier is cut into RB sets of that size, and a PUSCH or PUCCH can be spread over one on every{" "}
          {interlaces ? `${interlaces}th` : "5th or 10th"} RB, an interlace (TS 38.214 §7, TS 38.211 §4.4.4.6). It also changes the
          sizes of the DCIs, gives each long PRACH preamble an RB set, and each SSB several places.
        </div>
      ) : range === "FR2-2" ? (
        <div className="hint">
          In the unlicensed bands above 52.6 GHz a cell can have 32 SSBs with two places each (TS 38.213 §4.1), and its DCIs can
          say how a device accesses the channel.
        </div>
      ) : (
        <div className="hint warn-hint">There is no shared spectrum from 24.25 to 52.6 GHz.</div>
      )}
      {range === "FR1" && !interlaces && (
        <div className="hint warn-hint">There are no interlaces at {scsKhz(config.mu)} kHz, only at 15 and 30 kHz.</div>
      )}

      {range === "FR2-2" && (
        <label className="field">
          <span>
            <input type="checkbox" checked={Boolean(accessMode2)} onChange={(e) => setAccess((all) => ({ ...all, accessMode2: e.target.checked }))} />{" "}
            channelAccessMode2: DCIs name the type of channel access
          </span>
        </label>
      )}

      {range === "FR1" && (
        <>
          <fieldset className="tdd-block">
            <legend>Guard bands between RB sets, uplink</legend>
            <label className="field">
              <select value={bands ? "own" : "nominal"} onChange={(e) => setBands(e.target.value === "own" ? nominalGuardBands(config) : undefined)}>
                <option value="nominal">Nominal, TS 38.101-1 Table 5.3.3-2</option>
                <option value="own">intraCellGuardBandsUL-List</option>
              </select>
            </label>
            {bands?.map(([start, size], i) => (
              <div key={i} className="field-row">
                <label className="field">
                  <span>First RB</span>
                  <input type="number" min={1} max={config.nRB - 1} value={start} onChange={(e) => patch(i, 0, Number(e.target.value))} />
                </label>
                <label className="field">
                  <span>RBs (0 = none)</span>
                  <input type="number" min={0} max={15} value={size} onChange={(e) => patch(i, 1, Number(e.target.value))} />
                </label>
              </div>
            ))}
            <div className="hint">
              {sets.length === 1 ? "One RB set" : `${sets.length} RB sets`}: RB{" "}
              {sets.map(({ start, size }) => `${start}–${start + size - 1} (${size})`).join(", ")}
            </div>
            {rbSetProblems(cell).map((message) => (
              <div key={message} className="hint warn-hint">
                {message}
              </div>
            ))}
          </fieldset>
          <fieldset className="tdd-block">
            <legend>Channel access</legend>
            <div className="field-row">
              <label className="field">
                <span>channelAccessMode</span>
                <select value={access.semiStatic ? "semiStatic" : "dynamic"} onChange={(e) => setAccess(({ semiStatic: _, ...rest }) => (e.target.value === "semiStatic" ? { ...rest, semiStatic: true } : rest))}>
                  <option value="dynamic">dynamic</option>
                  <option value="semiStatic">semiStatic</option>
                </select>
              </label>
              {(["C2", "C3"] as const).map((name) => (
                <label key={name} className="field">
                  <span>cp-Extension{name}</span>
                  <input
                    type="number"
                    min={EXTENSION_SYMBOLS[`min${name}`][config.mu]}
                    max={EXTENSION_SYMBOLS.max}
                    placeholder="automatic"
                    value={access[`cpExtension${name}`] ?? ""}
                    onChange={(e) => set(`cpExtension${name}`, e.target.value)}
                  />
                </label>
              ))}
              <label className="field">
                <span>
                  T<sub>TA</sub> (T<sub>c</sub>)
                </span>
                <input type="number" min={0} placeholder={String(DEFAULT_TIMING_ADVANCE)} value={access.timingAdvanceTc ?? ""} onChange={(e) => set("timingAdvanceTc", e.target.value)} />
              </label>
            </div>
            <div className="hint">
              A device can begin its first symbol early, so that nobody else finds the channel free (TS 38.211 §5.3.1). How long
              that lasts follows from these numbers and from “Channel access” at the channel. C2 and C3 are in symbols. T<sub>TA</sub> is how
              much earlier the devices send than they hear the cell.
            </div>
          </fieldset>
          <div className="hint">
            Which interlaces a channel is on is set at the channel: “Resource allocation” of a PUSCH, “Interlaced” of a PUCCH. A
            cell uses them for all of its uplink or for none.
          </div>
        </>
      )}
    </Dialog>
  );
}
