import { useState } from "react";
import { coresetChoices, coresetName } from "../domain/coresets";
import { slotsPerSubframe, symbolsPerSlot } from "../domain/nr";
import { groupsOf, OCCASION_COUNTS, parseBlocks, patternAround, patternProblems, type RateMatchGroup, type RateMatchPattern } from "../domain/rateMatch";
import { ssbBlockedRbs } from "../domain/ssb";
import { validateRateMatch } from "../domain/validate";
import { uid } from "../state/ids";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";
import { RntiList } from "./RntiList";

/** Blocks that devices were told to keep free of their data: rate-match patterns. */
export function RateMatchDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [patterns, setPatterns] = useState<RateMatchPattern[]>(() => waveform!.config.rateMatchPatterns ?? []);
  if (!waveform) return null;

  const { config, bwps, ssb } = waveform;
  const nSym = symbolsPerSlot(config.cyclicPrefix);
  const perMs = slotsPerSubframe(config.mu);
  const coresets = coresetChoices(waveform);
  const downlink = bwps.filter((b) => b.link === "DL");
  const change = (id: string, p: Partial<RateMatchPattern>) => setPatterns((all) => all.map((x) => (x.id === id ? { ...x, ...p } : x)));
  const plain = (): RateMatchPattern => ({ id: uid("rm"), blocks: `0-${Math.min(config.nRB, 6) - 1}`, symbols: "1".repeat(nSym), occasions: "1" });
  const save = (rateMatchPatterns: RateMatchPattern[]) => {
    dispatch({ type: "SET_RATE_MATCH", rateMatchPatterns });
    onClose();
  };

  // SSBs that only RedCap devices are told of, and that nothing keeps the others' data off yet.
  const around = ssb.enabled
    ? (config.redCap?.ssbs ?? []).flatMap((own) => {
        const one = { ...ssb, ...own, periodicityMs: own.periodicityMs ?? ssb.periodicityMs };
        const { startRb, numRb } = ssbBlockedRbs(config, one);
        const covered = patterns.some((p) => parseBlocks(p.blocks)?.some(([first, n]) => first <= startRb && first + n >= startRb + numRb));
        return covered ? [] : [{ one, label: bwps.find((b) => b.id === own.bwpId)?.label ?? "" }];
      })
    : [];
  const tooMany = validateRateMatch({ ...waveform, config: { ...config, rateMatchPatterns: patterns } }).filter((f) => f.field === "rateMatchPatternToAddModList");

  return (
    <Dialog
      title="Reserved blocks"
      wide
      onClose={onClose}
      footer={
        <OnOffButtons
          on={Boolean(config.rateMatchPatterns?.length)}
          canTurnOn={patterns.length > 0}
          onTurnOff={() => save([])}
          onCancel={onClose}
          onSave={() => save(patterns)}
        />
      }
    >
      <div className="hint">
        Blocks that devices are told to keep free (RateMatchPattern, TS 38.214 §5.1.4.1). Their PDSCHs go around them, so something else
        can be sent there: an SSB for RedCap devices, a PRS, or data for others. Paging, random access responses and system information do not
        know of them.
      </div>

      {patterns.map((p, i) => {
        const slots = p.symbols.length > nSym ? 2 : 1;
        const flip = (bits: string, at: number) => [...bits].map((bit, n) => (n === at ? (bit === "1" ? "0" : "1") : bit)).join("");
        const resize = (bits: string, length: number) => Array.from({ length }, (_, n) => bits[n % bits.length] ?? "1").join("");
        const fits = (count: number, over: number) => {
          const ms = (count * over) / perMs;
          return ms <= 40 && Number.isInteger(40 / ms);
        };
        const { coresetId } = p;
        const problems = patternProblems(config, bwps, coresets, p);
        return (
          <fieldset key={p.id} className="tdd-block">
            <legend>Reserved blocks {i + 1}</legend>
            <div className="field-row">
              <label className="field">
                <span>What</span>
                <select value={coresetId ?? ""} onChange={(e) => change(p.id, { coresetId: e.target.value || undefined })}>
                  <option value="">Blocks</option>
                  {coresets.map((c) => (
                    <option key={c.id} value={c.id}>
                      {coresetName(c.params)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" title="A device has four of them at most for the cell, and four for each bandwidth part">
                <span>Given for</span>
                <select value={p.bwpId ?? ""} onChange={(e) => change(p.id, { bwpId: e.target.value || undefined })}>
                  <option value="">The whole cell</option>
                  {downlink.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" style={{ flex: 1.3 }}>
                <span>Known to</span>
                <select
                  value={Array.isArray(p.devices) ? "rntis" : (p.devices ?? "all")}
                  onChange={(e) => {
                    const who = e.target.value;
                    change(p.id, { devices: who === "all" ? undefined : who === "normal" || who === "redcap" ? who : [1] });
                  }}
                >
                  <option value="all">All devices</option>
                  {(config.redCap || p.devices === "normal") && <option value="normal">Normal devices</option>}
                  {(config.redCap || p.devices === "redcap") && <option value="redcap">RedCap devices</option>}
                  <option value="rntis">Some RNTIs</option>
                </select>
              </label>
              {Array.isArray(p.devices) && (
                <label className="field">
                  <span>RNTIs</span>
                  <RntiList rntis={p.devices} onChange={(devices) => change(p.id, { devices })} />
                </label>
              )}
              <label className="field" title="In a group, the DCI of each PDSCH says whether it counts: “Reserved blocks it avoids” in the PDSCH">
                <span>Counts</span>
                <select
                  value={p.groups?.join(" ") ?? ""}
                  onChange={(e) => change(p.id, { groups: e.target.value ? (e.target.value.split(" ").map(Number) as RateMatchGroup[]) : undefined })}
                >
                  <option value="">Always</option>
                  <option value="1">With group 1</option>
                  <option value="2">With group 2</option>
                  <option value="1 2">With either group</option>
                </select>
              </label>
              <button className="btn ghost sm" type="button" onClick={() => setPatterns((all) => all.filter((x) => x.id !== p.id))}>
                Remove
              </button>
            </div>
            {coresetId !== undefined ? (
              <div className="hint">
                All of the CORESET, wherever a PDCCH is in it. This goes before the CORESET’s own “PDSCH avoids all of it”. Where it does not count, a PDSCH keeps off
                its own PDCCH only.
              </div>
            ) : (
              <>
                <div className="field-row">
                  <label className="field">
                    <span>RBs (in carrier), such as 0-19, 40</span>
                    <input value={p.blocks} onChange={(e) => change(p.id, { blocks: e.target.value })} />
                  </label>
                  <label className="field">
                    <span>Symbols of</span>
                    <select
                      value={slots}
                      onChange={(e) => {
                        const over = Number(e.target.value);
                        const count = fits(p.occasions.length, over) ? p.occasions.length : 1;
                        change(p.id, { symbols: resize(p.symbols, over * nSym), occasions: resize(p.occasions, count) });
                      }}
                    >
                      <option value={1}>one slot</option>
                      <option value={2}>two slots</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Period</span>
                    <select value={p.occasions.length} onChange={(e) => change(p.id, { occasions: resize(p.occasions, Number(e.target.value)) })}>
                      {OCCASION_COUNTS.filter((n) => fits(n, slots) || n === p.occasions.length).map((n) => (
                        <option key={n} value={n}>
                          {n * slots} slot{n * slots > 1 ? "s" : ""} ({(n * slots) / perMs} ms)
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <Bits label={`Symbols${slots > 1 ? " of the two slots" : ""}. Click to reserve or free one`} name="Symbol" bits={p.symbols} per={nSym} onFlip={(n) => change(p.id, { symbols: flip(p.symbols, n) })} />
                {p.occasions.length > 1 && (
                  <Bits
                    label={slots > 1 ? "Which pairs of slots of the period, counted from SFN 0" : "Which slots of the period, counted from SFN 0"}
                    name={slots > 1 ? "Pair of slots" : "Slot"} bits={p.occasions} per={20} onFlip={(n) => change(p.id, { occasions: flip(p.occasions, n) })}
                  />
                )}
              </>
            )}
            {problems.map(({ message }) => (
              <div key={message} className="hint warn-hint">
                {message}
              </div>
            ))}
          </fieldset>
        );
      })}

      {tooMany.map(({ message }) => (
        <div key={message} className="hint warn-hint">
          {message}
        </div>
      ))}
      {groupsOf(patterns).length > 0 && (
        <div className="hint">
          Each PDSCH has “Reserved blocks it avoids” for the groups. Its DCI says so in {groupsOf(patterns).length === 1 ? "one bit" : "two bits"}; DCI format 1_0 cannot, and then all of them count.
        </div>
      )}
      <div className="field-row">
        <button className="btn ghost sm" type="button" onClick={() => setPatterns((all) => [...all, plain()])}>
          + Reserved blocks
        </button>
        {around.map(({ one, label }) => (
          <button
            key={one.bwpId}
            className="btn ghost sm"
            type="button"
            onClick={() => {
              const own = patternAround(config, one, uid("rm"));
              if (own) setPatterns((all) => [...all, own]);
            }}
          >
            + Around the SSB of “{label}”
          </button>
        ))}
      </div>
    </Dialog>
  );
}

/** Bits to click on, so many in a row. */
function Bits({ label, name, bits, per, onFlip }: { label: string; name: string; bits: string; per: number; onFlip: (n: number) => void }) {
  const rows = Array.from({ length: Math.ceil(bits.length / per) }, (_, i) => bits.slice(i * per, (i + 1) * per));
  return (
    <div className="field">
      <span>{label}</span>
      {rows.map((row, r) => (
        <div key={r} className="rb-groups numbered">
          {[...row].map((bit, n) => (
            <button
              key={n}
              type="button"
              className={bit === "1" ? "on" : undefined}
              aria-pressed={bit === "1"}
              aria-label={`${name} ${r * per + n}`}
              onClick={() => onFlip(r * per + n)}
            >
              {name === "Symbol" ? n : r * per + n}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
