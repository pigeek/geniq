import { useEffect, type ReactNode } from "react";

/**
 * The frame of every dialog. Its body scrolls and its buttons stay in sight. ✕, Esc and a press beside it close
 * it, unless there is no `onClose`: then it has to be finished or stopped first.
 */
export function Dialog({ title, wide, onClose, footer, children }: {
  title: string;
  wide?: boolean;
  onClose?: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // Esc also puts down the channel being placed on the grid. That is behind the dialog.
      e.stopPropagation();
      onClose?.();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    // Where the press starts decides: selecting text in a field may well end beside the dialog.
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={"modal" + (wide ? " wide" : "")} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-header">
          <h2>{title}</h2>
          {onClose && (
            <button className="icon-btn" onClick={onClose} aria-label="Close">
              ✕
            </button>
          )}
        </header>
        <div className="modal-body">{children}</div>
        <footer className="modal-footer">{footer}</footer>
      </div>
    </div>
  );
}

/** The buttons of a dialog for something that is on or off as a whole. */
export function OnOffButtons({ on, canTurnOn = true, onTurnOff, onSaveOff, onCancel, onSave }: {
  on: boolean;
  canTurnOn?: boolean;
  onTurnOff: () => void;
  /** For a dialog with settings that count while it is off too. */
  onSaveOff?: () => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <>
      {on && (
        <button className="btn ghost turn-off" onClick={onTurnOff}>
          Turn off
        </button>
      )}
      <button className="btn ghost" onClick={onCancel}>
        Cancel
      </button>
      {!on && onSaveOff && (
        <button className="btn ghost" onClick={onSaveOff}>
          Save, leave off
        </button>
      )}
      <button className="btn primary" disabled={!on && !canTurnOn} onClick={onSave}>
        {on ? "Save" : "Turn on"}
      </button>
    </>
  );
}
