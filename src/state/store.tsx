import { createContext, useContext, useMemo, useReducer, type ReactNode } from "react";
import {
  slotDirection,
  symbolsPerSlot,
} from "../domain/nr";
import {
  channelDef,
  type ChannelAllocation,
  type ChannelType,
  type Coreset,
  type Link,
  type Slot,
  type Waveform,
  type WaveformConfig,
} from "../domain/types";
import { defaultParams } from "../domain/channelParams";
import { bwpInUse, fullCarrierBwp, type ActiveBwps, type Bwp } from "../domain/carrier";
import { isAllowedInSlot, ownWindow, resolveAllocation } from "../domain/constraints";
import { allCoresets, fitCoresets, hasRoom, inCoreset, monitoringMoved, placeInCoreset, settled } from "../domain/coresets";
import { retuned, type Frequencies } from "../domain/retune";
import { canSchedule, grantLinks, possibleSchedulers } from "../domain/grants";
import { defaultK2 } from "../domain/scheduling";
import { ssbForCarrier, type SsbConfig } from "../domain/ssb";
import { defaultCell } from "../domain/defaults";
import { type SiConfig, siForCell } from "../domain/si";
import { withRoomForSib1 } from "../domain/sib1";
import { type PrachConfig } from "../domain/prach";
import type { LteCrsPattern } from "../domain/lteCrs";
import type { SharedSpectrum } from "../domain/rbSets";
import { patternsWithin, type RateMatchPattern } from "../domain/rateMatch";
import { redCapWithin, rntiInBwp, type RedCapConfig } from "../domain/redcap";
import { buildPreset, presetById, type PresetCarrier } from "../domain/presets";
import { uid } from "./ids";

/** Optional explicit placement for a new allocation (grid cell coords). */
export interface Placement {
  startSymbol: number;
  numSymbols: number;
  startRb: number;
  numRb: number;
}

interface AppState {
  waveform: Waveform | null;
  /** The waveform as it is saved in this browser, under its name; null if it is not. */
  saved: Waveform | null;
  /** As it was begun or opened, or last saved or exported. What is not in it is lost when the waveform is closed. */
  kept: Waveform | null;
  selectedSlotId: string | null;
  selectedAllocationId: string | null;
  /** Channel armed for drag-to-place on the grid, or null. */
  activeBrush: ChannelType | null;
  /** BWP new allocations are placed into (per link), and which is highlighted. Ask `bwpInUse`. */
  activeBwps: ActiveBwps;
  /** Allocations copied from a slot, ready to paste. */
  clipboard: Clipboard | null;
}

/** Where a PDCCH in an earlier slot is: how many slots back, and which of that slot's PDCCHs. */
type EarlierPdcch = { back: number; nth: number };

interface Clipboard {
  allocations: ChannelAllocation[];
  /** The PDCCHs outside the copied slot that its channels are scheduled by, by the channel's id. */
  earlier: Map<string, EarlierPdcch>;
}

