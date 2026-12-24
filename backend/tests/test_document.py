"""Reading waveform documents."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from geniq_backend.document import SCHEMA_ID, SCHEMA_VERSION, DocumentError, load_document


def test_loads_every_committed_fixture(any_document_path: Path) -> None:
    doc = load_document(any_document_path)
    assert doc.slots, "a fixture with no slots would silently generate nothing"
    assert doc.n_rb > 0
    assert doc.scs_khz == 15 * (2**doc.mu)
    assert doc.source_path == any_document_path


def test_accepts_a_path_raw_text_or_a_dict(ssb_document_path: Path) -> None:
    text = ssb_document_path.read_text()
    parsed = json.loads(text)
    assert load_document(ssb_document_path).pci == load_document(text).pci == load_document(parsed).pci


def test_ssb_fixture_carries_the_config_the_receiver_needs(ssb_document_path: Path) -> None:
    doc = load_document(ssb_document_path)
    assert doc.ssb_enabled
    assert doc.centre_frequency_hz > 0
    # Point A sits below the carrier centre by construction.
    assert doc.point_a_hz < doc.centre_frequency_hz


def _minimal() -> dict:
    return {
        "$schema": SCHEMA_ID,
        "schemaVersion": SCHEMA_VERSION,
        "waveform": {"config": {"name": "x"}},
        "fapi": {"cellConfig": {"mu": 1, "SubcarrierSpacing": 30}, "slots": []},
    }


def test_rejects_a_foreign_document() -> None:
    doc = _minimal()
    doc["$schema"] = "something.else"
    with pytest.raises(DocumentError, match="Not a geniq waveform document"):
        load_document(doc)


def test_rejects_a_newer_major_schema() -> None:
    doc = _minimal()
    doc["schemaVersion"] = "3.0.0"
    with pytest.raises(DocumentError, match="newer than this backend supports"):
        load_document(doc)


def test_warns_but_reads_a_newer_minor_schema() -> None:
    doc = _minimal()
    doc["schemaVersion"] = "2.4.0"
    assert any("2.4.0" in w for w in load_document(doc).warnings)


def test_asks_for_a_fresh_export_of_an_older_document() -> None:
    """Version 1 described PDSCH and PDCCH differently, and only the editor can re-derive them."""
    doc = _minimal()
    doc["schemaVersion"] = "1.0.0"
    with pytest.raises(DocumentError, match="export it again"):
        load_document(doc)


def test_refuses_a_document_with_no_projection() -> None:
    doc = _minimal()
    del doc["fapi"]
    # Re-deriving it here is the one thing the split exists to prevent, so the
    # backend must refuse rather than improvise.
    with pytest.raises(DocumentError, match="re-export the waveform"):
        load_document(doc)


def test_flags_an_empty_timeline() -> None:
    assert any("no slots" in w for w in load_document(_minimal()).warnings)


def test_flags_a_duplicated_slot() -> None:
    doc = _minimal()
    doc["fapi"]["slots"] = [
        {"SFN": 0, "Slot": 3, "absoluteSlot": 3},
        {"SFN": 0, "Slot": 3, "absoluteSlot": 23},
    ]
    assert any("more than once" in w for w in load_document(doc).warnings)


def test_flags_a_slot_index_outside_the_frame() -> None:
    doc = _minimal()
    # mu=1 gives 20 slots per frame, so 20 is one past the end.
    doc["fapi"]["slots"] = [{"SFN": 0, "Slot": 20, "absoluteSlot": 20}]
    assert any("outside the 20 slots" in w for w in load_document(doc).warnings)
