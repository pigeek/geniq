import { useEffect, useMemo, useRef, useState } from "react";
import { DIRECTION_COLOR, slotFormat, symbolsPerSlot } from "../domain/nr";
import { dragged, isFixedFootprint, resizable, resolveAllocation, symbolWindow } from "../domain/constraints";
import { patternsInSlot } from "../domain/rateMatch";
import { cellSsbs, ssbExtent, ssbLabel, ssbSpansForSlot, type SsbConfig } from "../domain/ssb";
import { coreset0Bwp, siInstancesForSlot, siTemplateOf, type SiConfig, type SiTemplate } from "../domain/si";
import { draggedSi } from "../domain/sib1";
import { slotOccupancy, withDmrsPlaced } from "../domain/occupancy";
import { rbRuns } from "../domain/vrb";
import { isPrachSelected, prachInSlot } from "../domain/prach";
import { bwpForAllocation, bwpInUse, type Bwp } from "../domain/carrier";
import { reGroupsForSlot, RE_KIND_COLOR, RE_KIND_LABEL, type ReKind } from "../domain/reMap";
import { channelDef, drawOrder, type ChannelAllocation, type ChannelType, type Slot, type WaveformConfig } from "../domain/types";
import { useStore, type Placement } from "../state/store";

const AXIS_LEFT = 48;
const AXIS_BOTTOM = 32;
const PAD = 12;
/** How near to an edge, in px, one takes hold of it: outside the channel, and inside, where a small one leaves room to be moved. */
const EDGE = 6;
const EDGE_INSIDE = 10;
/** Pixels of wheel that make one step. A notch of a mouse wheel is more, a trackpad sends many small ones. */
const WHEEL_STEP = 40;
const EMPTY_BWPS: Bwp[] = [];

interface Geom {
  plotX: number;
  plotY: number;
  plotW: number;
  plotH: number;
  symW: number;
  reH: number;
  rbH: number;
  numSymbols: number;
  nRB: number;
  /** First RB shown on the frequency axis, and how many. */
  viewRb0: number;
  viewRbCount: number;
}

/** Visible frequency window, in carrier RBs. */
interface View {
  rb0: number;
  count: number;
}

/** Per-RE detail is drawn once a subcarrier is at least this tall, in px. */
const RE_DETAIL_PX = 2.5;
/** Channels that leave some resource elements of their rectangle to others. */
const COMBS: ReadonlySet<ChannelType> = new Set<ChannelType>(["CSI-RS", "PRS", "SRS"]);

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Edges = { left: boolean; right: boolean; top: boolean; bottom: boolean };

interface Hit {
  id: string;
  type: ChannelType;
  /** From the settings of system information or random access, and not one of the slot's own. */
  derived: boolean;
  rect: Rect;
  rbs?: Set<number>;
}

type Drag =
  | { mode: "move"; id: string; offSym: number; offRb: number }
  | { mode: "resize"; id: string; edges: Edges; origin: ChannelAllocation }
  /** System information: its place is in the settings, which are as `template` when the drag begins. */
  | { mode: "si"; key: string; edges: Edges | null; origin: ChannelAllocation; template: SiTemplate; offSym: number; offRb: number }
  | { mode: "draw"; startSym: number; startRb: number }
  | { mode: "stamp" };

