import type { ReactNode } from "react";
import { symbolsPerSlot } from "../domain/nr";
import { CHANNEL_PARAMS, resolveSpec, type ParamMap, type ParamSpec, type ParamValue } from "../domain/channelParams";
import { bwpForAllocation, type Bwp } from "../domain/carrier";
import { allocationEpreDbm, allocationPowerDbm, allocationReCount, dmrsEpreDbm } from "../domain/power";
import { allocatedPrbs, computeTbs, pdschCapacity, type GrantContext } from "../domain/scheduling";
import { dciForGrant, dciFromBits, type Dci } from "../domain/dci";
import { dciFormat, grantLinks, hasOwnBits, possibleSchedulers, schedulerOf, sendsTestBits } from "../domain/grants";
import { cceCount, coresetChoices, coresetName, pdcchPlace } from "../domain/coresets";
import { CORESET_0 } from "../domain/si";
import { hasRbgBitmap, symbolWindow } from "../domain/constraints";
import { slotOccupancy, withDmrsPlaced } from "../domain/occupancy";
import { grantContext } from "../domain/si";
import type { SsbConfig } from "../domain/ssb";
import { channelDef, type ChannelAllocation, type Slot, type WaveformConfig } from "../domain/types";
import { useStore } from "../state/store";
import { NumberField } from "./NumberField";

/**
 * Bucket specs by their declared group, preserving declaration order and
 * dropping groups whose members are all hidden by the current param values.
 */
function groupSpecs(specs: ParamSpec[], params: ParamMap, config: WaveformConfig): [string, ParamSpec[]][] {
  const out = new Map<string, ParamSpec[]>();
  for (const spec of specs) {
    if (!resolveSpec(spec, params, config).visible) continue;
    const key = spec.group ?? "Parameters";
    const list = out.get(key);
    if (list) list.push(spec);
    else out.set(key, [spec]);
  }
  return [...out.entries()];
}

/** Which placement fields the user may edit (others are derived/fixed). */
function editableFields(alloc: ChannelAllocation) {
  const { type } = alloc;
  if (type === "PDCCH" || type === "PDCCH-DMRS") {
    // Its CORESET decides the rest.
    return { symStart: true, symLen: false, rbStart: false, rbLen: false };
  }
  if (type === "SRS") {
    return { symStart: true, symLen: false, rbStart: true, rbLen: false };
  }
  if (type === "CSI-RS") {
    return { symStart: true, symLen: false, rbStart: true, rbLen: true };
  }
  const blocks = !hasRbgBitmap(alloc);
  return { symStart: true, symLen: true, rbStart: blocks, rbLen: blocks };
}

