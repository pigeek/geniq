"""The `geniq` command line: turn a waveform document into artifacts, and check them.

Two verbs, deliberately. ``generate`` writes the artifacts; ``verify`` reads them
back and re-derives from the same document to prove they still describe it. They
are separate because verification is the interesting half — an artifact nobody
read back is a claim, not a result — and because a capture handed over on a USB
stick has to be checkable without regenerating anything.

Exit codes are part of the interface, so a build step can branch on them:

====  =========================================================================
0     Success. Everything asked for was produced, or everything checked passed.
1     Verification failed. The artifacts exist and were read; they do not match.
2     The command line or the document could not be used at all.
====  =========================================================================

The 1/2 split is what lets CI tell "the generator has a bug" from "you pointed
me at the wrong file", which are very different pages to open.
"""

from __future__ import annotations

import argparse
import glob
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Sequence

import numpy as np

from . import __version__
from .document import DocumentError, WaveformDocument, load_document
from .fapi import WireError
from .fapi import verify as fapi_verify
from .fapi import write as fapi_write
from .generate import GenerationError, GridGenerator, demodulator_scale, generate_iq, iq_file_names, read_iq, write_iq
from .ofh import configured_gain, generate_ofh_capture, verify_ofh_capture, write_ofh_capture

EXIT_OK = 0
EXIT_VERIFY_FAILED = 1
#: Also what argparse itself exits with on a usage error, so the two agree.
EXIT_USAGE = 2

#: Enough mismatches to see the shape of a failure without burying the summary.
MAX_MISMATCHES_SHOWN = 5

ARTIFACT_SUFFIX = {"fapi": ".fapi", "pcap": ".pcap", "iq": ".iq"}

#: EVM below which a demodulated IQ artifact is considered to reproduce its grid.
#: ocudu's modulator emits complex int16 (about -80 dB of quantisation at the
#: level `modulator_scale` sets), but its grid holds bf16, whose step is far
#: coarser: nearly every resource element rounds back to the value it was written
#: with. The int16 file holds the modulator's integers themselves.
IQ_EVM_LIMIT = 1e-4


# ---- Output helpers ----


def _human_bytes(count: int) -> str:
    size = float(count)
    for unit in ("B", "KiB", "MiB", "GiB"):
        if size < 1024 or unit == "GiB":
            return f"{size:.0f} {unit}" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024
    return f"{size:.1f} GiB"  # pragma: no cover - unreachable, the loop returns


def _db(ratio: float) -> str:
    """An EVM ratio as dB. Zero error is exactly zero, not a small number."""
    return "-inf dB" if ratio <= 0 else f"{20 * np.log10(ratio):.1f} dB"


def _evm(received: np.ndarray, transmitted: np.ndarray) -> float:
    """RMS error over the *occupied* resource elements only.

    Averaging over the empty ones would divide a fixed error by a growing number
    of zeros and make a lightly loaded slot look better than a full one.
    """
    occupied = transmitted != 0
    if not occupied.any():
        return 0.0
    error = np.abs(received[occupied] - transmitted[occupied]) ** 2
    reference = np.abs(transmitted[occupied]) ** 2
    return float(np.sqrt(error.mean() / reference.mean()))


def _warn(message: str) -> None:
    print(f"warning: {message}", file=sys.stderr)


def _fail(message: str) -> None:
    print(f"geniq: {message}", file=sys.stderr)


def _report_warnings(warnings: Sequence[str]) -> None:
    """Warnings go to stderr, and every one of them is shown.

    A MIB that no UE could follow, or a channel the backend silently did not
    emit, is exactly the finding that must not be buried under a success line —
    so there is no truncation here and no quiet mode.
    """
    for warning in warnings:
        _warn(warning)


def _document_line(doc: WaveformDocument, path: Path) -> str:
    frames = len({int(s["SFN"]) for s in doc.slots})
    return (
        f"{path}: {doc.name} — {len(doc.slots)} slots over {frames} frame(s), "
        f"{doc.n_rb} RB @ {doc.scs_khz} kHz (mu={doc.mu})"
    )


def _load(doc_path: Path) -> WaveformDocument:
    """Read the document, checking the path first.

    ``load_document`` also accepts raw JSON text, so a mistyped path falls
    through to being parsed as a document *body* and fails as a syntax error —
    which points at the wrong problem entirely.
    """
    if not doc_path.exists():
        raise DocumentError(f"no such document: {doc_path}")
    return load_document(doc_path)