export function ResourceGrid({ slot: whole }: { slot: Slot }) {
  const { waveform, selectedAllocationId, activeBrush, activeBwps, dispatch } = useStore();
  // With FDD the links are on different carriers at the same time, so the grid shows one of them: that of
  // what is being placed or edited, or else the one last asked for.
  const [chosenLink, setChosenLink] = useState<"DL" | "UL">("DL");
  // SIB1 and SI messages follow from their settings, but are selected and resized like other channels.
  const instances = useMemo(
    () => (waveform ? siInstancesForSlot(waveform.config, waveform.si, waveform.ssb, whole.index) : []),
    [waveform, whole.index],
  );
  const siSelected = instances.some(({ pdcch, pdsch }) => [pdcch.id, pdsch.id].includes(selectedAllocationId ?? ""));
  const preambles = useMemo(() => (waveform ? prachInSlot(waveform, whole.index) : []), [waveform, whole.index]);
  const prachSelected = preambles.some(({ id }) => isPrachSelected(id, selectedAllocationId));
  const inHand = activeBrush ?? (siSelected ? "PDSCH" : prachSelected ? "PRACH" : whole.allocations.find((a) => a.id === selectedAllocationId)?.type);
  const link = waveform?.config.duplexMode !== "FDD" ? null : inHand ? channelDef(inHand).link : chosenLink;
  const slot = useMemo(
    () => (link ? { ...whole, allocations: whole.allocations.filter((a) => channelDef(a.type).link === link) } : whole),
    [whole, link],
  );
  const ssb = link === "UL" ? undefined : waveform?.ssb;
  const si = link === "UL" ? undefined : waveform?.si;
  const bwps = waveform?.bwps ?? EMPTY_BWPS;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const geomRef = useRef<Geom | null>(null);
  /** Of a PDCCH also the blocks it is on, as several can be in one CORESET. */
  const hitRef = useRef<Hit[]>([]);
  const dragRef = useRef<Drag | null>(null);
  /** Where the pointer went down, and what a click there selects if what is selected already is in the way of it. */
  const pressRef = useRef<{ px: number; py: number; below?: string } | null>(null);
  const movedRef = useRef(false);
  const [draft, setDraftState] = useState<Placement | null>(null);
  const draftRef = useRef<Placement | null>(null);
  const [view, setView] = useState<View | null>(null);
  const wheelRef = useRef(0);
  // Whether the last draw was fine-grained enough for per-RE rendering. Kept in
  // state (not read off geomRef during render) so the legend re-renders with it.
  const [detail, setDetail] = useState(false);
  // Keep state (for redraw) and ref (for synchronous reads in pointerup) in sync.
  const setDraft = (d: Placement | null) => {
    draftRef.current = d;
    setDraftState(d);
  };

  const config = waveform?.config;

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !config) return;

    const numSymbols = symbolsPerSlot(config.cyclicPrefix);
    // Frequency viewport: the whole carrier unless the user has zoomed in.
    const viewRb0 = view ? Math.max(0, Math.min(view.rb0, config.nRB - 1)) : 0;
    const viewRbCount = view ? Math.max(1, Math.min(view.count, config.nRB - viewRb0)) : config.nRB;
    const numSub = viewRbCount * 12;

    function draw() {
      const dpr = window.devicePixelRatio || 1;
      const cw = wrap!.clientWidth;
      const ch = wrap!.clientHeight;
      canvas!.width = cw * dpr;
      canvas!.height = ch * dpr;
      canvas!.style.width = `${cw}px`;
      canvas!.style.height = `${ch}px`;
      const ctx = canvas!.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);

      const plotX = AXIS_LEFT;
      const plotY = PAD;
      const plotW = cw - AXIS_LEFT - PAD;
      const plotH = ch - AXIS_BOTTOM - PAD;
      if (plotW <= 0 || plotH <= 0) return;

      const symW = plotW / numSymbols;
      const reH = plotH / numSub;
      const rbH = reH * 12;
      geomRef.current = {
        plotX, plotY, plotW, plotH, symW, reH, rbH, numSymbols,
        nRB: config!.nRB, viewRb0, viewRbCount,
      };

      // Subcarrier indices are carrier-absolute; the axis shows only the viewport.
      const sub0 = viewRb0 * 12;
      const yForSub = (sub: number) => plotY + plotH - (sub - sub0) * reH;

      // Background
      ctx.fillStyle = "#0d1117";
      ctx.fillRect(plotX, plotY, plotW, plotH);

      // Direction tint + special-slot DL/guard/UL split
      const tint = DIRECTION_COLOR[link === "UL" ? "U" : slot.direction];
      ctx.fillStyle = tint + "12";
      ctx.fillRect(plotX, plotY, plotW, plotH);
      if (slot.direction === "S") {
        const { downlink: nDL, uplink: nUL } = slotFormat(config!, slot.index);
        ctx.fillStyle = DIRECTION_COLOR.D + "1f";
        ctx.fillRect(plotX, plotY, nDL * symW, plotH);
        ctx.fillStyle = DIRECTION_COLOR.U + "1f";
        ctx.fillRect(plotX + (numSymbols - nUL) * symW, plotY, nUL * symW, plotH);
      }

      // Highlight the region where the armed brush may be placed.
      if (activeBrush) {
        const win = symbolWindow(config!, slot, activeBrush);
        // Dim everything, then re-light the allowed columns.
        ctx.fillStyle = "rgba(6,9,14,0.55)";
        ctx.fillRect(plotX, plotY, plotW, plotH);
        if (win) {
          const [ws, we] = win;
          const color = channelDef(activeBrush).color;
          ctx.fillStyle = color + "22";
          ctx.fillRect(plotX + ws * symW, plotY, (we - ws) * symW, plotH);
          ctx.strokeStyle = color + "aa";
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          ctx.strokeRect(plotX + ws * symW + 0.5, plotY + 0.5, (we - ws) * symW - 1, plotH - 1);
          ctx.setLineDash([]);
        }
      }

      // Everything below is clipped to the plot rectangle: when the frequency
      // axis is zoomed, allocations extend beyond the visible RB window and
      // would otherwise paint over the axes.
      ctx.save();
      ctx.beginPath();
      ctx.rect(plotX, plotY, plotW, plotH);
      ctx.clip();

      // Allocations, back-to-front (control/RS drawn over data — data is
      // rate-matched around them, e.g. PDSCH around its PDCCH's CORESET).
      // Derived system-information (SIB) pairs are merged in as read-only.
      // Bandwidth-part bands, drawn under the allocations so the frequency
      // region each channel is confined to is visible.
      for (const b of bwps) {
        const spansCarrier = b.startRb === 0 && b.numRb === config!.nRB;
        if (spansCarrier || (link && b.link !== link)) continue; // nothing to distinguish
        const yTop = yForSub((b.startRb + b.numRb) * 12);
        const h = b.numRb * 12 * reH;
        const active = b === bwpInUse(bwps, activeBwps, b.link);
        ctx.strokeStyle = active ? "#e2e8f0aa" : "#64748b66";
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = 1;
        ctx.strokeRect(plotX + 0.5, yTop + 0.5, plotW - 1, h - 1);
        ctx.setLineDash([]);
        if (h > 12) {
          ctx.fillStyle = active ? "#e2e8f0cc" : "#94a3b899";
          ctx.font = "600 9px system-ui, sans-serif";
          ctx.textAlign = "right";
          ctx.textBaseline = "top";
          ctx.fillText(b.label, plotX + plotW - 4, yTop + 2);
          ctx.textAlign = "left";
        }
      }

      const { allocations, sentRbsOf, piecesOf, rectOf } = slotOccupancy(config!, bwps, slot, si, ssb, waveform!.slots);
      hitRef.current = [];
      const reDetail = reH >= RE_DETAIL_PX;
      setDetail(reDetail);
      // What is selected is on top of its like, so that its edges can be seen and pulled at.
      const inFront = (a: ChannelAllocation) => Number(a.id === selectedAllocationId);
      for (const a of drawOrder([...allocations].sort((x, y) => inFront(x) - inFront(y)))) {
        const def = channelDef(a.type);
        // Allocation frequency is BWP-relative; the axis is the carrier.
        const car = rectOf(a);
        const x = plotX + a.startSymbol * symW;
        const w = a.numSymbols * symW;
        const yTop = yForSub(car.startRb * 12 + car.numRb * 12);
        const h = car.numRb * 12 * reH;
        const sent = a.type === "PDCCH" ? sentRbsOf(a) : undefined;
        hitRef.current.push({ id: a.id, type: a.type, derived: a.readonly === true, rect: { x, y: yTop, w, h }, rbs: sent && new Set(sent) });
        // Interleaving, RBG bitmaps and CORESET bitmaps put a channel on other
        // blocks than its rectangle; fill those, and keep the rectangle, which is
        // what the user drags, as an outline.
        const pieces = piecesOf(a);
        const runs = rbRuns(pieces[0].rbs);
        const isRect = pieces.length === 1 && runs.length === 1 && runs[0][0] === car.startRb && runs[0][1] === car.numRb;
        // Others may use the elements between those of a comb. Once the elements are
        // drawn one by one, a fill would hide them.
        const outlined = reDetail && COMBS.has(a.type);
        const fill = (piece: (typeof pieces)[number], opacity: string) => {
          ctx.fillStyle = def.color + opacity;
          const left = plotX + piece.startSymbol * symW;
          for (const [rb, count] of rbRuns(piece.rbs)) {
            ctx.fillRect(left, yForSub((rb + count) * 12), piece.numSymbols * symW, count * 12 * reH);
          }
        };
        const strong = a.readonly ? "aa" : "cc";
        // A CORESET can hold several PDCCHs, and be much larger than they are: what is sent stands out.
        const roomLeft = sent && sent.length !== pieces[0].rbs.length;
        for (const piece of outlined ? [] : pieces) fill(piece, roomLeft ? "2b" : strong);
        if (roomLeft) fill({ ...pieces[0], rbs: sent }, strong);
        if ((outlined || !isRect) && !a.readonly) {
          ctx.strokeStyle = def.color;
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, yTop + 0.5, w - 1, h - 1);
          ctx.setLineDash([]);
        }
        if (a.readonly) {
          ctx.strokeStyle = "#ffffff55";
          ctx.setLineDash([3, 2]);
          ctx.strokeRect(x + 0.75, yTop + 0.75, w - 1.5, h - 1.5);
          ctx.setLineDash([]);
        }
        if (a.id === selectedAllocationId) {
          ctx.strokeStyle = "#fff";
          ctx.lineWidth = 2;
          ctx.strokeRect(x + 1, yTop + 1, w - 2, h - 2);
        }
        if (w > 34 && h > 14) {
          ctx.fillStyle = sent && (roomLeft || !isRect) ? "#e2e8f0" : "#0b0f14";
          ctx.font = "600 11px system-ui, sans-serif";
          ctx.textBaseline = "top";
          ctx.fillText(a.label ?? def.label, x + 4, yTop + 3);
        }
      }

      // Resource-element detail. DMRS, PT-RS, CSI-RS, SRS, PRS and the SSB's
      // PSS/SSS/PBCH are comb/CDM patterns inside the allocation rectangles, so
      // they are only drawn once a subcarrier is tall enough to be legible.
      if (reDetail) {
        const subLo = viewRb0 * 12;
        const subHi = subLo + numSub;
        const placed = withDmrsPlaced(config!, bwps, slot, si, ssb, waveform!.slots);
        for (const g of reGroupsForSlot(config!, bwps, placed, ssb, allocations.slice(slot.allocations.length), sentRbsOf)) {
          ctx.fillStyle = RE_KIND_COLOR[g.kind];
          for (const re of g.res) {
            if (re.subcarrier < subLo || re.subcarrier >= subHi) continue;
            if (re.symbol < 0 || re.symbol >= numSymbols) continue;
            const { symbols = 1, subcarriers = 1 } = re;
            const x = plotX + re.symbol * symW;
            const y = yForSub(re.subcarrier + subcarriers);
            ctx.fillRect(x + 0.5, y, Math.max(1, symbols * symW - 1), Math.max(1, subcarriers * reH - 0.5));
          }
        }
      }

      // Blocks that devices were told to keep free. What is sent there all the same shows through.
      for (const { runs, symbols } of link === "UL" ? [] : patternsInSlot(config!, slot)) {
        ctx.save();
        ctx.beginPath();
        for (const [rb, count] of runs) for (const l of symbols) ctx.rect(plotX + l * symW, yForSub((rb + count) * 12), symW, count * 12 * reH);
        ctx.clip();
        ctx.strokeStyle = "#e2e8f0aa";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (let x = plotX - plotH; x < plotX + plotW; x += 9) {
          ctx.moveTo(x, plotY + plotH);
          ctx.lineTo(x + plotH, plotY);
        }
        ctx.stroke();
        ctx.restore();
      }

      // SSB overlays (auto-projected from the waveform-level SSB config).
      // Once RE detail is on, the block is outlined rather than filled so the
      // PSS/SSS/PBCH structure inside it stays visible.
      for (const one of cellSsbs(config!, ssb)) {
        const { first, count } = ssbExtent(config!, one);
        for (const { ssbIndex, from, to } of ssbSpansForSlot(config!, one, slot.index)) {
          const x = plotX + from * symW;
          const w = (to - from) * symW;
          const yTop = yForSub(first + count);
          const h = count * reH;
          if (!reDetail) {
            // Zoomed out: a solid block. Zoomed in, the PSS/SSS/PBCH REs are
            // already drawn, so filling would hide them.
            ctx.fillStyle = "#a855f7cc";
            ctx.fillRect(x, yTop, w, h);
          }
          ctx.strokeStyle = "#c084fc";
          ctx.setLineDash([2, 2]);
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x + 0.75, yTop + 0.75, w - 1.5, h - 1.5);
          ctx.setLineDash([]);
          if (w > 30 && h > 14) {
            ctx.fillStyle = "#1a0b2e";
            ctx.font = "600 10px system-ui, sans-serif";
            ctx.textBaseline = "top";
            ctx.fillText(ssbLabel(one, ssbIndex), x + 3, yTop + 3);
          }
        }
      }

      // Preambles — derived from the configuration, never placed. Those of earlier slots may still be on the air.
      const names: { text: string; right: boolean; x: number; y: number }[] = [];
      for (const { id: all, setup, blocks, spans } of link !== "DL" ? preambles : []) {
        for (const { id, occasion, from, to, continued, continues, firstRb, preambleIndex } of spans) {
          const x = plotX + from * symW;
          const w = (to - from) * symW;
          const yTop = yForSub((firstRb + blocks) * 12);
          const h = blocks * 12 * reH;
          hitRef.current.push({ id, type: "PRACH", derived: true, rect: { x, y: yTop, w, h } });
          ctx.fillStyle = "#ef4444bb";
          ctx.fillRect(x, yTop, w, h);
          ctx.strokeStyle = "#fca5a5";
          ctx.setLineDash([2, 2]);
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x + 0.75, yTop + 0.75, w - 1.5, h - 1.5);
          ctx.setLineDash([]);
          if (selectedAllocationId === id || selectedAllocationId === all) {
            ctx.strokeStyle = "#fff";
            ctx.lineWidth = 2;
            ctx.strokeRect(x + 1, yTop + 1, w - 2, h - 2);
          }
          if (w > 34 && h > 12) {
            const text = `${continued ? "→ " : ""}${setup.isRedCap ? "RedCap " : ""}PRACH ${occasion.format} #${preambleIndex}${continues ? " →" : ""}`;
            names.push({ text, right: setup.isRedCap, x: setup.isRedCap ? x + w - 3 : x + 3, y: yTop + 3 });
          }
        }
      }
      // On top of all of them, and at the other end for RedCap devices, who can share an occasion with others.
      ctx.fillStyle = "#2a0b0b";
      ctx.font = "600 10px system-ui, sans-serif";
      ctx.textBaseline = "top";
      for (const { text, right, x, y } of names) {
        ctx.textAlign = right ? "right" : "left";
        ctx.fillText(text, x, y);
      }
      ctx.textAlign = "left";

      // Draft (drawing a new allocation)
      if (draft) {
        const x = plotX + draft.startSymbol * symW;
        const w = draft.numSymbols * symW;
        const yTop = yForSub(draft.startRb * 12 + draft.numRb * 12);
        const h = draft.numRb * 12 * reH;
        const color = activeBrush ? channelDef(activeBrush).color : "#ffffff";
        ctx.fillStyle = color + "55";
        ctx.fillRect(x, yTop, w, h);
        ctx.strokeStyle = color;
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x, yTop, w, h);
        ctx.setLineDash([]);
      }

      ctx.restore(); // end plot-area clip

      // Subcarrier gridlines
      if (reH >= 4) {
        ctx.strokeStyle = "#1b222c";
        ctx.lineWidth = 1;
        for (let s = 0; s <= numSub; s++) {
          const y = plotY + plotH - s * reH;
          ctx.beginPath();
          ctx.moveTo(plotX, y);
          ctx.lineTo(plotX + plotW, y);
          ctx.stroke();
        }
      }
      // RB boundaries
      ctx.strokeStyle = "#2b3542";
      for (let rb = 0; rb <= viewRbCount; rb++) {
        const y = plotY + plotH - rb * rbH;
        ctx.beginPath();
        ctx.moveTo(plotX, y);
        ctx.lineTo(plotX + plotW, y);
        ctx.stroke();
      }
      // Symbol boundaries
      for (let s = 0; s <= numSymbols; s++) {
        const x = plotX + s * symW;
        ctx.strokeStyle = s === 0 || s === numSymbols ? "#2b3542" : "#1b222c";
        ctx.beginPath();
        ctx.moveTo(x, plotY);
        ctx.lineTo(x, plotY + plotH);
        ctx.stroke();
      }

      // Axis labels
      ctx.fillStyle = "#8b98a9";
      ctx.font = "10px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      for (let s = 0; s < numSymbols; s++) {
        ctx.fillText(String(s), plotX + s * symW + symW / 2, plotY + plotH + 12);
      }
      ctx.textAlign = "right";
      const rbStep = viewRbCount > 40 ? Math.ceil(viewRbCount / 20) : viewRbCount > 12 ? 5 : 1;
      for (let rb = 0; rb <= viewRbCount; rb += rbStep) {
        const y = plotY + plotH - rb * rbH;
        ctx.fillText(String(viewRb0 + rb), plotX - 6, y);
      }
      ctx.save();
      ctx.fillStyle = "#6b7789";
      ctx.textAlign = "center";
      ctx.fillText("OFDM symbol", plotX + plotW / 2, ch - 6);
      ctx.translate(12, plotY + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText("Resource block", 0, 0);
      ctx.restore();
    }

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [config, slot, selectedAllocationId, draft, activeBrush, ssb, si, bwps, activeBwps, view, link, waveform, preambles]);

  // React registers wheel handlers as passive, which forbids preventDefault, so
  // the zoom listener is attached natively.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => handleWheel(e);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  });

  // Esc cancels an armed brush / in-progress draft.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        dispatch({ type: "SET_BRUSH", channelType: null });
        setDraft(null);
        dragRef.current = null;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dispatch]);

  // The BWP a newly placed channel will land in — the active one when its link
  // matches the armed channel, else the first BWP of that link.
  const brushBwp = activeBrush ? bwpInUse(bwps, activeBwps, channelDef(activeBrush).link) : undefined;
  const brushBase = brushBwp?.startRb ?? 0;

  // Resolve an in-progress draft to exactly what will be committed (WYSIWYG):
  // channel-specific sizing + legal-region clamping, identical to the store.
  // Drafts are carried in *carrier* RB (what the axis shows); the resolve step
  // happens in BWP-relative coordinates, so it converts in and back out.
  function resolveDraft(startSymbol: number, numSymbols: number, startRb: number, numRb: number): Placement {
    const raw: Placement = { startSymbol, numSymbols, startRb, numRb };
    if (!config || !activeBrush) return raw;
    const c = resolveAllocation(
      config,
      slot,
      { id: "", type: activeBrush, params: {}, ...raw, startRb: startRb - brushBase, bwpId: brushBwp?.id },
      bwps,
    );
    return {
      startSymbol: c.startSymbol,
      numSymbols: c.numSymbols,
      startRb: c.startRb + brushBase,
      numRb: c.numRb,
    };
  }

  /** Where CORESET#0 begins, from which the blocks of system information count. */
  const siFirstRb = () => (waveform ? (coreset0Bwp(waveform.config, waveform.si.sib1, waveform.ssb)?.startRb ?? 0) : 0);

  function localXY(e: React.PointerEvent) {
    const r = canvasRef.current!.getBoundingClientRect();
    return { px: e.clientX - r.left, py: e.clientY - r.top };
  }
  function symAt(px: number, g: Geom) {
    return clamp(Math.floor((px - g.plotX) / g.symW), 0, g.numSymbols - 1);
  }
  function rbAt(py: number, g: Geom) {
    const inView = Math.floor((g.plotY + g.plotH - py) / g.rbH);
    return clamp(g.viewRb0 + inView, 0, g.nRB - 1);
  }

  /** Zoom the frequency axis around the RB under the cursor, or with Shift move along it. */
  function handleWheel(e: WheelEvent) {
    const g = geomRef.current;
    if (!g || !config) return;
    e.preventDefault();
    // With Shift some browsers report a sideways wheel. Without it, a swipe to the side is not meant for this axis.
    const delta = e.shiftKey ? e.deltaY || e.deltaX : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? 0 : e.deltaY;
    wheelRef.current += delta * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
    if (Math.abs(wheelRef.current) < WHEEL_STEP) return;
    const down = wheelRef.current > 0;
    wheelRef.current = 0;
    if (e.shiftKey) {
      const by = Math.max(1, Math.round(g.viewRbCount / 8));
      if (view) scrollTo(g.viewRb0 + (down ? -by : by));
      return;
    }
    const rect = canvasRef.current!.getBoundingClientRect();
    const py = e.clientY - rect.top;
    const anchor = rbAt(py, g);
    const factor = down ? 1.25 : 0.8;
    const nextCount = clamp(Math.round(g.viewRbCount * factor), 1, config.nRB);
    if (nextCount >= config.nRB) {
      setView(null); // fully zoomed out
      return;
    }
    // Keep the anchored RB under the cursor.
    const frac = g.viewRbCount > 0 ? (anchor - g.viewRb0) / g.viewRbCount : 0.5;
    const rb0 = clamp(Math.round(anchor - frac * nextCount), 0, config.nRB - nextCount);
    setView({ rb0, count: nextCount });
  }
  /** Show the blocks from this one on, as many as now. */
  function scrollTo(rb0: number) {
    setView((v) => v && { ...v, rb0: clamp(rb0, 0, Math.max(0, config!.nRB - v.count)) });
  }
  /** The edges of a channel that the pointer is at; null for none, as where other settings decide its size. */
  function edgesFor(px: number, py: number, { id, rect }: Hit): Edges | null {
    const channel = [...slot.allocations, ...instances.flatMap(({ pdcch, pdsch }) => [pdcch, pdsch])].find((a) => a.id === id);
    if (!channel) return null;
    const { symbols, blocks } = resizable(config!, channel);
    // `d` is how far inside the edge the pointer is. Never at two opposite edges at once.
    const at = (d: number, size: number) => d >= -EDGE && d <= Math.min(EDGE_INSIDE, size / 4);
    const edges = {
      left: symbols && at(px - rect.x, rect.w),
      right: symbols && at(rect.x + rect.w - px, rect.w),
      top: blocks && at(py - rect.y, rect.h),
      bottom: blocks && at(rect.y + rect.h - py, rect.h),
    };
    return Object.values(edges).some(Boolean) ? edges : null;
  }
  /**
   * The channels under the pointer, the one in hand first. That is the topmost, and of several PDCCHs in a CORESET the
   * one on these blocks. The selected one comes before its like, and with its edges before everything: they can be
   * under the CORESETs of others, or against them, so they are as wide outside as inside.
   */
  function hitsAt(px: number, py: number): Hit[] {
    const g = geomRef.current;
    const under = hitRef.current
      .filter(({ id, rect, derived }) => {
        const by = id === selectedAllocationId && !activeBrush ? EDGE : 0;
        // What is being drawn can begin on these.
        return !(derived && activeBrush) && px >= rect.x - by && px <= rect.x + rect.w + by && py >= rect.y - by && py <= rect.y + rect.h + by;
      })
      .reverse();
    const rank = (h: Hit) => {
      const selected = h.id === selectedAllocationId;
      if (selected && edgesFor(px, py, h)) return 0;
      // A preamble cannot be moved, so what is in hand under it can.
      if (selected && under[0].type === "PRACH") return 0;
      if (h.type !== under[0].type) return 4;
      return (g && h.rbs?.has(rbAt(py, g)) ? 1 : 2) + (selected ? 0 : 0.5);
    };
    return under.map((h) => ({ h, r: rank(h) })).sort((a, b) => a.r - b.r).map(({ h }) => h);
  }

  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    const g = geomRef.current;
    if (!g) return;
    const { px, py } = localXY(e);
    // A number that is still being typed counts first.
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    // What is being placed goes on top of what is there: most of it belongs on a PDSCH.
    const [hit, ...below] = activeBrush ? [] : hitsAt(px, py);
    pressRef.current = { px, py, below: hit?.id === selectedAllocationId ? below[0]?.id : undefined };
    try {
      canvasRef.current!.setPointerCapture(e.pointerId);
    } catch {
      /* pointer may not be capturable (e.g. synthetic events) */
    }

    if (hit) {
      dispatch({ type: "SELECT_ALLOCATION", allocationId: hit.id });
      const edges = edgesFor(px, py, hit);
      if (hit.derived) {
        // The PDCCH is where the MIB has it, and a preamble where its occasion is.
        const inst = instances.find(({ pdsch }) => pdsch.id === hit.id);
        if (inst) {
          const { template } = siTemplateOf(waveform!.si, inst);
          const at = { offSym: symAt(px, g) - inst.pdsch.startSymbol, offRb: rbAt(py, g) - siFirstRb() - inst.pdsch.startRb };
          dragRef.current = { mode: "si", key: inst.key, edges, origin: inst.pdsch, template, ...at };
        }
        return;
      }
      const alloc = slot.allocations.find((a) => a.id === hit.id)!;
      if (edges) {
        dragRef.current = { mode: "resize", id: hit.id, edges, origin: { ...alloc } };
      } else {
        // offRb is kept in the allocation's own BWP coordinates so it stays
        // consistent with startRb during the drag.
        const base = bwpForAllocation(bwps, alloc.bwpId, channelDef(alloc.type).link)?.startRb ?? 0;
        dragRef.current = {
          mode: "move",
          id: hit.id,
          offSym: symAt(px, g) - alloc.startSymbol,
          offRb: rbAt(py, g) - base - alloc.startRb,
        };
      }
    } else if (activeBrush) {
      const s = symAt(px, g);
      const rb = rbAt(py, g);
      if (isFixedFootprint(activeBrush)) {
        // Stamp: fixed footprint positioned by the cursor, no rubber-band.
        dragRef.current = { mode: "stamp" };
      } else {
        movedRef.current = false;
        dragRef.current = { mode: "draw", startSym: s, startRb: rb };
      }
      setDraft(resolveDraft(s, 1, rb, 1));
    } else {
      dispatch({ type: "SELECT_ALLOCATION", allocationId: null });
    }
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const g = geomRef.current;
    if (!g) return;
    const { px, py } = localXY(e);
    const drag = dragRef.current;

    if (!drag) {
      updateCursor(px, py);
      return;
    }

    const press = pressRef.current;
    if (press && Math.hypot(px - press.px, py - press.py) > 3) press.below = undefined;

    const s = symAt(px, g);
    const rb = rbAt(py, g);

    if (drag.mode === "si") {
      const inst = instances.find(({ key }) => key === drag.key);
      if (!inst) return;
      const { origin, edges } = drag;
      const inCoreset0 = rb - siFirstRb();
      const wanted = edges
        ? resized(origin, edges, s, inCoreset0, g.numSymbols, waveform!.si.sib1.coreset0.nRb)
        : { ...origin, startSymbol: s - drag.offSym, startRb: inCoreset0 - drag.offRb };
      const held = edges ? { startSymbol: !edges.left, endSymbol: !edges.right, endRb: edges.bottom } : {};
      dispatch({ type: "SET_SI", si: draggedSi(waveform!, inst, drag.template, wanted, held) });
      return;
    }

    if (drag.mode === "stamp") {
      setDraft(resolveDraft(s, 1, rb, 1));
      return;
    }

    if (drag.mode === "draw") {
      movedRef.current = true;
      setDraft(
        resolveDraft(
          Math.min(drag.startSym, s),
          Math.abs(s - drag.startSym) + 1,
          Math.min(drag.startRb, rb),
          Math.abs(rb - drag.startRb) + 1,
        ),
      );
      return;
    }

    const alloc = slot.allocations.find((a) => a.id === drag.id);
    if (!alloc) return;

    // Pointer coordinates are carrier RB; the allocation stores BWP-relative RB.
    const allocBwp = bwpForAllocation(bwps, alloc.bwpId, channelDef(alloc.type).link);
    const base = allocBwp?.startRb ?? 0;
    const bwpRb = rb - base; // pointer position in this allocation's BWP
    const bwpMax = allocBwp?.numRb ?? g.nRB;

    if (drag.mode === "move") {
      const { numSymbols, numRb } = alloc;
      const to = { startSymbol: clamp(s - drag.offSym, 0, g.numSymbols - numSymbols), numSymbols, startRb: clamp(bwpRb - drag.offRb, 0, bwpMax - numRb), numRb };
      dispatch({ type: "UPDATE_ALLOCATION", slotId: slot.id, allocation: dragged(config!, alloc, to, bwps) });
      return;
    }

    // resize
    const size = resized(drag.origin, drag.edges, s, bwpRb, g.numSymbols, bwpMax);
    // From how it was when the drag began, so that a gap which was passed comes back.
    dispatch({ type: "UPDATE_ALLOCATION", slotId: slot.id, allocation: dragged(config!, drag.origin, size, bwps) });
  }

  function onPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    dragRef.current = null;
    // A click on what is selected already goes on to what is under it.
    if (pressRef.current?.below) dispatch({ type: "SELECT_ALLOCATION", allocationId: pressRef.current.below });
    pressRef.current = null;
    try {
      canvasRef.current!.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const finalDraft = draftRef.current;
    // Drafts are in carrier RB; allocations are stored BWP-relative.
    const toBwp = (p: Placement): Placement => ({ ...p, startRb: p.startRb - brushBase });
    if (drag?.mode === "stamp" && activeBrush && finalDraft) {
      // Fixed-footprint channel: commit at the stamped position.
      dispatch({ type: "ADD_ALLOCATION", slotId: slot.id, channelType: activeBrush, placement: toBwp(finalDraft) });
    } else if (drag?.mode === "draw" && activeBrush) {
      // A click (no drag) drops the channel's default placement; a drag uses
      // the drawn region. Either way the reducer clamps to the legal region.
      const placement = movedRef.current && finalDraft ? toBwp(finalDraft) : undefined;
      dispatch({ type: "ADD_ALLOCATION", slotId: slot.id, channelType: activeBrush, placement });
    }
    setDraft(null);
  }

  function updateCursor(px: number, py: number) {
    const canvas = canvasRef.current!;
    const [hit] = activeBrush ? [] : hitsAt(px, py);
    if (hit) {
      const ed = edgesFor(px, py, hit);
      if (!ed) canvas.style.cursor = hit.derived && hit.type !== "PDSCH" ? "pointer" : "move";
      else if ((ed.left && ed.top) || (ed.right && ed.bottom)) canvas.style.cursor = "nwse-resize";
      else if ((ed.right && ed.top) || (ed.left && ed.bottom)) canvas.style.cursor = "nesw-resize";
      else if (ed.left || ed.right) canvas.style.cursor = "ew-resize";
      else canvas.style.cursor = "ns-resize";
    } else {
      canvas.style.cursor = activeBrush ? "crosshair" : "default";
    }
  }

  const zoomed = view != null;

  return (
    <div className="grid-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        // Once the page is selected (Ctrl+A, or a drag that began on the header), the browser would drag that and not the channel.
        onDragStart={(e) => e.preventDefault()}
      />
      <div className="grid-zoom">
        {link &&
          (["DL", "UL"] as const).map((l) => (
            <button
              key={l}
              className={"zoom-btn" + (l === link ? " on" : "")}
              title={l === "DL" ? "Show the downlink carrier" : "Show the uplink carrier"}
              onClick={() => {
                setChosenLink(l);
                dispatch({ type: "SET_BRUSH", channelType: null });
                dispatch({ type: "SELECT_ALLOCATION", allocationId: null });
              }}
            >
              {l}
            </button>
          ))}
        <span className={"zoom-state" + (detail ? " on" : "")}>
          {detail ? "RE detail" : "scroll to zoom"}
          {zoomed && " · Shift+scroll to move"}
        </span>
        {zoomed && (
          <>
            <span className="zoom-range">
              RB {view!.rb0}–{view!.rb0 + view!.count - 1}
            </span>
            <button className="zoom-btn" onClick={() => setView(null)} title="Fit the whole carrier">
              Fit
            </button>
          </>
        )}
      </div>
      {view && view.count < config!.nRB && <FrequencyScrollbar view={view} nRB={config!.nRB} onScroll={scrollTo} />}
      {detail && <ReLegend config={config!} bwps={bwps} slot={slot} slots={waveform!.slots} ssb={ssb} si={si} />}
    </div>
  );
}