export function AllocationProperties({ slot, alloc, onOpenCoreset }: { slot: Slot; alloc: ChannelAllocation; onOpenCoreset: (id: string) => void }) {
  const { waveform, dispatch } = useStore();
  if (!waveform) return null;
  const config = waveform.config;
  const maxSymbols = symbolsPerSlot(config.cyclicPrefix);
  const coresets = alloc.type === "PDCCH" ? coresetChoices(waveform, alloc.bwpId) : [];
  // What belongs to a CORESET is set for all its PDCCHs at once.
  const specs = (CHANNEL_PARAMS[alloc.type] ?? []).filter((spec) => spec.group !== "CORESET");
  const edit = editableFields(alloc);
  // One that goes to the end of the slot or of the bandwidth part can still begin later, and is shorter then.
  const lastSymbol = symbolWindow(config, slot, alloc.type)?.[1] ?? maxSymbols;
  const upTo = (end: number, start: number, length: number) => Math.max(1, Math.min(length, end - start));
  // startRb/numRb are BWP-relative, so the editor bounds come from the BWP.
  const bwp = bwpForAllocation(waveform.bwps, alloc.bwpId, channelDef(alloc.type).link);
  const bwpRb = bwp?.numRb ?? config.nRB;
  const grant = grantContext(config, waveform.si, waveform.ssb, waveform.slots);
  const occupancy = slotOccupancy(config, waveform.bwps, slot, waveform.si, waveform.ssb, waveform.slots);
  const placedSlot = withDmrsPlaced(config, waveform.bwps, slot, waveform.si, waveform.ssb, waveform.slots);
  const placed = placedSlot.allocations.find((a) => a.id === alloc.id) ?? alloc;

  function update(patch: Partial<ChannelAllocation>) {
    dispatch({ type: "UPDATE_ALLOCATION", slotId: slot.id, allocation: { ...alloc, ...patch } });
  }
  function updateParam(key: string, value: ParamValue) {
    update({ params: { ...alloc.params, [key]: value } });
  }

  return (
    <div className="props">
      <PropGroup title="Placement">
        <NumRow label="Symbol start" value={alloc.startSymbol} min={0} max={maxSymbols - 1} disabled={!edit.symStart} onChange={(v) => update({ startSymbol: v, ...(edit.symLen && { numSymbols: upTo(lastSymbol, v, alloc.numSymbols) }) })} />
        <NumRow label="Symbol length" value={alloc.numSymbols} min={1} max={maxSymbols} disabled={!edit.symLen} onChange={(v) => update({ numSymbols: v })} />
        <NumRow label="RB start (in BWP)" value={alloc.startRb} min={0} max={bwpRb - 1} disabled={!edit.rbStart} onChange={(v) => update({ startRb: v, ...(edit.rbLen && { numRb: upTo(bwpRb, v, alloc.numRb) }) })} />
        <NumRow label="RB length" value={alloc.numRb} min={1} max={bwpRb} disabled={!edit.rbLen} onChange={(v) => update({ numRb: v })} />
        {bwp && (
          <InfoRow
            label="Bandwidth part"
            value={`${bwp.label} · carrier RB ${bwp.startRb + alloc.startRb}+${alloc.numRb}`}
          />
        )}
      </PropGroup>

      {alloc.type === "PDCCH" && (
        <PropGroup title="CORESET">
          <div className="prop-row-wide">
            <select className="prop-input" aria-label="CORESET" value={alloc.coresetId ?? ""} onChange={(e) => update({ coresetId: e.target.value })}>
              {alloc.coresetId === CORESET_0 && !coresets.some((c) => c.id === CORESET_0) && <option value={CORESET_0}>CORESET 0 · not there</option>}
              {coresets.map((c) => (
                <option key={c.id} value={c.id}>
                  {coresetName(c.params)} · RB {c.startRb}+{c.numRb} · {Number(c.params.coresetDuration ?? 2)} sym
                  {waveform.bwps.filter((b) => b.link === "DL").length > 1 && ` · ${waveform.bwps.find((b) => b.id === c.bwpId)?.label}`}
                </option>
              ))}
            </select>
          </div>
          <InfoRow label="Size" value={`${cceCount(config, waveform.bwps, alloc)} CCEs`} />
          {alloc.coresetId === CORESET_0 && <InfoRow label="Described by" value="the SSB’s MIB" />}
          <Row label="Settings">
            <button className="link-btn" type="button" onClick={() => alloc.coresetId && onOpenCoreset(alloc.coresetId)}>
              {alloc.coresetId === CORESET_0 ? "See" : "Edit"} {coresetName(alloc.params)}
            </button>
          </Row>
        </PropGroup>
      )}

      {groupSpecs(specs, alloc.params, config).map(([group, groupSpecsList]) => (
        <PropGroup key={group} title={group}>
          {groupSpecsList.map((spec) => (
            <ParamRow
              key={spec.key}
              spec={spec}
              config={config}
              params={alloc.params}
              value={alloc.params[spec.key] ?? spec.default}
              onChange={(v) => updateParam(spec.key, v)}
            />
          ))}
        </PropGroup>
      ))}

      <PowerPanel config={config} alloc={alloc} nPrb={occupancy.sentRbsOf(alloc).length} />
      {(alloc.type === "PDSCH" || alloc.type === "PUSCH") && (
        <SchedulingSelector slots={waveform.slots} mu={config.mu} slot={slot} alloc={alloc} onChange={(id) => update({ scheduledBy: id })} />
      )}
      {alloc.type === "PDSCH" && (
        <CapacityPanel config={config} slot={placedSlot} ssb={waveform.ssb} alloc={placed} bwps={waveform.bwps} grant={grant} />
      )}
      {alloc.type === "PDCCH" && <DciPanel config={config} slots={waveform.slots} slot={slot} alloc={alloc} bwps={waveform.bwps} grant={grant} />}
    </div>
  );
}