def _ensure_ocudu() -> None:
    """Fail early and legibly when the extension is missing.

    The alternative is an ImportError traceback from three frames deep inside a
    generator, which tells the user nothing about what to install.
    """
    try:
        import ocudu_py  # noqa: F401
    except ImportError as exc:
        raise GenerationError(
            f"the ocudu_py extension is not available ({exc}). "
            "Building the signal needs it; see backend/README.md for the build steps."
        ) from exc


# ---- generate ----


def _run_generate(args: argparse.Namespace) -> int:
    doc_path = Path(args.document)
    doc = _load(doc_path)
    _report_warnings(doc.warnings)

    # No artifact flag means all of them: the common case is "give me everything
    # for this document", and making that the default keeps it a one-liner.
    wanted = {"fapi": args.fapi, "pcap": args.pcap, "iq": args.iq}
    if args.all or not any(wanted.values()):
        wanted = dict.fromkeys(wanted, True)

    out_dir = Path(args.out)
    stem = doc_path.stem
    print(_document_line(doc, doc_path))

    if wanted["fapi"]:
        path = fapi_write(out_dir / f"{stem}{ARTIFACT_SUFFIX['fapi']}", doc.fapi)
        frames = len({int(s["SFN"]) for s in doc.slots})
        print(f"  fapi  {path}  {_human_bytes(path.stat().st_size)}  {len(doc.slots)} slots, {frames} frame(s)")

    if wanted["pcap"] or wanted["iq"]:
        _ensure_ocudu()
        generator = GridGenerator(doc, seed=args.seed)
        # One pass of grid generation feeds both artifacts. Generating them twice
        # is not just slow: the pcap and the IQ are meant to describe the *same*
        # signal, and two independent passes are two chances for them to differ.
        slots = list(generator.generate())

        if wanted["pcap"]:
            captures = generate_ofh_capture(doc, generator=generator, slots=slots)
            path = write_ofh_capture(out_dir / f"{stem}{ARTIFACT_SUFFIX['pcap']}", captures)
            packets = sum(len(capture.frames) for capture in captures)
            print(
                f"  pcap  {path}  {_human_bytes(path.stat().st_size)}  "
                f"{packets} packets over {len(captures)} slots"
            )

        if wanted["iq"]:
            for port, name in enumerate(iq_file_names(stem, generator.nof_ports)):
                waveform = generate_iq(doc, generator=generator, slots=slots, port=port)
                path, sidecar = write_iq(out_dir / name, waveform, dtype=args.iq_dtype)
                print(
                    f"  iq    {path}  {_human_bytes(path.stat().st_size)}  "
                    f"{len(waveform.samples)} samples ({args.iq_dtype}), "
                    f"{waveform.duration_s * 1e3:.3f} ms @ {waveform.sample_rate_hz / 1e6:.3f} MHz"
                )
                # The sidecar is not an optional extra — raw samples do not say their
                # own sample rate — so it is named rather than left to be discovered.
                print(f"        {sidecar}  {_human_bytes(sidecar.stat().st_size)}  sample rate, slot offsets, warnings")

        _report_warnings(generator.warnings)

    return EXIT_OK


# ---- verify ----


@dataclass
class _Check:
    """The outcome of checking one artifact."""

    kind: str
    path: Path
    ok: bool
    summary: str
    detail: list[str] = field(default_factory=list)


def _verify_fapi(path: Path, doc: WaveformDocument) -> _Check:
    try:
        mismatches = fapi_verify(doc.fapi, path.read_bytes())
    except WireError as exc:
        # A file that cannot be parsed at all is still a verification result, not
        # a crash: the artifact was found and read, and it is wrong.
        return _Check("fapi", path, False, "unreadable", [str(exc)])

    if not mismatches:
        return _Check("fapi", path, True, f"projection reproduced exactly ({len(doc.slots)} slots)")

    detail = [str(m) for m in mismatches[:MAX_MISMATCHES_SHOWN]]
    if len(mismatches) > MAX_MISMATCHES_SHOWN:
        detail.append(f"... and {len(mismatches) - MAX_MISMATCHES_SHOWN} more")
    return _Check("fapi", path, False, f"{len(mismatches)} field mismatch(es)", detail)


def _verify_pcap(path: Path, generator: GridGenerator, slots: list) -> _Check:
    result = verify_ofh_capture(
        path,
        slots,
        n_rb=generator.n_rb,
        scs_khz=generator.scs_khz,
        cyclic_prefix=generator.cyclic_prefix,
        iq_scale=configured_gain(generator.doc),
    )
    summary = (
        f"{result.symbols_checked} symbols over {result.slots_checked} slots, "
        f"{result.cplane_messages} C-plane, max EVM {_db(result.max_evm)}"
    )
    detail = [f"slot {sfn}.{slot} is missing from the capture" for sfn, slot in result.missing[:MAX_MISMATCHES_SHOWN]]
    detail += result.errors[:MAX_MISMATCHES_SHOWN]
    return _Check("pcap", path, result.ok, summary, detail)


