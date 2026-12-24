"""Reading the geniq waveform document.

The editor exports one versioned JSON file with two sections (see
``src/domain/serialize.ts``):

``waveform``
    The authored configuration, lossless. The editor reads this back on import.

``fapi``
    The per-slot FAPI-shaped projection derived from it, with SSB, system
    information and PRACH already expanded into concrete PDUs carrying explicit
    SFN and slot numbers.

**The backend consumes ``fapi``.** That section exists precisely so the
generator never has to reimplement TS 38.213 §4.1, §13 or TS 38.211 §6.3.3 — the
occasion math has already been done, and a second implementation here would be a
second chance to get it wrong. ``waveform`` is carried along for provenance and
for the handful of authored values that the projection does not restate.

Note the asymmetry with the TypeScript importer: *it* ignores ``fapi`` and
re-derives, because trusting derived data would let a hand-edited file put the
editor into a state it could not have authored. The backend does the opposite
and ignores ``waveform``'s scheduling detail, because re-deriving is exactly what
it is trying to avoid. Both directions treat ``waveform`` as the source of truth;
they just sit on opposite sides of the derivation.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SCHEMA_ID = "geniq.waveform"
SCHEMA_VERSION = "2.2.0"


class DocumentError(ValueError):
    """A document that cannot be read at all."""


@dataclass
class WaveformDocument:
    """A parsed waveform document.

    Deliberately a thin typed shell over the raw JSON rather than a full object
    graph. The FAPI projection has around a hundred distinct fields across ten
    PDU types, all of them already named exactly as FAPI names them; restating
    that as dataclasses would add a second place for those names to live and a
    second thing to keep in step with ``fapi.ts``. The wire codec drives off a
    declarative schema instead (see :mod:`geniq_backend.fapi.schema`), which is
    one description of the fields rather than two.
    """

    schema_version: str
    generator: dict[str, Any]
    waveform: dict[str, Any]
    fapi: dict[str, Any]
    warnings: list[str] = field(default_factory=list)
    source_path: Path | None = None

    # ---- Convenience accessors over the projection ----

    @property
    def cell_config(self) -> dict[str, Any]:
        """CONFIG.request-shaped cell and carrier configuration."""
        return self.fapi["cellConfig"]

    @property
    def slots(self) -> list[dict[str, Any]]:
        """Per-slot DL_TTI / UL_TTI / TX_Data PDUs, in authored timeline order."""
        return self.fapi["slots"]

    @property
    def name(self) -> str:
        return str(self.waveform.get("config", {}).get("name", "waveform"))

    @property
    def mu(self) -> int:
        """Carrier numerology. Slot duration is 1 ms / 2**mu."""
        return int(self.cell_config["mu"])

    @property
    def scs_khz(self) -> int:
        return int(self.cell_config["SubcarrierSpacing"])

    @property
    def n_rb(self) -> int:
        return int(self.cell_config["carrierBandwidthRb"])

    @property
    def cyclic_prefix(self) -> str:
        return str(self.cell_config["CyclicPrefix"])

    @property
    def pci(self) -> int:
        return int(self.cell_config["physCellId"])

    @property
    def centre_frequency_hz(self) -> float:
        return float(self.cell_config["carrierCentreFrequencyMHz"]) * 1e6

    @property
    def point_a_hz(self) -> float:
        return float(self.cell_config["absoluteFrequencyPointAMHz"]) * 1e6

    @property
    def ssb_enabled(self) -> bool:
        ssb = self.cell_config.get("ssbConfig")
        return bool(ssb and ssb.get("enabled"))


def _major(version: str) -> int:
    try:
        return int(version.split(".")[0])
    except (ValueError, IndexError) as exc:
        raise DocumentError(f'Unrecognised schemaVersion "{version}".') from exc


def load_document(source: str | Path | dict[str, Any]) -> WaveformDocument:
    """Load and validate a waveform document.

    Accepts a path, raw JSON text, or an already-parsed dict. Raises
    :class:`DocumentError` on anything it cannot read, and collects
    non-fatal observations in ``warnings``.
    """
    path: Path | None = None
    if isinstance(source, dict):
        raw: Any = source
    else:
        candidate = Path(source)
        # A path that exists wins; otherwise treat the string as JSON text. Only
        # short strings are probed as paths, since a whole document passed to
        # Path() on some systems raises rather than returning False.
        looks_like_a_path = isinstance(source, Path) or (
            len(str(source)) < 4096 and not str(source).lstrip().startswith(("{", "["))
        )
        if looks_like_a_path and candidate.exists():
            path = candidate
            text = candidate.read_text(encoding="utf-8")
        elif looks_like_a_path:
            # Falling through to the JSON parser here would report a mistyped
            # filename as a syntax error, which sends the reader looking in the
            # wrong place entirely.
            raise DocumentError(f"No such waveform document: {source}")
        else:
            text = str(source)
        try:
            raw = json.loads(text)
        except json.JSONDecodeError as exc:
            raise DocumentError(f"Invalid JSON: {exc}") from exc

    if not isinstance(raw, dict):
        raise DocumentError("Document is not a JSON object.")
    if raw.get("$schema") != SCHEMA_ID:
        raise DocumentError(f'Not a geniq waveform document (expected $schema "{SCHEMA_ID}").')

    version = raw.get("schemaVersion")
    if not isinstance(version, str) or not version:
        raise DocumentError("Document has no schemaVersion.")

    warnings: list[str] = []
    if _major(version) > _major(SCHEMA_VERSION):
        raise DocumentError(
            f"Document schema {version} is newer than this backend supports "
            f"({SCHEMA_VERSION}). Update geniq to generate from it."
        )
    if _major(version) < _major(SCHEMA_VERSION):
        # The projection is what changed, and only the editor can derive it again.
        raise DocumentError(
            f"Document schema {version} predates {SCHEMA_VERSION}, which describes PDSCH and PDCCH "
            "differently. Open it in geniq and export it again."
        )
    if version != SCHEMA_VERSION:
        warnings.append(f"Document was written by schema {version}; this backend is {SCHEMA_VERSION}.")

    waveform = raw.get("waveform")
    if not isinstance(waveform, dict):
        raise DocumentError("Document has no `waveform` section.")

    fapi = raw.get("fapi")
    if not isinstance(fapi, dict):
        # Regenerating it here is not an option: the projection lives in
        # TypeScript, and reimplementing it is the whole thing this section
        # exists to prevent. Re-export from the editor instead.
        raise DocumentError(
            "Document has no `fapi` section. The backend generates from the "
            "derived projection; re-export the waveform from geniq."
        )
    if not isinstance(fapi.get("cellConfig"), dict):
        raise DocumentError("`fapi.cellConfig` is missing or not an object.")
    if not isinstance(fapi.get("slots"), list):
        raise DocumentError("`fapi.slots` is missing or not an array.")

    doc = WaveformDocument(
        schema_version=version,
        generator=raw.get("generator", {}) if isinstance(raw.get("generator"), dict) else {},
        waveform=waveform,
        fapi=fapi,
        warnings=warnings,
        source_path=path,
    )
    warnings.extend(_check_slot_timeline(doc))
    return doc


def _check_slot_timeline(doc: WaveformDocument) -> list[str]:
    """Sanity-check the projected timeline.

    These are the invariants the generator relies on downstream — a duplicated
    or out-of-order (SFN, slot) makes the IQ stream ambiguous, and an empty
    timeline produces an empty artifact that looks like a silent success.
    """
    warnings: list[str] = []
    slots = doc.slots
    if not slots:
        warnings.append("Waveform has no slots; generated artifacts will be empty.")
        return warnings

    slots_per_frame = 10 * (2**doc.mu)
    seen: set[tuple[int, int]] = set()
    for slot in slots:
        sfn, idx = int(slot["SFN"]), int(slot["Slot"])
        if not 0 <= idx < slots_per_frame:
            warnings.append(f"Slot {sfn}.{idx} is outside the {slots_per_frame} slots of a frame at mu={doc.mu}.")
        if (sfn, idx) in seen:
            warnings.append(f"Slot {sfn}.{idx} appears more than once; the later one will overwrite the earlier.")
        seen.add((sfn, idx))
    return warnings