/** Lets a PDSCH or PUSCH pick which PDCCH schedules it, in its own slot or an earlier one. */
function SchedulingSelector({ slots, mu, slot, alloc, onChange }: { slots: Slot[]; mu: number; slot: Slot; alloc: ChannelAllocation; onChange: (id: string | undefined) => void }) {
  const candidates = possibleSchedulers(slots, slot, alloc.type, mu);
  const known = !alloc.scheduledBy || candidates.some(({ pdcch }) => pdcch.id === alloc.scheduledBy);
  const none = sendsTestBits(alloc.params) ? "none (test bits, no DCI)" : alloc.type === "PUSCH" ? "none (configured grant)" : "none (semi-persistent)";
  return (
    <div className="prop-group">
      <div className="prop-group-title">Scheduling</div>
      <div className="prop-grid">
        <Row label="Scheduled by">
          <select className={"prop-input" + (known ? "" : " invalid")} value={alloc.scheduledBy ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
            <option value="">{none}</option>
            {!known && <option value={alloc.scheduledBy}>a PDCCH that cannot (invalid)</option>}
            {candidates.map(({ pdcch, k }) => (
              <option key={pdcch.id} value={pdcch.id}>
                {k > 0 ? `slot #${slot.index - k}` : "this slot"} · DCI {dciFormat(pdcch)} · {pdcchPlace(pdcch)}
              </option>
            ))}
          </select>
        </Row>
      </div>
    </div>
  );
}

/** Read-only key/value row. */
function InfoRow({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="prop-row">
      <span className="prop-key">{label}</span>
      <span className={"prop-val readonly" + (warn ? " warn" : "")}>{value}</span>
    </div>
  );
}

/** PDSCH transport-block size, rate-matched capacity, effective code rate, and payload fit. */
function CapacityPanel({
  config,
  slot,
  ssb,
  alloc,
  bwps,
  grant,
}: {
  config: WaveformConfig;
  slot: Slot;
  ssb: SsbConfig;
  alloc: ChannelAllocation;
  bwps: Bwp[];
  grant: GrantContext;
}) {
  const pdcch = schedulerOf(grant.slots, slot, alloc);
  const t = computeTbs(alloc, 0, allocatedPrbs(alloc, pdcch, bwps, grant).length);
  const cap = pdschCapacity(config, slot, ssb, alloc, bwps, grant);
  const tbsBytes = Math.floor(t.tbs / 8);

  const hex = String(alloc.params.data ?? "").replace(/\s+/g, "");
  const hexValid = /^[0-9a-fA-F]*$/.test(hex);
  const payloadBytes = Math.floor(hex.length / 2);
  const payloadBits = payloadBytes * 8;
  const overCapacity = hexValid && payloadBits > t.tbs;

  const effR = cap.effectiveCodeRate;
  const effStr = isFinite(effR) ? effR.toFixed(3) : "—";
  const overCoded = isFinite(effR) && effR > 0.95;

  const subParts: string[] = [];
  if (cap.pdcchRe) subParts.push(`PDCCH ${cap.pdcchRe}`);
  if (cap.dmrsRe) subParts.push(`DMRS ${cap.dmrsRe}`);
  if (cap.ssbRe) subParts.push(`SSB ${cap.ssbRe}`);
  if (cap.otherRe) subParts.push(`other ${cap.otherRe}`);

  return (
    <div className="prop-group">
      <div className="prop-group-title">Capacity (TS 38.214)</div>
      <div className="prop-grid">
        <InfoRow label="TBS" value={`${t.tbs} bits · ${tbsBytes} B`} />
        <InfoRow label="Modulation" value={`Qm=${t.qm} · R=${t.codeRate.toFixed(3)}`} />
        <InfoRow label="Nominal REs" value={`${t.nreNominal} (${t.dmrsPerPrb} DMRS/PRB)`} />
        <InfoRow label="Available REs" value={`${cap.availableRe} / ${cap.totalRe}`} />
        {subParts.length > 0 && <InfoRow label="Rate-matched out" value={subParts.join(", ")} />}
        <InfoRow label="Effective code rate" value={`${effStr} (target ${t.codeRate.toFixed(3)})`} warn={overCoded} />
        <InfoRow
          label="Payload"
          value={!hexValid ? "invalid hex" : `${payloadBytes} / ${tbsBytes} B`}
          warn={overCapacity || !hexValid}
        />
      </div>
    </div>
  );
}

/** Absolute power levels resolved from the carrier's ss-PBCH-BlockPower anchor. */
function PowerPanel({ config, alloc, nPrb }: { config: WaveformConfig; alloc: ChannelAllocation; nPrb: number }) {
  const specs = CHANNEL_PARAMS[alloc.type] ?? [];
  // Only channels that declare a power offset have anything to resolve.
  if (!specs.some((s) => s.group === "Power")) return null;
  const epre = allocationEpreDbm(config, alloc);
  const total = allocationPowerDbm(config, alloc, nPrb);
  const showDmrs = alloc.type === "PDSCH" || alloc.type === "PUSCH";
  return (
    <div className="prop-group">
      <div className="prop-group-title">Resolved power</div>
      <div className="prop-grid">
        <InfoRow label="SSB EPRE (reference)" value={`${config.ssbPowerDbm.toFixed(1)} dBm`} />
        <InfoRow label="Channel EPRE" value={isFinite(total) ? `${epre.toFixed(1)} dBm` : "—"} />
        {showDmrs && <InfoRow label="DMRS EPRE" value={`${dmrsEpreDbm(config, alloc).toFixed(1)} dBm`} />}
        <InfoRow
          label="Total over allocation"
          value={isFinite(total) ? `${total.toFixed(1)} dBm (${allocationReCount(alloc, nPrb)} RE)` : "—"}
        />
      </div>
    </div>
  );
}

/** A titled group with a two-column property/value grid inside. */
export function PropGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="prop-group">
      <div className="prop-group-title">{title}</div>
      <div className="prop-grid">{children}</div>
    </div>
  );
}