def _verify_iq(path: Path, generator: GridGenerator, slots: list) -> _Check:
    """Demodulate the artifact and compare it against the grids it came from.

    This is the arithmetic check that the samples on disk are the ones the
    schedule implies. It is not the *interesting* check — a blind UE-side
    receiver, which knows nothing about the document, is what proves the signal
    is acquirable — but it is the one that localises a fault to a slot.
    """
    import ocudu_py

    waveform = read_iq(path)
    errors: list[str] = []
    if len(waveform.slot_offsets) != len(slots):
        errors.append(
            f"artifact carries {len(waveform.slot_offsets)} slots, the document derives {len(slots)}"
        )

    demodulator = ocudu_py.OfdmDemodulator(
        numerology=waveform.mu,
        bw_rb=waveform.n_rb,
        dft_size=waveform.dft_size,
        cyclic_prefix=waveform.cyclic_prefix,
        scale=demodulator_scale(waveform.dft_size),
    )

    checked = 0
    max_evm = 0.0
    for entry, generated in zip(waveform.slot_offsets, slots):
        if (int(entry["sfn"]), int(entry["slot"])) != generated.key:
            errors.append(
                f"artifact slot {entry['sfn']}.{entry['slot']} where the document has "
                f"{generated.sfn}.{generated.slot}"
            )
            continue
        transmitted = generated.grid[waveform.port : waveform.port + 1]
        if not np.count_nonzero(transmitted):
            continue  # An empty slot carries no signal to compare against.

        start, count = int(entry["sampleOffset"]), int(entry["sampleCount"])
        segment = waveform.samples[start : start + count]
        if len(segment) != count:
            errors.append(f"slot {generated.sfn}.{generated.slot} is truncated: {len(segment)} of {count} samples")
            continue

        grid = ocudu_py.ResourceGrid(1, generator.nof_symbols, generator.nof_subc)
        demodulator.demodulate(grid, segment, 0, int(entry["slotInSubframe"]))
        evm = _evm(grid.to_numpy(), transmitted)
        max_evm = max(max_evm, evm)
        checked += 1
        if evm > IQ_EVM_LIMIT:
            errors.append(f"slot {generated.sfn}.{generated.slot}: EVM {_db(evm)} exceeds {_db(IQ_EVM_LIMIT)}")

    if not checked and not errors:
        errors.append("no occupied slot could be checked")

    summary = (
        f"{checked} slots demodulated, {len(waveform.samples)} samples, "
        f"{waveform.duration_s * 1e3:.3f} ms, max EVM {_db(max_evm)}"
    )
    return _Check("iq", path, not errors, summary, errors[:MAX_MISMATCHES_SHOWN])


def _resolve_target(explicit: str | None, default: Path) -> Path | None:
    """Where to look for one artifact.

    An explicit path that does not exist is a mistake worth stopping for; a
    default one that does not exist just means that artifact was never generated,
    which is not an error.
    """
    if explicit is not None:
        path = Path(explicit)
        if not path.exists():
            raise DocumentError(f"no such artifact: {path}")
        return path
    return default if default.exists() else None


def _port_files(first: Path) -> list[Path]:
    """The files of the other transmit ports, beside port 0's."""
    if not first.name.endswith(".port0.iq"):
        return [first]
    stem = first.name.removesuffix(".port0.iq")
    return sorted(first.parent.glob(f"{glob.escape(stem)}.port*.iq"), key=lambda path: path.name)


