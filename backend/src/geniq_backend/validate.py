"""Checking a projection before it reaches ocudu.

The editor validates what a user authors (``src/domain/validate.ts``). This
validates what actually arrives — which is not the same thing, because the
document is a plain JSON file that anyone can edit, and nothing between the
editor and here re-checks it.

The reason this exists rather than trusting the file is blunt: **ocudu asserts,
it does not throw.** Handing its processors an out-of-range value does not raise
a Python exception, it calls ``report_fatal_error`` and aborts the interpreter
with a core dump. A generator that dies that way tells the user nothing about
which slot, which PDU or which field was wrong. So every value that reaches a
binding is bounds-checked here first, and the failure names the field.

This is deliberately *not* a second copy of the editor's validator. It checks
what the backend itself depends on — ranges, geometry, enumerations, internal
consistency — and leaves questions of good scheduling practice to the editor,
which has the authored model to reason about.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable

from .csirs import CSI_TYPES, ROWS
from .pdsch import TRANS_TYPES

#: TS 38.104 Table 5.3.2-1: the largest carrier is 275 resource blocks.
MAX_CARRIER_RB = 275
#: As many as a CSI-RS can have (TS 38.211 Table 7.4.1.5.3-1).
MAX_TX_PORTS = 32
#: TS 38.104 Table 5.1-1, lower edge of FR2.
FR2_START_MHZ = 24_250.0
FR2_2_START_MHZ = 52_600.0
#: Subcarrier spacing in kHz of each case of TS 38.213 §4.1.
SSB_CASE_KHZ = {"A": 15, "B": 30, "C": 30, "D": 120, "E": 240, "F": 480, "G": 960}
MODULATIONS = {"BPSK", "pi/2-BPSK", "QPSK", "16QAM", "64QAM", "256QAM", "1024QAM"}
AGGREGATION_LEVELS = {1, 2, 4, 8, 16}
#: Lengths a PRS may have, by comb size.
PRS_LENGTHS = {2: (2, 4, 6, 12), 4: (4, 12), 6: (6, 12), 12: (12,)}
DL_PDU_TYPES = {"PDCCH", "PDSCH", "SSB", "CSI-RS", "PRS"}


@dataclass(frozen=True)
class Finding:
    """One problem, located precisely enough to fix."""

    severity: str  # "error" | "warning"
    where: str
    field: str
    message: str

    def __str__(self) -> str:
        return f"{self.where}: {self.field} — {self.message}"


class ProjectionError(ValueError):
    """A projection the generator refuses to build from."""

    def __init__(self, findings: list[Finding]) -> None:
        self.findings = findings
        detail = "\n  ".join(str(f) for f in findings)
        super().__init__(f"{len(findings)} problem(s) in the FAPI projection:\n  {detail}")


def _int(pdu: dict[str, Any], key: str, default: int | None = None) -> int | None:
    value = pdu.get(key, default)
    try:
        return int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def validate_projection(fapi: dict[str, Any]) -> list[Finding]:
    """Every problem the generator would otherwise hit, in document order."""
    findings: list[Finding] = []
    cell = fapi.get("cellConfig", {})
    findings.extend(_check_cell(cell))

    n_rb = _int(cell, "carrierBandwidthRb") or 0
    first_crb = _int(cell, "offsetToCarrier") or 0
    nof_symbols = 12 if str(cell.get("CyclicPrefix")) == "extended" else 14

    for slot in fapi.get("slots", []):
        where = f"slot {slot.get('SFN')}.{slot.get('Slot')}"
        tx_indices = {
            (_int(p, "pduIndex"), _int(p, "CwIndex", 0)) for p in slot.get("txData", {}).get("pdus", [])
        }
        for pdu in slot.get("dlTti", {}).get("pdus", []):
            if pdu.get("pduType") == "SSB":
                findings.extend(_check_ssb(pdu, where, cell, _int(slot, "Slot", 0) or 0))
                continue
            findings.extend(_check_dl_pdu(pdu, where, n_rb, first_crb, nof_symbols, tx_indices))
    return findings


def _check_cell(cell: dict[str, Any]) -> list[Finding]:
    out: list[Finding] = []
    where = "cellConfig"

    n_rb = _int(cell, "carrierBandwidthRb")
    if n_rb is None or not 1 <= n_rb <= MAX_CARRIER_RB:
        out.append(Finding("error", where, "carrierBandwidthRb",
                           f"must be 1..{MAX_CARRIER_RB} resource blocks, got {cell.get('carrierBandwidthRb')!r}."))

    mu = _int(cell, "mu")
    scs = _int(cell, "SubcarrierSpacing")
    if mu is None or not 0 <= mu <= 6:
        out.append(Finding("error", where, "mu", f"numerology must be 0..6, got {cell.get('mu')!r}."))
    elif scs != 15 * (2**mu):
        # Two fields for one quantity, so they can disagree. Everything
        # downstream picks one of them, and the two answers differ.
        out.append(Finding("error", where, "SubcarrierSpacing",
                           f"{scs} kHz does not match mu={mu}, which is {15 * (2**mu)} kHz."))

    if str(cell.get("CyclicPrefix")) not in {"normal", "extended"}:
        out.append(Finding("error", where, "CyclicPrefix",
                           f"must be 'normal' or 'extended', got {cell.get('CyclicPrefix')!r}."))

    pci = _int(cell, "physCellId")
    if pci is None or not 0 <= pci <= 1007:
        out.append(Finding("error", where, "physCellId",
                           f"must be 0..1007 (TS 38.211 §7.4.2.1), got {cell.get('physCellId')!r}."))

    offset_to_carrier = _int(cell, "offsetToCarrier")
    if offset_to_carrier is None or not 0 <= offset_to_carrier <= 2199:
        out.append(Finding("error", where, "offsetToCarrier",
                           f"must be 0..2199 (TS 38.331 SCS-SpecificCarrier), got {cell.get('offsetToCarrier')!r}."))

    if _int(cell, "dmrsTypeAPosition") not in (2, 3):
        out.append(Finding("error", where, "dmrsTypeAPosition",
                           f"the MIB can only say 2 or 3, got {cell.get('dmrsTypeAPosition')!r}."))

    ssb = cell.get("ssbConfig")
    if isinstance(ssb, dict) and ssb.get("enabled"):
        # Shared spectrum below 7.125 GHz has more places for a block, and says how many blocks there are.
        # Above 52.6 GHz it has the places of any other cell, and the same number of them can be for fewer blocks.
        mhz = float(cell.get("carrierCentreFrequencyMHz") or 0)
        choices = (32, 64) if mhz >= FR2_2_START_MHZ else (1, 2, 4, 8)
        has_qcl = ssb.get("ssbPositionQcl") is not None
        shared = has_qcl and mhz < FR2_2_START_MHZ
        if _int(ssb, "Lmax") not in ((10, 20) if shared else (4, 8, 64)):
            out.append(Finding("error", where, "ssbConfig.Lmax",
                               f"must be {'10 or 20' if shared else '4, 8 or 64'} (TS 38.213 §4.1), got {ssb.get('Lmax')!r}."))
        if has_qcl and _int(ssb, "ssbPositionQcl") not in choices:
            out.append(Finding("error", where, "ssbConfig.ssbPositionQcl",
                               f"must be one of {choices} (TS 38.213 §4.1), got {ssb.get('ssbPositionQcl')!r}."))
        offset = _int(ssb, "ssbOffsetPointA")
        # TS 38.211 §4.4.4.2 and §7.4.3.1. The SSB is counted from a common resource block, and where those are wider
        # than the unit's, only some offsets are one. They have the carrier's spacing, except that the MIB says 15 kHz
        # on one of 60 in FR1, and that in FR2-2 they have the SSB's own.
        unit = 60 if mhz >= FR2_START_MHZ else 15
        common = None if mu is None else 15 * 2**mu
        if mhz >= FR2_2_START_MHZ:
            common = SSB_CASE_KHZ.get(str(ssb.get("ssbCase")), common)
        elif shared:
            common = SSB_CASE_KHZ.get(str(ssb.get("ssbCase")), common)
        elif unit == 15 and mu == 2:
            common = 15
        if offset is None or offset < 0:
            out.append(Finding("error", where, "ssbOffsetPointA",
                               f"must be a non-negative count of {unit} kHz resource blocks, got {offset!r}."))
        elif common is not None and offset * unit % common:
            out.append(Finding("error", where, "ssbOffsetPointA",
                               f"{offset} is not a whole number of {common} kHz resource blocks; "
                               f"at mu={mu} it must be a multiple of {common // unit}."))
    return out


def _check_ssb(pdu: dict[str, Any], where: str, cell: dict[str, Any], slot: int) -> list[Finding]:
    """Its symbols are its own, so they may be parts of the carrier's and go on in the next slot of the subframe."""
    out = _check_extent(pdu, where, "SSB", _int(cell, "carrierBandwidthRb", 0) or 0, "rbStart", "rbSize")
    mu, scs = _int(cell, "mu"), _int(cell, "SubcarrierSpacing")
    spacing = _int(pdu, "ssbSubcarrierSpacing")
    if spacing not in SSB_CASE_KHZ.values():
        return out + [Finding("error", where, "SSB.ssbSubcarrierSpacing", f"no SSB has {spacing!r} kHz (TS 38.213 §4.1).")]
    try:
        start, count = float(pdu["StartSymbolIndex"]), float(pdu["NrOfSymbols"])
    except (KeyError, TypeError, ValueError):
        return out + [Finding("error", where, "SSB.StartSymbolIndex",
                              f"not numbers: {pdu.get('StartSymbolIndex')!r}, {pdu.get('NrOfSymbols')!r}.")]
    if mu is None or not scs or not 0 <= mu <= 6:
        return out  # said of the cell
    if count != 4 * scs / spacing:
        out.append(Finding("error", where, "SSB.NrOfSymbols",
                           f"four symbols of {spacing} kHz are {4 * scs / spacing} of {scs} kHz, not {count}."))
    first = (14 * (slot % 2**mu) + start) * spacing / scs
    if not 0 <= start < 14 or first % 1:
        out.append(Finding("error", where, "SSB.StartSymbolIndex", f"{start} is not where a symbol of {spacing} kHz starts in a slot."))
    elif first + 4 > 14 * spacing / 15:
        out.append(Finding("error", where, "SSB.NrOfSymbols", f"symbols {start}+{count} run past the end of the subframe."))
    return out


