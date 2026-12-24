import { channelDef, type ChannelAllocation, type Slot } from "../domain/types";
import { slotLabel } from "../domain/nr";
import { cceRange, pdcchPlace, usedCoresets } from "../domain/coresets";
import { dciFormat, grantLinks, pdcchInSlot, sendsTestBits } from "../domain/grants";
import { prachInSlot } from "../domain/prach";
import { siInstancesForSlot } from "../domain/si";
import { useStore } from "../state/store";
import { AllocationProperties } from "./AllocationProperties";
import { AllocSummary } from "./AllocSummary";
import { CoresetRow } from "./CoresetRow";
import { PrachNode } from "./PrachNode";
import { SiPdcch, SiPdsch } from "./SiPair";

/** Right pane: what is in the selected slot, as a tree. PDCCHs are under their CORESET, and what they schedule here under them. */
export function SlotInspector({ onOpenCoreset, onConfigurePrach, onConfigureRedCap }: {
  onOpenCoreset: (id: string) => void;
  onConfigurePrach: () => void;
  onConfigureRedCap: () => void;
}) {
  const { waveform, selectedSlot } = useStore();

  if (!waveform || !selectedSlot) {
    return (
      <div className="slot-inspector">
        <div className="pane-header">Slot contents</div>
        <p className="empty-hint">Select or add a slot to see its channels.</p>
      </div>
    );
  }

  const allocations = selectedSlot.allocations;

  const { config, bwps, si, ssb } = waveform;
  const coresets = usedCoresets(waveform, selectedSlot);
  const inCoresets = new Set(coresets.flatMap((c) => c.pdcchs));
  const severalParts = bwps.filter((b) => b.link === "DL").length > 1;
  // System information whose PDCCH was in an earlier slot.
  const siLater = siInstancesForSlot(config, si, ssb, selectedSlot.index).filter((inst) => !inst.inSlot.pdcch);

  const preambles = prachInSlot(waveform, selectedSlot.index);

  const parents = new Map(allocations.map((a) => [a, pdcchInSlot(waveform.slots, selectedSlot, a)]));
  const childrenOf = (pdcch: ChannelAllocation) => allocations.filter((a) => parents.get(a) === pdcch);
  const topLevel = allocations.filter((a) => !parents.get(a) && !inCoresets.has(a));

  return (
    <div className="slot-inspector">
      <div className="pane-header">
        Slot #{selectedSlot.index} · {slotLabel(waveform.config, selectedSlot.direction)}
      </div>
      {allocations.length + coresets.length + siLater.length + preambles.length === 0 && (
        <p className="empty-hint">No channels yet. Add one from the panel on the left.</p>
      )}

      <ul className="alloc-tree">
        {coresets.map((c) => (
          <li key={c.id}>
            <CoresetRow
              name={c.name}
              startRb={c.startRb}
              numRb={c.numRb}
              bwp={severalParts ? bwps.find((b) => b.id === c.bwpId)?.label : undefined}
              onOpen={() => onOpenCoreset(c.id)}
            />
            <ul className="alloc-children">
              {c.si.map((inst) => (
                <SiPdcch key={inst.key} slot={selectedSlot} inst={inst} />
              ))}
              {c.pdcchs.map((a) => (
                <AllocNode key={a.id} underCoreset slot={selectedSlot} alloc={a} childrenAllocs={childrenOf(a)} onOpenCoreset={onOpenCoreset} />
              ))}
            </ul>
          </li>
        ))}
        {siLater.map((inst) => (
          <SiPdsch key={inst.key} slot={selectedSlot} inst={inst} />
        ))}
        {topLevel.map((a) => (
          <AllocNode key={a.id} slot={selectedSlot} alloc={a} childrenAllocs={childrenOf(a)} onOpenCoreset={onOpenCoreset} />
        ))}
        {preambles.map((p) => (
          <PrachNode key={p.id} preambles={p} onConfigure={p.setup.isRedCap ? onConfigureRedCap : onConfigurePrach} />
        ))}
      </ul>
    </div>
  );
}

function AllocNode({
  slot,
  alloc,
  childrenAllocs,
  underCoreset,
  onOpenCoreset,
}: {
  slot: Slot;
  alloc: ChannelAllocation;
  childrenAllocs: ChannelAllocation[];
  /** Its CORESET is the line above. Without SIB1 there is no CORESET 0, and a PDCCH left there is on its own. */
  underCoreset?: boolean;
  onOpenCoreset: (id: string) => void;
}) {
  const { waveform, selectedAllocationId, dispatch } = useStore();
  const def = channelDef(alloc.type);
  const expanded = alloc.id === selectedAllocationId;
  // Two devices can have the same blocks, and then nothing else in the row tells them apart.
  const links = waveform && grantLinks(waveform.slots);
  const later = links?.by(slot, alloc).filter((g) => g.k > 0) ?? [];
  const from = links?.of(slot, alloc);
  const among = ["PDSCH", "PUSCH"].includes(alloc.type) && slot.allocations.filter((a) => a.type === alloc.type).length > 1;

  return (
    <li className={"alloc-node" + (expanded ? " expanded" : "")}>
      <div
        className="alloc-row"
        onClick={() => dispatch({ type: "SELECT_ALLOCATION", allocationId: expanded ? null : alloc.id })}
      >
        <span className="caret">{expanded ? "▾" : "▸"}</span>
        <span className="swatch" style={{ background: def.color }} />
        <span className="alloc-name">{def.label}</span>
        <AllocSummary
          items={[
            among && `RNTI ${alloc.params.rnti ?? 1}`,
            ...(alloc.type === "PDCCH"
              ? [underCoreset ? cceRange(alloc) : pdcchPlace(alloc), dciFormat(alloc)]
              : [`sym ${alloc.startSymbol}+${alloc.numSymbols}`, `RB ${alloc.startRb}+${alloc.numRb}`]),
            childrenAllocs.length > 0 && !sendsTestBits(alloc.params) && `${childrenAllocs.length} sched`,
            later.length > 0 && later.map((g) => `${g.data.type} in #${g.slot.index}`).join(", "),
            from && from.k > 0 && `from #${from.pdcchSlot.index}`,
            alloc.type === "PDSCH" && !from && !sendsTestBits(alloc.params) && "semi-persistent",
          ]}
        />
        <button
          className="alloc-del"
          title="Remove"
          onClick={(e) => {
            e.stopPropagation();
            dispatch({ type: "REMOVE_ALLOCATION", slotId: slot.id, allocationId: alloc.id });
          }}
        >
          ✕
        </button>
      </div>
      {expanded && (
        <div className="alloc-body">
          <AllocationProperties slot={slot} alloc={alloc} onOpenCoreset={onOpenCoreset} />
        </div>
      )}
      {childrenAllocs.length > 0 && (
        <ul className="alloc-children">
          {childrenAllocs.map((c) => (
            <AllocNode key={c.id} slot={slot} alloc={c} childrenAllocs={[]} onOpenCoreset={onOpenCoreset} />
          ))}
        </ul>
      )}
    </li>
  );
}
