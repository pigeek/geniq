import { useState } from "react";
import { bwpFitsCarrier, type Bwp } from "../domain/carrier";
import {
  bwpsWithoutRedCap,
  defaultNcdSsb,
  defaultRedCapBwps,
  defaultRedCapPrach,
  initialBwp,
  isDedicated,
  redCapBandwidthMHz,
  redCapDownlinkBwps,
  redCapMaxRbs,
  redCapWithin,
  type RedCapConfig,
} from "../domain/redcap";
import { broadcastSpan } from "../domain/defaults";
import { kSsbRange, SSB_PERIODICITIES, SSB_TIME_OFFSETS, ssbBlockedRbs, ssbStartStep, type NcdSsb } from "../domain/ssb";
import type { Link, Waveform } from "../domain/types";
import { validateDevices, validatePrach } from "../domain/validate";
import { uid } from "../state/ids";
import { useStore } from "../state/store";
import { Dialog, OnOffButtons } from "./Dialog";
import { PrachFields } from "./PrachFields";
import { RntiList } from "./RntiList";

const LINKS: Link[] = ["DL", "UL"];

/** An RNTI that no device has yet. New channels get 1. */
function freeRnti(wf: Waveform): number {
  const taken = new Set(wf.slots.flatMap((s) => s.allocations.filter(isDedicated).map((a) => Number(a.params.rnti ?? 1))));
  let rnti = 2;
  while (taken.has(rnti)) rnti++;
  return rnti;
}

