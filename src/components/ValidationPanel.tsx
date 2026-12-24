import { useState } from "react";
import type { Finding, ValidationReport } from "../domain/validate";
import { useStore } from "../state/store";

/**
 * Topbar status chip + drop-down list of configuration findings, grouped by the
 * FAPI PDU each one maps to.
 */
export function ValidationPanel({ report }: { report: ValidationReport }) {
  const { waveform, dispatch } = useStore();
  const [open, setOpen] = useState(false);

  if (!waveform) return null;

  const { errors, warnings, findings, generatable } = report;
  const label = errors > 0 ? `${errors} error${errors === 1 ? "" : "s"}` : warnings > 0 ? `${warnings} warning${warnings === 1 ? "" : "s"}` : "Valid";
  const tone = errors > 0 ? "err" : warnings > 0 ? "warn" : "ok";

  const byPdu = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = byPdu.get(f.pdu);
    if (list) list.push(f);
    else byPdu.set(f.pdu, [f]);
  }

  function goTo(f: Finding) {
    if (f.slotIndex == null) return;
    const slot = waveform!.slots.find((s) => s.index === f.slotIndex);
    if (!slot) return;
    dispatch({ type: "SELECT_SLOT", slotId: slot.id });
    if (f.allocationId) dispatch({ type: "SELECT_ALLOCATION", allocationId: f.allocationId });
    setOpen(false);
  }

  return (
    <div className="validation">
      <button
        className={"validation-chip " + tone}
        onClick={() => setOpen((v) => !v)}
        title={generatable ? "Configuration is complete and self-consistent" : "Configuration has errors"}
      >
        {tone === "ok" ? "✓" : tone === "warn" ? "▲" : "✕"} {label}
        {errors > 0 && warnings > 0 && <span className="muted"> · {warnings}w</span>}
      </button>

      {open && (
        <div className="validation-drop">
          <div className="validation-head">
            {findings.length === 0 ? (
              <span>No findings — every configured field is within range and self-consistent.</span>
            ) : (
              <span>
                {errors} error{errors === 1 ? "" : "s"} · {warnings} warning{warnings === 1 ? "" : "s"}
              </span>
            )}
            <button className="icon-btn" onClick={() => setOpen(false)} aria-label="Close">
              ✕
            </button>
          </div>
          <div className="validation-body">
            {[...byPdu.entries()].map(([pdu, list]) => (
              <div key={pdu} className="validation-group">
                <div className="validation-pdu">{pdu}</div>
                {list.map((f, i) => (
                  <button key={i} className={"validation-item " + f.severity} onClick={() => goTo(f)}>
                    <span className="validation-field">{f.field}</span>
                    <span className="validation-msg">
                      {f.unbuilt && <strong>Not built yet · </strong>}
                      {f.message}
                    </span>
                    {f.slotIndex != null && <span className="validation-loc">slot #{f.slotIndex}</span>}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