type Action =
  | { type: "CREATE_WAVEFORM"; config: WaveformConfig }
  | { type: "CLOSE_WAVEFORM" }
  | { type: "ADD_SLOT" }
  | { type: "ADD_SLOTS"; count: number }
  | { type: "REMOVE_SLOT"; slotId: string }
  | { type: "SELECT_SLOT"; slotId: string }
  /** A PDCCH needs the CORESET it goes into, and gets the first place with room there. */
  | { type: "ADD_ALLOCATION"; slotId: string; channelType: ChannelType; placement?: Placement; coreset?: Pick<Coreset, "id" | "bwpId"> }
  | { type: "UPDATE_ALLOCATION"; slotId: string; allocation: ChannelAllocation }
  | { type: "REMOVE_ALLOCATION"; slotId: string; allocationId: string }
  | { type: "SELECT_ALLOCATION"; allocationId: string | null }
  | { type: "SET_BRUSH"; channelType: ChannelType | null }
  /** With what the SSB says of the cell and holds without it too: channels are scrambled with the PCI, and every power counts from the SSB's. */
  | { type: "SET_SSB"; ssb: SsbConfig; cell?: Pick<WaveformConfig, "pci" | "ssbPowerDbm"> }
  | { type: "SET_FREQUENCY"; frequencies: Frequencies }
  | { type: "SET_SI"; si: SiConfig }
  | { type: "SET_PRACH"; prach: PrachConfig }
  | { type: "SET_LTE_CRS"; lteCrs: LteCrsPattern[] }
  | { type: "SET_RATE_MATCH"; rateMatchPatterns: RateMatchPattern[] }
  | { type: "SET_SHARED_SPECTRUM"; sharedSpectrum: SharedSpectrum | undefined }
  | { type: "SET_BWPS"; bwps: Bwp[] }
  | { type: "SET_CORESETS"; coresets: Coreset[] }
  /** Which devices are RedCap ones, together with the bandwidth parts, because they need some of their own. */
  | { type: "SET_RED_CAP"; redCap: RedCapConfig | undefined; bwps: Bwp[] }
  | { type: "SELECT_BWP"; link: Link; bwpId: string }
  | { type: "LOAD_PRESET"; presetId: string; carrier: PresetCarrier }
  | { type: "LOAD_WAVEFORM"; waveform: Waveform; isSaved?: boolean }
  /** `saved` was written, which is `from`, perhaps under another name. */
  | { type: "SAVED"; from: Waveform; saved: Waveform }
  | { type: "EXPORTED"; waveform: Waveform }
  | { type: "COPY_SLOT"; slotId: string }
  | { type: "PASTE_SLOT"; slotId: string }
  | { type: "CLEAR_SLOT"; slotId: string }
  | { type: "FILL_PATTERN"; fromSlotId: string; everyNSlots: number };

const initialState: AppState = {
  waveform: null,
  saved: null,
  kept: null,
  selectedSlotId: null,
  selectedAllocationId: null,
  activeBrush: null,
  activeBwps: {},
  clipboard: null,
};

/** Without any, the field is not there: then the document is the same as before there were patterns. */
function withPatterns({ rateMatchPatterns: _, ...config }: WaveformConfig, patterns: RateMatchPattern[]): WaveformConfig {
  return patterns.length ? { ...config, rateMatchPatterns: patterns } : config;
}

const pdcchsOf = (slot: Slot | undefined) => slot?.allocations.filter((a) => a.type === "PDCCH") ?? [];

function copySlot(slots: Slot[], slot: Slot): Clipboard {
  const earlier = new Map<string, EarlierPdcch>();
  for (const a of slot.allocations) {
    const grant = grantLinks(slots).of(slot, a);
    if (grant?.k) earlier.set(a.id, { back: grant.k, nth: pdcchsOf(grant.pdcchSlot).indexOf(grant.pdcch) });
  }
  return { allocations: slot.allocations, earlier };
}

/**
 * What a copied slot becomes in another one: fresh ids, with `scheduledBy`
 * pointing at the copies. A channel that a PDCCH of an earlier slot schedules is
 * scheduled by the same PDCCH, counted back from its new slot, if there is one.
 */
function pasteInto(config: WaveformConfig, slots: Slot[], target: Slot, copied: Clipboard, bwps: Bwp[]): Slot {
  const idMap = new Map(copied.allocations.map((a) => [a.id, uid("alloc")]));
  const scheduler = (a: ChannelAllocation) => {
    if (!a.scheduledBy) return undefined;
    const from = copied.earlier.get(a.id);
    const pdcch = from && pdcchsOf(slots[target.index - from.back])[from.nth];
    return from ? (pdcch && canSchedule(pdcch, a.type) ? pdcch.id : undefined) : idMap.get(a.scheduledBy);
  };
  // Re-resolve against the target slot: its direction may differ, and a channel
  // that was legal in the source slot may not be legal here.
  const allocations = copied.allocations
    .filter((a) => isAllowedInSlot(config, target, a.type))
    .map((a) => ({ ...a, id: idMap.get(a.id)!, params: { ...a.params }, scheduledBy: scheduler(a) }))
    .map((a) => resolveAllocation(config, target, a, bwps));
  return { ...target, allocations };
}