def _check_dl_pdu(pdu: dict[str, Any], where: str, n_rb: int, first_crb: int, nof_symbols: int,
                  tx_indices: set[tuple[int | None, int | None]]) -> list[Finding]:
    kind = str(pdu.get("pduType"))
    out: list[Finding] = []

    if kind not in DL_PDU_TYPES:
        return [Finding("error", where, "pduType", f"unknown downlink PDU type {kind!r}.")]

    if kind == "PDCCH":
        out.extend(_check_span(pdu, where, kind, nof_symbols, "StartSymbolIndex", "DurationSymbols"))
        out.extend(_check_coreset(pdu, where, n_rb))
        for dci in pdu.get("dci", []):
            out.extend(_check_dci(dci, where))
    elif kind == "PDSCH":
        out.extend(_check_pdsch(pdu, where, n_rb, first_crb, nof_symbols, tx_indices))
    elif kind == "CSI-RS":
        out.extend(_check_csi_rs(pdu, where, n_rb, nof_symbols))
    elif kind == "PRS":
        out.extend(_check_prs(pdu, where, n_rb, nof_symbols))
    return out


def _check_csi_rs(pdu: dict[str, Any], where: str, n_rb: int, nof_symbols: int) -> list[Finding]:
    """TS 38.211 Table 7.4.1.5.3-1, row by row."""
    if pdu.get("CSIType") not in CSI_TYPES:
        return [Finding("error", where, "CSI-RS.CSIType", f"must be one of {list(CSI_TYPES)}, got {pdu.get('CSIType')!r}.")]
    row = _int(pdu, "Row")
    if row not in ROWS:
        return [Finding("error", where, "CSI-RS.Row", f"must be 1..18, got {pdu.get('Row')!r}.")]
    ports, cdm, densities, length, picks, _, from_l0, from_l1 = ROWS[row]
    out: list[Finding] = []
    for name, allowed in (("CDMType", (cdm,)), ("FreqDensity", densities)):
        if pdu.get(name) not in allowed:
            out.append(Finding("error", where, f"CSI-RS.{name}",
                               f"row {row} ({ports} ports) has {' or '.join(allowed)}, got {pdu.get(name)!r}."))
    bitmap = pdu.get("FreqDomain")
    if not _bits(bitmap, length) or bitmap.count("1") != picks:
        out.append(Finding("error", where, "CSI-RS.FreqDomain",
                           f"row {row} sets {picks} of {length} bits, got {bitmap!r}."))
    l0, l1 = _int(pdu, "SymbL0"), _int(pdu, "SymbL1")
    if l0 is None or not 0 <= l0 <= nof_symbols - from_l0:
        out.append(Finding("error", where, "CSI-RS.SymbL0", f"{from_l0} symbol(s) from {l0!r} do not fit the slot."))
    elif from_l1 and (l1 is None or not max(2, l0 + from_l0) <= l1 <= min(12, nof_symbols - from_l1)):
        out.append(Finding("error", where, "CSI-RS.SymbL1",
                           f"must be 2..12 and follow the {from_l0} symbols from {l0}, got {l1!r}."))
    scrambling = _int(pdu, "ScrambId")
    if scrambling is None or not 0 <= scrambling <= 1023:
        out.append(Finding("error", where, "CSI-RS.ScrambId", f"must be 0..1023, got {pdu.get('ScrambId')!r}."))
    return out + _check_blocks(pdu, where, "CSI-RS", n_rb)