def _run_verify(args: argparse.Namespace) -> int:
    doc_path = Path(args.document)
    doc = _load(doc_path)
    _report_warnings(doc.warnings)

    # Artifacts default to the working directory under the document's stem —
    # where `geniq generate` puts them when it is not given --out.
    stem = doc_path.stem
    targets = {
        kind: _resolve_target(getattr(args, kind), Path(f"{stem}{suffix}"))
        for kind, suffix in ARTIFACT_SUFFIX.items()
    }
    targets["iq"] = targets["iq"] or _resolve_target(None, Path(f"{stem}.port0.iq"))
    if not any(targets.values()):
        raise DocumentError(
            f"found no artifacts for {doc_path} in {Path.cwd()}. "
            "Pass --fapi/--pcap/--iq with a path, or run `generate` first."
        )

    print(_document_line(doc, doc_path))
    checks: list[_Check] = []

    if targets["fapi"] is not None:
        checks.append(_verify_fapi(targets["fapi"], doc))

    if targets["pcap"] is not None or targets["iq"] is not None:
        _ensure_ocudu()
        # Re-derived from the document, exactly as `generate` did: the seed must
        # match the one the artifacts were written with, or the transport blocks
        # the document left unspecified will differ and every slot will disagree.
        generator = GridGenerator(doc, seed=args.seed)
        slots = list(generator.generate())
        _report_warnings(generator.warnings)

        if targets["pcap"] is not None:
            checks.append(_verify_pcap(targets["pcap"], generator, slots))
        if targets["iq"] is not None:
            checks.extend(_verify_iq(path, generator, slots) for path in _port_files(targets["iq"]))

    for check in checks:
        status = "OK  " if check.ok else "FAIL"
        print(f"  {check.kind:<5} {check.path}  {status}  {check.summary}")
        for line in check.detail:
            print(f"        {line}")

    failed = [check for check in checks if not check.ok]
    print(f"{len(checks)} artifact(s) checked, {len(failed)} failed")
    return EXIT_VERIFY_FAILED if failed else EXIT_OK


# ---- Argument parsing ----


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="geniq",
        description="Generate 5G NR signal artifacts from a geniq waveform document, and verify them.",
        epilog=(
            "exit codes:\n"
            "  0  success\n"
            "  1  verification failed — an artifact does not match the document\n"
            "  2  the command line or the document could not be used\n"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--version", action="version", version=f"geniq {__version__}")
    subparsers = parser.add_subparsers(dest="command", required=True)

    generate = subparsers.add_parser(
        "generate",
        help="write the FAPI, pcap and IQ artifacts for a document",
        description=(
            "Write signal artifacts for a waveform document. With no artifact flag, all three are written, "
            "named after the document (<stem>.fapi, <stem>.pcap, <stem>.iq plus its .iq.json sidecar; "
            "<stem>.port0.iq and so on with several transmit ports)."
        ),
    )
    generate.add_argument("document", help="the waveform document exported by the geniq editor")
    generate.add_argument("--out", default=".", metavar="DIR", help="directory to write into (default: .)")
    generate.add_argument("--fapi", action="store_true", help="write the binary FAPI projection")
    generate.add_argument("--pcap", action="store_true", help="write the O-RAN 7.2x fronthaul capture")
    generate.add_argument("--iq", action="store_true", help="write baseband samples and their sidecar")
    generate.add_argument("--all", action="store_true", help="write every artifact (the default)")
    generate.add_argument(
        "--seed",
        type=int,
        default=0,
        metavar="N",
        help="seed for transport blocks the document leaves unspecified (default: 0)",
    )
    generate.add_argument(
        "--iq-dtype",
        choices=["complex64", "int16"],
        default="complex64",
        help="sample format: complex64 is lossless, int16 is what most SDRs want (default: complex64)",
    )
    generate.set_defaults(func=_run_generate)

    verify = subparsers.add_parser(
        "verify",
        help="check written artifacts against the document they came from",
        description=(
            "Re-derive from the document and check each artifact. Without an explicit path, artifacts are "
            "looked for in the working directory under the document's stem; ones that are not there are "
            "skipped rather than failed."
        ),
    )
    verify.add_argument("document", help="the waveform document the artifacts were generated from")
    verify.add_argument("--fapi", metavar="PATH", help="the FAPI artifact to check")
    verify.add_argument("--pcap", metavar="PATH", help="the fronthaul capture to check")
    verify.add_argument("--iq", metavar="PATH", help="the baseband artifact to check (its sidecar must sit beside it)")
    verify.add_argument(
        "--seed",
        type=int,
        default=0,
        metavar="N",
        help="the seed the artifacts were generated with; unspecified transport blocks depend on it (default: 0)",
    )
    verify.set_defaults(func=_run_verify)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point. Returns the exit code rather than raising, so it is callable."""
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        # --help and --version exit 0 through argparse; a usage error exits 2,
        # which is already this CLI's "you cannot use it like that" code.
        return int(exc.code or EXIT_OK)

    try:
        return int(args.func(args))
    except (DocumentError, GenerationError) as exc:
        # A bad document or an unbuildable signal is a user-facing condition, not
        # a defect: one line, no traceback.
        _fail(str(exc))
        return EXIT_USAGE
    except OSError as exc:
        _fail(str(exc))
        return EXIT_USAGE


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
