"""The DCI parser, field by field.

The end-to-end test proves the parser recovers a real grant off the air. These
prove the pieces in isolation: that the RIV inverse is exactly the inverse of the
encoder over its whole domain, that the field reader lands on the right bits, and
that the tables agree with the ones the editor packs from.
"""

from __future__ import annotations

import pytest

from geniq_backend.receiver.dci import (
    DlSchedulingDci,
    DlSemiStatic,
    bwp_indicator_bits,
    default_time_domain_a,
    fd_ra_bits_type1,
    format_1_0_layout,
    mcs_info,
    modulation_name,
    parse_dl_dci,
    pdsch_from_dci,
    riv_to_rb,
    transport_block_size,
)
from geniq_backend.receiver.dmrs import antenna_port_bits, antenna_port_row, dmrs_symbol_mask, dmrs_symbols


# ---- The reference encoder, copied from scheduling.ts to check the inverse ----


def _compute_riv(n_bwp: int, start_rb: int, num_rb: int) -> int:
    """TS 38.214 §5.1.2.2.2, exactly as ``computeRIV`` packs it."""
    length = max(1, num_rb)
    if length - 1 <= n_bwp // 2:
        return n_bwp * (length - 1) + start_rb
    return n_bwp * (n_bwp - length + 1) + (n_bwp - 1 - start_rb)


@pytest.mark.parametrize("n_bwp", [6, 24, 51, 52, 106, 273])
def test_riv_inverts_the_encoder_over_its_whole_domain(n_bwp: int) -> None:
    """Every legal (start, length) must survive a round trip through the RIV.

    This is the property that matters: a single (start, length) the inverse got
    wrong would place the whole PDSCH somewhere the transmitter did not, and the
    transport block would be noise. So it is checked exhaustively, not sampled.
    """
    for start in range(n_bwp):
        for length in range(1, n_bwp - start + 1):
            riv = _compute_riv(n_bwp, start, length)
            assert riv_to_rb(riv, n_bwp) == (start, length), (
                f"RIV {riv} for (start={start}, len={length}) over {n_bwp} RB did not round-trip"
            )


def test_the_full_band_riv_is_not_read_as_a_tiny_allocation() -> None:
    """The case that motivates the validity check: a full-band grant.

    A full-band allocation lands on the encoder's complement branch but produces
    ``RIV // N`` = 1, which looks like a two-RB direct allocation. Only the
    "does it fit in the BWP" test tells them apart.
    """
    n_bwp = 52
    riv = _compute_riv(n_bwp, 0, n_bwp)
    assert riv_to_rb(riv, n_bwp) == (0, n_bwp)


@pytest.mark.parametrize(
    "n_bwp,expected",
    # ceil(log2(N*(N+1)/2)).
    [(6, 5), (24, 9), (52, 11), (106, 13), (273, 16)],
)
def test_fd_ra_field_width(n_bwp: int, expected: int) -> None:
    assert fd_ra_bits_type1(n_bwp) == expected


def test_mcs_matches_the_editor_tables() -> None:
    """A few anchor points, and the clamp on reserved indices."""
    assert mcs_info(4, "64QAM") == (2, 308 / 1024)
    assert mcs_info(17, "64QAM") == (6, 438 / 1024)
    assert mcs_info(2, "256QAM") == (2, 308 / 1024)
    assert mcs_info(0, "low-SE") == (2, 30 / 1024)
    # Out of range clamps to the last row rather than raising.
    assert mcs_info(99, "64QAM") == mcs_info(28, "64QAM")


def test_modulation_names() -> None:
    assert modulation_name(2) == "QPSK"
    assert modulation_name(6) == "64QAM"
    assert modulation_name(8) == "256QAM"


@pytest.mark.parametrize(
    "row,pos,expected",
    [
        (0, 2, ("A", 2, 12)),
        (0, 3, ("A", 3, 11)),
        (4, 2, ("A", 2, 5)),
        (11, 2, ("A", 1, 13)),
        (15, 3, ("B", 8, 4)),
    ],
)
def test_default_time_domain_table(row: int, pos: int, expected: tuple[str, int, int]) -> None:
    assert default_time_domain_a(row, pos) == expected