def _check_prs(pdu: dict[str, Any], where: str, n_rb: int, nof_symbols: int) -> list[Finding]:
    """TS 38.211 §7.4.1.7.3."""
    out = _check_span(pdu, where, "PRS", nof_symbols, "StartSymbolIndex", "NrOfSymbols")
    comb, length = _int(pdu, "CombSize"), _int(pdu, "NrOfSymbols")
    if length not in PRS_LENGTHS.get(comb or 0, ()):
        out.append(Finding("error", where, "PRS.NrOfSymbols",
                           f"no PRS has comb size {comb!r} and {length!r} symbols (TS 38.211 §7.4.1.7.3)."))
    offset = _int(pdu, "CombOffset")
    if offset is None or not 0 <= offset < (comb or 0):
        out.append(Finding("error", where, "PRS.CombOffset", f"must be below the comb size, got {offset!r}."))
    sequence = _int(pdu, "SequenceId")
    if sequence is None or not 0 <= sequence <= 4095:
        out.append(Finding("error", where, "PRS.SequenceId", f"must be 0..4095, got {pdu.get('SequenceId')!r}."))
    if not _bits(pdu.get("symbPos"), nof_symbols):
        out.append(Finding("error", where, "PRS.symbPos", f"must be a bitmap of the slot's {nof_symbols} symbols."))
    return out + _check_blocks(pdu, where, "PRS", n_rb)


