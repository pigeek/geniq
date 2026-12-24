"""The binary FAPI artifact.

The load-bearing property is the one in :func:`test_round_trips_every_fixture`:
decoding an artifact reproduces its source projection exactly, with no
tolerances and no type coercion. Everything else here defends that claim against
a specific way it could quietly stop being true.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from geniq_backend import fapi
from geniq_backend.fapi import codec, schema
from geniq_backend.fapi.wire import BITS, HEX, NUM, STR, Reader, WireError, Writer


def _projection(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text())["fapi"]


# ---- The round trip ----


def test_round_trips_every_fixture(any_document_path: Path) -> None:
    projection = _projection(any_document_path)
    assert fapi.verify(projection, fapi.encode(projection)) == []


def test_decoding_is_exact_not_merely_equal(ssb_projection: dict[str, Any]) -> None:
    decoded = fapi.decode(fapi.encode(ssb_projection))
    assert decoded == fapi.canonicalize(ssb_projection)


def test_encoding_is_deterministic(ssb_projection: dict[str, Any]) -> None:
    # Artifacts get diffed and checksummed; a re-encode that differs byte-wise
    # would make every regeneration look like a change.
    assert fapi.encode(ssb_projection) == fapi.encode(ssb_projection)


def test_writes_and_reads_a_file(tmp_path: Path, ssb_projection: dict[str, Any]) -> None:
    path = fapi.write(tmp_path / "nested" / "wf.fapi", ssb_projection)
    assert fapi.read(path) == fapi.canonicalize(ssb_projection)


# ---- Number fidelity ----


def test_an_integral_number_stays_an_integer(ssb_projection: dict[str, Any]) -> None:
    """``epreDbm: 20`` must not come back as ``20.0``.

    JSON cannot tell the two apart, which is why NUM carries a type tag. Without
    it the round-trip assertion would need a tolerance, and a tolerance would
    hide real encoding bugs.
    """
    pdsch = next(p for p in ssb_projection["slots"][0]["dlTti"]["pdus"] if p["pduType"] == "PDSCH")
    assert isinstance(pdsch["epreDbm"], int)
    decoded = fapi.decode(fapi.encode(ssb_projection))
    out = next(p for p in decoded["slots"][0]["dlTti"]["pdus"] if p["pduType"] == "PDSCH")
    assert isinstance(out["epreDbm"], int)
    assert isinstance(out["targetCodeRate"], float)


@pytest.mark.parametrize("value", [0, -1, 20, 2**31, 0.0, 0.75390625, -12.5, 1e-9])
def test_num_round_trips_and_keeps_its_type(value: float) -> None:
    w = Writer()
    NUM.encode(w, value)
    out = NUM.decode(Reader(w.getvalue()))
    assert out == value and type(out) is type(value)


def test_num_refuses_a_bool() -> None:
    # bool is an int subclass, so an unguarded NUM would encode True as 1 and
    # decode it back as 1 rather than True.
    with pytest.raises(WireError, match="use BOOL"):
        NUM.encode(Writer(), True)


# ---- String-ish types ----


@pytest.mark.parametrize("bits", ["", "0", "1", "00100000000100", "1" * 55, "0" * 17 + "1"])
def test_bits_round_trips_including_leading_zeros(bits: str) -> None:
    w = Writer()
    BITS.encode(w, bits)
    assert BITS.decode(Reader(w.getvalue())) == bits


def test_bits_rejects_a_non_binary_string() -> None:
    with pytest.raises(WireError, match="binary string"):
        BITS.encode(Writer(), "8000")


def test_hex_normalises_case_and_canonicalize_says_so() -> None:
    w = Writer()
    HEX.encode(w, "DEADbeef")
    assert HEX.decode(Reader(w.getvalue())) == "deadbeef"
    # The one normalisation the codec applies is declared, not hidden.
    assert canonical_payload({"payloadHex": "DEADbeef"}) == "deadbeef"


def canonical_payload(pdu: dict[str, Any]) -> str:
    return fapi.canonicalize({"pdus": [pdu]})["pdus"][0]["payloadHex"]


def test_a_null_payload_survives_as_null(ssb_projection: dict[str, Any]) -> None:
    # null means "generator fills randomly", which is a different instruction
    # from an empty transport block.
    tx = ssb_projection["slots"][0]["txData"]["pdus"][0]
    assert tx["payloadHex"] is None
    decoded = fapi.decode(fapi.encode(ssb_projection))
    assert decoded["slots"][0]["txData"]["pdus"][0]["payloadHex"] is None


def test_an_explicit_payload_survives(ssb_projection: dict[str, Any]) -> None:
    ssb_projection["slots"][0]["txData"]["pdus"][0]["payloadHex"] = "00ff10ab"
    assert fapi.verify(ssb_projection, fapi.encode(ssb_projection)) == []


def test_record_ordering_is_preserved(ssb_projection: dict[str, Any]) -> None:
    pdcch = next(p for p in ssb_projection["slots"][0]["dlTti"]["pdus"] if p["pduType"] == "PDCCH")
    source_order = list(pdcch["searchSpace"]["nrofCandidates"])
    decoded = fapi.decode(fapi.encode(ssb_projection))
    out = next(p for p in decoded["slots"][0]["dlTti"]["pdus"] if p["pduType"] == "PDCCH")
    assert list(out["searchSpace"]["nrofCandidates"]) == source_order


# ---- Framing ----


def test_header_is_self_describing(ssb_projection: dict[str, Any]) -> None:
    data = fapi.encode(ssb_projection)
    assert data[:8] == fapi.MAGIC
    assert len(data) == fapi.HEADER_SIZE + int.from_bytes(data[16:20], "little")


def test_rejects_a_foreign_file() -> None:
    with pytest.raises(WireError, match="Not a geniq FAPI artifact"):
        fapi.decode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)


def test_rejects_a_truncated_file(ssb_projection: dict[str, Any]) -> None:
    data = fapi.encode(ssb_projection)
    with pytest.raises(WireError, match="carries"):
        fapi.decode(data[:-4])


def test_rejects_an_artifact_written_against_another_field_table(ssb_projection: dict[str, Any]) -> None:
    """A schema change must be an explicit refusal, never a misparse.

    Without the digest, decoding an older artifact would read the next field's
    bytes as this one's and return a structurally valid, entirely wrong result.
    """
    data = bytearray(fapi.encode(ssb_projection))
    data[12] ^= 0xFF  # corrupt the digest
    with pytest.raises(WireError, match="different FAPI field table"):
        fapi.decode(bytes(data))


def test_schema_digest_is_stable_across_calls() -> None:
    assert codec.schema_digest() == codec.schema_digest()


# ---- Strictness ----


def test_an_unknown_field_is_a_loud_failure(ssb_projection: dict[str, Any]) -> None:
    """A field added to fapi.ts must break this build, not vanish silently."""
    ssb_projection["slots"][0]["dlTti"]["pdus"][0]["someNewFapiField"] = 7
    with pytest.raises(WireError, match="does not know"):
        fapi.encode(ssb_projection)


def test_a_missing_required_field_is_reported_by_name(ssb_projection: dict[str, Any]) -> None:
    del ssb_projection["cellConfig"]["physCellId"]
    with pytest.raises(WireError, match="physCellId"):
        fapi.encode(ssb_projection)


def test_an_out_of_range_value_names_the_type() -> None:
    with pytest.raises(WireError, match="u16"):
        schema.CELL_CONFIG.encode(Writer(), {**_cell_config_stub(), "physCellId": 70000})


def _cell_config_stub() -> dict[str, Any]:
    return {
        "physCellId": 1,
        "duplexMode": "TDD",
        "SubcarrierSpacing": 30,
        "mu": 1,
        "CyclicPrefix": "normal",
        "carrierBandwidthRb": 273,
        "carrierBandwidthMHz": 100,
        "absoluteFrequencyPointAMHz": 3450.0,
        "offsetToCarrier": 0,
        "carrierCentreFrequencyMHz": 3500.0,
        "ssPbchBlockPowerDbm": 20,
        "bwps": [],
    }


# ---- Diff reporting ----


def test_diff_pinpoints_the_field_that_changed(ssb_projection: dict[str, Any]) -> None:
    data = fapi.encode(ssb_projection)
    tampered = json.loads(json.dumps(ssb_projection))
    tampered["cellConfig"]["physCellId"] = 42
    [mismatch] = fapi.verify(tampered, data)
    assert mismatch.path == "fapi.cellConfig.physCellId"
    assert (mismatch.expected, mismatch.actual) == (42, 1)
    assert "physCellId" in str(mismatch)


def test_diff_reports_a_length_change(ssb_projection: dict[str, Any]) -> None:
    data = fapi.encode(ssb_projection)
    tampered = json.loads(json.dumps(ssb_projection))
    tampered["slots"] = tampered["slots"][:-1]
    assert any("items" in m.expected for m in fapi.verify(tampered, data) if isinstance(m.expected, str))


def test_diff_treats_an_int_and_its_float_as_different() -> None:
    [mismatch] = codec.diff({"a": 20}, {"a": 20.0})
    assert (mismatch.expected, mismatch.actual) == (20, 20.0)


def test_str_type_survives_unicode() -> None:
    # DCI field descriptions carry arrows and other non-ASCII.
    value = "row 0 → SLIV 53 (sym 2+12)"
    w = Writer()
    STR.encode(w, value)
    assert STR.decode(Reader(w.getvalue())) == value
