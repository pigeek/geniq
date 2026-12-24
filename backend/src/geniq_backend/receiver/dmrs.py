"""PDSCH DMRS as a UE works it out: which ports, and on which symbols.

A grant names a row of an antenna-port table and a row of a time-domain table;
the tables here turn those into ports, CDM groups and symbol positions. All of it
is transcribed from TS 38.212 v17.5.0 §7.3.1.2.2 and TS 38.211 v17.5.0 §7.4.1.1.2.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class AntennaPortRow:
    nof_cdm_groups_without_data: int
    #: DMRS ports p, for antenna ports 1000 + p.
    ports: tuple[int, ...]
    nof_front_load_symbols: int = 1


def _rows(*rows: tuple) -> tuple[AntennaPortRow, ...]:
    return tuple(AntennaPortRow(groups, ports, *front) for groups, ports, *front in rows)


_TYPE1_SINGLE = (
    (1, (0,)), (1, (1,)), (1, (0, 1)),
    (2, (0,)), (2, (1,)), (2, (2,)), (2, (3,)), (2, (0, 1)), (2, (2, 3)),
    (2, (0, 1, 2)), (2, (0, 1, 2, 3)), (2, (0, 2)),
)
_TYPE2_SINGLE = (
    (1, (0,)), (1, (1,)), (1, (0, 1)),
    (2, (0,)), (2, (1,)), (2, (2,)), (2, (3,)), (2, (0, 1)), (2, (2, 3)), (2, (0, 1, 2)), (2, (0, 1, 2, 3)),
    (3, (0,)), (3, (1,)), (3, (2,)), (3, (3,)), (3, (4,)), (3, (5,)), (3, (0, 1)), (3, (2, 3)), (3, (4, 5)),
    (3, (0, 1, 2)), (3, (3, 4, 5)), (3, (0, 1, 2, 3)), (2, (0, 2)),
)

#: Tables 7.3.1.2.2-1 to -4, by (DMRS type, maxLength, codewords). The DCI field
#: is the index into the row list.
_ANTENNA_PORTS: dict[tuple[int, int, int], tuple[AntennaPortRow, ...]] = {
    (1, 1, 1): _rows(*_TYPE1_SINGLE),
    (1, 2, 1): _rows(
        *_TYPE1_SINGLE,
        *((2, (p,), 2) for p in range(8)),
        (2, (0, 1), 2), (2, (2, 3), 2), (2, (4, 5), 2), (2, (6, 7), 2), (2, (0, 4), 2), (2, (2, 6), 2),
        (2, (0, 1, 4), 2), (2, (2, 3, 6), 2), (2, (0, 1, 4, 5), 2), (2, (2, 3, 6, 7), 2), (2, (0, 2, 4, 6), 2),
    ),
    (1, 2, 2): _rows(
        (2, (0, 1, 2, 3, 4), 2), (2, (0, 1, 2, 3, 4, 6), 2),
        (2, (0, 1, 2, 3, 4, 5, 6), 2), (2, (0, 1, 2, 3, 4, 5, 6, 7), 2),
    ),
    (2, 1, 1): _rows(*_TYPE2_SINGLE),
    (2, 1, 2): _rows((3, (0, 1, 2, 3, 4)), (3, (0, 1, 2, 3, 4, 5))),
    (2, 2, 1): _rows(
        *_TYPE2_SINGLE,
        *((3, (p,), 2) for p in range(12)),
        (3, (0, 1), 2), (3, (2, 3), 2), (3, (4, 5), 2), (3, (6, 7), 2), (3, (8, 9), 2), (3, (10, 11), 2),
        (3, (0, 1, 6), 2), (3, (2, 3, 8), 2), (3, (4, 5, 10), 2),
        (3, (0, 1, 6, 7), 2), (3, (2, 3, 8, 9), 2), (3, (4, 5, 10, 11), 2),
        (1, (0,), 2), (1, (1,), 2), (1, (6,), 2), (1, (7,), 2), (1, (0, 1), 2), (1, (6, 7), 2),
        (2, (0, 1), 2), (2, (2, 3), 2), (2, (6, 7), 2), (2, (8, 9), 2),
    ),
    (2, 2, 2): _rows(
        (3, (0, 1, 2, 3, 4)), (3, (0, 1, 2, 3, 4, 5)),
        (2, (0, 1, 2, 3, 6), 2), (2, (0, 1, 2, 3, 6, 8), 2),
        (2, (0, 1, 2, 3, 6, 7, 8), 2), (2, (0, 1, 2, 3, 6, 7, 8, 9), 2),
    ),
}


def antenna_port_bits(dmrs_config_type: int, dmrs_max_length: int) -> int:
    """Width of the format-1_1 antenna-ports field (TS 38.212 §7.3.1.2.2)."""
    return (4 if dmrs_config_type == 1 else 5) + (1 if dmrs_max_length == 2 else 0)


def antenna_port_row(value: int, *, dmrs_config_type: int, dmrs_max_length: int, nof_codewords: int) -> AntennaPortRow:
    """The row a format-1_1 "Antenna port(s)" field selects."""
    rows = _ANTENNA_PORTS.get((dmrs_config_type, dmrs_max_length, nof_codewords), ())
    if not 0 <= value < len(rows):
        raise ValueError(
            f"Antenna-ports value {value} is reserved for DMRS type {dmrs_config_type}, maxLength {dmrs_max_length} "
            f"and {nof_codewords} codeword(s) (TS 38.212 §7.3.1.2.2)."
        )
    return rows[value]


# ---- Symbol positions, TS 38.211 Tables 7.4.1.1.2-3 and -4 ----
#
# Each row lists the positions after the first, for dmrs-AdditionalPosition
# pos0..pos3. The first is l0, which mapping type A takes from the MIB and type B
# counts from its own first symbol.

_SINGLE_A: dict[int, tuple[tuple[int, ...], ...]] = {
    8: ((), (7,), (7,), (7,)),
    9: ((), (7,), (7,), (7,)),
    10: ((), (9,), (6, 9), (6, 9)),
    11: ((), (9,), (6, 9), (6, 9)),
    12: ((), (9,), (6, 9), (5, 8, 11)),
    13: ((), (11,), (7, 11), (5, 8, 11)),
    14: ((), (11,), (7, 11), (5, 8, 11)),
}
_SINGLE_B: dict[int, tuple[tuple[int, ...], ...]] = {
    5: ((), (4,), (4,), (4,)),
    6: ((), (4,), (4,), (4,)),
    7: ((), (4,), (4,), (4,)),
    8: ((), (6,), (3, 6), (3, 6)),
    9: ((), (7,), (4, 7), (4, 7)),
    10: ((), (7,), (4, 7), (4, 7)),
    11: ((), (8,), (4, 8), (3, 6, 9)),
    12: ((), (9,), (5, 9), (3, 6, 9)),
    13: ((), (9,), (5, 9), (3, 6, 9)),
}
#: Double-symbol: the second occasion's first symbol, where there is one.
_DOUBLE_A = {10: 8, 11: 8, 12: 8, 13: 10, 14: 10}
_DOUBLE_B = {8: 5, 9: 5, 10: 7, 11: 7, 12: 8, 13: 8}


def dmrs_symbols(
    *,
    mapping_type: str,
    start_symbol: int,
    nof_symbols: int,
    dmrs_type_a_position: int,
    additional_position: int,
    nof_front_load_symbols: int = 1,
) -> list[int]:
    """Slot symbols a PDSCH's DMRS occupies; empty for a duration the tables lack.

    The duration ``ld`` counts from the start of the slot in mapping type A and
    from the start of the PDSCH in type B.
    """
    type_b = mapping_type == "B"
    ld = nof_symbols if type_b else start_symbol + nof_symbols
    first, origin = (0, start_symbol) if type_b else (dmrs_type_a_position, 0)
    double = nof_front_load_symbols == 2
    shortest = (5 if double else 2) if type_b else (4 if double else 3)
    if not shortest <= ld <= (13 if type_b else 14):
        return []

    if double:
        second = (_DOUBLE_B if type_b else _DOUBLE_A).get(ld)
        occasions = [first] if second is None or additional_position < 1 else [first, second]
        return [origin + l + i for l in occasions for i in (0, 1)]
    more = (_SINGLE_B if type_b else _SINGLE_A).get(ld)
    extra = more[min(additional_position, 3)] if more else ()
    return [origin + l for l in (first, *extra)]


def dmrs_symbol_mask(symbols: list[int], nof_slot_symbols: int = 14) -> str:
    """Render DMRS symbol positions as the one-char-per-symbol, symbol-0-first bitmap."""
    return "".join("1" if s in symbols else "0" for s in range(nof_slot_symbols))