def _check_blocks(pdu: dict[str, Any], where: str, kind: str, n_rb: int) -> list[Finding]:
    start, size = _int(pdu, "StartRB"), _int(pdu, "NrOfRBs")
    if start is None or size is None or start < 0 or size <= 0 or start + size > n_rb:
        return [Finding("error", where, f"{kind}.NrOfRBs", f"RB {start!r}+{size!r} is not inside the {n_rb}-block carrier.")]
    return []


def _check_extent(pdu: dict[str, Any], where: str, kind: str, n_rb: int, rb_start_key: str, rb_size_key: str) -> list[Finding]:
    start, size = _int(pdu, rb_start_key), _int(pdu, rb_size_key)
    if start is None or size is None or start < 0 or size <= 0:
        return [Finding("error", where, f"{kind}.{rb_size_key}", f"needs a positive extent, got start={start!r} size={size!r}.")]
    if n_rb and start + size > n_rb:
        return [Finding("error", where, f"{kind}.{rb_size_key}", f"RB {start}+{size} runs past the {n_rb}-block carrier.")]
    return []


def _check_span(pdu: dict[str, Any], where: str, kind: str, nof_symbols: int,
                sym_start_key: str, sym_count_key: str) -> list[Finding]:
    out: list[Finding] = []
    sym_start = _int(pdu, sym_start_key)
    if sym_start is None:
        return [Finding("error", where, f"{kind}.{sym_start_key}", f"not a number: {pdu.get(sym_start_key)!r}.")]
    sym_count = _int(pdu, sym_count_key)
    if sym_count is None or sym_count <= 0 or sym_start < 0:
        out.append(Finding("error", where, f"{kind}.{sym_count_key}",
                           f"needs a positive extent, got start={sym_start} count={sym_count!r}."))
    elif sym_start + sym_count > nof_symbols:
        out.append(Finding("error", where, f"{kind}.{sym_count_key}",
                           f"symbols {sym_start}+{sym_count} run past the {nof_symbols} in a slot."))
    return out


