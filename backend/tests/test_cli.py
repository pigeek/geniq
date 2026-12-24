"""The command line: what it writes, what it checks, and how it fails.

Driven through ``main()`` rather than a subprocess, so a failure shows up as a
Python traceback in the test rather than as a captured exit code — and so the
exit codes themselves, which are part of the interface, are asserted directly.

Everything here uses the 10 MHz FDD fixture: the same code paths as a 100 MHz
test model over a twentieth of the samples.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from geniq_backend import load_document
from geniq_backend.cli import main
from geniq_backend.fapi import decode, encode
from geniq_backend.generate import GridGenerator
from geniq_backend.ofh import generate_ofh_capture, write_ofh_capture

FIXTURE = Path(__file__).parent / "fixtures" / "fdd-qpsk.json"
STEM = FIXTURE.stem


def generate(tmp_path: Path, *extra: str, document: Path = FIXTURE) -> int:
    return main(["generate", str(document), "--out", str(tmp_path), *extra])


def artifact(tmp_path: Path, suffix: str) -> Path:
    return tmp_path / f"{STEM}{suffix}"


@pytest.fixture
def generated(tmp_path: Path) -> Path:
    """A complete, untampered set of artifacts."""
    assert generate(tmp_path) == 0
    return tmp_path


# ---- generate ----


def test_the_fapi_artifact_is_just_the_projection(tmp_path: Path) -> None:
    """It is a re-encoding of the document, not a signal.

    The projection is already in the document, so writing the FAPI artifact does
    no DSP — asking for only ``--fapi`` produces that one file and nothing else.
    """
    assert generate(tmp_path, "--fapi") == 0
    assert artifact(tmp_path, ".fapi").exists()
    assert not artifact(tmp_path, ".pcap").exists()
    assert not artifact(tmp_path, ".iq").exists()


def test_no_artifact_flag_writes_all_of_them(tmp_path: Path) -> None:
    assert generate(tmp_path) == 0
    for suffix in (".fapi", ".pcap", ".iq", ".iq.json"):
        path = tmp_path / f"{STEM}{suffix}"
        assert path.exists() and path.stat().st_size > 0, f"{suffix} is missing or empty"


def test_the_summary_names_every_file_it_wrote(tmp_path: Path, capsys) -> None:
    """A generator that does not say where it put things is a generator you grep for."""
    generate(tmp_path)
    out = capsys.readouterr().out
    for suffix in (".fapi", ".pcap", ".iq", ".iq.json"):
        assert str(tmp_path / f"{STEM}{suffix}") in out
    assert "samples" in out and "packets" in out and "slots" in out


@pytest.mark.parametrize(
    "flag,written,absent",
    [
        ("--pcap", [".pcap"], [".fapi", ".iq"]),
        ("--iq", [".iq", ".iq.json"], [".fapi", ".pcap"]),
    ],
)
def test_a_single_flag_writes_only_that_artifact(tmp_path: Path, flag, written, absent) -> None:
    assert generate(tmp_path, flag) == 0
    assert all((tmp_path / f"{STEM}{s}").exists() for s in written)
    assert not any((tmp_path / f"{STEM}{s}").exists() for s in absent)


def test_all_is_the_same_as_no_flag(tmp_path: Path) -> None:
    assert generate(tmp_path, "--all") == 0
    assert all(artifact(tmp_path, s).exists() for s in (".fapi", ".pcap", ".iq"))


def test_the_iq_sidecar_describes_the_samples(tmp_path: Path, generated) -> None:
    meta = json.loads(artifact(generated, ".iq.json").read_text())
    assert meta["dtype"] == "complex64"
    assert meta["sampleCount"] * 8 == artifact(generated, ".iq").stat().st_size
    assert meta["sampleRateHz"] == meta["dftSize"] * 15e3 * (2 ** meta["mu"])


def test_int16_is_offered_for_the_tools_that_want_it(tmp_path: Path) -> None:
    assert generate(tmp_path, "--iq", "--iq-dtype", "int16") == 0
    meta = json.loads(artifact(tmp_path, ".iq.json").read_text())
    assert meta["dtype"] == "int16"
    # Two int16 per complex sample, and the scale that maps back to the original.
    assert meta["sampleCount"] * 4 == artifact(tmp_path, ".iq").stat().st_size
    assert meta["int16Scale"] > 0


def test_generator_warnings_reach_the_user(tmp_path: Path, capsys) -> None:
    """A channel the backend did not emit must not be silent.

    Absent from the signal but present in the schedule looks like a generator
    bug to whoever measures the waveform, so it is said out loud.
    """
    raw = json.loads(FIXTURE.read_text())
    raw["fapi"]["slots"][0]["ulTti"]["pdus"].append({"pduType": "PUSCH"})
    doc_path = tmp_path / "with-pusch.json"
    doc_path.write_text(json.dumps(raw))

    assert generate(tmp_path, "--iq", document=doc_path) == 0
    err = capsys.readouterr().err
    assert "PUSCH" in err and "does not generate it yet" in err


# ---- Determinism ----


def test_the_same_seed_reproduces_byte_identical_artifacts(tmp_path: Path) -> None:
    """Otherwise every diff of a regenerated artifact is noise."""
    first, second = tmp_path / "a", tmp_path / "b"
    assert generate(first, "--seed", "5") == 0
    assert generate(second, "--seed", "5") == 0
    for suffix in (".fapi", ".pcap", ".iq"):
        assert (first / f"{STEM}{suffix}").read_bytes() == (second / f"{STEM}{suffix}").read_bytes(), suffix


def test_a_different_seed_changes_the_signal_but_not_the_projection(tmp_path: Path) -> None:
    """The seed fills in transport blocks the document leaves unspecified.

    It cannot touch the schedule, so the FAPI artifact — which is the schedule —
    must come out identical.
    """
    first, second = tmp_path / "a", tmp_path / "b"
    assert generate(first, "--seed", "1") == 0
    assert generate(second, "--seed", "2") == 0
    for suffix in (".pcap", ".iq"):
        assert (first / f"{STEM}{suffix}").read_bytes() != (second / f"{STEM}{suffix}").read_bytes(), suffix
    assert (first / f"{STEM}.fapi").read_bytes() == (second / f"{STEM}.fapi").read_bytes()


# ---- verify ----


def test_a_freshly_generated_set_verifies(generated: Path, capsys) -> None:
    code = main(
        [
            "verify",
            str(FIXTURE),
            "--fapi", str(artifact(generated, ".fapi")),
            "--pcap", str(artifact(generated, ".pcap")),
            "--iq", str(artifact(generated, ".iq")),
        ]
    )
    out = capsys.readouterr().out
    assert code == 0, out
    assert out.count("OK") == 3
    assert "3 artifact(s) checked, 0 failed" in out
    # The numbers that make the pass mean something rather than just be printed.
    assert "max EVM" in out and "symbols over" in out


def test_verify_finds_artifacts_in_the_working_directory(generated: Path, monkeypatch) -> None:
    """The default location, which is where `generate` puts them without --out."""
    monkeypatch.chdir(generated)
    assert main(["verify", str(FIXTURE)]) == 0


def test_an_artifact_that_was_never_generated_is_skipped_not_failed(tmp_path: Path, monkeypatch, capsys) -> None:
    assert generate(tmp_path, "--fapi") == 0
    monkeypatch.chdir(tmp_path)
    assert main(["verify", str(FIXTURE)]) == 0
    assert "1 artifact(s) checked, 0 failed" in capsys.readouterr().out


def test_an_int16_artifact_verifies(tmp_path: Path) -> None:
    assert generate(tmp_path, "--iq", "--iq-dtype", "int16") == 0
    assert main(["verify", str(FIXTURE), "--iq", str(artifact(tmp_path, ".iq"))]) == 0


def test_every_transmit_port_has_its_samples(tmp_path: Path, monkeypatch, capsys) -> None:
    document = FIXTURE.with_name("pdsch-layers.json")
    assert main(["generate", str(document), "--out", str(tmp_path), "--pcap", "--iq"]) == 0
    names = {path.name for path in tmp_path.glob("*.iq")}
    assert names == {f"pdsch-layers.port{port}.iq" for port in range(4)}
    monkeypatch.chdir(tmp_path)
    capsys.readouterr()
    assert main(["verify", str(document)]) == 0
    assert "5 artifact(s) checked, 0 failed" in capsys.readouterr().out
    # Port 3 is really compared with port 3.
    (tmp_path / "pdsch-layers.port3.iq").write_bytes((tmp_path / "pdsch-layers.port2.iq").read_bytes())
    assert main(["verify", str(document)]) == 1


def test_what_ocudu_refuses_is_not_a_crash(tmp_path: Path, capsys) -> None:
    """One line and exit code 2, "cannot be used", not 1, "does not match" (GAP-17, once)."""
    document = FIXTURE.parent / "beyond-ocudu" / "pdsch.json"
    assert main(["generate", str(document), "--out", str(tmp_path)]) == 2
    said = capsys.readouterr().err
    assert "ocudu" in said and "Traceback" not in said


# ---- Verification failures ----


def test_a_tampered_fapi_artifact_fails(generated: Path, capsys) -> None:
    """Re-encoded with one field changed: the cleanest possible forgery."""
    path = artifact(generated, ".fapi")
    projection = decode(path.read_bytes())
    projection["cellConfig"]["physCellId"] = int(projection["cellConfig"]["physCellId"]) + 1
    path.write_bytes(encode(projection))

    assert main(["verify", str(FIXTURE), "--fapi", str(path)]) == 1
    out = capsys.readouterr().out
    assert "FAIL" in out
    # The message has to name the field, or it is only "something is wrong".
    assert "physCellId" in out
    assert "1 artifact(s) checked, 1 failed" in out


def test_an_unparseable_fapi_artifact_fails_without_a_traceback(generated: Path, capsys) -> None:
    path = artifact(generated, ".fapi")
    data = bytearray(path.read_bytes())
    data[0] ^= 0xFF  # break the magic
    path.write_bytes(bytes(data))

    assert main(["verify", str(FIXTURE), "--fapi", str(path)]) == 1
    captured = capsys.readouterr()
    assert "FAIL" in captured.out and "unreadable" in captured.out
    assert "Traceback" not in captured.err


def test_a_tampered_iq_artifact_fails(generated: Path, capsys) -> None:
    """The check must depend on the samples, not just on the sidecar."""
    path = artifact(generated, ".iq")
    samples = np.fromfile(path, dtype=np.complex64)
    samples[len(samples) // 2 :] = 0  # silence the second half of the waveform
    samples.tofile(path)

    assert main(["verify", str(FIXTURE), "--iq", str(path)]) == 1
    out = capsys.readouterr().out
    assert "FAIL" in out and "EVM" in out


def test_a_truncated_iq_artifact_fails(generated: Path, capsys) -> None:
    path = artifact(generated, ".iq")
    samples = np.fromfile(path, dtype=np.complex64)
    samples[: len(samples) // 2].tofile(path)

    assert main(["verify", str(FIXTURE), "--iq", str(path)]) == 1
    assert "truncated" in capsys.readouterr().out


def test_a_tampered_pcap_artifact_fails(tmp_path: Path, capsys) -> None:
    """A byte flipped deep inside one U-plane message, past every header."""
    doc = load_document(FIXTURE)
    generator = GridGenerator(doc, seed=0)
    slots = list(generator.generate())
    captures = generate_ofh_capture(doc, generator=generator, slots=slots)

    timestamp, frame = captures[0].frames[5]
    corrupted = bytearray(frame)
    corrupted[80] ^= 0xFF
    captures[0].frames[5] = (timestamp, bytes(corrupted))
    path = write_ofh_capture(tmp_path / f"{STEM}.pcap", captures)

    assert main(["verify", str(FIXTURE), "--pcap", str(path)]) == 1
    out = capsys.readouterr().out
    assert "FAIL" in out and "EVM" in out


def test_verifying_with_the_wrong_seed_fails(tmp_path: Path, capsys) -> None:
    """The seed is part of the signal wherever the document leaves a payload open.

    Not a defect in the artifact — but it is exactly the failure the verifier
    must not paper over, since the samples really do differ.
    """
    assert generate(tmp_path, "--iq", "--seed", "11") == 0
    assert main(["verify", str(FIXTURE), "--iq", str(artifact(tmp_path, ".iq"))]) == 1
    assert "EVM" in capsys.readouterr().out


def test_one_failure_among_passes_still_fails_the_run(generated: Path, capsys) -> None:
    path = artifact(generated, ".iq")
    np.zeros(np.fromfile(path, dtype=np.complex64).size, dtype=np.complex64).tofile(path)

    code = main(
        [
            "verify",
            str(FIXTURE),
            "--fapi", str(artifact(generated, ".fapi")),
            "--iq", str(path),
        ]
    )
    out = capsys.readouterr().out
    assert code == 1
    assert "2 artifact(s) checked, 1 failed" in out


# ---- Usage and document errors ----


def _assert_clean_failure(capsys) -> str:
    """Every user-facing failure is one line on stderr, and no traceback."""
    captured = capsys.readouterr()
    assert "Traceback" not in captured.err
    assert captured.err.startswith("geniq: ")
    assert len(captured.err.strip().splitlines()) == 1
    return captured.err


def test_a_missing_document_is_a_usage_error(tmp_path: Path, capsys) -> None:
    assert generate(tmp_path, document=tmp_path / "nope.json") == 2
    assert "no such document" in _assert_clean_failure(capsys)


def test_malformed_json_is_a_usage_error(tmp_path: Path, capsys) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text("{ this is not json")
    assert generate(tmp_path, document=bad) == 2
    assert "Invalid JSON" in _assert_clean_failure(capsys)


def test_json_that_is_not_a_geniq_document_is_a_usage_error(tmp_path: Path, capsys) -> None:
    other = tmp_path / "other.json"
    other.write_text(json.dumps({"hello": "world"}))
    assert generate(tmp_path, document=other) == 2
    assert "waveform document" in _assert_clean_failure(capsys)


def test_a_document_without_a_projection_is_refused(tmp_path: Path, capsys) -> None:
    """The backend generates from the derived section; it does not re-derive it."""
    raw = json.loads(FIXTURE.read_text())
    del raw["fapi"]
    path = tmp_path / "no-fapi.json"
    path.write_text(json.dumps(raw))

    assert generate(tmp_path, document=path) == 2
    assert "`fapi` section" in _assert_clean_failure(capsys)


def test_an_explicit_artifact_path_that_does_not_exist_is_a_usage_error(tmp_path: Path, capsys) -> None:
    """A path the user typed is a promise; a default one is only a guess."""
    assert main(["verify", str(FIXTURE), "--fapi", str(tmp_path / "absent.fapi")]) == 2
    assert "no such artifact" in _assert_clean_failure(capsys)


def test_verify_with_nothing_to_check_is_a_usage_error(tmp_path: Path, monkeypatch, capsys) -> None:
    """Reporting "0 failed" for zero artifacts checked would be a false pass."""
    monkeypatch.chdir(tmp_path)
    assert main(["verify", str(FIXTURE)]) == 2
    assert "found no artifacts" in _assert_clean_failure(capsys)


def test_an_unknown_subcommand_is_a_usage_error() -> None:
    assert main(["frobnicate", str(FIXTURE)]) == 2


def test_no_subcommand_is_a_usage_error() -> None:
    assert main([]) == 2


def test_an_unsupported_sample_format_is_refused() -> None:
    assert main(["generate", str(FIXTURE), "--iq-dtype", "float8"]) == 2


def test_version_prints_and_exits_zero(capsys) -> None:
    assert main(["--version"]) == 0
    assert "geniq" in capsys.readouterr().out


def test_help_documents_the_exit_codes(capsys) -> None:
    """They are the interface a build step branches on."""
    assert main(["--help"]) == 0
    out = capsys.readouterr().out
    assert "exit codes" in out
    assert "verification failed" in out
