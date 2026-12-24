"""The MIB (TS 38.331 §6.2.2), and pdcch-ConfigSIB1 found backwards through TS 38.213 §13."""

from __future__ import annotations

from typing import Any

import numpy as np

from .coreset0_tables import CORESET_ZERO, MONITORING_OCCASIONS, N_SYMB, SEARCH_SPACE_ZERO, SEARCH_SPACE_ZERO_X

#: {SS/PBCH block, PDCCH} subcarrier spacings in kHz: the table that applies (TS 38.213 §13).
CORESET_ZERO_TABLES = {
    (15, 15): "13-1", (15, 30): "13-2", (30, 15): "13-3", (30, 30): "13-4",
    (120, 60): "13-7", (120, 120): "13-8", (240, 60): "13-9", (240, 120): "13-10",
}
#: The same in a band with a minimum channel bandwidth of 40 MHz.
CORESET_ZERO_TABLES_40_MHZ = {(30, 15): "13-5", (30, 30): "13-6"}
#: The same with shared spectrum channel access in FR1.
CORESET_ZERO_TABLES_SHARED = {(15, 15): "13-1A", (30, 30): "13-4A"}
#: N_SSB^QCL with shared spectrum channel access in FR1: subCarrierSpacingCommon is scs30or120, and the least
#: significant bit of ssb-SubcarrierOffset (TS 38.213 Table 4.1-1).
POSITION_QCL = {1: (False, 0), 2: (False, 1), 4: (True, 0), 8: (True, 1)}
#: Multiplexing patterns 2 and 3: (pattern, SS/PBCH block spacing, PDCCH spacing).
MONITORING_TABLES = {
    (2, 120, 60): "13-13", (2, 240, 120): "13-14", (3, 120, 120): "13-15", (3, 480, 480): "13-15A",
    (3, 960, 960): "13-15A",
}

#: The bands that take the tables for a minimum channel bandwidth of 40 MHz: n79 and n104. TS 38.213
#: leaves naming them to TS 38.101-1, and the document gives a frequency, not a band.
BANDS_40_MHZ = ((4400.0, 5000.0), (6425.0, 7125.0))
#: FR2-2 starts here (TS 38.104 Table 5.1-1).
FR2_2_START_MHZ = 52600.0


def coreset_zero_table(ssb_scs: int, pdcch_scs: int, frequency_mhz: float, shared: bool = False) -> str | None:
    """Which of Tables 13-1 to 13-10A a UE uses for controlResourceSetZero (TS 38.213 §13)."""
    if frequency_mhz >= FR2_2_START_MHZ:
        return "13-10A" if ssb_scs == pdcch_scs and ssb_scs in (120, 480, 960) else None
    if shared:
        return CORESET_ZERO_TABLES_SHARED.get((ssb_scs, pdcch_scs))
    if any(low <= frequency_mhz <= high for low, high in BANDS_40_MHZ):
        return CORESET_ZERO_TABLES_40_MHZ.get((ssb_scs, pdcch_scs))
    return CORESET_ZERO_TABLES.get((ssb_scs, pdcch_scs))


def search_space_zero_table(pattern: int, ssb_scs: int, pdcch_scs: int) -> str | None:
    """Which of Tables 13-11 to 13-15A a UE uses for searchSpaceZero (TS 38.213 §13).

    An SS/PBCH block of 15 or 30 kHz is type A and in FR1, any other in FR2 (TS 38.211 §7.4.3.1).
    """
    if pattern == 1:
        if ssb_scs in SEARCH_SPACE_ZERO_X:
            return "13-12A"
        return "13-11" if ssb_scs in (15, 30) else "13-12"
    return MONITORING_TABLES.get((pattern, ssb_scs, pdcch_scs))


def find_coreset_zero(table: str, coreset0: dict[str, Any], k_ssb: int) -> int | None:
    """The lowest controlResourceSetZero that gives this CORESET#0."""
    wanted = tuple(float(coreset0[name]) for name in ("muxPattern", "nRb", "nSymb", "rbOffset"))
    for index, (pattern, nof_rb, nof_symbols, offset) in enumerate(CORESET_ZERO[table]):
        if isinstance(offset, tuple):
            offset = offset[1] if k_ssb > 0 else offset[0]
        if wanted == (pattern, nof_rb, nof_symbols, offset):
            return index
    return None