def _check_bwp(pdu: dict[str, Any], where: str, kind: str, n_rb: int) -> list[Finding]:
    start, size = _int(pdu, "BWPStart"), _int(pdu, "BWPSize")
    if start is None or size is None or start < 0 or size <= 0:
        return [Finding("error", where, f"{kind}.BWPSize", f"needs a positive extent, got start={start!r} size={size!r}.")]
    if n_rb and start + size > n_rb:
        return [Finding("error", where, f"{kind}.BWPSize", f"RB {start}+{size} runs past the {n_rb}-block carrier.")]
    return []


def _check_coreset(pdu: dict[str, Any], where: str, n_rb: int) -> list[Finding]:
    out = _check_bwp(pdu, where, "PDCCH", n_rb)
    kind = pdu.get("CoreSetType")
    if kind not in ("coreset0", "other"):
        out.append(Finding("error", where, "PDCCH.CoreSetType", f"must be 'coreset0' or 'other', got {kind!r}."))

    groups = str(pdu.get("FreqDomainResource", ""))
    if len(groups) != 45 or any(c not in "01" for c in groups):
        out.append(Finding("error", where, "PDCCH.FreqDomainResource",
                           f"must be 45 bits, one per group of six resource blocks (TS 38.331), got {groups!r}."))
        return out
    if "1" not in groups:
        out.append(Finding("error", where, "PDCCH.FreqDomainResource", "selects no resource blocks."))
        return out
    if out:
        return out

    nof_reg = 6 * groups.count("1") * (_int(pdu, "DurationSymbols") or 0)
    interleaved = kind == "coreset0" or pdu.get("CceRegMappingType") == "interleaved"
    if interleaved:
        bundle, rows = _int(pdu, "RegBundleSize"), _int(pdu, "InterleaverSize")
        if bundle not in (2, 3, 6) or rows not in (2, 3, 6) or nof_reg % (bundle * rows):
            out.append(Finding("error", where, "PDCCH.InterleaverSize",
                               f"{nof_reg} REGs do not divide into bundles of {bundle!r} over {rows!r} rows "
                               "(TS 38.211 §7.3.2.2)."))
    for dci in pdu.get("dci", []):
        cce, level = _int(dci, "CceIndex"), _int(dci, "AggregationLevel") or 0
        if cce is None or cce < 0 or (cce + level) * 6 > nof_reg:
            out.append(Finding("error", where, "DCI.CceIndex",
                               f"CCEs {cce!r}+{level} run past the {nof_reg // 6} the CORESET holds."))
    return out


def _check_dci(dci: dict[str, Any], where: str) -> list[Finding]:
    out: list[Finding] = []
    level = _int(dci, "AggregationLevel")
    if level not in AGGREGATION_LEVELS:
        out.append(Finding("error", where, "DCI.AggregationLevel",
                           f"must be one of {sorted(AGGREGATION_LEVELS)}, got {level!r}."))

    payload = str(dci.get("Payload", ""))
    declared = _int(dci, "PayloadSizeBits")
    if "pn23Start" in dci:
        return out + _check_test_bits(dci, where, "DCI") + ([Finding(
            "error", where, "DCI.Payload", "a PDCCH sends either test bits or a DCI, not both.")] if payload or declared else [])
    if any(c not in "01" for c in payload):
        out.append(Finding("error", where, "DCI.Payload", "must be a binary string of the DCI bits."))
    elif declared is not None and len(payload) != declared:
        # The decoder sizes its polar code from the declared length, so a
        # mismatch decodes a codeword of the wrong length and simply fails.
        out.append(Finding("error", where, "DCI.PayloadSizeBits",
                           f"declares {declared} bits but the payload carries {len(payload)}."))
    elif level in AGGREGATION_LEVELS and not 12 <= len(payload) <= min(140, 108 * level - 24):
        out.append(Finding("error", where, "DCI.Payload",
                           f"{len(payload)} bits and 24 of CRC do not fit aggregation level {level} "
                           "(TS 38.212 §5.3.1, §7.3.1)."))
    return out


