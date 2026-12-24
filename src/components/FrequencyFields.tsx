import { usualUplink, type FrequencyInput, type Grid } from "./frequencyInput";

/** Where the carrier is, and with FDD where the uplink's is. */
export function FrequencyFields({ grid, value, disabled, onChange }: {
  grid: Grid;
  value: FrequencyInput;
  disabled?: boolean;
  onChange: (value: FrequencyInput) => void;
}) {
  const usual = usualUplink(grid, value.carrier);
  return (
    <>
      <label className="field">
        <span>{grid.duplexMode === "FDD" ? "Downlink frequency (MHz)" : "Carrier frequency (MHz)"}</span>
        <input
          type="number"
          step="any"
          value={value.carrier}
          disabled={disabled}
          title="Centre of the carrier"
          // An uplink on the downlink's frequency was never chosen. It does not stay behind.
          onChange={(e) => onChange({ carrier: e.target.value, uplink: value.uplink === value.carrier ? "" : value.uplink })}
        />
      </label>
      {grid.duplexMode === "FDD" && (
        <label className="field">
          <span>Uplink frequency (MHz)</span>
          <input
            type="number"
            step="any"
            value={value.uplink}
            disabled={disabled}
            placeholder={usual ? String(usual) : "as the downlink"}
            title="Centre of the uplink carrier. Left empty, it is where the band of the downlink has it. It has the downlink's bandwidth and offset from its own Point A."
            onChange={(e) => onChange({ ...value, uplink: e.target.value })}
          />
        </label>
      )}
    </>
  );
}
