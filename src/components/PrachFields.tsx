import { scsKhz, slotsPerFrame, type Mu } from "../domain/nr";
import {
  maxZeroCorrelationZone, onePerRbSet, prachOccasionsForSlot, prachTable, preambleOf, resolvePrach, shortSpacings, unusablePrachOccasions,
  type PrachConfig, type PrachSetup, type ShortSequenceLength,
} from "../domain/prach";
import type { Waveform } from "../domain/types";

const LENGTHS: ShortSequenceLength[] = [139, 571, 1151];

/** Numbers in a row as a range, others one by one. */
function list(values: number[]): string {
  const run = values.length > 3 && values.every((v, i) => v === values[0] + i);
  return run ? `${values[0]}–${values[values.length - 1]}` : values.join(", ");
}

/** The settings of random access, for an uplink bandwidth part. */
export function PrachFields({ waveform, prach: cfg, bwp: ulBwp, of, onChange }: {
  waveform: Waveform;
  /** Whose they are, where a dialog has more than these. */
  of?: string;
  onChange: (prach: PrachConfig) => void;
} & Pick<PrachSetup, "prach" | "bwp">) {
  const { config, slots } = waveform;
  const cell = { config, ssb: waveform.ssb, prach: { ...cfg, enabled: true } };
  const table = prachTable(config);
  const resolved = resolvePrach(config, cfg);
  const fr2 = config.carrierFreqMHz >= 24_250;
  const spacings = shortSpacings(config, cfg.sequenceLength);
  const lengths = LENGTHS.filter((length) => shortSpacings(config, length).length > 0);
  const maxZone = resolved?.long ? maxZeroCorrelationZone(cfg, resolved.format) : 15;

  // Over the waveform, or a frame if that is longer.
  const frame = Array.from({ length: Math.max(slots.length, slotsPerFrame(config.mu as Mu)) }, (_, i) => i);
  const count = (of: (slot: number) => number) => frame.reduce((n, slot) => n + of(slot), 0);
  const sent = resolved?.blocks ? count((slot) => prachOccasionsForSlot(cell, slot).length) : 0;
  const others = cfg.preambles ? count((slot) => prachOccasionsForSlot(cell, slot).filter((o) => preambleOf(cfg, slot, o) !== cfg.preambleIndex).length) : 0;
  const lost = resolved?.blocks ? count((slot) => unusablePrachOccasions(cell, slot)) : 0;

  const title = (what: string) => (of ? `${of}: ${what.toLowerCase()}` : what);
  const patch = (p: Partial<PrachConfig>) => onChange({ ...cfg, ...p });

  function setLength(sequenceLength: ShortSequenceLength) {
    const allowed = shortSpacings(config, sequenceLength);
    patch({ sequenceLength, scsKhz: allowed.includes(cfg.scsKhz) ? cfg.scsKhz : allowed[0] });
  }

  const number = (label: string, key: keyof PrachConfig, min: number, max: number) => (
    <label className="field">
      <span>
        {label} ({min}–{max})
      </span>
      <input type="number" min={min} max={max} value={cfg[key] as number} onChange={(e) => patch({ [key]: Number(e.target.value) })} />
    </label>
  );

  return (
    <>
      <fieldset className="tdd-block">
        <legend>{title("When")}</legend>
        <div className="field-row">
          {number("prach-ConfigurationIndex", "configurationIndex", 0, table.length - 1)}
          <label className="field">
            <span>Subcarrier spacing</span>
            <select
              value={resolved?.long ? resolved.spacing : cfg.scsKhz}
              disabled={resolved?.long}
              onChange={(e) => patch({ scsKhz: Number(e.target.value) })}
            >
              {[...new Set([...(resolved?.long ? [resolved.spacing] : spacings), ...(resolved?.long ? [] : [cfg.scsKhz])])].map((s) => (
                <option key={s} value={s}>
                  {s} kHz{resolved?.long || spacings.includes(s) ? "" : " (invalid)"}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Sequence length</span>
            <select
              value={resolved?.long ? 839 : cfg.sequenceLength}
              disabled={resolved?.long}
              onChange={(e) => setLength(Number(e.target.value) as ShortSequenceLength)}
            >
              {(resolved?.long ? [839] : lengths).map((length) => (
                <option key={length} value={length}>
                  {length}
                  {length === 139 || length === 839 ? "" : " (shared spectrum)"}
                </option>
              ))}
            </select>
          </label>
        </div>
        {resolved ? (
          <div className="hint">
            Format <strong>{resolved.format}</strong>, {fr2 ? "60 kHz slot" : "subframe"}{resolved.slots.length === 1 ? "" : "s"} {list(resolved.slots)} of{" "}
            {resolved.x === 1 ? "every frame" : `frames with SFN mod ${resolved.x} = ${list(resolved.y)}`}, from symbol{" "}
            {resolved.startingSymbol}
            {!resolved.long && `, ${resolved.prachSlots} PRACH slot${resolved.prachSlots > 1 ? "s" : ""} with ${resolved.occasions} occasion${resolved.occasions > 1 ? "s" : ""} each`}
            .
          </div>
        ) : (
          <div className="hint warn-hint">This index is not in the table for the carrier.</div>
        )}
        {resolved?.blocks && (
          <div className={"hint" + (sent === 0 ? " warn-hint" : "")}>
            {sent} preamble{sent === 1 ? "" : "s"} in {frame.length} slots.
            {lost > 0 && ` ${lost} more occasion${lost === 1 ? " meets" : "s meet"} downlink symbols or an SSB, so devices may not use ${lost === 1 ? "it" : "them"} (TS 38.213 §8.1).`}
          </div>
        )}
      </fieldset>

      <fieldset className="tdd-block">
        <legend>{title("Frequency and power")}</legend>
        <div className="field-row">
          {number("msg1-FrequencyStart", "msg1FrequencyStart", 0, Math.max(0, (ulBwp?.numRb ?? config.nRB) - 1))}
          <label className="field">
            <span>msg1-FDM</span>
            <select value={cfg.msg1Fdm} onChange={(e) => patch({ msg1Fdm: Number(e.target.value) as PrachConfig["msg1Fdm"] })}>
              {[1, 2, 4, 8].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Power per Hz over the SSS (dB)</span>
            <input
              type="number"
              step={0.5}
              value={cfg.powerControlOffsetSsDb}
              onChange={(e) => patch({ powerControlOffsetSsDb: Number(e.target.value) })}
            />
          </label>
        </div>
        <div className={"hint" + (resolved && !resolved.blocks ? " warn-hint" : "")}>
          {resolved?.blocks
            ? onePerRbSet(config, resolved)
              ? `${cfg.msg1Fdm} × ${resolved.blocks} RB, one in each RB set, from its RB ${cfg.msg1FrequencyStart} on (TS 38.211 §5.3.2)`
              : `${cfg.msg1Fdm} × ${resolved.blocks} RB = ${cfg.msg1Fdm * resolved.blocks} RB from RB ${cfg.msg1FrequencyStart}` +
                (ulBwp ? ` of the uplink bandwidth part's ${ulBwp.numRb}` : "")
            : resolved && `A preamble at ${resolved.spacing} kHz does not go with a carrier at ${scsKhz(config.mu as Mu)} kHz.`}
        </div>
      </fieldset>

      <fieldset className="tdd-block">
        <legend>{title("Preamble")}</legend>
        <div className="field-row">
          {number("prach-RootSequenceIndex", "rootSequenceIndex", 0, (resolved?.sequenceLength ?? 839) - 2)}
          {number("zeroCorrelationZoneConfig", "zeroCorrelationZoneConfig", 0, maxZone)}
        </div>
        <div className="field-row">
          <label className="field">
            <span>restrictedSetConfig</span>
            <select
              value={cfg.restrictedSetConfig}
              onChange={(e) => patch({ restrictedSetConfig: e.target.value as PrachConfig["restrictedSetConfig"] })}
            >
              <option value="unrestricted">unrestrictedSet</option>
              <option value="typeA">restrictedSetTypeA{resolved?.long ? "" : " (long preambles only)"}</option>
              <option value="typeB">restrictedSetTypeB{resolved?.long ? "" : " (long preambles only)"}</option>
            </select>
          </label>
          {number("Preamble index", "preambleIndex", 0, 63)}
        </div>
        <div className="hint">
          {others === 0
            ? "It is sent on every occasion. In the contents of a slot, its occasions can have others."
            : `It is sent on every occasion but ${others}, which ha${others === 1 ? "s another" : "ve others"}, set in the contents of ${others === 1 ? "its slot" : "their slots"}. `}
          {others > 0 && (
            <button className="link-btn" type="button" onClick={() => patch({ preambles: undefined })}>
              Send it on all
            </button>
          )}
        </div>
      </fieldset>
    </>
  );
}
