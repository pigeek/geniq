"""Building the MIB that the SS/PBCH block carries.

The waveform document does not store a MIB. It stores the *resolved* CORESET#0
and SearchSpace#0 parameters — multiplexing pattern, N_RB, N_symb, RB offset, O,
M, first symbol — because that is what the editor can meaningfully show and
validate (see ``docs/design/system-information.md``).

A blind receiver has none of that. All it gets is the eight-bit
``pdcch-ConfigSIB1`` field in the MIB, which it splits into
``controlResourceSetZero`` and ``searchSpaceZero`` and looks up in TS 38.213
Tables 13-1 … 13-15. So to generate a signal a real UE can follow, we have to
run those tables *backwards*: find the index pair whose entries produce the
resolved values the document specifies.

The search uses ocudu's own tables through :mod:`ocudu_py`, so no 3GPP table is
reproduced here. Where no index pair reproduces the document's configuration,
that is reported rather than approximated — a MIB pointing at a CORESET that is
not where the PDCCH actually is would produce a signal that looks correct on a
spectrum analyser and is undecodable by any UE.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

# TS 38.331 PDCCH-ConfigSIB1: the top four bits select controlResourceSetZero,
# the bottom four searchSpaceZero.
CORESET0_INDEX_COUNT = 16
SEARCHSPACE0_INDEX_COUNT = 16


#: Lower edge of FR2 (TS 38.104 Table 5.1-1).
FR2_START_HZ = 24.25e9
#: Lower edge of FR2-2, where CORESET#0 has another table.
FR2_2_START_HZ = 52.6e9
#: Bands that use Tables 13-5 and 13-6, in Hz: n79 and n104.
_BANDS_OF_40_MHZ = ((4_400e6, 5_000e6), (6_425e6, 7_125e6))


def coreset0_band(centre_frequency_hz: float) -> int:
    """A band whose CORESET#0 tables apply at this frequency.

    The document has a frequency, not a band. Which licensed band it is matters
    only in one way, the minimum channel bandwidth, so one of each kind will do.
    Looking the frequency up instead would find unlicensed bands with tables of
    their own (13-1A, 13-4A), and nothing at all between bands.
    """
    if centre_frequency_hz >= FR2_START_HZ:
        return 257
    wide = any(low <= centre_frequency_hz <= high for low, high in _BANDS_OF_40_MHZ)
    return 79 if wide else 77


class MibError(ValueError):
    """A configuration for which no consistent MIB exists."""


@dataclass(frozen=True)
class PdcchConfigSib1:
    """The resolved ``pdcch-ConfigSIB1`` and what it decodes to."""

    coreset0_index: int
    searchspace0_index: int
    #: What a UE will derive from ``coreset0_index``.
    n_rb_coreset: int
    n_symb_coreset: int
    rb_offset: int
    multiplexing_pattern: int
    #: What a UE will derive from ``searchspace0_index``.
    o: float
    m: float
    first_symbol: int

    @property
    def byte(self) -> int:
        return (self.coreset0_index << 4) | self.searchspace0_index


def _ocudu():
    try:
        import ocudu_py
    except ImportError as exc:  # pragma: no cover - environment-dependent
        raise MibError(
            "Building a MIB needs the ocudu_py extension (it carries the TS 38.213 §13 tables). "
            "See backend/README.md."
        ) from exc
    return ocudu_py


def solve_pdcch_config_sib1(
    *,
    band: int,
    ssb_scs_khz: int,
    pdcch_scs_khz: int,
    k_ssb: int,
    n_rb_coreset: int,
    n_symb_coreset: int,
    multiplexing_pattern: int | None = None,
    rb_offset: int | None = None,
    o: float | None = None,
    m: float | None = None,
    sets_per_slot: int | None = None,
    first_symbol: int | None = None,
    is_fr2: bool = False,
) -> PdcchConfigSib1:
    """Find the index pair whose TS 38.213 §13 entries match a resolved config.

    ``first_symbol`` is that of an odd block index. With two search space sets per
    slot an even one starts at symbol 0, and with one they start alike.

    ``rb_offset``, ``o``, ``m``, ``sets_per_slot`` and ``first_symbol`` are optional: when omitted
    the corresponding value is not constrained, and the first index reproducing
    the rest wins. Constraining as much as the document specifies is the point,
    though — an unconstrained match can pick a CORESET at the right size in the
    wrong place.
    """
    ocudu_py = _ocudu()

    coreset_candidates: list[tuple[int, Any]] = []
    for index in range(CORESET0_INDEX_COUNT):
        desc = ocudu_py.coreset0_get(
            band=band,
            ssb_scs_khz=ssb_scs_khz,
            pdcch_scs_khz=pdcch_scs_khz,
            coreset_zero_index=index,
            subcarrier_offset=k_ssb,
        )
        if not desc.is_valid:
            continue
        if desc.nof_rb_coreset != n_rb_coreset or desc.nof_symb_coreset != n_symb_coreset:
            continue
        if rb_offset is not None and desc.offset != rb_offset:
            continue
        if multiplexing_pattern is not None and desc.multiplexing_pattern != multiplexing_pattern:
            continue
        coreset_candidates.append((index, desc))

    if not coreset_candidates:
        raise MibError(
            f"No controlResourceSetZero index in band n{band} at SSB {ssb_scs_khz} kHz / "
            f"PDCCH {pdcch_scs_khz} kHz gives a CORESET#0 of {n_rb_coreset} RB x "
            f"{n_symb_coreset} symbols"
            + (f" at offset {rb_offset}" if rb_offset is not None else "")
            + ". The SI configuration is not reachable from any MIB; a receiver could not follow it."
        )

    for coreset_index, desc in coreset_candidates:
        if desc.multiplexing_pattern != 1:
            # Tables 13-13 to 13-15 have a single entry, and it follows the SSB.
            return PdcchConfigSib1(
                coreset0_index=coreset_index,
                searchspace0_index=0,
                n_rb_coreset=desc.nof_rb_coreset,
                n_symb_coreset=desc.nof_symb_coreset,
                rb_offset=desc.offset,
                multiplexing_pattern=desc.multiplexing_pattern,
                o=o or 0.0,
                m=m or 1.0,
                first_symbol=first_symbol or 0,
            )
        for ss_index in range(SEARCHSPACE0_INDEX_COUNT):
            occasion = ocudu_py.searchspace0_get(
                ss0_index=ss_index, nof_symb_coreset=desc.nof_symb_coreset, is_fr2=is_fr2
            )
            starts = list(occasion["start_symbols"])
            if o is not None and occasion["O"] != o:
                continue
            if m is not None and occasion["M"] != m:
                continue
            if sets_per_slot is not None and len(starts) != sets_per_slot:
                continue
            if first_symbol is not None and starts[-1] != first_symbol:
                continue
            return PdcchConfigSib1(
                coreset0_index=coreset_index,
                searchspace0_index=ss_index,
                n_rb_coreset=desc.nof_rb_coreset,
                n_symb_coreset=desc.nof_symb_coreset,
                rb_offset=desc.offset,
                multiplexing_pattern=desc.multiplexing_pattern,
                o=occasion["O"],
                m=occasion["M"],
                first_symbol=starts[-1],
            )

    raise MibError(
        f"CORESET#0 is reachable, but no searchSpaceZero index gives "
        f"O={o}, M={m}, first symbol={first_symbol}. "
        "The SI configuration is not reachable from any MIB."
    )


@dataclass(frozen=True)
class Mib:
    """A MIB and the bits it packs to."""

    sfn: int
    half_radio_frame: bool
    scs_common_khz: int
    k_ssb: int
    dmrs_typea_position: int
    pdcch_config_sib1: int
    cell_barred: bool
    intrafreq_reselection: bool
    ssb_block_index: int
    bits: tuple[int, ...]

    @property
    def bit_string(self) -> str:
        return "".join(str(b) for b in self.bits)


def build_mib(
    *,
    sfn: int,
    ssb_block_index: int,
    scs_common_khz: int,
    k_ssb: int,
    pdcch_config_sib1: int,
    dmrs_typea_position: int = 2,
    half_radio_frame: bool = False,
    cell_barred: bool = False,
    intrafreq_reselection: bool = True,
) -> Mib:
    """Pack a MIB, per TS 38.331 §6.2.2.

    The timing bits are *not* included: ocudu's SSB processor derives them from
    the slot and the candidate index, which is where they belong — deriving them
    here would mean two places could disagree about what frame it is.

    In particular ``half_radio_frame`` does **not** reach the signal. It is
    accepted because ocudu's message struct carries it, but the transmitted flag
    comes from the slot; to move it, transmit in the other half of the frame.

    ``k_ssb`` can be one of the values above 23 (11 in FR2) that are no place, but say something about SIB1
    (TS 38.213 §13). ocudu's type stops there, so it is given the four bits that a MIB has room for.
    """
    ocudu_py = _ocudu()
    bits = ocudu_py.mib_pack(
        sfn=sfn,
        hrf=half_radio_frame,
        scs_common_khz=scs_common_khz,
        subcarrier_offset=k_ssb % 16,
        dmrs_typea_position=dmrs_typea_position,
        pdcch_config_sib1=pdcch_config_sib1,
        cell_barred=cell_barred,
        intrafreq_reselection=intrafreq_reselection,
        ssb_block_index=ssb_block_index,
    )
    return Mib(
        sfn=sfn,
        half_radio_frame=half_radio_frame,
        scs_common_khz=scs_common_khz,
        k_ssb=k_ssb,
        dmrs_typea_position=dmrs_typea_position,
        pdcch_config_sib1=pdcch_config_sib1,
        cell_barred=cell_barred,
        intrafreq_reselection=intrafreq_reselection,
        ssb_block_index=ssb_block_index,
        bits=tuple(int(b) for b in bits),
    )
