"""PDCCH: from a CORESET in the grid to a decoded DCI.

A UE arriving at a cell knows where SIB1's control channel *might* be — the MIB
gives it CORESET#0 and SearchSpace#0 — but not which candidate location carries
a DCI, nor whether one is there at all. So it decodes every candidate and keeps
the ones whose CRC checks out. That works because TS 38.212 §7.3.2 masks the
last sixteen CRC parity bits with the RNTI: a candidate only passes once it has
been unmasked with the RNTI the receiver was hypothesising, which for system
information is SI-RNTI = 0xFFFF.

The geometry, per TS 38.211 §7.3.2:

* a **REG** is one resource block in one OFDM symbol;
* a **CCE** is six REGs;
* within every REG, subcarriers 1, 5 and 9 carry DM-RS and the other nine carry
  data, so a CCE is 54 data REs — 108 QPSK bits, which is exactly E for
  aggregation level 1.

Which resource blocks a candidate lands on is the CCE-to-REG mapping. Both the
non-interleaved mapping and the CORESET#0 one (interleaved with L = 6, R = 2 and
n_shift = N_ID_cell) come from ocudu rather than from here — see
``ocudu_py.cce_to_prb_coreset0`` and ``ocudu_py.cce_to_prb_non_interleaved``.

Coded bits are laid down symbol by symbol, ascending subcarrier within each,
across whichever resource blocks the mapping selected. That is the order this
module reads them back in.
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache

import numpy as np

from ..coreset import NOF_REG_PER_CCE, CoresetConfig

#: Subcarriers in a resource block.
NRE_PER_RB = 12
#: TS 38.211 §7.4.1.3.2: DM-RS sits on every fourth subcarrier, at offset 1.
DMRS_RE_OFFSETS = (1, 5, 9)
DATA_RE_OFFSETS = tuple(k for k in range(NRE_PER_RB) if k % 4 != 1)
#: Coded bits one CCE carries: 6 REGs x 9 data REs x 2 bits.
BITS_PER_CCE = NOF_REG_PER_CCE * len(DATA_RE_OFFSETS) * 2

#: TS 38.321 §7.1: the RNTI system information is addressed to.
SI_RNTI = 0xFFFF

#: TS 38.213 Table 10.1-1, the Type0-PDCCH common search space: how many
#: candidates SearchSpace#0 monitors at each aggregation level.
TYPE0_CSS_CANDIDATES = {4: 4, 8: 2, 16: 1}


def candidate_prbs(coreset: CoresetConfig, aggregation_level: int, cce_index: int) -> list[int]:
    """The physical resource blocks one candidate occupies.

    Delegated to ocudu for all three mappings: they are block interleavers, and
    a receiver that reimplemented one slightly wrong would simply never decode
    anything, with no diagnostic to say why.
    """
    import ocudu_py

    known = ("coreset0", "nonInterleaved", "interleaved")
    if coreset.cce_to_reg_mapping not in known:
        raise ValueError(
            f"Unknown CCE-to-REG mapping '{coreset.cce_to_reg_mapping}'; expected one of {known}."
        )
    # Checked here rather than left to ocudu: its mapping helpers index a
    # fixed-capacity vector of REGs and assume the candidate fits.
    if cce_index + aggregation_level > coreset.nof_cce:
        raise ValueError(
            f"CCE {cce_index} at aggregation level {aggregation_level} runs past the "
            f"{coreset.nof_cce} CCEs of the CORESET; it is too small for this candidate."
        )
    if coreset.cce_to_reg_mapping == "coreset0":
        return list(
            ocudu_py.cce_to_prb_coreset0(
                coreset0_start_rb=coreset.bwp_start_rb,
                coreset0_size_rb=coreset.bwp_size_rb,
                duration=coreset.duration,
                pci=coreset.shift_index,
                aggregation_level=aggregation_level,
                cce_index=cce_index,
            )
        )
    if coreset.cce_to_reg_mapping == "nonInterleaved":
        return list(
            ocudu_py.cce_to_prb_non_interleaved(
                bwp_start_rb=coreset.bwp_start_rb,
                frequency_resources=list(coreset.frequency_resources),
                duration=coreset.duration,
                aggregation_level=aggregation_level,
                cce_index=cce_index,
            )
        )
    return list(
        ocudu_py.cce_to_prb_interleaved(
            bwp_start_rb=coreset.bwp_start_rb,
            frequency_resources=list(coreset.frequency_resources),
            duration=coreset.duration,
            reg_bundle_size=coreset.reg_bundle_size,
            interleaver_size=coreset.interleaver_size,
            shift_index=coreset.shift_index,
            aggregation_level=aggregation_level,
            cce_index=cce_index,
        )
    )


def _positions(coreset: CoresetConfig, prbs: list[int], offsets: tuple[int, ...]) -> list[tuple[int, int]]:
    """(symbol, subcarrier) in mapping order: symbol-major, ascending subcarrier."""
    ordered = sorted(prbs)
    return [
        (symbol, prb * NRE_PER_RB + k)
        for symbol in range(coreset.start_symbol_index, coreset.start_symbol_index + coreset.duration)
        for prb in ordered
        for k in offsets
    ]


def pdcch_data_positions(coreset: CoresetConfig, prbs: list[int]) -> list[tuple[int, int]]:
    """Every data RE of a candidate, in the order the coded bits were written."""
    return _positions(coreset, prbs, DATA_RE_OFFSETS)


def pdcch_dmrs_positions(coreset: CoresetConfig, prbs: list[int]) -> list[tuple[int, int]]:
    """Every DM-RS RE of a candidate."""
    return _positions(coreset, prbs, DMRS_RE_OFFSETS)


def search_space_cce_indices(nof_cce: int, aggregation_level: int, nof_candidates: int) -> list[int]:
    """First CCE of each candidate, per TS 38.213 §10.1.

    In a common search space the hashing function's Y_p is zero and there is no
    carrier indicator, which collapses the general formula to

        n_CCE = L * ( floor(m * N_CCE / (L * M)) mod floor(N_CCE / L) )

    for candidate m of M at aggregation level L. A CORESET with fewer places than
    candidates maps several onto one, which a UE monitors once.
    """
    L = aggregation_level
    if nof_cce < L or nof_candidates < 1:
        return []
    return list(dict.fromkeys(
        L * ((m * nof_cce) // (L * nof_candidates) % (nof_cce // L))
        for m in range(nof_candidates)
    ))


@lru_cache(maxsize=256)
def _reference_grid(
    coreset: CoresetConfig,
    aggregation_level: int,
    cce_index: int,
    payload_size_bits: int,
    sfn: int,
    slot_index: int,
    numerology: int,
    nof_subc: int,
) -> np.ndarray:
    """A clean PDCCH for this candidate, as ocudu transmits it.

    Only its DM-RS is used. That depends on the slot, the DM-RS scrambling
    identity and the resource blocks the candidate occupies — never on the DCI,
    which is why an arbitrary payload does here.
    """
    import ocudu_py

    nof_symbols = 12 if coreset.cyclic_prefix == "extended" else 14
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=nof_symbols, nof_subc=nof_subc)
    ocudu_py.DownlinkProcessor().pdcch(
        grid=grid,
        sfn=sfn,
        slot_index=slot_index,
        numerology=numerology,
        **coreset.ocudu_args(),
        rnti=SI_RNTI,
        cce_index=cce_index,
        aggregation_level=aggregation_level,
        dmrs_power_offset_db=0.0,
        data_power_offset_db=0.0,
        payload_bits="0" * payload_size_bits,
    )
    return grid.to_numpy()[0]


def reference_dmrs(
    coreset: CoresetConfig,
    aggregation_level: int,
    cce_index: int,
    *,
    payload_size_bits: int = 40,
    sfn: int = 0,
    slot_index: int = 0,
    numerology: int = 1,
    nof_subc: int = 624,
) -> np.ndarray:
    """The DM-RS this candidate would carry, in position order."""
    grid = _reference_grid(
        coreset, aggregation_level, cce_index, payload_size_bits, sfn, slot_index, numerology, nof_subc
    )
    prbs = candidate_prbs(coreset, aggregation_level, cce_index)
    return np.array([grid[s, k] for s, k in pdcch_dmrs_positions(coreset, prbs)], dtype=np.complex64)


@dataclass
class DciResult:
    """One candidate decode attempt."""

    crc_ok: bool
    rnti: int
    aggregation_level: int
    cce_index: int
    payload_size_bits: int
    #: The DCI bits, most significant first. Empty when the CRC failed.
    payload_bits: tuple[int, ...] = ()
    #: Spread of the equalised pilots; large when the candidate is empty.
    dmrs_error: float = float("nan")

    @property
    def payload_string(self) -> str:
        return "".join(str(b) for b in self.payload_bits)


def decode_candidate(
    grid: np.ndarray,
    coreset: CoresetConfig,
    *,
    rnti: int,
    aggregation_level: int,
    cce_index: int,
    payload_size_bits: int,
    sfn: int = 0,
    slot_index: int = 0,
    numerology: int = 1,
    noise_var: float = 0.05,
    first_crb: int = 0,
) -> DciResult:
    """Try to read a DCI out of one candidate location.

    ``grid`` is a (symbols, subcarriers) array for one antenna port. The result's
    ``crc_ok`` is the only thing that says whether a DCI was really there.
    ``first_crb`` is the common resource block the grid starts at.
    """
    import ocudu_py

    if grid.ndim != 2:
        raise ValueError(f"Expected a (symbols, subcarriers) grid, got shape {grid.shape}.")
    if first_crb:
        grid = np.pad(grid, ((0, 0), (first_crb * NRE_PER_RB, 0)))
    if coreset.start_symbol_index + coreset.duration > grid.shape[0]:
        raise ValueError("The CORESET reaches past the end of the slot.")

    prbs = candidate_prbs(coreset, aggregation_level, cce_index)
    expected_prbs = aggregation_level * NOF_REG_PER_CCE // coreset.duration
    if len(prbs) != expected_prbs:
        raise ValueError(
            f"The mapping gave {len(prbs)} resource blocks for aggregation level {aggregation_level} "
            f"over {coreset.duration} symbols, expected {expected_prbs}; the CORESET is too small "
            "for this candidate."
        )

    data_pos = pdcch_data_positions(coreset, prbs)
    dmrs_pos = pdcch_dmrs_positions(coreset, prbs)
    reference = reference_dmrs(
        coreset,
        aggregation_level,
        cce_index,
        payload_size_bits=payload_size_bits,
        sfn=sfn,
        slot_index=slot_index,
        numerology=numerology,
        nof_subc=grid.shape[1],
    )
    if not np.all(np.abs(reference) > 0):
        raise ValueError("The reference DM-RS has holes; the candidate geometry does not match ocudu's.")

    received = np.array([grid[s, k] for s, k in dmrs_pos], dtype=np.complex64)
    estimates = received / reference
    equalised, dmrs_error = _equalise(grid, data_pos, dmrs_pos, estimates)

    llrs = ocudu_py.Demodulator().demodulate(
        symbols=equalised.astype(np.complex64),
        noise_vars=np.full(len(equalised), noise_var, dtype=np.float32),
        modulation="QPSK",
    )
    if len(llrs) != aggregation_level * BITS_PER_CCE:
        raise ValueError(
            f"The candidate yielded {len(llrs)} soft bits, expected {aggregation_level * BITS_PER_CCE}."
        )

    decoded = ocudu_py.DciDecoder().decode(
        llrs=llrs,
        rnti=rnti,
        n_id=coreset.n_id_data,
        n_rnti=coreset.n_rnti,
        payload_size_bits=payload_size_bits,
    )

    return DciResult(
        crc_ok=bool(decoded["crc_ok"]),
        rnti=rnti,
        aggregation_level=aggregation_level,
        cce_index=cce_index,
        payload_size_bits=payload_size_bits,
        payload_bits=tuple(int(b) for b in decoded["payload"]),
        dmrs_error=dmrs_error,
    )


def blind_search(
    grid: np.ndarray,
    coreset: CoresetConfig,
    *,
    payload_size_bits: int,
    rnti: int = SI_RNTI,
    candidates: dict[int, int] | None = None,
    sfn: int = 0,
    slot_index: int = 0,
    numerology: int = 1,
    noise_var: float = 0.05,
    first_crb: int = 0,
) -> list[DciResult]:
    """Decode every candidate of the search space and keep the ones that pass.

    ``candidates`` maps aggregation level to the number of candidates monitored;
    it defaults to SearchSpace#0's, TS 38.213 Table 10.1-1. A DCI size has to be
    hypothesised too — for SIB1 that is the format 1_0 size the CORESET#0
    bandwidth implies, which the caller computes and passes in.

    Returns every hit rather than the first: two aggregation levels can nest, and
    which one the transmitter used is exactly what the search is establishing.
    """
    monitored = TYPE0_CSS_CANDIDATES if candidates is None else candidates

    hits: list[DciResult] = []
    for aggregation_level in sorted(monitored):
        if aggregation_level * NOF_REG_PER_CCE % coreset.duration:
            # The candidate would not fill a whole number of resource blocks.
            continue
        for cce_index in search_space_cce_indices(
            coreset.nof_cce, aggregation_level, monitored[aggregation_level]
        ):
            result = decode_candidate(
                grid,
                coreset,
                rnti=rnti,
                aggregation_level=aggregation_level,
                cce_index=cce_index,
                payload_size_bits=payload_size_bits,
                sfn=sfn,
                slot_index=slot_index,
                numerology=numerology,
                noise_var=noise_var,
                first_crb=first_crb,
            )
            if result.crc_ok:
                hits.append(result)
    return hits


def _equalise(
    grid: np.ndarray,
    data_pos: list[tuple[int, int]],
    dmrs_pos: list[tuple[int, int]],
    estimates: np.ndarray,
) -> tuple[np.ndarray, float]:
    """Divide out the channel at each data RE.

    Interpolation is per symbol and across frequency only. A CORESET is at most
    three symbols long — far shorter than any coherence time worth modelling —
    whereas its resource blocks can be scattered right across the CORESET by the
    interleaver, so frequency is where the channel actually moves.
    """
    by_symbol: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    for symbol in sorted({s for s, _ in dmrs_pos}):
        idx = [i for i, (s, _) in enumerate(dmrs_pos) if s == symbol]
        by_symbol[symbol] = (np.array([dmrs_pos[i][1] for i in idx], dtype=float), estimates[idx])

    equalised = np.empty(len(data_pos), dtype=np.complex64)
    for i, (symbol, k) in enumerate(data_pos):
        pilots_k, pilots_h = by_symbol[symbol]
        h = np.interp(k, pilots_k, pilots_h.real) + 1j * np.interp(k, pilots_k, pilots_h.imag)
        equalised[i] = grid[symbol, k] / h if abs(h) > 0 else 0

    return equalised, _pilot_spread(estimates)


def _pilot_spread(estimates: np.ndarray) -> float:
    """How far the channel estimates sit from their own mean.

    Near zero on a clean flat channel, order one when the pilots are noise — so
    it distinguishes a CRC that failed because the signal was weak from one that
    failed because nothing was transmitted there at all.
    """
    if estimates.size == 0:
        return float("nan")
    mean = np.mean(estimates)
    if abs(mean) == 0:
        return float("inf")
    return float(np.mean(np.abs(estimates / mean - 1.0) ** 2))