/** Which blocks of the carrier a zoomed grid shows, the highest on top as on the grid, and a way to others. */
function FrequencyScrollbar({ view, nRB, onScroll }: { view: View; nRB: number; onScroll: (rb0: number) => void }) {
  const trackRef = useRef<HTMLDivElement>(null);
  /** Where the thumb is held, from its top, as a share of the track. */
  const heldRef = useRef<number | null>(null);
  const last = nRB - view.count;
  const size = Math.max(view.count / nRB, 0.06);
  const top = (1 - size) * (1 - clamp(view.rb0, 0, last) / last);
  const at = (e: React.PointerEvent) => {
    const r = trackRef.current!.getBoundingClientRect();
    return (e.clientY - r.top) / r.height;
  };
  const drag = (y: number) => onScroll(Math.round(last * (1 - (y - heldRef.current!) / (1 - size))));
  return (
    <div
      ref={trackRef}
      className="grid-scrollbar"
      role="scrollbar"
      aria-label="Resource blocks shown"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={view.rb0}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const y = at(e);
        // Beside the thumb, it comes to the pointer.
        const onThumb = y >= top && y <= top + size;
        heldRef.current = onThumb ? y - top : size / 2;
        if (!onThumb) drag(y);
      }}
      onPointerMove={(e) => heldRef.current !== null && drag(at(e))}
      onPointerUp={() => (heldRef.current = null)}
      onPointerCancel={() => (heldRef.current = null)}
      onDragStart={(e) => e.preventDefault()}
    >
      <div style={{ top: `${100 * top}%`, height: `${100 * size}%` }} />
    </div>
  );
}