def test_default_time_domain_rejects_bad_inputs() -> None:
    with pytest.raises(ValueError):
        default_time_domain_a(16, 2)
    with pytest.raises(ValueError):
        default_time_domain_a(0, 4)


def test_field_widths_match_the_spec() -> None:
    # Antenna ports, TS 38.212 §7.3.1.2.2.
    assert antenna_port_bits(1, 1) == 4
    assert antenna_port_bits(1, 2) == 5
    assert antenna_port_bits(2, 1) == 5
    assert antenna_port_bits(2, 2) == 6
    # BWP indicator.
    assert bwp_indicator_bits(1) == 0
    assert bwp_indicator_bits(2) == 1
    assert bwp_indicator_bits(4) == 2
    assert bwp_indicator_bits(5) == 2


def test_tbs_reproduces_a_known_transport_block() -> None:
    """The fdd-qpsk PDSCH: 52 RB, 12 symbols, QPSK, R=308/1024, 24 DMRS RE/PRB → 3752 bits."""
    tbs = transport_block_size(
        qm=2, code_rate=308 / 1024, rb_size=52, nof_symbols=12, dmrs_re_per_prb=24
    )
    assert tbs == 3752


# ---- Parsing a hand-packed payload ----


def _pack(fields: list[tuple[int, int]]) -> str:
    """Concatenate (value, width) fields MSB-first, exactly like ``toBits``."""
    return "".join(format(value % (1 << width), f"0{width}b") if width else "" for value, width in fields)


def test_parse_format_1_0_reads_each_field() -> None:
    """A format 1_0 payload assembled by hand comes back field for field."""
    n_bwp = 52
    fd_bits = fd_ra_bits_type1(n_bwp)
    riv = _compute_riv(n_bwp, 3, 8)
    payload = _pack(
        [
            (1, 1),        # Identifier (DL)
            (riv, fd_bits),  # FD-RA
            (2, 4),        # time-domain row
            (1, 1),        # VRB-to-PRB interleaved
            (9, 5),        # MCS
            (1, 1),        # NDI
            (2, 2),        # RV
            (5, 4),        # HARQ
            (0, 2), (0, 2), (0, 3), (0, 3),  # DAI, TPC, PUCCH, PDSCH-to-HARQ
        ]
    )
    dci = parse_dl_dci(payload, "1_0", n_bwp=n_bwp)
    assert dci.riv == riv
    assert riv_to_rb(dci.riv, n_bwp) == (3, 8)
    assert dci.time_domain_row == 2
    assert dci.vrb_to_prb_interleaved is True
    assert dci.mcs == 9
    assert dci.new_data_indicator == 1
    assert dci.redundancy_version == 2
    assert dci.harq_process == 5
    assert dci.n_scid == 0


def test_parse_rejects_an_uplink_identifier() -> None:
    """Bit 0 clear means DCI 0_x — an uplink grant, not a PDSCH assignment."""
    n_bwp = 24
    payload = _pack([(0, 1), (0, fd_ra_bits_type1(n_bwp)), (0, 4), (0, 1), (0, 5), (0, 1), (0, 2), (0, 4), (0, 2), (0, 2), (0, 3), (0, 3)])
    with pytest.raises(ValueError, match="uplink"):
        parse_dl_dci(payload, "1_0", n_bwp=n_bwp)


def test_parse_rejects_a_truncated_payload() -> None:
    with pytest.raises(ValueError, match="past the end"):
        parse_dl_dci("101", "1_0", n_bwp=52)


#: What follows the assignment in each format 1_0 layout, TS 38.212 §7.3.1.2.1.
_LAYOUTS = {
    "si": ([], [(2, 2), (1, 1), (0, 15)]),
    "p": ([(1, 2), (0, 8)], [(1, 2), (0, 6)]),
    "ra": ([], [(1, 2), (0, 16)]),
    "c": ([(1, 1)], [(1, 1), (2, 2), (5, 4), (0, 2), (0, 2), (0, 3), (0, 3)]),
}


