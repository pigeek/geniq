import { Fragment, type ReactNode } from "react";
import { CHANNEL_CATALOG, channelDef, type Link } from "../domain/types";
import { isAllowedInSlot } from "../domain/constraints";
import { allocationCarrierRb, bwpInUse } from "../domain/carrier";
import { allCoresets, coresetName, freeNumbers, hasRoom } from "../domain/coresets";
import { possibleSchedulers } from "../domain/grants";
import { DIRECTION_LABEL, isSharedFr1 } from "../domain/nr";
import { CORESET_0, siIsOn } from "../domain/si";
import { ssbCountPerBurst } from "../domain/ssb";
import { prachTable } from "../domain/prach";
import { uplinkRbSets } from "../domain/rbSets";
import { useStore } from "../state/store";
import { CoresetRow } from "./CoresetRow";

/** Something set up once for the whole waveform, in a dialog. What is placed slot by slot has a + instead. */
function Setup({ label, note, color, title, value, count, nested, onOpen }: {
  label: string;
  color: string;
  title: string;
  /** What it is set to, or nothing while it is off. */
  value?: string | false;
  /** For what is always there, so that it is never on or off: how many, or what it is. */
  count?: number | string;
  /** Said after the name. */
  note?: string;
  nested?: boolean;
  onOpen: () => void;
}) {
  return (
    <li className={nested ? "tree-nested" : undefined}>
      <button className={"tree-item" + (value ? " active" : "")} title={title} onClick={onOpen}>
        <span className="swatch" style={{ background: color }} />
        <span className="tree-item-label">
          {label}
          {note && <span className="tree-note"> {note}</span>}
        </span>
        <span className="tree-add muted">{count ?? (value || "off")}</span>
      </button>
    </li>
  );
}

function Group({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="tree-group" aria-label={title}>
      <div className="pane-header" title={hint}>{title}</div>
      {children}
    </section>
  );
}

