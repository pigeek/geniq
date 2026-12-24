import type { TddPattern } from "../domain/nr";

/** The fields of one pattern of tdd-UL-DL-ConfigurationCommon (TS 38.213 §11.1). */
export function TddPatternFields({ pattern, periods, onPeriod, onChange }: {
  pattern: TddPattern;
  periods: number[];
  onPeriod: (periodicityMs: number) => void;
  onChange: (patch: Partial<TddPattern>) => void;
}) {
  const number = (label: string, key: keyof TddPattern, max?: number) => (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        min={0}
        max={max}
        value={pattern[key]}
        onChange={(e) => onChange({ [key]: Math.max(0, Number(e.target.value)) })}
      />
    </label>
  );
  return (
    <>
      <div className="field-row">
        <label className="field">
          <span>Periodicity (ms)</span>
          <select value={pattern.periodicityMs} onChange={(e) => onPeriod(Number(e.target.value))}>
            {periods.map((p) => (
              <option key={p} value={p}>
                {p} ms
              </option>
            ))}
          </select>
        </label>
        {number("DL slots", "nrofDownlinkSlots")}
        {number("UL slots", "nrofUplinkSlots")}
      </div>
      <div className="field-row">
        {number("DL symbols after them", "nrofDownlinkSymbols", 13)}
        {number("UL symbols before them", "nrofUplinkSymbols", 13)}
      </div>
    </>
  );
}
