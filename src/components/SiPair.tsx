import type { ReactNode } from "react";
import { cceRange } from "../domain/coresets";
import { dciForGrant } from "../domain/dci";
import { coreset0Bwp, grantContext, siTemplateOf, withSiTemplate, withSiTime, type SiInstance, type SiTemplate } from "../domain/si";
import { builtSib1, sib1Needs } from "../domain/sib1";
import { ssbCountPerBurst } from "../domain/ssb";
import { channelDef, type ChannelAllocation, type Slot } from "../domain/types";
import { useStore } from "../state/store";
import { AllocSummary } from "./AllocSummary";
import { NumberField } from "./NumberField";

// SIB1 and SI messages in a slot: each is a PDCCH and the PDSCH it schedules, like any other pair. They follow from
// the system information settings, so they cannot be removed here, only adjusted.

/** The message a pair carries. Every SSB has a SIB1 of its own. */
function useMessageName(inst: SiInstance): string {
  const { waveform } = useStore();
  if (inst.kind === "message") return inst.label;
  return ssbCountPerBurst(waveform!.config, waveform!.ssb) > 1 ? `SIB1 · SSB#${inst.ssbIndex ?? 0}` : "SIB1";
}

/** What both channels of a transmission are set with, for all its occurrences or for this one. */
function useTemplate(inst: SiInstance) {
  const { waveform, dispatch } = useStore();
  const { si } = waveform!;
  const isSib1 = inst.kind === "sib1";
  const occ = inst.occurrenceIndex;
  const { template: shared, overrides } = isSib1 ? si.sib1 : si.messages[inst.refIndex];
  const { template, detached } = siTemplateOf(si, inst);

  const set = (p: { overrides?: Record<number, SiTemplate>; dataHex?: string }) => {
    if (!isSib1) return dispatch({ type: "SET_SI", si: { ...si, messages: si.messages.map((m, i) => (i === inst.refIndex ? { ...m, ...p } : m)) } });
    const { dataHex, ...rest } = p;
    dispatch({ type: "SET_SI", si: { ...si, sib1: { ...si.sib1, ...rest, ...(dataHex === undefined ? {} : { content: { ...si.sib1.content, dataHex } }) } } });
  };
  return {
    template,
    detached,
    payload: isSib1 ? si.sib1.content.dataHex : si.messages[inst.refIndex].dataHex,
    setPayload: (dataHex: string) => set({ dataHex }),
    patch: (p: Partial<SiTemplate>) => dispatch({ type: "SET_SI", si: withSiTemplate(si, inst, { ...template, ...p }) }),
    toggleDetach: () => {
      const next = { ...overrides };
      if (detached) delete next[occ];
      else next[occ] = { ...shared };
      set({ overrides: next });
    },
  };
}

/** One of the two, as a row that opens. It is selected then, like any other channel, and can be resized in the grid. */
function SiNode({ of, summary, body, children }: { of: ChannelAllocation; summary: (string | false)[]; body: () => ReactNode; children?: ReactNode }) {
  const { selectedAllocationId, dispatch } = useStore();
  const open = of.id === selectedAllocationId;
  return (
    <li className={"alloc-node" + (open ? " expanded" : "")}>
      <div className="alloc-row" title="From the system information settings" onClick={() => dispatch({ type: "SELECT_ALLOCATION", allocationId: open ? null : of.id })}>
        <span className="caret">{open ? "▾" : "▸"}</span>
        <span className="swatch" style={{ background: channelDef(of.type).color }} />
        <span className="alloc-name">{of.type}</span>
        <AllocSummary items={summary} />
      </div>
      {open && (
        <div className="alloc-body">
          <div className="props">{body()}</div>
        </div>
      )}
      {children && <ul className="alloc-children">{children}</ul>}
    </li>
  );
}