/** The slots without links to PDCCHs that are gone. */
function unlinked(slots: Slot[]): Slot[] {
  const pdcchs = new Set(slots.flatMap((s) => pdcchsOf(s).map((a) => a.id)));
  const gone = (a: ChannelAllocation) => a.scheduledBy !== undefined && !pdcchs.has(a.scheduledBy);
  return slots.map((s) =>
    s.allocations.some(gone)
      ? { ...s, allocations: s.allocations.map((a) => (gone(a) ? { ...a, scheduledBy: undefined } : a)) }
      : s,
  );
}

/**
 * A sensible default placement for a freshly added channel allocation.
 * Frequency defaults span the target BWP (falling back to the whole carrier).
 */
function defaultAllocation(config: WaveformConfig, type: ChannelType, bwp?: Bwp): ChannelAllocation {
  const symbols = symbolsPerSlot(config.cyclicPrefix);
  const nRB = bwp?.numRb ?? config.nRB;
  const base: ChannelAllocation = {
    id: uid("alloc"),
    type,
    startSymbol: 0,
    numSymbols: symbols,
    startRb: 0,
    numRb: nRB,
    bwpId: bwp?.id,
    params: defaultParams(type),
  };
  switch (type) {
    case "PDCCH":
    case "PDCCH-DMRS":
      return { ...base, startSymbol: 0, numSymbols: 2 };
    case "PDSCH":
      return { ...base, startSymbol: 2, numSymbols: symbols - 2 };
    case "SSB":
      return {
        ...base,
        startSymbol: 2,
        numSymbols: 4,
        startRb: Math.max(0, Math.floor(nRB / 2) - 10),
        numRb: Math.min(20, nRB),
      };
    case "PUCCH":
      return { ...base, startSymbol: symbols - 1, numSymbols: 1, numRb: 1 };
    case "PRACH":
      return { ...base, startSymbol: 0, numSymbols: symbols, numRb: Math.min(6, nRB) };
    case "CSI-RS":
    case "SRS":
      return { ...base, startSymbol: symbols - 1, numSymbols: 1 };
    case "PRS":
      return { ...base, startSymbol: 0, numSymbols: 4, numRb: Math.min(24, nRB) };
    default:
      return base;
  }
}