def _bits(value: Any, length: int) -> bool:
    return isinstance(value, str) and len(value) == length and not value.strip("01")


def _check_test_bits(pdu: dict[str, Any], where: str, name: str) -> list[Finding]:
    start = _int(pdu, "pn23Start")
    if start is None or start < 0:
        return [Finding("error", where, f"{name}.pn23Start", f"must be a bit's number, got {pdu.get('pn23Start')!r}.")]
    return []


def _check_codeword(cw: dict[str, Any], where: str, name: str, test_bits: bool = False) -> list[Finding]:
    out: list[Finding] = []
    modulation = str(cw.get("modulation"))
    if modulation not in MODULATIONS:
        out.append(Finding("error", where, f"{name}.modulation",
                           f"unknown modulation {modulation!r}; expected one of {sorted(MODULATIONS)}."))
    tbs = _int(cw, "TBSize")
    if test_bits:
        if tbs != 0:
            out.append(Finding("error", where, f"{name}.TBSize", f"must be 0 next to test bits, got {tbs!r}."))
    elif tbs is None or tbs <= 0:
        out.append(Finding("error", where, f"{name}.TBSize", f"must be a positive bit count, got {tbs!r}."))
    elif tbs % 8:
        out.append(Finding("error", where, f"{name}.TBSize",
                           f"{tbs} bits is not a whole number of bytes; transport blocks are byte-aligned."))
    try:
        rate = float(cw["targetCodeRate"])
    except (KeyError, TypeError, ValueError):
        rate = 0.0
    if not 0 < rate < 1:
        out.append(Finding("error", where, f"{name}.targetCodeRate",
                           f"must be between 0 and 1, got {cw.get('targetCodeRate')!r}."))
    if _int(cw, "rvIndex") not in (0, 1, 2, 3):
        out.append(Finding("error", where, f"{name}.rvIndex", f"must be 0..3, got {cw.get('rvIndex')!r}."))
    return out


