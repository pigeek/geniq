import { useState } from "react";
import { prachSetups, type PrachConfig } from "../domain/prach";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";
import { PrachFields } from "./PrachFields";

export function PrachDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [cfg, setCfg] = useState<PrachConfig>(() => waveform!.prach);
  if (!waveform) return null;

  function save(enabled: boolean) {
    dispatch({ type: "SET_PRACH", prach: { ...cfg, enabled } });
    onClose();
  }

  return (
    <Dialog
      title="PRACH"
      wide
      onClose={onClose}
      footer={
        <OnOffButtons on={waveform.prach.enabled} onTurnOff={() => save(false)} onCancel={onClose} onSave={() => save(true)} />
      }
    >
      <div className="hint">
        Preambles are <strong>derived</strong> from prach-ConfigurationIndex (TS 38.211 §6.3.3.2), not placed by hand. One is
        sent on every occasion devices may use.
        {waveform.config.redCap && " RedCap devices can have settings of their own, under “RedCap devices”."}
      </div>

      <PrachFields waveform={waveform} prach={cfg} bwp={prachSetups(waveform)[0].bwp} onChange={setCfg} />
    </Dialog>
  );
}