/** Devices with reduced capability on the carrier: which they are, and the initial bandwidth parts they have. */
export function RedCapDialog({ onClose }: { onClose: () => void }) {
  const { waveform, dispatch } = useStore();
  const [redCap, setRedCap] = useState<RedCapConfig>(() => waveform!.config.redCap ?? { rntis: [freeRnti(waveform!)] });
  // They need parts of their own where the cell's are wider than they can have.
  const [own, setOwn] = useState<Bwp[]>(() => {
    const { config, bwps } = waveform!;
    if (config.redCap) return bwps.filter((b) => b.isRedCapInitial);
    const tooWide = LINKS.some((link) => (initialBwp(bwps, link)?.numRb ?? 0) > redCapMaxRbs(config));
    return tooWide ? defaultRedCapBwps(config, broadcastSpan(waveform!), () => uid("bwp")) : [];
  });
  if (!waveform) return null;

  const { config, ssb } = waveform;
  const most = redCapMaxRbs(config);
  const shared = waveform.bwps.filter((b) => !b.isRedCapInitial);
  const bwps = [...shared, ...own];
  const draft = { ...waveform, config: { ...config, redCap: redCapWithin(redCap, bwps) }, bwps };
  const problems = [...validateDevices(draft), ...validatePrach(draft, true)];
  const uplink = own.find((b) => b.link === "UL");
  const fit = own.every((b) => bwpFitsCarrier(b, config.nRB));
  const patch = (link: Link, p: Partial<Bwp>) => setOwn((list) => list.map((b) => (b.link === link ? { ...b, ...p } : b)));
  const setOwned = (link: Link, on: boolean) =>
    setOwn((list) => [
      ...list.filter((b) => b.link !== link),
      ...(on ? defaultRedCapBwps(config, broadcastSpan(waveform), () => uid("bwp")).filter((b) => b.link === link) : []),
    ]);

  // The SSB of each downlink part.
  const ssbs = redCap.ssbs ?? [];
  const cells = ssb.enabled ? ssbBlockedRbs(config, ssb) : null;
  const kRange = kSsbRange(config, ssb.ssbCase);
  const parts = cells || ssbs.length ? redCapDownlinkBwps(config, bwps, redCap) : [];
  const setSsb = (bwpId: string, own: NcdSsb | null) =>
    setRedCap((r) => {
      const { ssbs: before = [], ...rest } = r;
      const list = own && before.some((x) => x.bwpId === bwpId) ? before.map((x) => (x.bwpId === bwpId ? own : x)) : [...before.filter((x) => x.bwpId !== bwpId), ...(own ? [own] : [])];
      return list.length ? { ...rest, ssbs: list } : rest;
    });

  return (
    <Dialog
      title="RedCap devices"
      wide
      onClose={onClose}
      footer={
        <OnOffButtons
          on={Boolean(config.redCap)}
          canTurnOn={redCap.rntis.length > 0 && fit}
          onTurnOff={() => {
            dispatch({ type: "SET_RED_CAP", redCap: undefined, bwps: bwpsWithoutRedCap(waveform.bwps, waveform.slots) });
            onClose();
          }}
          onCancel={onClose}
          onSave={() => {
            dispatch({ type: "SET_RED_CAP", redCap: draft.config.redCap, bwps });
            onClose();
          }}
        />
      }
    >
      <div className="hint">
        Devices with reduced capability, such as watches and sensors, share a carrier with normal ones. They have{" "}
        {redCapBandwidthMHz(config)} MHz of it at most ({most} RB here), receive one or two layers and send one (TS 38.306
        §4.2.21.1). Every device that is not listed is a normal one.
      </div>
      <label className="field">
        <span>RNTIs of the RedCap devices</span>
        <RntiList rntis={redCap.rntis} onChange={(rntis) => setRedCap((r) => ({ ...r, rntis }))} />
      </label>
      {config.duplexMode === "FDD" && (
        <label className="field" title="halfDuplexFDD-TypeA-RedCap: what they send is kept apart from what they receive (TS 38.213 §17.2)">
          <span>Of these, half-duplex: they cannot send and receive at once</span>
          <RntiList
            rntis={redCap.halfDuplex ?? []}
            onChange={(halfDuplex) => setRedCap(({ halfDuplex: _, ...rest }) => (halfDuplex.length ? { ...rest, halfDuplex } : rest))}
          />
        </label>
      )}

      {LINKS.map((link) => {
        const mine = own.find((b) => b.link === link);
        const cells = initialBwp(shared, link);
        return (
          <fieldset key={link} className="tdd-block">
            <legend>Initial {link} bandwidth part</legend>
            <div className="field-row">
              <label className="field">
                <span>Which one they use</span>
                <select value={mine ? "own" : "cell"} onChange={(e) => setOwned(link, e.target.value === "own")}>
                  <option value="cell">The cell's{cells ? ` (${cells.numRb} RB)` : ""}</option>
                  <option value="own">One of their own</option>
                </select>
              </label>
              {mine && (
                <>
                  <label className="field">
                    <span>Start RB (in carrier)</span>
                    <input type="number" min={0} max={config.nRB - 1} value={mine.startRb} onChange={(e) => patch(link, { startRb: Math.max(0, Number(e.target.value)) })} />
                  </label>
                  <label className="field">
                    <span>
                      N<sub>RB</sub>
                    </span>
                    <input type="number" min={1} max={most} value={mine.numRb} onChange={(e) => patch(link, { numRb: Math.max(1, Number(e.target.value)) })} />
                  </label>
                </>
              )}
            </div>
            {mine && !bwpFitsCarrier(mine, config.nRB) && <div className="hint warn-hint">Does not fit the {config.nRB}-RB carrier.</div>}
          </fieldset>
        );
      })}

      {parts.map((bwp) => {
        const own = ssbs.find((x) => x.bwpId === bwp.id);
        const hasCells = cells && cells.startRb >= bwp.startRb && cells.startRb + cells.numRb <= bwp.startRb + bwp.numRb;
        return (
          <fieldset key={bwp.id} className="tdd-block">
            <legend>SSB in “{bwp.label}”</legend>
            <div className="field-row">
              <label className="field">
                <span>Which one it has</span>
                <select value={own ? "own" : "cell"} onChange={(e) => setSsb(bwp.id, e.target.value === "own" ? defaultNcdSsb(config, ssb, bwp) : null)}>
                  <option value="cell">{hasCells ? "The cell's" : "None"}</option>
                  <option value="own">One of its own</option>
                </select>
              </label>
              {own && (
                <>
                  <label className="field">
                    <span>Start RB (in carrier)</span>
                    <input type="number" min={0} max={config.nRB - 1} step={ssbStartStep(config, ssb.ssbCase)} value={own.startRb} onChange={(e) => setSsb(bwp.id, { ...own, startRb: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>
                      k<sub>SSB</sub> ({kRange.min}–{kRange.max}, {kRange.unitKhz} kHz)
                    </span>
                    <input type="number" min={kRange.min} max={kRange.max} step={kRange.step} value={own.kSsb} onChange={(e) => setSsb(bwp.id, { ...own, kSsb: Number(e.target.value) })} />
                  </label>
                </>
              )}
            </div>
            {own && (
              <div className="field-row">
                <label className="field">
                  <span>Periodicity</span>
                  <select value={own.periodicityMs ?? ""} onChange={(e) => setSsb(bwp.id, { ...own, periodicityMs: Number(e.target.value) || undefined })}>
                    <option value="">The cell's ({ssb.periodicityMs} ms)</option>
                    {SSB_PERIODICITIES.filter((ms) => ms > ssb.periodicityMs || ms === own.periodicityMs).map((ms) => (
                      <option key={ms} value={ms}>
                        {ms} ms
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>First burst after the cell's</span>
                  <select value={own.timeOffsetMs ?? 0} onChange={(e) => setSsb(bwp.id, { ...own, timeOffsetMs: Number(e.target.value) || undefined })}>
                    <option value={0}>At the same time</option>
                    {SSB_TIME_OFFSETS.filter((ms) => config.duplexMode === "FDD" || ms % ssb.periodicityMs === 0 || ms === own.timeOffsetMs).map((ms) => (
                      <option key={ms} value={ms}>
                        {ms} ms later
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </fieldset>
        );
      })}
      {parts.length > 0 && (
        <div className="hint">
          RedCap devices need an SSB in the bandwidth part they are in. One that the part has of its own (NonCellDefiningSSB) is like the
          cell's, but its MIB points to no SIB1. Normal devices are not told of it: keep their data off it with “Reserved blocks”.
        </div>
      )}

      {uplink && (
        <>
          <fieldset className="tdd-block">
            <legend>Random access</legend>
            <label className="field">
              <span>Which settings they use</span>
              <select
                value={redCap.prach ? "own" : "cell"}
                onChange={(e) => {
                  const own = e.target.value === "own";
                  setRedCap(({ prach: _, ...rest }) => (own ? { ...rest, prach: defaultRedCapPrach(config, waveform.prach, uplink) } : rest));
                }}
              >
                <option value="cell">The cell's</option>
                <option value="own">Their own</option>
              </select>
            </label>
            {redCap.prach && (
              <div className="hint">
                One preamble of a RedCap device is sent on each of these occasions, besides those under “PRACH”. If both have the same
                occasions, give them different preambles.
              </div>
            )}
          </fieldset>
          {redCap.prach && (
            <PrachFields waveform={draft} prach={redCap.prach} bwp={uplink} of="Random access" onChange={(prach) => setRedCap((r) => ({ ...r, prach }))} />
          )}
        </>
      )}

      {problems.map(({ message }) => (
        <div key={message} className="hint warn-hint">
          {message}
        </div>
      ))}
      <div className="hint">
        More bandwidth parts for them are set under “Bandwidth parts”: “Configured for” says who has one. To give a channel to a RedCap device, put it in
        one of those parts and set its RNTI.
      </div>
    </Dialog>
  );
}