function TemplateGroup({ inst, children }: { inst: SiInstance; children: (t: ReturnType<typeof useTemplate>) => ReactNode }) {
  const t = useTemplate(inst);
  return (
    <div className="prop-group">
      <div className="prop-group-title detachable">
        Template {t.detached ? "(detached override)" : "(shared)"}
        <label className="detach-toggle" title="Its PDCCH and PDSCH go together">
          <input type="checkbox" checked={t.detached} onChange={t.toggleDetach} /> detach this occurrence (#{inst.occurrenceIndex})
        </label>
      </div>
      <div className="prop-grid">{children(t)}</div>
    </div>
  );
}

export function SiPdcch({ slot, inst }: { slot: Slot; inst: SiInstance }) {
  const { waveform } = useStore();
  const { config, si, ssb } = waveform!;
  const message = useMessageName(inst);
  const { detached } = useTemplate(inst);
  // The grant is expressed over CORESET#0, which is not one of the authored BWPs.
  const initialBwp = coreset0Bwp(config, si.sib1, ssb);
  const dci = dciForGrant(config, inst.pdcch, inst.pdsch, initialBwp ? [initialBwp] : [], grantContext(config, si, ssb), inst.k0);
  return (
    <SiNode
      of={inst.pdcch}
      summary={[cceRange(inst.pdcch), dci.format, !inst.inSlot.pdsch && `${message} in #${slot.index + inst.k0}`, detached && "override"]}
      body={() => (
        <>
          <TemplateGroup inst={inst}>
            {({ template, patch }) => (
              <TmplSelect label="Aggregation level" value={template.pdcch.aggregationLevel} options={[1, 2, 4, 8, 16]} onChange={(v) => patch({ pdcch: { ...template.pdcch, aggregationLevel: v } })} />
            )}
          </TemplateGroup>
          <div className="prop-group">
            <div className="prop-group-title">
              DCI {dci.format} (SI-RNTI) · {dci.sizeBits} bits
            </div>
            <div className="prop-grid">
              {dci.fields.map((f) => (
                <div key={f.field} className="prop-row">
                  <span className="prop-key">{f.field}</span>
                  <span className="prop-val readonly">{f.value}{f.bits != null && f.bits > 0 && <em className="dci-bits"> · {f.bits}b</em>}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    >
      {inst.inSlot.pdsch && <SiPdsch slot={slot} inst={inst} />}
    </SiNode>
  );
}

export function SiPdsch({ slot, inst }: { slot: Slot; inst: SiInstance }) {
  const { waveform } = useStore();
  const room = waveform!.si.sib1.coreset0.nRb;
  const { detached, payload, setPayload } = useTemplate(inst);
  const message = useMessageName(inst);
  const written = () => (inst.kind === "sib1" ? builtSib1(waveform!)?.hex : undefined);
  return (
    <SiNode
      of={inst.pdsch}
      summary={[message, !inst.inSlot.pdcch && `from #${slot.index - inst.k0}`, detached && "override"]}
      body={() => {
        const hex = written();
        const needs = sib1Needs(waveform!, inst);
        return (
          <>
            <TemplateGroup inst={inst}>
              {({ template, patch }) => (
                <>
                  <SiTimeRow inst={inst} onChange={(time) => patch(withSiTime(template, inst, time))} />
                  <TmplNum
                    label="RB start (in CORESET 0)"
                    value={Math.min(template.pdsch.startRb, room - 1)}
                    max={room - 1}
                    onChange={(v) => patch({ pdsch: { ...template.pdsch, startRb: v, numRb: Math.min(template.pdsch.numRb, room - v) } })}
                  />
                  <TmplNum
                    label="RB length"
                    value={template.pdsch.numRb}
                    min={1}
                    max={room}
                    onChange={(v) => patch({ pdsch: { ...template.pdsch, numRb: v, startRb: Math.min(template.pdsch.startRb, room - v) } })}
                  />
                  <TmplNum label="MCS" value={template.pdsch.mcs} max={28} onChange={(v) => patch({ pdsch: { ...template.pdsch, mcs: v } })} />
                </>
              )}
            </TemplateGroup>
            {needs && (
              <p className="hint">
                SIB1 has {needs.bits} bits.{" "}
                {needs.numRb === undefined
                  ? "No size in CORESET 0 holds them on these symbols."
                  : `On these symbols it needs at least ${needs.numRb} RBs${needs.mcs === undefined ? "" : `, and with the RBs it has at least MCS ${needs.mcs}`}. Less than that is raised.`}
              </p>
            )}
            <div className="prop-group">
              <div className="prop-group-title">{hex !== undefined ? "Payload, written from this waveform" : "Payload (hex)"}</div>
              {hex !== undefined ? (
                <textarea className="hex-input" readOnly value={hex} />
              ) : (
                <textarea className="hex-input" spellCheck={false} value={payload} onChange={(e) => setPayload(e.target.value)} />
              )}
            </div>
          </>
        );
      }}
    />
  );
}

/** The symbols of the PDSCH: what the default table has, as nothing else can be said before a device is configured. */
function SiTimeRow({ inst: { times, ownTime, pdsch }, onChange }: { inst: SiInstance; onChange: (time: SiInstance["times"][number] | undefined) => void }) {
  const of = (t: { startSymbol: number; numSymbols: number }) => `${t.startSymbol}+${t.numSymbols}`;
  return (
    <div className="prop-row" title="First symbol and length. A device that reads this knows only the default time allocation table, so nothing else can be said (TS 38.214 §5.1.2.1.1). Auto is the longest that is free.">
      <span className="prop-key">Symbols</span>
      <span className="prop-val">
        <select className="prop-input" value={of(pdsch) === of(ownTime) ? "" : of(pdsch)} onChange={(e) => onChange(times.find((t) => of(t) === e.target.value))}>
          <option value="">{of(ownTime)} (auto)</option>
          {times.filter((t) => of(t) !== of(ownTime)).map((t) => (
            <option key={of(t)} value={of(t)}>
              {of(t)}
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}

function TmplNum({ label, value, min = 0, max, onChange }: { label: string; value: number; min?: number; max: number; onChange: (v: number) => void }) {
  return (
    <div className="prop-row">
      <span className="prop-key">{label}</span>
      <span className="prop-val">
        <NumberField className="prop-input" min={min} max={max} value={value} onChange={(v) => onChange(Math.max(min, Math.min(max, Number(v))))} />
      </span>
    </div>
  );
}

function TmplSelect({ label, value, options, onChange }: { label: string; value: number; options: number[]; onChange: (v: number) => void }) {
  return (
    <div className="prop-row">
      <span className="prop-key">{label}</span>
      <span className="prop-val">
        <select className="prop-input" value={value} onChange={(e) => onChange(Number(e.target.value))}>
          {options.map((o) => (
            <option key={o} value={o}>{o}</option>
          ))}
        </select>
      </span>
    </div>
  );
}
