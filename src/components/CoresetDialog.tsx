import { useState } from "react";
import type { ParamMap, ParamSpec, ParamValue } from "../domain/channelParams";
import { resolveSpec } from "../domain/channelParams";
import { allocationCarrierRb, bwpInUse } from "../domain/carrier";
import {
  cceCount, CORESET_PARAMS, coresetName, coresetNumber, coresetProblems, defaultCoreset, fitCoreset, freeNumbers, wholeCoreset, withBundleSize,
} from "../domain/coresets";
import { coresetGridOffset, coresetGroups } from "../domain/scheduling";
import { CORESET_0, coreset0Bwp } from "../domain/si";
import type { Coreset, Slot } from "../domain/types";
import { useStore } from "../state/store";
import { uid } from "../state/ids";
import { Dialog } from "./Dialog";

const specsOf = (...keys: string[]) => keys.map((key) => CORESET_PARAMS.find((spec) => spec.key === key)!);
const [NUMBER] = specsOf("coresetId");
/** The other settings, by row. */
const SETTINGS = [
  specsOf("coresetDuration", "cceRegMappingType", "regBundleSize", "interleaverSize", "shiftIndex"),
  specsOf("precoderGranularity", "pdcchDmrsScramblingId", "rateMatchCoreset"),
];

/** How many PDCCHs are in a CORESET, over all slots. */
const usersOf = (slots: Slot[], id: string) => slots.reduce((n, slot) => n + slot.allocations.filter((a) => a.coresetId === id).length, 0);
const pdcchsIn = (n: number) => (n === 0 ? "no PDCCH" : `${n} PDCCH${n > 1 ? "s" : ""}`);

/** One CORESET, or a new one if there is no `id`. That of the MIB is set with system information, and only shown here. */
export function CoresetDialog({ id, onConfigureSi, onClose }: { id: string | null; onConfigureSi: () => void; onClose: () => void }) {
  return id === CORESET_0 ? <Coreset0Dialog onConfigureSi={onConfigureSi} onClose={onClose} /> : <OwnCoresetDialog id={id} onClose={onClose} />;
}

function Coreset0Dialog({ onConfigureSi, onClose }: { onConfigureSi: () => void; onClose: () => void }) {
  const { config, slots, si, ssb } = useStore().waveform!;
  const place = coreset0Bwp(config, si.sib1, ssb);
  const { nSymb } = si.sib1.coreset0;
  return (
    <Dialog
      title="CORESET 0"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Close
          </button>
          <button className="btn primary" onClick={onConfigureSi}>
            System information
          </button>
        </>
      }
    >
      <div className="hint">
        The SSB’s MIB describes this CORESET, so every device knows it. Paging and random access responses are often sent here. It
        moves with the SSB, and is set under “System information”.
      </div>
      <div className="hint">
        {place
          ? `Carrier RB ${place.startRb}–${place.startRb + place.numRb - 1} · ${nSymb} symbol${nSymb > 1 ? "s" : ""} · ${(place.numRb * nSymb) / 6} CCEs · ${pdcchsIn(usersOf(slots, CORESET_0))} besides system information`
          : "It is not there now, because the MIB has it for SIB1, and SIB1 is off."}
      </div>
    </Dialog>
  );
}

function OwnCoresetDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { waveform, activeBwps, dispatch } = useStore();
  const { config, bwps, slots, coresets } = waveform!;
  const others = coresets.filter((c) => c.id !== id);
  const [c, setCoreset] = useState<Coreset>(
    () => coresets.find((one) => one.id === id) ?? defaultCoreset(uid("coreset"), config, bwps, bwpInUse(bwps, activeBwps, "DL")!, coresets),
  );

  const change = (p: Partial<Coreset>) => setCoreset((now) => fitCoreset(config, bwps, { ...now, ...p }));
  const setParam = (key: string, value: ParamValue) => change({ params: withBundleSize({ ...c.params, [key]: value }) });
  /** A place in one piece. The bitmap, which would win over it, goes. */
  const move = (p: Pick<Partial<Coreset>, "startRb" | "numRb" | "bwpId">) => change({ ...p, params: { ...c.params, freqDomainResources: "" } });
  const save = (list: Coreset[]) => {
    // By number, wherever they are listed.
    dispatch({ type: "SET_CORESETS", coresets: [...list].sort((a, b) => coresetNumber(a.params) - coresetNumber(b.params)) });
    onClose();
  };

  const pdcch = wholeCoreset(c);
  const groups = coresetGroups(pdcch, bwps, config.offsetToCarrier);
  const origin = coresetGridOffset(config.offsetToCarrier + (bwps.find((b) => b.id === c.bwpId)?.startRb ?? 0));
  const inPieces = String(c.params.freqDomainResources ?? "") !== "";
  const problems = coresetProblems(pdcch, bwps, config.offsetToCarrier);
  const onCarrier = allocationCarrierRb(bwps, pdcch, "DL");
  const n = usersOf(slots, c.id);
  const own = coresetNumber(c.params);

  /** Put a group of six in or take it out. In one piece the CORESET has a start and a width, else a bitmap. */
  function toggleGroup(i: number) {
    const next = groups.map((bit, j) => (j === i ? 1 - bit : bit));
    const first = next.indexOf(1);
    if (first < 0) return;
    const last = next.lastIndexOf(1);
    const whole = next.slice(first, last + 1).every(Boolean);
    // The first bit is the lowest group, and hexadecimal digits come in fours.
    const bits = next.join("").padEnd(Math.ceil(next.length / 4) * 4, "0");
    const hex = bits.match(/.{4}/g)!.map((nibble) => parseInt(nibble, 2).toString(16)).join("");
    change({ startRb: origin + 6 * first, numRb: 6 * (last - first + 1), params: { ...c.params, freqDomainResources: whole ? "" : hex } });
  }

  return (
    <Dialog
      title={id === null ? "New CORESET" : coresetName(coresets.find((one) => one.id === id)?.params ?? c.params)}
      wide
      onClose={onClose}
      footer={
        <>
          {id !== null && (
            <button
              className="btn ghost turn-off"
              disabled={n > 0}
              title={n > 0 ? "PDCCHs are in it. Put them in another one first" : undefined}
              onClick={() => save(others)}
            >
              Remove
            </button>
          )}
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => save(id === null ? [...coresets, c] : coresets.map((one) => (one.id === id ? c : one)))}>
            {id === null ? "Add" : "Save"}
          </button>
        </>
      }
    >
      <div className="hint">
        A CORESET is where devices look for PDCCHs: which blocks, and for how many symbols. It is the same in every slot
        {n > 0 ? `, so a change here moves ${n === 1 ? "the PDCCH" : `all ${n} PDCCHs`} in it.` : "."}
      </div>
      <fieldset className="tdd-block">
        <legend>Place</legend>
        <div className="field-row">
          <label className="field" title={`${NUMBER.help}. Those that other CORESETs have are not in the list`}>
            <span>{NUMBER.label}</span>
            <select value={own} onChange={(e) => setParam(NUMBER.key, Number(e.target.value))}>
              {freeNumbers(others).map((number) => (
                <option key={number} value={number}>
                  {number}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Bandwidth part</span>
            <select value={c.bwpId} onChange={(e) => move({ bwpId: e.target.value })}>
              {bwps.filter((b) => b.link === "DL").map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label}
                </option>
              ))}
            </select>
          </label>
          <Stepper label="Start RB (in BWP)" value={c.startRb} onChange={(startRb) => move({ startRb })} />
          <Stepper label={inPieces ? "From first to last RB" : "Width (RB)"} value={c.numRb} onChange={(numRb) => move({ numRb })} />
        </div>
        <div className="field">
          <span>Groups of 6 RBs, numbered from the lowest frequency up. Click to add or leave out one</span>
          <div className={"rb-groups numbered" + (groups.length > 30 ? " dense" : "")}>
            {groups.map((bit, i) => (
              <button
                key={i}
                type="button"
                className={bit ? "on" : undefined}
                aria-pressed={bit === 1}
                title={`Group ${i}: RB ${origin + 6 * i} to ${origin + 6 * i + 5} of the bandwidth part`}
                aria-label={`Group ${i}, RB ${origin + 6 * i} to ${origin + 6 * i + 5}`}
                onClick={() => toggleGroup(i)}
              >
                {i}
              </button>
            ))}
          </div>
        </div>
      </fieldset>
      <fieldset className="tdd-block">
        <legend>Settings</legend>
        {SETTINGS.map((row, i) => (
          <div key={i} className="field-row">
            {row.map((spec) => (
              <SpecField key={spec.key} spec={spec} params={c.params} onChange={(v) => setParam(spec.key, v)} />
            ))}
          </div>
        ))}
      </fieldset>
      {problems.map((p) => (
        <div key={p.message} className="hint warn-hint">
          {p.message}
        </div>
      ))}
      <div className="hint">
        Carrier RB {onCarrier.startRb}–{onCarrier.startRb + onCarrier.numRb - 1} · {cceCount(config, bwps, pdcch)} CCEs · {pdcchsIn(n)} in it
      </div>
    </Dialog>
  );
}

/** A number that goes in sixes, taken over when it is complete: on the way to 48 there is a 4. */
function Stepper({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = (v: string) => {
    setText(null);
    if (v !== "" && Number.isFinite(Number(v))) onChange(Math.max(0, Number(v)));
  };
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        min={0}
        step={6}
        value={text ?? value}
        onChange={(e) => {
          // The arrows make whole steps, which count at once.
          if (Math.abs(Number(e.target.value) - value) === 6) commit(e.target.value);
          else setText(e.target.value);
        }}
        onBlur={(e) => text !== null && commit(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && text !== null && commit(e.currentTarget.value)}
      />
    </label>
  );
}

/** One setting, as its schema describes it. */
function SpecField({ spec, params, onChange }: { spec: ParamSpec; params: ParamMap; onChange: (v: ParamValue) => void }) {
  const { min, max, options, visible } = resolveSpec(spec, params);
  if (!visible) return null;
  const value = params[spec.key] ?? spec.default;
  if (spec.kind === "boolean") {
    return (
      <label className="inline-check" title={spec.help}>
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
        {spec.label}
      </label>
    );
  }
  return (
    <label className="field" title={spec.help}>
      <span>{spec.label}</span>
      {spec.kind === "select" ? (
        <select value={String(value)} onChange={(e) => onChange(options!.find((o) => String(o.value) === e.target.value)!.value)}>
          {options!.map((o) => (
            <option key={String(o.value)} value={String(o.value)}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          type="number"
          min={min}
          max={max}
          placeholder={spec.blank}
          value={String(value)}
          onChange={(e) => onChange(e.target.value === "" ? (spec.blank === undefined ? (min ?? 0) : "") : Math.max(min ?? -Infinity, Math.min(max ?? Infinity, Number(e.target.value))))}
        />
      )}
    </label>
  );
}