/** A channel with an edge pulled to symbol `s` and block `rb`, within that many of each. The opposite edge stays. */
function resized(o: ChannelAllocation, edges: Edges, s: number, rb: number, symbols: number, rbs: number): Placement {
  const { startSymbol, numSymbols, startRb, numRb } = o;
  const out: Placement = { startSymbol, numSymbols, startRb, numRb };
  const symEnd = startSymbol + numSymbols - 1;
  const rbEnd = startRb + numRb - 1;
  if (edges.right) out.numSymbols = clamp(s, startSymbol, symbols - 1) - startSymbol + 1;
  if (edges.left) {
    out.startSymbol = clamp(s, 0, symEnd);
    out.numSymbols = symEnd - out.startSymbol + 1;
  }
  if (edges.top) out.numRb = clamp(rb, startRb, rbs - 1) - startRb + 1;
  if (edges.bottom) {
    out.startRb = clamp(rb, 0, rbEnd);
    out.numRb = rbEnd - out.startRb + 1;
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, isNaN(v) ? lo : v));
}

/** Legend for the reference-signal kinds actually present in this slot. */
function ReLegend({
  config,
  bwps,
  slot,
  slots,
  ssb,
  si,
}: {
  config: WaveformConfig;
  bwps: Bwp[];
  slot: Slot;
  slots: Slot[];
  ssb: SsbConfig | undefined;
  si: SiConfig | undefined;
}) {
  const { allocations, sentRbsOf } = slotOccupancy(config, bwps, slot, si, ssb, slots);
  const groups = reGroupsForSlot(config, bwps, slot, ssb, allocations.slice(slot.allocations.length), sentRbsOf);
  if (groups.length === 0) return null;

  const kinds = new Map<ReKind, number>();
  for (const g of groups) kinds.set(g.kind, (kinds.get(g.kind) ?? 0) + g.res.length);

  return (
    <div className="re-legend">
      {[...kinds.entries()].map(([kind, count]) => (
        <span key={kind} className="re-legend-item">
          <i style={{ background: RE_KIND_COLOR[kind] }} />
          {RE_KIND_LABEL[kind]} · {count} REs
        </span>
      ))}
    </div>
  );
}