/** One property/value row. Uses display:contents so its two cells align to the grid columns. */
export function Row({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className="prop-row" title={title}>
      <span className="prop-key">{label}</span>
      <span className="prop-val">{children}</span>
    </div>
  );
}

function NumRow({
  label,
  value,
  min,
  max,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  return (
    <Row label={label}>
      <NumberField className="prop-input" value={value} min={min} max={max} disabled={disabled} onChange={(v) => onChange(Number(v))} />
    </Row>
  );
}

function ParamRow({
  spec,
  config,
  params,
  value,
  onChange,
}: {
  spec: ParamSpec;
  config: WaveformConfig;
  params: ParamMap;
  value: ParamValue;
  onChange: (v: ParamValue) => void;
}) {
  // Bounds/options/visibility may depend on sibling parameters (e.g. the legal
  // MCS range depends on the selected MCS table).
  // The caller has left out what is not visible.
  const { min, max, options } = resolveSpec(spec, params, config);

  if (spec.kind === "hex") {
    return <HexField spec={spec} params={params} value={value} onChange={onChange} />;
  }
  if (spec.kind === "bits") {
    const bits = String(value ?? "");
    const valid = /^[01\s]*$/.test(bits);
    return (
      <div className="prop-row-wide" title={spec.help}>
        <span className="prop-key">{spec.label}</span>
        <textarea className={"hex-input" + (valid ? "" : " invalid")} value={bits} spellCheck={false} placeholder="0 and 1, e.g. 01 10 11" onChange={(e) => onChange(e.target.value)} />
        <span className={"hex-meta" + (valid ? "" : " invalid")}>{valid ? `${bits.replace(/\s+/g, "").length} bits` : "invalid — 0 and 1 only"}</span>
      </div>
    );
  }
  if (spec.kind === "boolean") {
    return (
      <Row label={spec.label} title={spec.help}>
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
      </Row>
    );
  }
  if (spec.kind === "select") {
    // If a dependent option list no longer contains the stored value, surface it
    // as out-of-range rather than silently showing the first option.
    const stale = options != null && !options.some((o) => String(o.value) === String(value));
    return (
      <Row label={spec.label} title={spec.help}>
        <select
          className={"prop-input" + (stale ? " invalid" : "")}
          value={String(value)}
          onChange={(e) => {
            const opt = options?.find((o) => String(o.value) === e.target.value);
            onChange(opt ? opt.value : e.target.value);
          }}
        >
          {stale && <option value={String(value)}>{String(value)} (invalid)</option>}
          {options?.map((o) => (
            <option key={String(o.value)} value={String(o.value)}>
              {o.label}
            </option>
          ))}
        </select>
      </Row>
    );
  }
  const blank = spec.blank !== undefined && String(value ?? "") === "";
  const outOfRange = Number(value) < (min ?? -Infinity) || Number(value) > (max ?? Infinity);
  return (
    <Row label={spec.label} title={spec.help}>
      <NumberField
        className={"prop-input" + (outOfRange ? " invalid" : "")}
        value={blank ? "" : Number(value)}
        blank={spec.blank !== undefined}
        placeholder={spec.blank}
        min={min}
        max={max}
        step={spec.step ?? 1}
        onChange={(v) => onChange(v === "" ? "" : clamp(Number(v), min ?? -Infinity, max ?? Infinity))}
      />
    </Row>
  );
}

interface HexFieldProps {
  spec: ParamSpec;
  params: ParamMap;
  value: ParamValue;
  onChange: (v: ParamValue) => void;
}

function HexField({ spec, params, value, onChange }: HexFieldProps) {
  const raw = String(value ?? "");
  const cleaned = raw.replace(/\s+/g, "");
  const valid = /^[0-9a-fA-F]*$/.test(cleaned);
  const bytes = Math.floor(cleaned.length / 2);
  const oddNibble = cleaned.length % 2 !== 0;
  const payloadNote =
    cleaned.length === 0 ? "empty (random/filler)" : `${bytes} byte${bytes === 1 ? "" : "s"}${oddNibble ? " · odd nibble count" : ""}`;
  const nofBits = spec.bitsFor?.(params);
  const bitmapNote =
    cleaned.length === 0
      ? (spec.blank ?? "empty")
      : nofBits === undefined
        ? `${4 * cleaned.length} bits`
        : `${nofBits} bits: ${parseInt(cleaned, 16).toString(2).padStart(nofBits, "0")}`;
  return (
    <div className="prop-row-wide" title={spec.help}>
      <span className="prop-key">{spec.label}</span>
      <textarea
        className={"hex-input" + (valid ? "" : " invalid")}
        value={raw}
        spellCheck={false}
        placeholder={spec.bitmap ? spec.blank : "paste hex, e.g. 1A2B3C…"}
        onChange={(e) => onChange(e.target.value)}
      />
      <span className={"hex-meta" + (valid ? "" : " invalid")}>
        {!valid ? "invalid — hex digits only" : spec.bitmap ? bitmapNote : payloadNote}
      </span>
    </div>
  );
}

/** The DCIs a PDCCH carries. */
function DciPanel({
  config,
  slots,
  slot,
  alloc,
  bwps,
  grant,
}: {
  config: WaveformConfig;
  slots: Slot[];
  slot: Slot;
  alloc: ChannelAllocation;
  bwps: Bwp[];
  grant: GrantContext;
}) {
  if (hasOwnBits(alloc)) return <DciFields dci={dciFromBits(config, alloc, bwps, grant)} />;
  const grants = grantLinks(slots).by(slot, alloc);
  if (grants.length === 0) {
    return (
      <div className="prop-group">
        <div className="prop-group-title muted">
          {dciFormat(alloc).startsWith("0_")
            ? "This PDCCH carries no DCI yet — add a PUSCH to a later slot."
            : "This PDCCH carries no DCI yet — add a PDSCH to this slot or a later one."}
        </div>
      </div>
    );
  }
  return grants.map(({ data, slot: at, k }) => (
    <DciFields key={data.id} dci={dciForGrant(config, alloc, data, bwps, grant, k)} what={k > 0 ? `${data.type} in slot #${at.index}` : data.type} />
  ));
}

function DciFields({ dci, what }: { dci: Dci; what?: string }) {
  return (
    <div className="prop-group">
      <div className="prop-group-title">
        DCI {dci.format}
        {what && ` (PDCCH → ${what})`} · {dci.sizeBits} bits
      </div>
      <div className="prop-grid">
        <div className="prop-row-wide">
          <span className="prop-key">Payload</span>
          <code className="dci-payload">{dci.bits}</code>
        </div>
        {dci.fields.map((f, i) => (
          <div key={i} className="prop-row">
            <span className="prop-key">{f.field}</span>
            <span className="prop-val readonly">
              {f.value}
              {f.bits != null && f.bits > 0 && <em className="dci-bits"> · {f.bits}b</em>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, isNaN(v) ? lo : v));
}

export { channelDef };