def find_search_space_zero(table: str, search_space0: dict[str, Any], nof_symbols: int, scs: int) -> int | None:
    """The searchSpaceZero that gives these monitoring occasions.

    With two search space sets per slot, the first symbol depends on the parity of the block index. The
    authored one is that of an odd index. Patterns 2 and 3 leave nothing to choose.
    """
    if table in MONITORING_OCCASIONS:
        return 0
    wanted = tuple(float(search_space0[name]) for name in ("O", "nSlots", "M", "firstSymbol"))
    for index, (o, sets, m, (_, first_symbol)) in enumerate(SEARCH_SPACE_ZERO[table]):
        if isinstance(o, tuple):
            o = o[0] + o[1] * SEARCH_SPACE_ZERO_X[scs]
        if first_symbol == N_SYMB:
            first_symbol = nof_symbols
        if wanted == (o, sets, m, first_symbol):
            return index
    return None


def pdcch_config_sib1(
    sib1: dict[str, Any] | None, ssb_scs: int, pdcch_scs: int, k_ssb: int, frequency_mhz: float, shared: bool = False
) -> tuple[int, str | None]:
    """pdcch-ConfigSIB1, 8 bits, and the reason when it had to be 0 for want of a value."""
    if not sib1 or not sib1["enabled"]:
        return 0, "The waveform has no SIB1."
    coreset0 = sib1["coreset0"]
    table = coreset_zero_table(ssb_scs, pdcch_scs, frequency_mhz, shared)
    if table is None:
        return 0, (f"TS 38.213 Tables 13-1 to 13-10A have none for {{SS/PBCH block, PDCCH}} at "
                   f"{{{ssb_scs}, {pdcch_scs}}} kHz and {frequency_mhz} MHz.")
    controlresourcesetzero = find_coreset_zero(table, coreset0, k_ssb)
    if controlresourcesetzero is None:
        return 0, f"TS 38.213 Table {table} has no CORESET#0 of {coreset0}."
    table = search_space_zero_table(int(coreset0["muxPattern"]), ssb_scs, pdcch_scs)
    searchspacezero = None if table is None else find_search_space_zero(
        table, sib1["searchSpace0"], int(coreset0["nSymb"]), pdcch_scs)
    if searchspacezero is None:
        return 0, f"TS 38.213 Table {table} has no search space of {sib1['searchSpace0']}."
    return 16 * controlresourcesetzero + searchspacezero, None


def bits(value: int, width: int) -> list[int]:
    """An unsigned number, most significant bit first."""
    return [(value >> (width - 1 - i)) & 1 for i in range(width)]


def mib_bits(
    sfn: int, scs_common: int, k_ssb: int, dmrs_type_a_position: int, config_sib1: int, frequency_mhz: float,
    position_qcl: int | None = None,
) -> np.ndarray:
    """BCCH-BCH-Message, 24 bits: ā_0 … ā_23 of TS 38.212 §7.1.1 (TS 38.331 §6.2.2).

    In shared spectrum, `position_qcl` takes the place of what subCarrierSpacingCommon says elsewhere, and in FR1 of
    the lowest bit of k_SSB too. Not of a k_SSB from 24 on, which is all of it (TS 38.211 §7.4.3.1) and says that there
    is no CORESET#0.
    """
    # In FR2-2 without shared spectrum, subCarrierSpacingCommon is always scs30or120 (TS 38.213 §4.1).
    scs30or120 = frequency_mhz >= FR2_2_START_MHZ or {15: False, 60: False, 30: True, 120: True}[scs_common]
    offset = k_ssb % 16
    if position_qcl is not None and frequency_mhz >= FR2_2_START_MHZ:
        scs30or120 = {32: False, 64: True}[position_qcl]  # Table 4.1-2
    elif position_qcl is not None:
        scs30or120, lowest = POSITION_QCL[position_qcl]
        if k_ssb < 24:
            offset = offset // 2 * 2 + lowest
    message = [
        *bits(0, 1),  # BCCH-BCH-MessageType: mib
        *bits(sfn >> 4, 6),  # systemFrameNumber: the 6 most significant of 10 bits
        *bits(int(scs30or120), 1),  # subCarrierSpacingCommon: scs15or60, scs30or120
        *bits(offset, 4),  # ssb-SubcarrierOffset: the 4 least significant bits of k_SSB
        *bits({2: 0, 3: 1}[dmrs_type_a_position], 1),  # dmrs-TypeA-Position: pos2, pos3
        *bits(config_sib1, 8),  # pdcch-ConfigSIB1: controlResourceSetZero, searchSpaceZero
        *bits(1, 1),  # cellBarred: notBarred
        *bits(0, 1),  # intraFreqReselection: allowed
        *bits(0, 1),  # spare
    ]
    return np.array(message, dtype=np.uint8)