@pytest.mark.parametrize("layout", _LAYOUTS)
def test_format_1_0_is_read_by_the_rnti_that_unmasked_it(layout: str) -> None:
    """All four layouts are one length, so only the RNTI says where the MCS is."""
    n_bwp = 24
    riv = _compute_riv(n_bwp, 2, 20)
    before, after = _LAYOUTS[layout]
    payload = _pack([*before, (riv, fd_ra_bits_type1(n_bwp)), (0, 4), (1, 1), (9, 5), *after])
    assert len(payload) == fd_ra_bits_type1(n_bwp) + 28

    dci = parse_dl_dci(payload, "1_0", n_bwp=n_bwp, layout=layout)
    assert (riv_to_rb(dci.riv, n_bwp), dci.mcs, dci.vrb_to_prb_interleaved) == ((2, 20), 9, True)
    assert dci.redundancy_version == (2 if layout in ("si", "c") else 0)
    assert dci.system_information_indicator == (1 if layout == "si" else 0)
    assert dci.tb_scaling == (0.5 if layout in ("p", "ra") else 1.0)


def test_the_broadcast_rntis_select_their_layout() -> None:
    assert [format_1_0_layout(r) for r in (0xFFFF, 0xFFFE, 0x1234)] == ["si", "p", "c"]


def test_a_paging_dci_with_only_a_short_message_schedules_nothing() -> None:
    payload = _pack([(2, 2), (0, 8), (0, 9), (0, 4), (0, 1), (0, 5), (0, 2), (0, 6)])
    with pytest.raises(ValueError, match="only a short message"):
        parse_dl_dci(payload, "1_0", n_bwp=24, layout="p")


def test_format_1_0_takes_its_dmrs_from_the_specification_not_from_rrc() -> None:
    """TS 38.214 §5.1.6.2: type 1, pos2, port 1000 and two CDM groups without data.

    The RRC values given here are for format 1_1 and must not leak in.
    """
    n_bwp = 52
    riv = _compute_riv(n_bwp, 0, n_bwp)
    payload = _pack(
        [(1, 1), (riv, fd_ra_bits_type1(n_bwp)), (0, 4), (0, 1), (4, 5), (1, 1), (0, 2), (0, 4),
         (0, 2), (0, 2), (0, 3), (0, 3)]
    )
    dci = parse_dl_dci(payload, "1_0", n_bwp=n_bwp)
    semi = DlSemiStatic(n_bwp=n_bwp, bwp_start_rb=1, n_id=42, mcs_table="256QAM",
                        dmrs_config_type=2, dmrs_additional_position=0)
    cfg = pdsch_from_dci(dci, semi, rnti=0x1234)

    # From the DCI:
    assert (cfg.rb_start, cfg.rb_size) == (0, n_bwp)
    assert (cfg.start_symbol_index, cfg.nof_symbols) == (2, 12)
    assert (cfg.modulation, cfg.target_code_rate) == ("QPSK", 308 / 1024)
    # From the clause:
    assert cfg.dmrs_symbol_mask == "00100001000100"
    assert (cfg.dmrs_config_type, cfg.nof_cdm_groups_without_data, cfg.dmrs_ports) == (1, 2, (0,))
    # From the semi-static context:
    assert (cfg.n_id, cfg.bwp_start_rb, cfg.rnti) == (42, 1, 0x1234)


def test_a_two_symbol_format_1_0_pdsch_shares_its_dmrs_symbol_with_data() -> None:
    """Row 8 is type B, S=5, L=2: the one case where §5.1.6.2 leaves one CDM group."""
    dci = DlSchedulingDci(format="1_0", riv=0, time_domain_row=8, vrb_to_prb_interleaved=False,
                          mcs=4, redundancy_version=0)
    cfg = pdsch_from_dci(dci, DlSemiStatic(n_bwp=52, bwp_start_rb=0, n_id=1), rnti=0x1234)
    assert cfg.nof_cdm_groups_without_data == 1
    assert cfg.dmrs_symbols == (5,)


