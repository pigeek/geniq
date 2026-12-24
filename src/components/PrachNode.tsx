import { useEffect, useRef } from "react";
import { isPrachSelected, withPreamble, type PrachInSlot } from "../domain/prach";
import { channelDef } from "../domain/types";
import { useStore } from "../state/store";
import { PropGroup, Row } from "./AllocationProperties";
import { AllocSummary } from "./AllocSummary";
import { NumberField } from "./NumberField";

/** A symbol of the carrier, in which a preamble can begin anywhere. */
const symbol = (at: number) => String(Math.round(at * 10) / 10);
const several = (values: number[]) => (values.length > 4 ? `${values.length} different preambles` : `preamble${values.length > 1 ? "s" : ""} ${values.join(", ")}`);

/**
 * The preambles in a slot. Where they are follows from the random access settings, but which one is sent can be another
 * each time.
 */
export function PrachNode({ preambles: { id, setup, blocks, spans }, onConfigure }: { preambles: PrachInSlot; onConfigure: () => void }) {
  const { waveform, selectedAllocationId, dispatch } = useStore();
  const { config, bwps } = waveform!;
  const { prach, isRedCap } = setup;
  const open = isPrachSelected(id, selectedAllocationId);
  const sent = [...new Set(spans.map((s) => s.preambleIndex))].sort((a, b) => a - b);

  // One that was clicked on in the grid may be far down the list.
  const chosen = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // In braces: in newer browsers this returns a promise, and React would call that to clean up.
    chosen.current?.scrollIntoView({ block: "nearest" });
  }, [selectedAllocationId]);

  function send(on: PrachInSlot["spans"], text: string) {
    const next = withPreamble(prach, on, Math.max(0, Math.min(63, Math.round(Number(text)))));
    if (isRedCap) dispatch({ type: "SET_RED_CAP", redCap: { ...config.redCap!, prach: next }, bwps });
    else dispatch({ type: "SET_PRACH", prach: next });
  }

  return (
    <li className={"alloc-node" + (open ? " expanded" : "")}>
      <div className="alloc-row" title="From the random access settings" onClick={() => dispatch({ type: "SELECT_ALLOCATION", allocationId: open ? null : id })}>
        <span className="caret">{open ? "▾" : "▸"}</span>
        <span className="swatch" style={{ background: channelDef("PRACH").color }} />
        <span className="alloc-name">PRACH</span>
        <AllocSummary
          items={[
            isRedCap && "RedCap",
            [...new Set(spans.map((s) => s.occasion.format))].join("/"),
            spans.length > 1 && `${spans.length} occasions`,
            several(sent),
            spans.every((s) => s.continued) && `from #${spans[0].slot}`,
          ]}
        />
      </div>
      {open && (
        <div className="alloc-body">
          <div className="props">
            <PropGroup title="Preamble index (0–63)">
              {spans.length > 1 && (
                <Row label="All in this slot">
                  <NumberField className="prop-input" min={0} max={63} placeholder="various" value={sent.length > 1 ? "" : sent[0]} onChange={(v) => send(spans, v)} />
                </Row>
              )}
              {spans.map((span) => (
                <div key={span.id} className="prop-row">
                  <span className={"prop-key" + (spans.length > 1 && span.id === selectedAllocationId ? " chosen" : "")} ref={span.id === selectedAllocationId ? chosen : undefined}>
                    {span.continued ? `from #${span.slot}` : `sym ${symbol(span.from)}`} · RB {span.firstRb}–{span.firstRb + blocks - 1}
                  </span>
                  <span className="prop-val">
                    <NumberField className="prop-input" min={0} max={63} value={span.preambleIndex} onChange={(v) => send([span], v)} />
                  </span>
                </div>
              ))}
            </PropGroup>
            <PropGroup title={isRedCap ? "Random access of RedCap devices" : "Random access"}>
              <Row label="Settings">
                <button className="link-btn" type="button" onClick={onConfigure}>
                  Edit {isRedCap ? "RedCap devices" : "PRACH"}
                </button>
              </Row>
            </PropGroup>
          </div>
        </div>
      )}
    </li>
  );
}
