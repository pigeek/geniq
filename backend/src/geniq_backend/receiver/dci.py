"""DCI: from a decoded PDCCH payload to the PDSCH it schedules.

:mod:`.pdcch` finds a DCI and hands back its payload *bits*. This module reads
those bits — a downlink assignment, DCI format 1_0 or 1_1 (TS 38.212 §7.3.1.2) —
and turns the dynamic scheduling fields into a :class:`~.dlsch.PdschConfig` a
receiver can decode.

Everything here follows the 3GPP procedures directly — the field order and widths
of TS 38.212 §7.3.1.2, the RIV of TS 38.214 §5.1.2.2.2, the time-domain default
table of §5.1.2.1, and the MCS/TBS of §5.1.3 — not any particular transmitter's
code. The editor packs the same layout because it implements the same spec; where
the two are checked against each other it is to confirm both match the standard,
with the standard (and ocudu's DSP, which realises it) as the authority.

What the DCI *does* carry, and this module recovers:

* the frequency-domain assignment, as a **RIV** or a bitmap of resource block
  groups (TS 38.214 §5.1.2.2);
* the time-domain assignment as a **row index** into the default PDSCH
  time-domain table (TS 38.214 §5.1.2.1, Table 5.1.2.1.1-2, "Default A") →
  mapping type, start symbol and length;
* the **MCS** index → modulation and target code rate via the table
  (TS 38.214 §5.1.3.1), from which the **transport block size** follows
  (§5.1.3.2);
* redundancy version, VRB-to-PRB mapping, and (format 1_1) the antenna ports and
  DMRS sequence initialisation.

What it does **not** carry, and a caller must supply as semi-static context, the
same way a real UE holds it from the MIB, the CORESET, or RRC rather than from
each grant — see :class:`DlSemiStatic`.

Format 1_0 is a special case twice over. Its fields depend on the RNTI that
unmasked the CRC, which is what ``layout`` says. And it signals almost nothing
about DMRS, so TS 38.214 §5.1.6.2 fixes what a UE assumes instead; RRC settings
for format 1_1 do not apply to it.

The time-domain field is read against the default table only — a UE given an RRC
``pdsch-TimeDomainAllocationList`` would index that instead, and the editor emits
the row index for exactly that table.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Iterable

from ..pdsch import Codeword, PdschConfig, expand_rbgs
from .dmrs import AntennaPortRow, antenna_port_bits, antenna_port_row, dmrs_symbol_mask, dmrs_symbols

# ---- MCS tables (TS 38.214 Tables 5.1.3.1-1 to -4): (Qm, R x 1024) ----
# The spec tables themselves. They necessarily equal the ones the editor packs
# from, because both sides implement the same standard — the authority is the
# spec, not the editor.

_MCS_64QAM: tuple[tuple[int, float], ...] = (
    (2, 120), (2, 157), (2, 193), (2, 251), (2, 308), (2, 379), (2, 449), (2, 526),
    (2, 602), (2, 679), (4, 340), (4, 378), (4, 434), (4, 490), (4, 553), (4, 616),
    (4, 658), (6, 438), (6, 466), (6, 517), (6, 567), (6, 616), (6, 666), (6, 719),
    (6, 772), (6, 822), (6, 873), (6, 910), (6, 948),
)

_MCS_256QAM: tuple[tuple[int, float], ...] = (
    (2, 120), (2, 193), (2, 308), (2, 449), (2, 602), (4, 378), (4, 434), (4, 490),
    (4, 553), (4, 616), (4, 658), (6, 466), (6, 517), (6, 567), (6, 616), (6, 666),
    (6, 719), (6, 772), (6, 822), (6, 873), (8, 682.5), (8, 711), (8, 754), (8, 797),
    (8, 841), (8, 885), (8, 916.5), (8, 948),
)

_MCS_64QAM_LOW_SE: tuple[tuple[int, float], ...] = (
    (2, 30), (2, 40), (2, 50), (2, 64), (2, 78), (2, 99), (2, 120), (2, 157),
    (2, 193), (2, 251), (2, 308), (2, 379), (2, 449), (2, 526), (2, 602), (4, 340),
    (4, 378), (4, 434), (4, 490), (4, 553), (4, 616), (4, 658), (6, 466), (6, 517),
    (6, 567), (6, 616), (6, 666), (6, 719), (6, 772),
)

#: Table 5.1.3.1-4, qam1024.
_MCS_1024QAM: tuple[tuple[int, float], ...] = (
    (2, 120), (2, 193), (2, 449), (4, 378), (4, 490), (4, 616), (6, 466), (6, 517),
    (6, 567), (6, 616), (6, 666), (6, 719), (6, 772), (6, 822), (6, 873), (8, 682.5),
    (8, 711), (8, 754), (8, 797), (8, 841), (8, 885), (8, 916.5), (8, 948), (10, 805.5),
    (10, 853), (10, 900.5), (10, 948),
)

_MCS_TABLES = {"64QAM": _MCS_64QAM, "256QAM": _MCS_256QAM, "low-SE": _MCS_64QAM_LOW_SE, "1024QAM": _MCS_1024QAM}

_QM_TO_MODULATION = {1: "pi/2-BPSK", 2: "QPSK", 4: "16QAM", 6: "64QAM", 8: "256QAM", 10: "1024QAM"}


def mcs_info(mcs: int, table: str = "64QAM") -> tuple[int, float]:
    """(modulation order Qm, target code rate) for an MCS index (TS 38.214 §5.1.3.1).

    Out-of-range indices clamp to the last row, matching the editor — reserved
    MCS values (which signal "reuse the previous transmission's Qm/R") are not
    represented, because a generated waveform never emits them.
    """
    rows = _MCS_TABLES.get(table, _MCS_64QAM)
    qm, r_times_1024 = rows[min(max(0, mcs), len(rows) - 1)]
    return qm, r_times_1024 / 1024.0


def modulation_name(qm: int) -> str:
    return _QM_TO_MODULATION.get(qm, f"Qm={qm}")


# ---- Frequency-domain resource assignment, type 1 (TS 38.214 §5.1.2.2.2) ----


def fd_ra_bits_type1(n_bwp: int) -> int:
    """Width of the type-1 FD-RA field over an N-RB bandwidth part (TS 38.212 §7.3.1.2.1)."""
    return math.ceil(math.log2(n_bwp * (n_bwp + 1) / 2))


def riv_to_rb(riv: int, n_bwp: int) -> tuple[int, int]:
    """Invert a RIV into (start RB, length) over ``n_bwp`` resource blocks.

    The encoder uses the direct form when ``L-1 <= floor(N/2)`` and the
    complement otherwise (TS 38.214 §5.1.2.2.2). Both can produce the same
    ``RIV // N`` — a full-band allocation lands on the complement branch yet
    looks direct — so the branch is chosen by validity: the direct reading is
    right precisely when its allocation fits inside the BWP.
    """
    q, r = divmod(riv, n_bwp)
    start, length = r, q + 1
    if start + length > n_bwp:
        length = n_bwp - q + 1
        start = n_bwp - 1 - r
    return start, length


# ---- Time-domain resource assignment (TS 38.214 §5.1.2.1) ----
#
# The DCI carries a 4-bit index into a time-domain allocation list. With no RRC
# list configured — the SIB1 / fallback case — that is the default table below,
# TS 38.214 Table 5.1.2.1.1-2 ("Default A", normal cyclic prefix). Each row gives
# (PDSCH mapping type, S, L); K0 is 0 throughout Default A, so the PDSCH is in the
# DCI's own slot. Rows whose S depends on dmrs-TypeA-Position carry both variants.

#: row index (the DCI field value) -> {dmrs-TypeA-Position: (mapping, S, L)}.
_DEFAULT_TDRA_A: dict[int, dict[int, tuple[str, int, int]]] = {
    0: {2: ("A", 2, 12), 3: ("A", 3, 11)},
    1: {2: ("A", 2, 10), 3: ("A", 3, 9)},
    2: {2: ("A", 2, 9), 3: ("A", 3, 8)},
    3: {2: ("A", 2, 7), 3: ("A", 3, 6)},
    4: {2: ("A", 2, 5), 3: ("A", 3, 4)},
    5: {2: ("B", 9, 4), 3: ("B", 10, 4)},
    6: {2: ("B", 4, 4), 3: ("B", 6, 4)},
    7: {2: ("B", 5, 7), 3: ("B", 5, 7)},
    8: {2: ("B", 5, 2), 3: ("B", 5, 2)},
    9: {2: ("B", 9, 2), 3: ("B", 9, 2)},
    10: {2: ("B", 12, 2), 3: ("B", 12, 2)},
    11: {2: ("A", 1, 13), 3: ("A", 1, 13)},
    12: {2: ("A", 1, 6), 3: ("A", 1, 6)},
    13: {2: ("A", 2, 4), 3: ("A", 2, 4)},
    14: {2: ("B", 4, 7), 3: ("B", 4, 7)},
    15: {2: ("B", 8, 4), 3: ("B", 8, 4)},
}


def default_time_domain_a(row: int, dmrs_type_a_position: int) -> tuple[str, int, int]:
    """(mapping type, start symbol, length) for a Default-A row (TS 38.214 Table 5.1.2.1.1-2)."""
    if row not in _DEFAULT_TDRA_A:
        raise ValueError(f"Time-domain row {row} is outside the 16-row default table.")
    variants = _DEFAULT_TDRA_A[row]
    if dmrs_type_a_position not in variants:
        raise ValueError(f"dmrs-TypeA-Position must be 2 or 3, got {dmrs_type_a_position}.")
    return variants[dmrs_type_a_position]


# ---- Transport block size (TS 38.214 §5.1.3.2) ----

_TBS_TABLE = (
    24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112, 120, 128, 136, 144, 152, 160, 168, 176, 184,
    192, 208, 224, 240, 256, 272, 288, 304, 320, 336, 352, 368, 384, 408, 432, 456, 480, 504, 528,
    552, 576, 608, 640, 672, 704, 736, 768, 808, 848, 888, 928, 984, 1032, 1064, 1128, 1160, 1192,
    1224, 1256, 1288, 1320, 1352, 1416, 1480, 1544, 1608, 1672, 1736, 1800, 1864, 1928, 2024, 2088,
    2152, 2216, 2280, 2408, 2472, 2536, 2600, 2664, 2728, 2792, 2856, 2976, 3104, 3240, 3368, 3496,
    3624, 3752, 3824,
)


def tbs_from_ninfo(n_info: float, code_rate: float) -> int:
    """Quantise an information-bit count to a valid TBS (TS 38.214 §5.1.3.2)."""
    if n_info < 1:
        return 0
    if n_info <= 3824:
        n = max(3, int(math.floor(math.log2(n_info))) - 6)
        n_q = max(24, 2**n * (int(n_info) // 2**n))
        for value in _TBS_TABLE:
            if value >= n_q:
                return value
        return _TBS_TABLE[-1]
    n = int(math.floor(math.log2(n_info - 24))) - 5
    n_q = max(3840, 2**n * round((n_info - 24) / 2**n))
    if code_rate <= 0.25:
        c = math.ceil((n_q + 24) / 3816)
        return 8 * c * math.ceil((n_q + 24) / (8 * c)) - 24
    if n_q > 8424:
        c = math.ceil((n_q + 24) / 8424)
        return 8 * c * math.ceil((n_q + 24) / (8 * c)) - 24
    return 8 * math.ceil((n_q + 24) / 8) - 24


def transport_block_size(
    *,
    qm: int,
    code_rate: float,
    rb_size: int,
    nof_symbols: int,
    dmrs_re_per_prb: int,
    num_layers: int = 1,
    x_overhead: int = 0,
    tb_scaling: float = 1.0,
) -> int:
    """TBS in bits (TS 38.214 §5.1.3.2), the same computation the editor runs.

    ``dmrs_re_per_prb`` and ``x_overhead`` are semi-static: the number of REs a
    PRB loses to DMRS and to configured overhead. The RE count per PRB is capped
    at 156 before scaling by the allocation. ``tb_scaling`` is the S of §5.1.3.2,
    which only P-RNTI and RA-RNTI grants signal.
    """
    nre_per_prb = min(156, max(0, 12 * nof_symbols - dmrs_re_per_prb - x_overhead))
    nre = nre_per_prb * rb_size
    n_info = tb_scaling * nre * code_rate * qm * num_layers
    return tbs_from_ninfo(n_info, code_rate)


def dmrs_re_per_prb(*, config_type: int, nof_dmrs_symbols: int, nof_cdm_groups_without_data: int) -> int:
    """REs a PRB gives up to DMRS across the scheduled duration (TS 38.211 §7.4.1.1).

    Six REs per CDM group per symbol for config type 1, four for type 2, capped
    at the 12 REs of a PRB; times the number of DMRS symbols in the allocation.
    """
    per_symbol = min(12, (4 if config_type == 2 else 6) * nof_cdm_groups_without_data)
    return per_symbol * nof_dmrs_symbols


# ---- Parsing the payload ----

SI_RNTI = 0xFFFF
P_RNTI = 0xFFFE
#: TB scaling field to S, TS 38.214 Table 5.1.3.2-2.
_TB_SCALING = {0: 1.0, 1: 0.5, 2: 0.25}


def format_1_0_layout(rnti: int) -> str:
    """Which of TS 38.212 §7.3.1.2.1's field lists a format 1_0 follows.

    An RA-RNTI is a number like any other (TS 38.321 §5.1.3), so only a UE that
    is expecting one can tell; it passes ``"ra"`` itself.
    """
    return {SI_RNTI: "si", P_RNTI: "p"}.get(rnti, "c")


@dataclass(frozen=True)
class DlSchedulingDci:
    """The dynamic downlink-assignment fields a DCI carries (formats 1_0 / 1_1).

    Only the fields that vary per grant and that this receiver acts on. The rest
    (DAI, TPC, SRS request, ...) are parsed past but not kept.
    """

    format: str
    riv: int
    time_domain_row: int
    vrb_to_prb_interleaved: bool
    mcs: int
    redundancy_version: int
    new_data_indicator: int = 0
    harq_process: int = 0
    #: DMRS sequence initialisation, format 1_1 only; 0 for 1_0.
    n_scid: int = 0
    #: Format 1_1's index into the antenna-port table.
    antenna_ports: int | None = None
    #: Allocation type 0's resource block groups, group 0 first; replaces ``riv``.
    rbg_bitmap: str = ""
    #: (MCS, RV) of codeword 1.
    second_codeword: tuple[int, int] | None = None
    #: SI-RNTI: 0 for SIB1, 1 for another SI message.
    system_information_indicator: int = 0
    tb_scaling: float = 1.0


class _BitReader:
    """Reads fixed-width big-endian fields out of an MSB-first bit sequence."""

    def __init__(self, bits: Iterable[int] | str) -> None:
        self._bits = [int(b) for b in bits]
        self._pos = 0

    def take(self, width: int) -> int:
        if width == 0:
            return 0
        if self._pos + width > len(self._bits):
            raise ValueError(
                f"DCI payload is {len(self._bits)} bits; a field needs bits "
                f"{self._pos}..{self._pos + width} and runs past the end. Wrong format or widths?"
            )
        value = 0
        for _ in range(width):
            value = (value << 1) | self._bits[self._pos]
            self._pos += 1
        return value


def bwp_indicator_bits(num_dl_bwps: int) -> int:
    """Width of the bandwidth-part indicator (TS 38.212 §7.3.1.2.2)."""
    if num_dl_bwps <= 1:
        return 0
    return min(2, math.ceil(math.log2(num_dl_bwps)))


def parse_dl_dci(
    bits: Iterable[int] | str,
    fmt: str,
    *,
    n_bwp: int,
    layout: str = "c",
    num_dl_bwps: int = 1,
    dmrs_config_type: int = 1,
    dmrs_max_length: int = 1,
    num_codewords: int = 1,
    nof_rbgs: int = 0,
    interleaver_configured: bool = False,
) -> DlSchedulingDci:
    """Parse a downlink-assignment DCI payload (no CRC) into its scheduling fields.

    ``bits`` is the payload most-significant-first, exactly as ``pdcch`` returns
    it. The widths that depend on configuration are not in the payload — the
    caller passes the same semi-static values the transmitter used, which a UE
    knows from RRC. ``layout`` picks format 1_0's field list, see
    :func:`format_1_0_layout`.
    """
    reader = _BitReader(bits)
    fd_bits = fd_ra_bits_type1(n_bwp)

    if fmt == "1_0":
        common: dict[str, int] = {}

        def assignment() -> None:
            common["riv"] = reader.take(fd_bits)
            common["time_domain_row"] = reader.take(4)
            common["vrb_to_prb_interleaved"] = reader.take(1)
            common["mcs"] = reader.take(5)

        extra: dict[str, int | float] = {"redundancy_version": 0}
        if layout == "si":
            assignment()
            extra["redundancy_version"] = reader.take(2)
            extra["system_information_indicator"] = reader.take(1)
            reader.take(15)  # Reserved
        elif layout in ("p", "ra"):
            if layout == "p":
                if reader.take(2) == 2:
                    raise ValueError("This paging DCI carries only a short message; it schedules no PDSCH.")
                reader.take(8)  # Short messages
            assignment()
            scaling = reader.take(2)
            if scaling not in _TB_SCALING:
                raise ValueError("TB scaling 3 is reserved (TS 38.214 Table 5.1.3.2-2).")
            extra["tb_scaling"] = _TB_SCALING[scaling]
            reader.take(6 if layout == "p" else 16)  # Reserved
        elif layout == "c":
            _require_downlink(reader.take(1))
            assignment()
            extra["new_data_indicator"] = reader.take(1)
            extra["redundancy_version"] = reader.take(2)
            extra["harq_process"] = reader.take(4)
            reader.take(2 + 2 + 3 + 3)  # DAI, TPC, PUCCH resource, HARQ timing
        else:
            raise ValueError(f"Unknown format 1_0 layout {layout!r}; expected 'c', 'si', 'p' or 'ra'.")
        interleaved = bool(common.pop("vrb_to_prb_interleaved"))
        return DlSchedulingDci(format=fmt, vrb_to_prb_interleaved=interleaved, **common, **extra)  # type: ignore[arg-type]

    if fmt != "1_1":
        raise ValueError(f"Unsupported DCI format '{fmt}'; this receiver reads DL assignments 1_0 and 1_1.")
    _require_downlink(reader.take(1))
    reader.take(bwp_indicator_bits(num_dl_bwps))
    riv, rbg_bitmap = 0, ""
    if nof_rbgs:
        rbg_bitmap = format(reader.take(nof_rbgs), f"0{nof_rbgs}b")
    else:
        riv = reader.take(fd_bits)
    time_domain_row = reader.take(4)
    # Carried only when RRC configures an interleaver, and never for type 0.
    interleaved = bool(reader.take(1)) if interleaver_configured and not nof_rbgs else False
    codewords = []
    for _ in range(num_codewords):
        mcs = reader.take(5)
        ndi = reader.take(1)
        codewords.append((mcs, ndi, reader.take(2)))
    harq = reader.take(4)
    reader.take(2 + 2 + 3 + 3)  # DAI, TPC, PUCCH resource, HARQ timing
    antenna_ports = reader.take(antenna_port_bits(dmrs_config_type, dmrs_max_length))
    reader.take(3)  # Transmission configuration indication
    reader.take(2)  # SRS request
    return DlSchedulingDci(
        format=fmt,
        riv=riv,
        rbg_bitmap=rbg_bitmap,
        time_domain_row=time_domain_row,
        vrb_to_prb_interleaved=interleaved,
        mcs=codewords[0][0],
        new_data_indicator=codewords[0][1],
        redundancy_version=codewords[0][2],
        second_codeword=(codewords[1][0], codewords[1][2]) if num_codewords == 2 else None,
        harq_process=harq,
        antenna_ports=antenna_ports,
        n_scid=reader.take(1),
    )


def _require_downlink(identifier: int) -> None:
    if identifier != 1:
        raise ValueError("DCI format identifier is 0 (uplink); this is not a downlink assignment.")


# ---- From the DCI to a PDSCH the receiver can decode ----


@dataclass(frozen=True)
class DlSemiStatic:
    """What a UE holds semi-statically, and the DCI therefore does not repeat.

    From the MIB, the CORESET, or RRC — never from the grant. The DCI supplies
    the dynamic assignment; these fill in everything else a PDSCH decode needs.
    """

    #: Active DL BWP: its size and its first *common* RB.
    n_bwp: int
    bwp_start_rb: int
    #: Data scrambling identity (TS 38.211 §7.3.1.1) — dataScramblingIdentityPDSCH,
    #: or the cell identity in a common search space.
    n_id: int
    #: The grant came in a common search space, so its RBs count from the CORESET
    #: over CORESET#0's size (TS 38.214 §5.1.2.2.2, TS 38.211 §7.3.1.6).
    common: bool = False
    #: The CORESET's first RB within the bandwidth part, and CORESET#0's size.
    coreset_start: int = 0
    initial_bwp_size: int = 0
    #: The grant came from the Type0-PDCCH search space in CORESET#0, whose first
    #: RB is then DMRS subcarrier 0 (TS 38.211 §7.4.1.1.2).
    type0_coreset0: bool = False
    #: The MCS table in force. Format 1_0 is always the 64QAM table.
    mcs_table: str = "64QAM"
    dmrs_type_a_position: int = 2
    # The next four are RRC settings of format 1_1; 1_0 fixes them all.
    dmrs_config_type: int = 1
    dmrs_additional_position: int = 2
    dmrs_max_length: int = 1
    #: scramblingID0 and scramblingID1; the DCI picks one.
    dmrs_scrambling_ids: tuple[int, int] = (0, 0)
    #: vrb-ToPRB-Interleaver: 2 or 4.
    bundle_size: int = 2
    #: RBG size for allocation type 0.
    rbg_size: int = 0
    x_overhead: int = 0
    tbs_lbrm_bits: int | None = None

    @property
    def assignment_size(self) -> int:
        """Resource blocks the DCI's RIV is defined over."""
        return self.initial_bwp_size if self.common else self.n_bwp