def test_format_1_1_reads_ports_codewords_and_sequence() -> None:
    """Type 1, maxLength 2, two codewords, field value 1: six layers on 1000-1004 and 1006."""
    n_bwp = 52
    payload = _pack(
        [(1, 1), (_compute_riv(n_bwp, 0, 10), fd_ra_bits_type1(n_bwp)), (0, 4), (1, 1),
         (10, 5), (1, 1), (0, 2), (17, 5), (1, 1), (3, 2),
         (0, 4), (0, 2), (0, 2), (0, 3), (0, 3), (1, 5), (0, 3), (0, 2), (1, 1)]
    )
    dci = parse_dl_dci(payload, "1_1", n_bwp=n_bwp, dmrs_max_length=2, num_codewords=2, interleaver_configured=True)
    semi = DlSemiStatic(n_bwp=n_bwp, bwp_start_rb=0, n_id=1, dmrs_max_length=2, dmrs_additional_position=1,
                        dmrs_scrambling_ids=(7, 8), bundle_size=4)
    cfg = pdsch_from_dci(dci, semi, rnti=1)
    assert cfg.dmrs_ports == (0, 1, 2, 3, 4, 6)
    assert [(cw.modulation, cw.rv) for cw in cfg.codewords] == [("16QAM", 0), ("64QAM", 3)]
    assert cfg.dmrs_symbols == (2, 3, 10, 11)
    assert (cfg.n_scid, cfg.scrambling_id) == (True, 8)
    assert (cfg.trans_type, cfg.bundle_size) == ("interleavedOther", 4)


def test_a_reserved_antenna_port_value_is_refused() -> None:
    with pytest.raises(ValueError, match="reserved"):
        antenna_port_row(12, dmrs_config_type=1, dmrs_max_length=1, nof_codewords=1)


# ---- DMRS symbol placement (TS 38.211 Table 7.4.1.1.2-3 / -4) ----


@pytest.mark.parametrize(
    "start,length,l0,add_pos,expected",
    [
        # Mapping A, ld counted from slot start.
        (2, 12, 2, 0, [2]),
        (2, 12, 2, 1, [2, 11]),
        (2, 12, 2, 2, [2, 7, 11]),
        (2, 12, 2, 3, [2, 5, 8, 11]),
        (3, 11, 3, 1, [3, 11]),  # ld=14, l0=3: front-loaded plus the last-symbol additional
        # Short allocation: one front-loaded symbol only.
        (2, 4, 2, 3, [2]),
    ],
)
def test_type_a_dmrs_positions(start, length, l0, add_pos, expected) -> None:
    assert dmrs_symbols(
        mapping_type="A", start_symbol=start, nof_symbols=length,
        dmrs_type_a_position=l0, additional_position=add_pos,
    ) == expected


def test_type_a_caps_additional_positions_at_short_duration() -> None:
    """ld<=9 admits only one additional position however high dmrs-AdditionalPosition is.

    This is exactly where the editor's (1+addPos) TBS count and the table's real
    count diverge, so the placement must follow the table, not the count.
    """
    # ld = 2 + 7 = 9: table gives [l0, 7] for any addPos >= 1.
    assert dmrs_symbols(mapping_type="A", start_symbol=2, nof_symbols=7,
                        dmrs_type_a_position=2, additional_position=3) == [2, 7]


def test_type_b_dmrs_positions_are_allocation_relative() -> None:
    assert dmrs_symbols(mapping_type="B", start_symbol=4, nof_symbols=4,
                        dmrs_type_a_position=2, additional_position=0) == [4]
    assert dmrs_symbols(mapping_type="B", start_symbol=4, nof_symbols=7,
                        dmrs_type_a_position=2, additional_position=1) == [4, 8]


def test_double_symbol_dmrs_uses_its_own_table() -> None:
    """Table 7.4.1.1.2-4: type A with ld=14 puts the second pair on 10, not on 11."""
    symbols = dmrs_symbols(mapping_type="A", start_symbol=2, nof_symbols=12,
                           dmrs_type_a_position=2, additional_position=1, nof_front_load_symbols=2)
    assert symbols == [2, 3, 10, 11]


@pytest.mark.parametrize("mapping_type,start,length", [("A", 0, 2), ("B", 0, 14), ("B", 3, 1)])
def test_a_duration_outside_the_tables_has_no_dmrs(mapping_type: str, start: int, length: int) -> None:
    assert dmrs_symbols(mapping_type=mapping_type, start_symbol=start, nof_symbols=length,
                        dmrs_type_a_position=2, additional_position=1) == []


def test_dmrs_symbol_mask_renders_symbol_0_first() -> None:
    assert dmrs_symbol_mask([2, 11]) == "00100000000100"