function makeSlot(config: WaveformConfig, index: number): Slot {
  return {
    id: uid("slot"),
    index,
    direction: slotDirection(config, index),
    allocations: [],
  };
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "CREATE_WAVEFORM": {
      // A new waveform starts with one initial BWP per link spanning the whole
      // carrier, which reproduces "allocations are carrier-relative" behaviour
      // until the user narrows or adds a BWP.
      const { config } = action;
      const bwps: Bwp[] = [
        fullCarrierBwp(uid("bwp"), "DL", config.nRB, config.mu, config.cyclicPrefix),
        fullCarrierBwp(uid("bwp"), "UL", config.nRB, config.mu, config.cyclicPrefix),
      ];
      return {
        ...initialState,
        waveform: {
          config,
          bwps,
          coresets: [],
          slots: [],
          ...defaultCell(config),
        },
      };
    }

    case "CLOSE_WAVEFORM":
      return initialState;

    case "SAVED": {
      const { waveform } = state;
      const { from, saved } = action;
      if (!waveform) return state;
      // It can have been changed while it was being written.
      const now = waveform === from ? saved : { ...waveform, config: { ...waveform.config, name: saved.config.name } };
      return { ...state, waveform: now, saved, kept: saved };
    }

    case "EXPORTED":
      return { ...state, kept: action.waveform };

    case "ADD_SLOT": {
      if (!state.waveform) return state;
      const { config, slots } = state.waveform;
      const slot = makeSlot(config, slots.length);
      return {
        ...state,
        waveform: { ...state.waveform, slots: [...slots, slot] },
        selectedSlotId: slot.id,
        selectedAllocationId: null,
      };
    }

    case "ADD_SLOTS": {
      if (!state.waveform) return state;
      const { config, slots } = state.waveform;
      const count = Math.max(0, Math.min(4096, Math.floor(action.count)));
      if (count === 0) return state;
      const added: Slot[] = [];
      for (let i = 0; i < count; i++) added.push(makeSlot(config, slots.length + i));
      return {
        ...state,
        waveform: { ...state.waveform, slots: [...slots, ...added] },
        selectedSlotId: added[added.length - 1].id,
        selectedAllocationId: null,
      };
    }

    case "REMOVE_SLOT": {
      if (!state.waveform) return state;
      const remaining = state.waveform.slots
        .filter((s) => s.id !== action.slotId)
        .map((s, i) => ({ ...s, index: i, direction: slotDirection(state.waveform!.config, i) }));
      const selectedSlotId =
        state.selectedSlotId === action.slotId ? remaining.at(-1)?.id ?? null : state.selectedSlotId;
      return { ...state, waveform: settled({ ...state.waveform, slots: unlinked(remaining) }), selectedSlotId };
    }

    case "SELECT_SLOT":
      return { ...state, selectedSlotId: action.slotId, selectedAllocationId: null };

    case "ADD_ALLOCATION": {
      if (!state.waveform) return state;
      const { config } = state.waveform;
      const targetSlot = state.waveform.slots.find((s) => s.id === action.slotId);
      if (!targetSlot) return state;
      // Enforce slot pattern: don't create a channel that isn't allowed here.
      if (!isAllowedInSlot(config, targetSlot, action.channelType)) return state;
      const coreset = allCoresets(state.waveform).find((c) => c.id === action.coreset?.id && c.bwpId === action.coreset.bwpId);
      if (action.channelType === "PDCCH" && !(coreset && hasRoom(state.waveform, targetSlot, coreset))) return state;

      // A PDSCH must be scheduled by an existing PDCCH. Prefer the
      // currently-selected one (so you can target one of several), else the
      // slot's first, else the nearest in an earlier slot.
      let scheduler: { pdcch: ChannelAllocation; k: number } | undefined;
      const candidates = possibleSchedulers(state.waveform.slots, targetSlot, action.channelType, config.mu);
      if (action.channelType === "PDSCH") {
        scheduler = candidates.find(({ pdcch }) => pdcch.id === state.selectedAllocationId) ?? candidates[0];
        if (!scheduler) return state; // require PDCCH first
      } else if (action.channelType === "PUSCH") {
        // A PUSCH can do without: it may have a configured grant. But an uplink
        // grant that nothing answers yet is waiting for one.
        const taken = new Set(grantLinks(state.waveform.slots).all.map((g) => g.pdcch.id));
        scheduler = candidates.find(({ pdcch, k }) => k >= defaultK2(config.mu) && !taken.has(pdcch.id));
      }

      // Place into the CORESET's BWP, or the active one when it matches the
      // channel's link, else the first BWP of that link.
      const link = channelDef(action.channelType).link;
      const bwp = state.waveform.bwps.find((b) => b.id === coreset?.bwpId) ?? bwpInUse(state.waveform.bwps, state.activeBwps, link);

      let raw = defaultAllocation(config, action.channelType, bwp);
      raw.bwpId = bwp?.id;
      const rnti = rntiInBwp(config.redCap, bwp);
      if (rnti !== undefined && raw.params.rnti !== undefined) raw.params = { ...raw.params, rnti };
      if (scheduler) {
        const { pdcch, k } = scheduler;
        raw.scheduledBy = pdcch.id;
        // Default PDSCH to start right after that CORESET.
        if (raw.type === "PDSCH") raw.startSymbol = k > 0 ? 0 : pdcch.startSymbol + pdcch.numSymbols;
      }
      if (action.placement) Object.assign(raw, action.placement);
      else {
        // Flexible symbols are there for the taking, but only when asked for.
        const own = ownWindow(config, targetSlot, action.channelType);
        const from = Math.max(raw.startSymbol, own?.[0] ?? 0);
        const to = Math.min(raw.startSymbol + raw.numSymbols, own?.[1] ?? 14);
        if (from < to) Object.assign(raw, { startSymbol: from, numSymbols: to - from });
      }
      const { bwps } = state.waveform;
      if (coreset) {
        raw = resolveAllocation(config, targetSlot, inCoreset({ ...raw, coresetId: coreset.id }, [coreset]), bwps);
        // The default search space is monitored at symbol 0.
        const monitored = monitoringMoved(raw, { startSymbol: 0, params: raw.params });
        raw.params = { ...raw.params, ...monitored, ...placeInCoreset(state.waveform, targetSlot, raw) };
      }
      const alloc = resolveAllocation(config, targetSlot, raw, bwps);
      const slots = state.waveform.slots.map((s) =>
        s.id === action.slotId ? { ...s, allocations: [...s.allocations, alloc] } : s,
      );
      return {
        ...state,
        waveform: settled({ ...state.waveform, slots }),
        selectedAllocationId: alloc.id,
        activeBrush: null,
      };
    }

    case "UPDATE_ALLOCATION": {
      if (!state.waveform) return state;
      const wf = state.waveform;
      const { config, bwps, slots: before } = wf;
      const coresets = allCoresets(wf);
      const changed = (s: Slot, old: ChannelAllocation) => {
        const moved = resolveAllocation(config, s, inCoreset(action.allocation, coresets), bwps);
        if (moved.type !== "PDCCH") return moved;
        const a = { ...moved, params: { ...moved.params, ...monitoringMoved(moved, old) } };
        // In another CORESET its old place may be taken, or not exist.
        return a.coresetId === old.coresetId ? a : { ...a, params: { ...a.params, ...placeInCoreset(wf, s, a) } };
      };
      const slots = before.map((s) =>
        s.id === action.slotId
          ? { ...s, allocations: s.allocations.map((a) => (a.id === action.allocation.id ? changed(s, a) : a)) }
          : s,
      );
      return { ...state, waveform: settled({ ...state.waveform, slots }) };
    }

    case "REMOVE_ALLOCATION": {
      if (!state.waveform) return state;
      const { slots: before } = state.waveform;
      // Removing a PDCCH takes the PDSCHs it scheduled with it. A PUSCH stays: it
      // can have a grant that is not in the waveform.
      const goes = (s: Slot, a: ChannelAllocation) =>
        (s.id === action.slotId && a.id === action.allocationId) || (a.type === "PDSCH" && a.scheduledBy === action.allocationId);
      const slots = unlinked(
        before.map((s) => (s.allocations.some((a) => goes(s, a)) ? { ...s, allocations: s.allocations.filter((a) => !goes(s, a)) } : s)),
      );
      const selectedAllocationId =
        state.selectedAllocationId === action.allocationId ? null : state.selectedAllocationId;
      return { ...state, waveform: settled({ ...state.waveform, slots }), selectedAllocationId };
    }

    case "SELECT_ALLOCATION":
      return { ...state, selectedAllocationId: action.allocationId };

    case "SET_BRUSH":
      return { ...state, activeBrush: action.channelType };

    case "SET_SSB": {
      if (!state.waveform) return state;
      const { config: before, si, ssb } = state.waveform;
      const config = { ...before, ...action.cell };
      return { ...state, waveform: settled({ ...state.waveform, config, ssb: action.ssb, si: siForCell(si, { config: before, ssb }, { config, ssb: action.ssb }) }) };
    }

    case "SET_FREQUENCY":
      return state.waveform ? { ...state, waveform: retuned(state.waveform, action.frequencies) } : state;

    case "SET_SI": {
      if (!state.waveform) return state;
      return { ...state, waveform: settled({ ...state.waveform, si: action.si }) };
    }

    case "SET_PRACH": {
      if (!state.waveform) return state;
      return { ...state, waveform: { ...state.waveform, prach: action.prach } };
    }

    case "SET_LTE_CRS": {
      if (!state.waveform) return state;
      const { lteCrs: _, ...config } = state.waveform.config;
      return { ...state, waveform: { ...state.waveform, config: action.lteCrs.length ? { ...config, lteCrs: action.lteCrs } : config } };
    }

    case "SET_RATE_MATCH": {
      if (!state.waveform) return state;
      return { ...state, waveform: { ...state.waveform, config: withPatterns(state.waveform.config, action.rateMatchPatterns) } };
    }

    case "SET_SHARED_SPECTRUM": {
      if (!state.waveform) return state;
      const { sharedSpectrum: _, ...rest } = state.waveform.config;
      const config = action.sharedSpectrum ? { ...rest, sharedSpectrum: action.sharedSpectrum } : rest;
      // Interlaced channels take whole RB sets, which may be others now.
      const { bwps } = state.waveform;
      const slots = state.waveform.slots.map((s) => ({ ...s, allocations: s.allocations.map((a) => resolveAllocation(config, s, a, bwps)) }));
      // The SSB has other places there, and CORESET#0 another table.
      const ssb = ssbForCarrier(config, state.waveform.ssb);
      const si = siForCell(state.waveform.si, state.waveform, { config, ssb });
      return { ...state, waveform: settled({ ...state.waveform, config, ssb, si, slots }) };
    }

    case "SET_BWPS":
    case "SET_RED_CAP": {
      if (!state.waveform) return state;
      let { config } = state.waveform;
      if (action.type === "SET_RED_CAP") {
        const { redCap: _, ...rest } = config;
        config = action.redCap ? { ...rest, redCap: action.redCap } : rest;
      }
      if (config.redCap) config = { ...config, redCap: redCapWithin(config.redCap, action.bwps) };
      // Re-resolve every allocation: narrowing or moving a BWP can push its
      // allocations out of bounds, and stored positions must stay legal.
      const slots = state.waveform.slots.map((s) => ({
        ...s,
        allocations: s.allocations.map((a) => resolveAllocation(config, s, a, action.bwps)),
      }));
      const coresets = fitCoresets(config, action.bwps, state.waveform.coresets, slots);
      config = withPatterns(config, patternsWithin(config.rateMatchPatterns ?? [], action.bwps, coresets));
      return { ...state, waveform: settled({ ...state.waveform, config, bwps: action.bwps, coresets, slots }) };
    }

    case "SET_CORESETS": {
      if (!state.waveform) return state;
      const { config, bwps, slots } = state.waveform;
      const coresets = fitCoresets(config, bwps, action.coresets, slots);
      const kept = withPatterns(config, patternsWithin(config.rateMatchPatterns ?? [], bwps, coresets));
      return { ...state, waveform: settled({ ...state.waveform, config: kept, coresets }) };
    }

    case "SELECT_BWP":
      return { ...state, activeBwps: { ...state.activeBwps, [action.link]: action.bwpId } };

    case "LOAD_PRESET": {
      const preset = presetById(action.presetId);
      if (!preset) return state;
      const waveform = buildPreset(preset, action.carrier, uid);
      return {
        ...initialState,
        waveform,
        selectedSlotId: waveform.slots[0]?.id ?? null,
      };
    }

    case "LOAD_WAVEFORM": {
      // Re-resolve every allocation against the imported config: the document
      // may have been hand-edited, and stored positions must still be legal.
      const wf = action.waveform;
      const slots = wf.slots.map((s) => ({
        ...s,
        allocations: s.allocations.map((a) => resolveAllocation(wf.config, s, a, wf.bwps)),
      }));
      return {
        ...initialState,
        waveform: settled({ ...wf, coresets: fitCoresets(wf.config, wf.bwps, wf.coresets, slots), slots }),
        selectedSlotId: slots[0]?.id ?? null,
      };
    }

    case "COPY_SLOT": {
      if (!state.waveform) return state;
      const slot = state.waveform.slots.find((s) => s.id === action.slotId);
      if (!slot) return state;
      return { ...state, clipboard: copySlot(state.waveform.slots, slot) };
    }

    case "PASTE_SLOT": {
      if (!state.waveform || !state.clipboard) return state;
      const { config, bwps, slots: before } = state.waveform;
      const slots = before.map((s) => (s.id === action.slotId ? pasteInto(config, before, s, state.clipboard!, bwps) : s));
      return { ...state, waveform: settled({ ...state.waveform, slots: unlinked(slots) }), selectedAllocationId: null };
    }

    case "CLEAR_SLOT": {
      if (!state.waveform) return state;
      const slots = state.waveform.slots.map((s) =>
        s.id === action.slotId ? { ...s, allocations: [] } : s,
      );
      return { ...state, waveform: settled({ ...state.waveform, slots: unlinked(slots) }), selectedAllocationId: null };
    }

    case "FILL_PATTERN": {
      if (!state.waveform) return state;
      const { config, bwps } = state.waveform;
      const source = state.waveform.slots.find((s) => s.id === action.fromSlotId);
      if (!source) return state;
      const step = Math.max(1, Math.floor(action.everyNSlots));
      const copied = copySlot(state.waveform.slots, source);
      const slots = [...state.waveform.slots];
      for (let i = source.index + step; i < slots.length; i += step) {
        slots[i] = pasteInto(config, slots, slots[i], copied, bwps);
      }
      return { ...state, waveform: settled({ ...state.waveform, slots: unlinked(slots) }) };
    }

    default:
      return state;
  }
}

