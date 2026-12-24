import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { symbolsPerSlot } from "../domain/nr";
import { retuned, whyNotAt } from "../domain/retune";
import { fileSlug, generatorInput } from "../domain/serialize";
import { validateWaveform } from "../domain/validate";
import { describeSession, generateForDownload, generateInto } from "../generator/browser";
import type { Downloads } from "../generator/downloads";
import { captureBytesAtMost, formatBytes, whyNoCapture } from "../generator/estimate";
import type { Outcome, Progress } from "../generator/run";
import { COMPRESSIONS, isModulationCompression, type About, type Compression, type GeneratorOptions } from "../generator/wasm";
import { useStore } from "../state/store";
import { Dialog } from "./Dialog";
import { RetuneNotes } from "./FrequencyDialog";
import { FrequencyFields } from "./FrequencyFields";
import { frequenciesOf, inputOf, type FrequencyInput } from "./frequencyInput";
import { useSaving } from "./useSaving";

type State =
  | { step: "choosing"; problem?: string }
  | { step: "running"; progress: Progress | null; stop: AbortController }
  | { step: "done"; outcome: Outcome; to: { folder: string } | { downloads: Downloads } };

const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError";
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Turns the waveform into files, in a folder of the user's choice or as downloads, without a server. */
export function GenerateDialog({ onClose }: { onClose: () => void }) {
  const original = useStore().waveform!;
  /** Another frequency for this run, as typed. The waveform keeps its own. */
  const [tuning, setTuning] = useState<FrequencyInput | null>(null);
  // Each digit moves the whole waveform, so typing goes ahead of that.
  const settledTuning = useDeferredValue(tuning);
  const { waveform, refusal } = useMemo(() => {
    if (!settledTuning) return { waveform: original, refusal: null };
    const frequencies = frequenciesOf(original.config, settledTuning);
    const refusal = whyNotAt(original.config, frequencies.carrierFreqMHz);
    return { waveform: refusal ? original : retuned(original, frequencies), refusal };
  }, [original, settledTuning]);
  const noCapture = whyNoCapture(waveform);
  const [options, setOptions] = useState<GeneratorOptions>(() => ({
    name: fileSlug(waveform.config.name),
    seed: 0,
    fapi: false,
    fronthaul: !noCapture,
    iq: !!noCapture,
    sampleFormat: "complex64",
    phaseCompensation: false,
    eaxcId: 0,
    vlanId: 1,
    compression: "bfp",
    iqWidth: 9,
    compressionHeader: false,
    mtu: 9000,
  }));
  const [state, setState] = useState<State>({ step: "choosing" });
  const [about, setAbout] = useState<About | null>(null);
  const document = useMemo(() => generatorInput(waveform), [waveform]);
  const running = useRef<AbortController | null>(null);

  /** Finished files that the browser keeps until they are let go. */
  const kept = useRef<Downloads | null>(null);
  const letGo = () => {
    kept.current?.letGo();
    kept.current = null;
  };

  const saving = useSaving();
  const unsupported = saving?.to === "nowhere" ? saving.because : null;
  const { errors, findings } = useMemo(() => validateWaveform(waveform), [waveform]);
  const blocked = saving === null || unsupported !== null || refusal !== null || errors > 0 || waveform.slots.length === 0;

  // Leaving the editor stops a run; nothing would show its result.
  useEffect(
    () => () => {
      running.current?.abort();
      letGo();
    },
    [],
  );

  useEffect(() => {
    if (blocked) return;
    let current = true;
    describeSession(document, options).then(
      (session) => current && setAbout(session),
      (error: unknown) => current && setState({ step: "choosing", problem: reasonOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [blocked, document, options]);

  /** Files whose download was started. */
  const [started, setStarted] = useState<ReadonlySet<string>>(new Set());
  const download = (names: string[]) =>
    void kept.current?.start(names, (name) => setStarted((before) => new Set(before).add(name)));

  const patch = (change: Partial<GeneratorOptions>) => {
    setState({ step: "choosing" });
    setOptions((o) => ({ ...o, ...change }));
  };

  function tune(input: FrequencyInput) {
    const back = inputOf(original.config);
    const isBack = input.carrier === back.carrier && input.uplink === back.uplink;
    setTuning(isBack ? null : input);
    // Runs at several frequencies go into files of their own.
    const { name } = original.config;
    patch({ name: fileSlug(isBack ? name : [name, input.carrier, "MHz", ...(input.uplink ? ["uplink", input.uplink] : [])].join(" ")) });
  }

  async function start() {
    let folder: FileSystemDirectoryHandle | null = null;
    if (saving?.to === "folder") {
      try {
        folder = await window.showDirectoryPicker!({ id: "geniq", mode: "readwrite" });
      } catch (error) {
        if (!isAbort(error)) setState({ step: "choosing", problem: reasonOf(error) });
        return;
      }
    }
    const stop = new AbortController();
    setStarted(new Set());
    running.current = stop;
    setState({ step: "running", progress: null, stop });
    try {
      let shown = 0;
      const onProgress = (progress: Progress) => {
        // This thread also hands out the work, so it should not spend its time drawing.
        if (performance.now() - shown < 100) return;
        shown = performance.now();
        setState({ step: "running", progress, stop });
      };
      const run = { document, options, signal: stop.signal, onProgress };
      if (folder) {
        setState({ step: "done", outcome: await generateInto(folder, run), to: { folder: folder.name } });
      } else {
        const { outcome, downloads } = await generateForDownload(run);
        kept.current = downloads;
        if (stop.signal.aborted) letGo();
        setState({ step: "done", outcome, to: { downloads } });
      }
    } catch (error) {
      setState({ step: "choosing", problem: isAbort(error) ? "Stopped. No files were kept." : reasonOf(error) });
    } finally {
      running.current = null;
    }
  }

  /** µ-law has a sign and two bits of mantissa at least. */
  const leastWidth = (compression: Compression) => (compression === "mu-law" ? 3 : 1);
  const chooseCompression = (compression: Compression) =>
    patch({ compression, iqWidth: Math.max(leastWidth(compression), options.iqWidth) });

  const busy = state.step === "running";
  const nothingChosen = !options.fapi && !options.fronthaul && !options.iq;
  const number = (key: "seed" | "eaxcId" | "prachEaxcId" | "ssbEaxcId" | "vlanId" | "iqWidth", label: string, min: number, max: number) => (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={options[key] ?? about?.[key === "ssbEaxcId" ? key : "prachEaxcId"] ?? ""}
        disabled={busy}
        onChange={(e) => patch({ [key]: Math.min(max, Math.max(min, Math.trunc(Number(e.target.value)))) })}
      />
    </label>
  );
  const output = (key: "fapi" | "fronthaul" | "iq", title: string, detail: string, possible = true) => (
    <label className="output-choice">
      <input type="checkbox" checked={options[key]} disabled={busy || !possible} onChange={(e) => patch({ [key]: e.target.checked })} />
      <span>
        <strong>{title}</strong>
        <span className="muted">{detail}</span>
      </span>
    </label>
  );

  return (
    <Dialog
      title="Generate signal"
      onClose={busy ? undefined : onClose}
      footer={
        <>
          {state.step === "running" ? (
            <button className="btn ghost" onClick={() => state.stop.abort()}>
              Stop
            </button>
          ) : state.step === "done" ? (
            <>
              <button
                className="btn ghost"
                onClick={() => {
                  letGo();
                  setState({ step: "choosing" });
                }}
              >
                Generate again
              </button>
              <button className={"btn " + ("downloads" in state.to ? "ghost" : "primary")} onClick={onClose}>
                Close
              </button>
              {"downloads" in state.to && (
                <button className="btn primary" onClick={() => download(state.outcome.files.map(({ name }) => name))}>
                  {state.outcome.files.length === 1 ? "Download" : `Download all ${state.outcome.files.length} files`}
                </button>
              )}
            </>
          ) : (
            <>
              <button className="btn ghost" onClick={onClose}>
                Cancel
              </button>
              <button className="btn primary" disabled={blocked || nothingChosen || tuning !== settledTuning} onClick={start}>
                {saving?.to === "downloads" ? "Generate" : "Choose folder and generate"}
              </button>
            </>
          )}
        </>
      }
    >
      {unsupported && (
        <div className="hint warn-hint">
          {unsupported} Your waveform is not lost: export it here and import it there.
        </div>
      )}
      {!unsupported && original.slots.length > 0 && state.step !== "done" && (
        <>
          <div className="field-row">
            <FrequencyFields grid={original.config} value={tuning ?? inputOf(original.config)} disabled={busy} onChange={tune} />
          </div>
          {tuning && !refusal && (
            <div className="hint">Only this run is at {waveform.config.carrierFreqMHz} MHz. The waveform stays at {original.config.carrierFreqMHz} MHz. The files are named “{options.name}”.</div>
          )}
          <RetuneNotes from={original} to={waveform} />
        </>
      )}
      {!unsupported && refusal && <div className="hint warn-hint">{refusal}</div>}
      {!unsupported && !refusal && errors > 0 && settledTuning && (
        <div className="hint warn-hint">
          At {waveform.config.carrierFreqMHz} MHz this waveform has {errors} {errors === 1 ? "error" : "errors"}:
          {findings
            .filter(({ severity }) => severity === "error")
            .slice(0, 5)
            .map(({ message }, i) => (
              <div key={i}>{message}</div>
            ))}
          {errors > 5 && <div>… and {errors - 5} more.</div>}
        </div>
      )}
      {!unsupported && errors === 0 && waveform.slots.length === 0 && (
        <div className="hint warn-hint">This waveform has no slots yet. Add some from the timeline.</div>
      )}

      {!blocked && state.step !== "done" && (
        <>
          <div className="hint">
            {saving.to === "folder"
              ? "Everything is computed in this browser and written straight to a folder you choose. Nothing is uploaded. " +
                "Files with the same name are replaced."
              : "Everything is computed in this browser, and you download the files from it afterwards. Nothing is uploaded. " +
                "Until then they take room on your disk, so a signal needs twice its size for a while."}
          </div>
          {output(
            "fronthaul",
            "O-RAN fronthaul capture (.pcap)",
            noCapture ??
              "Split 7.2x C-plane and U-plane over eCPRI, one eAxC per antenna port, with the uplink a radio would return." +
                (options.fronthaul && about
                  ? ` At most ${formatBytes(captureBytesAtMost(about, waveform.config.nRB, symbolsPerSlot(waveform.config.cyclicPrefix), options))}.`
                  : ""),
            !noCapture,
          )}
          {options.fronthaul && (
            <div className="field-row">
              <label className="field">
                <span>Compression of I and Q</span>
                <select value={options.compression} disabled={busy} onChange={(e) => chooseCompression(e.target.value as Compression)}>
                  {Object.entries(COMPRESSIONS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {number(
                "iqWidth",
                isModulationCompression(options.compression) ? "Bits per I and Q, uplink" : "Bits per I and Q",
                leastWidth(options.compression),
                16,
              )}
              <label className="field">
                <span>Compression header</span>
                <select
                  value={options.compressionHeader || isModulationCompression(options.compression) ? "on" : "off"}
                  disabled={busy || isModulationCompression(options.compression)}
                  title="udCompHdr in every section. Without it, a receiver has to be configured with the method and the bits."
                  onChange={(e) => patch({ compressionHeader: e.target.value === "on" })}
                >
                  <option value="off">None</option>
                  <option value="on">In every section</option>
                </select>
              </label>
            </div>
          )}
          {options.fronthaul && isModulationCompression(options.compression) && (
            <div className="hint">
              The downlink is sent as constellation points, with 1 bit per I and Q for QPSK up to 5 for 1024QAM. What a
              radio receives has no constellation, so the uplink has block floating point.
            </div>
          )}
          {options.fronthaul && (
            <div className="field-row">
              {number("eaxcId", "eAxC of port 0", 0, 65535 - 32)}
              {typeof about?.prachEaxcId === "number" && number("prachEaxcId", "eAxC of PRACH", 0, 65535)}
              {typeof about?.ssbEaxcId === "number" && number("ssbEaxcId", "eAxC of the SSB on port 0", 0, 65535 - 32)}
              {number("vlanId", "VLAN", 1, 4094)}
            </div>
          )}
          {options.fronthaul && typeof about?.redCapPrachEaxcId === "number" && (
            <div className="hint">The PRACH of RedCap devices has settings of its own, and eAxC {about.redCapPrachEaxcId}, the one after that of PRACH.</div>
          )}
          {output(
            "iq",
            "Time-domain IQ (.iq)",
            "Baseband samples, one file per antenna port and link, each with a JSON description." +
              (options.iq && about ? ` ${formatBytes(about.sampleBytes)}.` : ""),
          )}
          {options.iq && (
            <div className="field-row">
              <label className="field">
                <span>Sample format</span>
                <select
                  value={options.sampleFormat}
                  disabled={busy}
                  onChange={(e) => patch({ sampleFormat: e.target.value as GeneratorOptions["sampleFormat"] })}
                >
                  <option value="complex64">32-bit float</option>
                  <option value="int16">16-bit integer</option>
                </select>
              </label>
              <label className="field">
                <span>Phase compensation (TS 38.211 §5.4)</span>
                <select
                  value={options.phaseCompensation ? "on" : "off"}
                  disabled={busy}
                  onChange={(e) => patch({ phaseCompensation: e.target.value === "on" })}
                >
                  <option value="off">Off: baseband analysis</option>
                  <option value="on">
                    On: mixing up to {waveform.config.carrierFreqMHz} MHz
                    {waveform.config.duplexMode === "FDD" && waveform.config.uplinkFreqMHz
                      ? `, uplink ${waveform.config.uplinkFreqMHz} MHz`
                      : ""}
                  </option>
                </select>
              </label>
            </div>
          )}
          {output("fapi", "FAPI messages (.fapi)", "The slot-by-slot PDUs in geniq's binary encoding.")}
          <div className="field-row">{number("seed", "Seed of the filler payload", 0, 2 ** 32 - 1)}</div>
        </>
      )}

      {state.step === "choosing" && state.problem && <div className="hint warn-hint">{state.problem}</div>}
      {state.step === "running" && <RunningBar progress={state.progress} />}
      {state.step === "done" && <Result outcome={state.outcome} to={state.to} started={started} onDownload={download} />}
    </Dialog>
  );
}

function RunningBar({ progress }: { progress: Progress | null }) {
  return (
    <div role="status">
      <progress max={progress?.slots ?? 1} value={progress?.slotsWritten} style={{ width: "100%" }} />
      <div className="muted">
        {progress
          ? `Slot ${progress.slotsWritten} of ${progress.slots}, ${formatBytes(progress.bytes)} written`
          : "Starting…"}
      </div>
    </div>
  );
}

function Result({ outcome, to, started, onDownload }: {
  outcome: Outcome;
  to: { folder: string } | { downloads: Downloads };
  started: ReadonlySet<string>;
  onDownload: (names: string[]) => void;
}) {
  const seconds = outcome.seconds.toFixed(1);
  return (
    <>
      <div className="hint">
        {"folder" in to
          ? `Written to the folder “${to.folder}” in ${seconds} s.`
          : `Generated in ${seconds} s. Download the files before you close this: the browser keeps them no longer. ` +
            "It may ask whether this site can download several."}
      </div>
      <table className="output-files">
        <tbody>
          {outcome.files.map((file) => (
            <tr key={file.name}>
              <td>
                {"folder" in to ? (
                  file.name
                ) : (
                  <button className="link-btn" onClick={() => onDownload([file.name])}>
                    {file.name}
                  </button>
                )}
              </td>
              <td>{formatBytes(file.bytes)}</td>
              {"downloads" in to && <td className="muted">{started.has(file.name) ? "✓ Started" : ""}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      {outcome.warnings.length > 0 && (
        <div className="hint warn-hint">
          {outcome.warnings.slice(0, 20).map((warning) => (
            <div key={warning}>{warning}</div>
          ))}
          {outcome.warnings.length > 20 && <div>… and {outcome.warnings.length - 20} more.</div>}
        </div>
      )}
    </>
  );
}
