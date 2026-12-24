import { channelDef } from "../domain/types";

/** The line of a CORESET, with its place on the carrier. What is in it, or can be, hangs under it. */
export function CoresetRow({ name, startRb, numRb, bwp, onOpen }: { name: string; startRb: number; numRb: number; bwp?: string; onOpen: () => void }) {
  return (
    <button className="tree-item" title={`Where PDCCHs in ${name} can be. Click to see or change it`} onClick={onOpen}>
      <span className="swatch coreset" style={{ background: channelDef("PDCCH").color }} />
      <span className="tree-item-label">{name}</span>
      <span className="tree-note">
        {bwp && `${bwp} · `}RB {startRb}–{startRb + numRb - 1}
      </span>
    </button>
  );
}