export function ChannelTree({
  onConfigureFrequency,
  onConfigureBwps,
  onConfigureSsb,
  onConfigureSi,
  onOpenCoreset,
  onConfigurePrach,
  onConfigureLteCrs,
  onConfigureRateMatch,
  onConfigureSharedSpectrum,
  onConfigureRedCap,
}: {
  onConfigureFrequency: () => void;
  onConfigureBwps: () => void;
  onConfigureSsb: () => void;
  onConfigureSi: () => void;
  /** Null for a new one. */
  onOpenCoreset: (id: string | null) => void;
  onConfigurePrach: () => void;
  onConfigureLteCrs: () => void;
  onConfigureRateMatch: () => void;
  onConfigureSharedSpectrum: () => void;
  onConfigureRedCap: () => void;
}) {
  const { waveform, selectedSlot, activeBrush, activeBwps, dispatch } = useStore();
  const config = waveform?.config;
  const ssb = waveform?.ssb;
  const si = waveform?.si;
  const prach = waveform?.prach;

  const downlink = waveform?.bwps.filter((b) => b.link === "DL") ?? [];
  const bwp = bwpInUse(downlink, activeBwps, "DL");
  /** The CORESETs of the bandwidth part in use, CORESET 0 first. */
  const coresets = (waveform ? allCoresets(waveform) : [])
    .filter((c) => c.bwpId === bwp?.id)
    .sort((a, b) => Number(b.id === CORESET_0) - Number(a.id === CORESET_0));
  const hasNumber = freeNumbers(waveform?.coresets ?? []).length > 0;

  /** PDCCHs go into a CORESET, so each has a row to add one to it. There is nothing left to choose on the grid. */
  const pdcchs = () => {
    const pdcch = channelDef("PDCCH");
    const allowed = !!(config && selectedSlot && isAllowedInSlot(config, selectedSlot, "PDCCH"));
    return coresets.map((c) => {
      const name = coresetName(c.params);
      const place = allocationCarrierRb(waveform!.bwps, c, "DL");
      const room = allowed && hasRoom(waveform!, selectedSlot!, c);
      const title = !selectedSlot
        ? `${pdcch.description}. Select or add a slot to place it`
        : !allowed
          ? `PDCCH (DL) not allowed in a ${DIRECTION_LABEL[selectedSlot.direction]} slot`
          : room
            ? `Add a PDCCH to ${name} in this slot`
            : `${name} has no room left at the start of this slot. Move a PDCCH to a later symbol, or give one a lower aggregation level`;
      return (
        <Fragment key={c.id}>
          <li>
            <CoresetRow name={name} startRb={place.startRb} numRb={place.numRb} onOpen={() => onOpenCoreset(c.id)} />
          </li>
          <li className="tree-nested">
            <button
              className="tree-item"
              disabled={!room}
              title={title}
              onClick={() => dispatch({ type: "ADD_ALLOCATION", slotId: selectedSlot!.id, channelType: "PDCCH", coreset: c })}
            >
              <span className="swatch" style={{ background: pdcch.color }} />
              <span className="tree-item-label">{pdcch.label}</span>
              <span className="tree-add">+</span>
            </button>
          </li>
        </Fragment>
      );
    });
  };

  /** The channels of a link that are placed on the grid. */
  const placed = (link: Link) =>
    CHANNEL_CATALOG.filter((c) => c.link === link && c.type !== "SSB" && c.type !== "PRACH" && c.type !== "PDCCH").map((c) => {
      const dirOk = !!(config && selectedSlot && isAllowedInSlot(config, selectedSlot, c.type));
      // PDSCH additionally requires a PDCCH that can schedule it, here or in an earlier slot.
      const needsPdcch =
        c.type === "PDSCH" && selectedSlot && possibleSchedulers(waveform!.slots, selectedSlot, c.type, config!.mu).length === 0;
      const allowed = dirOk && !needsPdcch;
      let title = c.description;
      if (!selectedSlot) {
        title = `${c.description}. Select or add a slot to place it`;
      } else if (!dirOk) {
        title = `${c.label} (${c.link}) not allowed in a ${DIRECTION_LABEL[selectedSlot.direction]} slot`;
      } else if (needsPdcch) {
        title = "Add a PDCCH with a downlink DCI format to this slot or an earlier one first — it carries the DCI that schedules PDSCH";
      }
      return (
        <li key={c.type}>
          <button
            className={"tree-item" + (activeBrush === c.type ? " armed" : "")}
            disabled={!selectedSlot || !allowed}
            title={title}
            onClick={() => dispatch({ type: "SET_BRUSH", channelType: activeBrush === c.type ? null : c.type })}
          >
            <span className="swatch" style={{ background: c.color }} />
            <span className="tree-item-label">{c.label}</span>
            <span className="tree-add">{activeBrush === c.type ? "●" : "+"}</span>
          </button>
        </li>
      );
    });

  return (
    <div className="channel-tree">
      <Group title="General" hint="Set once for the whole waveform. What repeats does so by itself">
        <ul className="tree-list">
          <Setup
            label="Frequency"
            color="#64748b"
            title="Where the carrier is. The channels stay where they are on the grid when it changes"
            count={config ? `${config.carrierFreqMHz} MHz` : ""}
            onOpen={onConfigureFrequency}
          />
          <Setup
            label="Bandwidth parts"
            color="#94a3b8"
            title="The parts of the carrier that devices use. Every channel is in one of them"
            count={waveform?.bwps.length ?? 0}
            onOpen={onConfigureBwps}
          />
          <Setup
            label="SSB"
            note={config && `PCI ${config.pci}`}
            color={channelDef("SSB").color}
            title="Synchronization signals and PBCH, whose MIB tells devices where SIB1 is"
            value={ssb?.enabled && config && `${ssb.periodicityMs}ms · ${ssbCountPerBurst(config, ssb)}×`}
            onOpen={onConfigureSsb}
          />
          <Setup
            nested
            label="System information"
            color="#0ea5e9"
            title="SIB1 and SI messages, each on a PDCCH and a PDSCH. Devices find SIB1 through the SSB"
            value={si && siIsOn(si) && [si.sib1.enabled ? "SIB1" : null, si.messages.length ? `${si.messages.length} SI` : null].filter(Boolean).join(" + ")}
            onOpen={onConfigureSi}
          />
          <Setup
            label="PRACH"
            note="uplink"
            color={channelDef("PRACH").color}
            title="Random access channel. Its occasions follow from prach-ConfigurationIndex, so it is not placed by hand. Which preamble is sent can be changed in the contents of a slot"
            value={prach?.enabled && `${prachTable(waveform!.config)[prach.configurationIndex]?.format ?? "?"} · ${prach.msg1Fdm}×FDM`}
            onOpen={onConfigurePrach}
          />
          <Setup
            label="LTE CRS"
            color="#e5e7eb"
            title="Leave room for the reference signals of an LTE carrier on the same frequencies"
            value={!!config?.lteCrs?.length && config.lteCrs.map((p) => `${p.carrierBandwidthDL} RB`).join(" + ")}
            onOpen={onConfigureLteCrs}
          />
          <Setup
            label="Reserved blocks"
            color="#cbd5e1"
            title="Rate-match patterns: blocks that devices were told to keep free of their PDSCHs"
            value={!!config?.rateMatchPatterns?.length && String(config.rateMatchPatterns.length)}
            onOpen={onConfigureRateMatch}
          />
          <Setup
            label="Shared spectrum"
            color="#14b8a6"
            title="Unlicensed bands: other places for SSBs, how devices access the channel, and below 7 GHz RB sets of 20 MHz with an uplink on interlaces"
            value={!!config?.sharedSpectrum && (isSharedFr1(config) ? `${uplinkRbSets(config).length} × 20 MHz` : "on")}
            onOpen={onConfigureSharedSpectrum}
          />
          <Setup
            label="RedCap devices"
            color="#f59e0b"
            title="Devices with less bandwidth and fewer antennas, such as watches and sensors, on the same carrier as others"
            value={!!config?.redCap && `RNTI ${config.redCap.rntis.join(", ")}`}
            onOpen={onConfigureRedCap}
          />
        </ul>
      </Group>

      <Group title={selectedSlot ? `Slot #${selectedSlot.index}` : "Slot"} hint="What the selected slot has">
        {!selectedSlot && <p className="empty-hint">Select or add a slot to place channels.</p>}
        {selectedSlot && activeBrush && (
          <p className="brush-hint">
            Placing <strong>{activeBrush}</strong> — click or drag on the grid. Esc to cancel.
          </p>
        )}
        <div className="tree-link">Downlink{downlink.length > 1 && bwp && ` · ${bwp.label}`}</div>
        <ul className="tree-list">
          {pdcchs()}
          <li>
            <button
              className="tree-item"
              disabled={!bwp || !hasNumber}
              title={
                hasNumber
                  ? "Add a CORESET: the blocks and symbols that PDCCHs can be in, the same in every slot. PDCCHs need one"
                  : "There is a CORESET for every number that one can have (TS 38.331)"
              }
              onClick={() => onOpenCoreset(null)}
            >
              <span className="swatch coreset" style={{ background: channelDef("PDCCH").color }} />
              <span className="tree-item-label">
                CORESET{coresets.length === 0 && <span className="tree-note"> none yet</span>}
              </span>
              <span className="tree-add">+</span>
            </button>
          </li>
          {placed("DL")}
        </ul>
        <div className="tree-link">Uplink</div>
        <ul className="tree-list">{placed("UL")}</ul>
      </Group>
    </div>
  );
}