/** Most changes give SIB1 more or less to say, so its PDSCH is looked at after each. A document that is opened or saved stays as it is. */
function withSib1Room(state: AppState, action: Action): AppState {
  const next = reducer(state, action);
  if (!next.waveform || next.waveform === state.waveform || action.type === "LOAD_WAVEFORM" || action.type === "SAVED") return next;
  const waveform = withRoomForSib1(next.waveform);
  return waveform === next.waveform ? next : { ...next, waveform };
}

function rootReducer(state: AppState, action: Action): AppState {
  const next = withSib1Room(state, action);
  switch (action.type) {
    case "CREATE_WAVEFORM":
    case "LOAD_PRESET":
      return { ...next, kept: next.waveform };
    case "LOAD_WAVEFORM":
      return { ...next, kept: next.waveform, saved: action.isSaved ? next.waveform : null };
    default:
      return next;
  }
}

interface StoreValue extends AppState {
  dispatch: React.Dispatch<Action>;
  selectedSlot: Slot | null;
  selectedAllocation: ChannelAllocation | null;
}

const StoreContext = createContext<StoreValue | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(rootReducer, initialState);

  const value = useMemo<StoreValue>(() => {
    const selectedSlot =
      state.waveform?.slots.find((s) => s.id === state.selectedSlotId) ?? null;
    const selectedAllocation =
      selectedSlot?.allocations.find((a) => a.id === state.selectedAllocationId) ?? null;
    return { ...state, dispatch, selectedSlot, selectedAllocation };
  }, [state]);

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used within StoreProvider");
  return ctx;
}

export { channelDef };
