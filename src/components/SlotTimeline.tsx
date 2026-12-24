import { useEffect, useRef, useState } from "react";
import {
  DIRECTION_COLOR,
  slotLabel,
  tddPeriodSlots,
  slotsPerFrame,
  slotsPerSubframe,
  symbolsPerSlot,
} from "../domain/nr";
import { cellSsbs, ssbExtent, ssbSpansForSlot } from "../domain/ssb";
import { anySiWindowCoversSlot, hasSiInSlot, type SiConfig } from "../domain/si";
import type { Bwp } from "../domain/carrier";
import { grantLinks } from "../domain/grants";
import { slotOccupancy } from "../domain/occupancy";
import { rbRuns } from "../domain/vrb";
import { channelDef, drawOrder, type Slot, type WaveformConfig } from "../domain/types";
import { useStore } from "../state/store";
import type { SsbConfig } from "../domain/ssb";

interface Thumbnail {
  slot: Slot;
  slots?: Slot[];
  config: WaveformConfig;
  bwps: Bwp[];
  ssb: SsbConfig;
  si: SiConfig;
}

/** A slot's picture, there only while its card is in sight or close: a canvas for each of 1600 slots makes WebKit crash. */
function SlotThumbnail(picture: Thumbnail) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const place = ref.current!;
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: place.closest(".timeline-track"),
      rootMargin: "0px 600px",
    });
    observer.observe(place);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="thumb" ref={ref}>
      {near && <SlotPicture {...picture} />}
    </div>
  );
}

function SlotPicture({ slot, slots, config, bwps, ssb, si }: Thumbnail) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const numSymbols = symbolsPerSlot(config.cyclicPrefix);
    const numSub = config.nRB * 12;
    ctx.fillStyle = "#0d1117";
    ctx.fillRect(0, 0, w, h);

    const symW = w / numSymbols;
    const yForSub = (sub: number) => h - (sub / numSub) * h;
    const { allocations, piecesOf, sentRbsOf } = slotOccupancy(config, bwps, slot, si, ssb, slots);
    for (const a of drawOrder(allocations)) {
      // Of a CORESET, what its PDCCH is on stands out.
      const parts = piecesOf(a).map((piece) => ({ ...piece, color: channelDef(a.type).color + (a.type === "PDCCH" ? "55" : "dd") }));
      if (a.type === "PDCCH") parts.push({ ...parts[0], rbs: sentRbsOf(a), color: channelDef(a.type).color + "dd" });
      for (const { startSymbol, numSymbols: length, rbs, color } of parts) {
        ctx.fillStyle = color;
        for (const [rb, count] of rbRuns(rbs)) {
          ctx.fillRect(startSymbol * symW, yForSub((rb + count) * 12), length * symW, ((count * 12) / numSub) * h);
        }
      }
    }
    for (const one of cellSsbs(config, ssb)) {
      const { first, count } = ssbExtent(config, one);
      for (const { from, to } of ssbSpansForSlot(config, one, slot.index)) {
        const x = from * symW;
        const rw = (to - from) * symW;
        const yTop = yForSub(first + count);
        const rh = (count / numSub) * h;
        ctx.fillStyle = "#a855f7ee";
        ctx.fillRect(x, yTop, rw, rh);
      }
    }
  }, [slot, slots, config, bwps, ssb, si]);

  return <canvas ref={ref} />;
}