def common_grant_blocks(rb_start: int, rb_size: int, trans_type: str, coreset_start: int, initial_size: int,
                        bwp_start_crb: int) -> list[int]:
    """Blocks a grant from a common search space lands on, counted from the bandwidth part.

    TS 38.211 §7.3.1.6 for DCI format 1_0: bundles of two blocks, two rows. Only
    CORESET#0's own bundles ignore where the common grid puts even blocks.
    """
    vrbs = range(rb_start, rb_start + rb_size)
    if not trans_type.startswith("interleaved"):
        return [coreset_start + v for v in vrbs]
    offset = 0 if trans_type == "interleavedCoreset0" else (bwp_start_crb + coreset_start) % 2
    nof_bundles = -(-(initial_size + offset) // 2)
    columns = nof_bundles // 2
    out = []
    for v in vrbs:
        bundle, within = divmod(v + offset, 2)
        # The last bundle stays put; the others are written by row and read by column.
        target = bundle if bundle == nof_bundles - 1 else (bundle % 2) * columns + bundle // 2
        out.append(coreset_start + 2 * target + within - offset)
    return out


def _check_pdsch(pdu: dict[str, Any], where: str, n_rb: int, first_crb: int, nof_symbols: int,
                 tx_indices: set[tuple[int | None, int | None]]) -> list[Finding]:
    out = _check_bwp(pdu, where, "PDSCH", n_rb)
    bwp_start, bwp_size = _int(pdu, "BWPStart") or 0, _int(pdu, "BWPSize") or 0
    out += _check_span(pdu, where, "PDSCH", nof_symbols, "StartSymbolIndex", "NrOfSymbols")
    test_bits = "pn23Start" in pdu
    if test_bits:
        out += _check_test_bits(pdu, where, "PDSCH")
    out += _check_codeword(pdu, where, "PDSCH", test_bits)
    second = pdu.get("secondCodeword")
    if second is not None:
        out += _check_codeword(second, where, "PDSCH.secondCodeword", test_bits)

    # ---- Frequency allocation ----
    if _int(pdu, "resourceAlloc") == 0:
        size = _int(pdu, "rbgSize")
        if size not in (2, 4, 8, 16):
            out.append(Finding("error", where, "PDSCH.rbgSize",
                               f"must be 2, 4, 8 or 16 (TS 38.214 Table 5.1.2.2.1-1), got {size!r}."))
        else:
            # Groups sit on the common grid, so a bandwidth part that starts
            # inside one has a short first group and possibly one more of them.
            first = (first_crb + bwp_start) % size
            needed = -(-(bwp_size + first) // size)
            bitmap = pdu.get("rbBitmap")
            if not _bits(bitmap, needed) or "1" not in bitmap:
                out.append(Finding("error", where, "PDSCH.rbBitmap",
                                   f"must select from {needed} resource block groups, got {bitmap!r}."))
    else:
        start, size = _int(pdu, "rbStart"), _int(pdu, "rbSize")
        if start is None or size is None or start < 0 or size <= 0:
            out.append(Finding("error", where, "PDSCH.rbSize",
                               f"needs a positive extent, got start={start!r} size={size!r}."))
        elif bwp_size and start + size > bwp_size:
            out.append(Finding("error", where, "PDSCH.rbSize",
                               f"RB {start}+{size} runs past the {bwp_size}-block bandwidth part."))

    trans_type = pdu.get("pdschTransType")
    if trans_type not in TRANS_TYPES:
        out.append(Finding("error", where, "PDSCH.pdschTransType",
                           f"unknown transmission type {trans_type!r}; expected one of {list(TRANS_TYPES)}."))
    elif trans_type != "nonInterleavedOther" and "Other" not in trans_type:
        start, size = _int(pdu, "coresetStartPoint"), _int(pdu, "initialDlBwpSize")
        rb_start, rb_size = _int(pdu, "rbStart"), _int(pdu, "rbSize")
        if start is None or size is None or not 0 <= start < bwp_size or size <= 0:
            out.append(Finding("error", where, "PDSCH.initialDlBwpSize",
                               f"a CORESET from RB {start!r} and an initial bandwidth of {size!r} blocks do not "
                               f"describe a grant in a {bwp_size}-block bandwidth part."))
        elif rb_start is not None and rb_size is not None and rb_start >= 0:
            if rb_start + rb_size > size:
                out.append(Finding("error", where, "PDSCH.rbSize",
                                   f"RB {rb_start}+{rb_size} runs past the {size} blocks a common grant can "
                                   "address (TS 38.214 §5.1.2.2.2)."))
            else:
                # The interleaver may reach past the bandwidth part as long as the
                # blocks granted do not. ocudu does not notice when they do.
                granted = common_grant_blocks(rb_start, rb_size, trans_type, start, size, first_crb + bwp_start)
                outside = [rb for rb in granted if rb >= bwp_size]
                if outside:
                    out.append(Finding("error", where, "PDSCH.pdschTransType",
                                       f"the grant lands on RB {min(outside)}, not inside the {bwp_size}-block "
                                       "bandwidth part (TS 38.211 §7.3.1.6)."))
    if _int(pdu, "VRBtoPRBBundleSize") not in (2, 4):
        out.append(Finding("error", where, "PDSCH.VRBtoPRBBundleSize",
                           f"must be 2 or 4 (TS 38.211 §7.3.1.6), got {pdu.get('VRBtoPRBBundleSize')!r}."))

    # ---- DMRS ----
    mask = pdu.get("dlDmrsSymbPos")
    if not _bits(mask, nof_symbols):
        out.append(Finding("error", where, "PDSCH.dlDmrsSymbPos",
                           f"must be a bitmap of the slot's {nof_symbols} symbols, got {mask!r}."))
    elif "1" not in mask:
        out.append(Finding("error", where, "PDSCH.dlDmrsSymbPos",
                           "no DMRS symbol is marked; a receiver would have no channel estimate."))

    config_type = _int(pdu, "dmrsConfigType")
    if config_type not in (1, 2):
        out.append(Finding("error", where, "PDSCH.dmrsConfigType", f"must be 1 or 2, got {config_type!r}."))
        config_type = 1
    limit = 1 + config_type
    groups = _int(pdu, "numDmrsCdmGrpsNoData")
    if groups is None or not 1 <= groups <= limit:
        out.append(Finding("error", where, "PDSCH.numDmrsCdmGrpsNoData",
                           f"must be 1..{limit} for DMRS type {config_type}, got {groups!r}."))

    # Ports beyond the first symbol's set need double-symbol DMRS.
    front = _int(pdu, "numFrontLoadDmrsSymbols")
    if front not in (1, 2):
        out.append(Finding("error", where, "PDSCH.numFrontLoadDmrsSymbols", f"must be 1 or 2, got {front!r}."))
        front = 2
    ports = _int(pdu, "dmrsPorts") or 0
    nof_ports = (4 if config_type == 1 else 6) * front
    layers = _int(pdu, "nrOfLayers")
    if not 0 < ports < 1 << nof_ports:
        out.append(Finding("error", where, "PDSCH.dmrsPorts",
                           f"must select from the {nof_ports} ports of DMRS type {config_type}, got {pdu.get('dmrsPorts')!r}."))
    elif ports.bit_count() != layers:
        out.append(Finding("error", where, "PDSCH.dmrsPorts",
                           f"selects {ports.bit_count()} port(s) for {layers!r} layer(s)."))
    elif (first := _int(pdu, "firstTxPort")) is None or not 0 <= first <= MAX_TX_PORTS - layers:
        out.append(Finding("error", where, "PDSCH.firstTxPort",
                           f"must leave {layers} port(s) of {MAX_TX_PORTS}, got {pdu.get('firstTxPort')!r}."))
    elif (layers > 4) != (second is not None):
        out.append(Finding("error", where, "PDSCH.secondCodeword",
                           f"{layers} layers take {'two codewords' if layers > 4 else 'one codeword'} (TS 38.211 §7.3.1.3)."))

    lbrm = _int(pdu, "tbsLbrm")
    if lbrm is None or lbrm < 24:
        out.append(Finding("error", where, "PDSCH.tbsLbrm", f"must be a transport block size in bits, got {lbrm!r}."))

    # ---- What the PDSCH maps around ----
    for region in pdu.get("rateMatchPatterns", []):
        start, size, step = _int(region, "rbStart"), _int(region, "rbSize"), _int(region, "rbStep")
        if start is None or not size or not step or start < 0 or size < 0 or step < 1 or start + size > n_rb:
            out.append(Finding("error", where, "PDSCH.rateMatchPatterns",
                               f"RB {start!r}+{size!r} step {step!r} is not inside the {n_rb}-block carrier."))
        if not _bits(region.get("reMask"), 12) or not _bits(region.get("symbPos"), nof_symbols):
            out.append(Finding("error", where, "PDSCH.rateMatchPatterns",
                               f"needs 12 subcarrier bits and {nof_symbols} symbol bits."))

    ptrs = pdu.get("ptrs")
    if ptrs is not None:
        allowed = {"PTRSTimeDensity": (1, 2, 4), "PTRSFreqDensity": (2, 4), "PTRSReOffset": (0, 1, 2, 3)}
        for key, values in allowed.items():
            if _int(ptrs, key) not in values:
                out.append(Finding("error", where, f"PDSCH.ptrs.{key}",
                                   f"must be one of {list(values)} (TS 38.211 §7.4.1.2.2), got {ptrs.get(key)!r}."))

    index = _int(pdu, "pduIndex")
    for codeword in range(1 if second is None else 2):
        # Test bits belong to no transport block, so there is none to miss.
        if pdu.get("pn23Start") is None and (index, codeword) not in tx_indices:
            # Not fatal: the generator fills an absent transport block itself. But it
            # is worth saying, because a hand-edited file usually meant to supply one.
            out.append(Finding("warning", where, "PDSCH.pduIndex",
                               f"no TX_Data PDU with index {index} for codeword {codeword}; its transport block "
                               "will be filled deterministically."))
    return out


def errors(findings: Iterable[Finding]) -> list[Finding]:
    return [f for f in findings if f.severity == "error"]


def raise_for_errors(fapi: dict[str, Any]) -> list[Finding]:
    """Validate, raising on anything that would reach ocudu as a bad value.

    Returns the surviving warnings so a caller can report them.
    """
    findings = validate_projection(fapi)
    fatal = errors(findings)
    if fatal:
        raise ProjectionError(fatal)
    return [f for f in findings if f.severity == "warning"]