def _transmission_type(dci: DlSchedulingDci, semi: DlSemiStatic, rnti: int) -> str:
    if not semi.common:
        return "interleavedOther" if dci.vrb_to_prb_interleaved else "nonInterleavedOther"
    if not dci.vrb_to_prb_interleaved:
        return "nonInterleavedCommon"
    return "interleavedCoreset0" if semi.type0_coreset0 and rnti == SI_RNTI else "interleavedCommon"


def pdsch_from_dci(dci: DlSchedulingDci, semi: DlSemiStatic, *, rnti: int) -> PdschConfig:
    """Build the PDSCH a downlink-assignment DCI schedules.

    Frequency, time, modulation, code rate, transport-block size, antenna ports
    and redundancy version come from the DCI; the rest from ``semi``. This is the
    whole point of the parser: the geometry handed to the decoder is the one the
    grant carried, not one read out of the generator's own PDU.
    """
    mapping_type, start_symbol, nof_symbols = default_time_domain_a(dci.time_domain_row, semi.dmrs_type_a_position)

    if dci.format == "1_0":
        # Nothing signals these, so TS 38.214 §5.1.6.2 says what a UE assumes. Two
        # symbols leave no room for data-free DMRS symbols to spare.
        config_type, additional = 1, 2
        row = AntennaPortRow(1 if nof_symbols == 2 else 2, (0,))
        mcs_table = "64QAM"
    else:
        config_type, additional = semi.dmrs_config_type, semi.dmrs_additional_position
        row = antenna_port_row(
            dci.antenna_ports or 0,
            dmrs_config_type=config_type,
            dmrs_max_length=semi.dmrs_max_length,
            nof_codewords=2 if dci.second_codeword else 1,
        )
        mcs_table = semi.mcs_table

    vrb_mask: tuple[int, ...] = ()
    if dci.rbg_bitmap:
        vrb_mask = expand_rbgs(dci.rbg_bitmap, semi.rbg_size, semi.bwp_start_rb, semi.n_bwp)
        rb_start, rb_size = 0, sum(vrb_mask)
    else:
        rb_start, rb_size = riv_to_rb(dci.riv, semi.assignment_size)

    placed = dmrs_symbols(
        mapping_type=mapping_type,
        start_symbol=start_symbol,
        nof_symbols=nof_symbols,
        dmrs_type_a_position=semi.dmrs_type_a_position,
        additional_position=additional,
        nof_front_load_symbols=row.nof_front_load_symbols,
    )
    if not placed:
        raise ValueError("The scheduled duration admits no DMRS symbol; the allocation is too short.")

    # Codeword 0 takes the smaller half of an odd number of layers (TS 38.211
    # Table 7.3.1.3-1).
    layers = len(row.ports)
    split = (layers,) if dci.second_codeword is None else (layers // 2, layers - layers // 2)
    grants = [(dci.mcs, dci.redundancy_version), *([dci.second_codeword] if dci.second_codeword else [])]
    codewords = []
    for (mcs, rv), nof_layers in zip(grants, split):
        qm, code_rate = mcs_info(mcs, mcs_table)
        # N_DMRS^PRB counts the DMRS symbols the placement table gives, which can be
        # fewer than dmrs-AdditionalPosition asks for.
        tbs_bits = transport_block_size(
            qm=qm,
            code_rate=code_rate,
            rb_size=rb_size,
            nof_symbols=nof_symbols,
            dmrs_re_per_prb=dmrs_re_per_prb(
                config_type=config_type,
                nof_dmrs_symbols=len(placed),
                nof_cdm_groups_without_data=row.nof_cdm_groups_without_data,
            ),
            num_layers=nof_layers,
            # xOverhead is a PDSCH-ServingCellConfig field, so SI, paging and RAR
            # precede it (TS 38.214 §5.1.3.2).
            x_overhead=semi.x_overhead if rnti not in (SI_RNTI, P_RNTI) else 0,
            tb_scaling=dci.tb_scaling,
        )
        codewords.append(Codeword(modulation_name(qm), tbs_bits // 8, code_rate, rv))

    first = codewords[0]
    return PdschConfig(
        rnti=rnti,
        n_id=semi.n_id,
        bwp_start_rb=semi.bwp_start_rb,
        bwp_size_rb=semi.n_bwp,
        rb_start=rb_start,
        rb_size=rb_size,
        start_symbol_index=start_symbol,
        nof_symbols=nof_symbols,
        modulation=first.modulation,
        tbs_bytes=first.tbs_bytes,
        target_code_rate=first.target_code_rate,
        rv=first.rv,
        second_codeword=codewords[1] if len(codewords) == 2 else None,
        vrb_mask=vrb_mask,
        trans_type=_transmission_type(dci, semi, rnti),
        coreset_start=semi.coreset_start if semi.common else 0,
        initial_bwp_size=semi.initial_bwp_size if semi.common else semi.n_bwp,
        bundle_size=2 if semi.common else semi.bundle_size,
        dmrs_symbol_mask=dmrs_symbol_mask(placed),
        dmrs_config_type=config_type,
        scrambling_id=semi.dmrs_scrambling_ids[dci.n_scid],
        n_scid=bool(dci.n_scid),
        nof_cdm_groups_without_data=row.nof_cdm_groups_without_data,
        dmrs_ports=row.ports,
        ref_point_prb0=semi.type0_coreset0 and rnti == SI_RNTI,
        tbs_lbrm_bits=semi.tbs_lbrm_bits,
    )