export function SlotTimeline() {
  const { waveform, selectedSlotId, clipboard, dispatch } = useStore();
  const trackRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [customCount, setCustomCount] = useState(10);
  const [jump, setJump] = useState("");
  if (!waveform) return null;
  const { config, slots } = waveform;

  const perFrame = slotsPerFrame(config.mu);
  const perSubframe = slotsPerSubframe(config.mu);
  const perPeriod = config.duplexMode === "TDD" ? tddPeriodSlots(config) : perFrame;
  const durationMs = slots.length / perSubframe;
  const frames = slots.length / perFrame;

  function addN(count: number) {
    dispatch({ type: "ADD_SLOTS", count });
    setMenuOpen(false);
  }

  function goToSlot(n: number) {
    const target = slots.find((s) => s.index === n);
    if (!target) return;
    dispatch({ type: "SELECT_SLOT", slotId: target.id });
    trackRef.current?.querySelector(`[data-idx="${n}"]`)?.scrollIntoView({ inline: "center", block: "nearest" });
  }

  return (
    <div className="timeline">
      <div className="timeline-header">
        <div className="timeline-tools">
          <span>Timeline</span>
          <div className="add-wrap">
            <button className="toggle-btn" onClick={() => setMenuOpen((v) => !v)}>
              + Add slots ▾
            </button>
            {menuOpen && (
              <div className="add-menu" onMouseLeave={() => setMenuOpen(false)}>
                <button onClick={() => addN(1)}>+ 1 slot</button>
                <button onClick={() => addN(perFrame)}>+ 1 frame ({perFrame} slots)</button>
                {config.duplexMode === "TDD" && (
                  <button onClick={() => addN(perPeriod)}>+ 1 TDD period ({perPeriod} slots)</button>
                )}
                <button onClick={() => addN(perFrame * 8)}>+ 8 frames ({perFrame * 8} slots)</button>
                <div className="add-menu-custom">
                  <input
                    type="number"
                    min={1}
                    max={4096}
                    value={customCount}
                    onChange={(e) => setCustomCount(Math.max(1, Math.min(4096, Number(e.target.value))))}
                  />
                  <button onClick={() => addN(customCount)}>Add N</button>
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="timeline-tools">
          {slots.length > 0 && (
            <form
              className="jump-form"
              onSubmit={(e) => {
                e.preventDefault();
                const n = Number(jump);
                if (!isNaN(n)) goToSlot(n);
              }}
            >
              <input
                className="jump-input"
                type="number"
                min={0}
                max={Math.max(0, slots.length - 1)}
                placeholder="go to #"
                value={jump}
                onChange={(e) => setJump(e.target.value)}
              />
            </form>
          )}
          <span className="muted">
            {slots.length} slot{slots.length === 1 ? "" : "s"} · {durationMs.toFixed(2)} ms · {frames.toFixed(2)} frame{frames === 1 ? "" : "s"}
          </span>
        </div>
      </div>

      <div className="timeline-track" ref={trackRef}>
        {slots.map((slot) => {
          const frameStart = slot.index % perFrame === 0;
          const siHere = hasSiInSlot(config, waveform.si, waveform.ssb, slot.index);
          const inSiWindow = anySiWindowCoversSlot(config, waveform.si, slot.index);
          return (
            <div
              key={slot.id}
              data-idx={slot.index}
              className={
                "slot-card" +
                (slot.id === selectedSlotId ? " selected" : "") +
                (frameStart ? " frame-start" : "") +
                (inSiWindow ? " in-si-window" : "")
              }
              onClick={() => dispatch({ type: "SELECT_SLOT", slotId: slot.id })}
            >
              <div className="slot-card-head">
                <span className="slot-idx">#{slot.index}</span>
                {frameStart && <span className="frame-tag">F{slot.index / perFrame}</span>}
                {siHere && <span className="si-tag" title="System information transmitted here">SI</span>}
                <span
                  className="slot-dir-badge"
                  style={{ background: DIRECTION_COLOR[slot.direction] }}
                  title={slotLabel(config, slot.direction)}
                >
                  {config.duplexMode === "FDD" ? "FDD" : slot.direction}
                </span>
                <button
                  className="slot-del"
                  title="Delete slot"
                  onClick={(e) => {
                    e.stopPropagation();
                    dispatch({ type: "REMOVE_SLOT", slotId: slot.id });
                  }}
                >
                  ✕
                </button>
              </div>
              <SlotThumbnail
                slot={slot}
                // Only a slot that an earlier one schedules is drawn again when another slot changes.
                slots={slot.allocations.some((a) => (grantLinks(slots).of(slot, a)?.k ?? 0) > 0) ? slots : undefined}
                config={config}
                bwps={waveform.bwps}
                ssb={waveform.ssb}
                si={waveform.si}
              />
              <div className="slot-card-foot">
                <span>{slot.allocations.length} ch</span>
                <span className="slot-actions">
                  <button
                    title="Copy this slot's channels"
                    onClick={(e) => {
                      e.stopPropagation();
                      dispatch({ type: "COPY_SLOT", slotId: slot.id });
                    }}
                  >
                    copy
                  </button>
                  <button
                    title={clipboard ? "Replace this slot's channels with the copied ones" : "Nothing copied yet"}
                    disabled={!clipboard}
                    onClick={(e) => {
                      e.stopPropagation();
                      dispatch({ type: "PASTE_SLOT", slotId: slot.id });
                    }}
                  >
                    paste
                  </button>
                  {slot.allocations.length > 0 && (
                    <button
                      title={`Repeat this slot's channels in every ${perPeriod}th slot after it, once per ${config.duplexMode === "TDD" ? "TDD period" : "frame"}`}
                      disabled={slot.index + perPeriod >= slots.length}
                      onClick={(e) => {
                        e.stopPropagation();
                        dispatch({ type: "FILL_PATTERN", fromSlotId: slot.id, everyNSlots: perPeriod });
                      }}
                    >
                      fill
                    </button>
                  )}
                </span>
              </div>
            </div>
          );
        })}

        <button className="slot-add" onClick={() => addN(1)} title="Add one slot">
          <span className="plus">+</span>
          <span className="slot-add-label">Add slot</span>
        </button>
      </div>
    </div>
  );
}
