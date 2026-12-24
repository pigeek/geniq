"""PDSCH: from a resource grid to a decoded transport block.

This is the half of the SIB1 path that actually carries the message. The DCI
found by :mod:`.pdcch` says where the PDSCH sits and how it is coded; everything
after that is the DL-SCH receive chain of TS 38.212 §7.2, run backwards.

What this module owns is the *geometry* and the *channel estimate*:

===========================  =====================================================
Stage                        Where it happens
===========================  =====================================================
Which REs carry data          here — TS 38.211 §7.3.1.6, minus the DM-RS pattern
Channel estimate              here — the DM-RS ratio, interpolated
Soft demapping                ``ocudu_py.Demodulator``
Descrambling                  ``ocudu_py.Scrambler``, c_init from §7.3.1.1 below
Segmentation, rate            ``ocudu_py.DlschDecoder`` — ocudu's LDPC receive
dematching, LDPC, CRC         primitives, driven the way `pusch_decoder_impl` does
===========================  =====================================================

Not a sequence, table or code is reproduced here.

Limitations
-----------
The channel estimate is plain least squares on the DM-RS with no denoising, and
that — not the code — is what sets the noise floor. Feeding the decoder a
*perfect* channel estimate moves the QPSK working point down by more than 4 dB
(see ``test_dlsch.py``), because every pilot carries the same noise as a data RE
and the estimate is used unsmoothed. Averaging pilots over a coherence bandwidth
would recover most of that, and is the obvious next step.

Several layers are read as if through a cable, each receive port hearing one
layer: nothing here separates layers that arrive mixed. The Rust receiver does.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from functools import lru_cache

import numpy as np

from ..pdsch import PdschConfig

#: Subcarriers in a resource block.
NRE_PER_RB = 12


def dmrs_re_offsets(dmrs_config_type: int, nof_cdm_groups_without_data: int) -> tuple[int, ...]:
    """Which of a resource block's 12 subcarriers a DM-RS symbol reserves.

    TS 38.211 Tables 7.4.1.1.2-1 and 7.4.1.1.2-2. Type 1 puts each CDM group on
    a comb of two; type 2 puts each on a pair of adjacent subcarriers repeated
    every six. ``nof_cdm_groups_without_data`` counts the groups that are
    *reserved* — data is punctured out of all of them, not only the one this
    transmission's own DM-RS uses.
    """
    if dmrs_config_type == 1:
        if not 1 <= nof_cdm_groups_without_data <= 2:
            raise ValueError("DM-RS type 1 has two CDM groups.")
        return tuple(k for k in range(NRE_PER_RB) if k % 2 < nof_cdm_groups_without_data)
    if dmrs_config_type == 2:
        if not 1 <= nof_cdm_groups_without_data <= 3:
            raise ValueError("DM-RS type 2 has three CDM groups.")
        return tuple(k for k in range(NRE_PER_RB) if k % 6 < 2 * nof_cdm_groups_without_data)
    raise ValueError(f"DM-RS configuration type must be 1 or 2, got {dmrs_config_type}.")


#: First subcarrier of the CDM group a DM-RS port belongs to, TS 38.211 Tables
#: 7.4.1.1.2-1 and -2, indexed by port modulo the ports one front-load symbol has.
_PORT_DELTA = {1: (0, 0, 1, 1), 2: (0, 0, 2, 2, 4, 4)}

def ptrs_positions(cfg: PdschConfig) -> set[tuple[int, int]]:
    """(symbol, subcarrier) of every PT-RS RE, TS 38.211 §7.4.1.2.2."""
    blocked = {symbol: _blocked_subcarriers(cfg, symbol) for symbol in range(len(cfg.dmrs_symbol_mask))}
    return {
        (symbol, crb * NRE_PER_RB + k)
        for region in cfg.ptrs_regions
        for symbol, bit in enumerate(region.symbols)
        if bit == "1"
        for crb in region.rbs
        for k, taken in enumerate(region.re_mask)
        if taken == "1" and crb * NRE_PER_RB + k not in blocked[symbol]
    }


def pdsch_data_positions(cfg: PdschConfig) -> list[tuple[int, int]]:
    """(symbol, subcarrier) of every PDSCH data RE, in mapping order.

    Symbol by symbol, and within each across the assigned *virtual* resource
    blocks (TS 38.211 §7.3.1.5) — which is not ascending frequency once the
    mapping is interleaved. Reading them back any other way shuffles the codeword,
    and the LDPC decoder sees noise.
    """
    dmrs_res = set(dmrs_re_offsets(cfg.dmrs_config_type, cfg.nof_cdm_groups_without_data))
    dmrs_symbols = set(cfg.dmrs_symbols)
    ptrs = ptrs_positions(cfg)
    crbs = cfg.crbs

    positions: list[tuple[int, int]] = []
    for symbol in range(cfg.start_symbol_index, cfg.start_symbol_index + cfg.nof_symbols):
        skip = dmrs_res if symbol in dmrs_symbols else frozenset()
        blocked = _blocked_subcarriers(cfg, symbol)
        for crb in crbs:
            for k in range(NRE_PER_RB):
                position = (symbol, crb * NRE_PER_RB + k)
                if k not in skip and position[1] not in blocked and position not in ptrs:
                    positions.append(position)
    return positions


def _blocked_subcarriers(cfg: PdschConfig, symbol: int) -> set[int]:
    """Subcarriers a reserved region removes from this symbol."""
    return {
        crb * NRE_PER_RB + k
        for region in cfg.reserved
        if symbol < len(region.symbols) and region.symbols[symbol] == "1"
        for crb in region.rbs
        for k in range(NRE_PER_RB)
        if region.re_mask[k] == "1"
    }


def pdsch_dmrs_positions(cfg: PdschConfig, layer: int = 0) -> list[tuple[int, int]]:
    """(symbol, subcarrier) of the DM-RS REs of a layer's own CDM group.

    The other groups are reserved so that data stays out of them, but this layer
    transmits nothing there, so using them as pilots would divide by zero.
    """
    deltas = _PORT_DELTA[cfg.dmrs_config_type]
    delta = deltas[cfg.dmrs_ports[layer] % len(deltas)]
    own_group = [k + delta for k in dmrs_re_offsets(cfg.dmrs_config_type, 1)]
    return [
        (symbol, crb * NRE_PER_RB + k)
        for symbol in cfg.dmrs_symbols
        if cfg.start_symbol_index <= symbol < cfg.start_symbol_index + cfg.nof_symbols
        for crb in sorted(cfg.crbs)
        for k in own_group
    ]


def codeword_bits(cfg: PdschConfig) -> int:
    """Coded bits of a layer — one per data RE per bit of the constellation."""
    return len(pdsch_data_positions(cfg)) * _bits_per_symbol(cfg.modulation)


def _bits_per_symbol(modulation: str) -> int:
    orders = {"QPSK": 2, "16QAM": 4, "64QAM": 6, "256QAM": 8, "1024QAM": 10, "BPSK": 1, "pi/2-BPSK": 1}
    try:
        return orders[modulation]
    except KeyError:
        raise ValueError(f"Unknown modulation '{modulation}'.") from None


@lru_cache(maxsize=16)
def _reference_grid(cfg: PdschConfig, sfn: int, slot_index: int, numerology: int, nof_subc: int) -> np.ndarray:
    """A clean PDSCH for this configuration, as ocudu transmits it.

    Used only for its DM-RS, which depends on the slot, the scrambling identity
    and the allocated resource blocks — never on the transport block. Rendering
    one costs an LDPC encode, hence the cache: a receiver decodes the same
    configuration over and over.
    """
    import ocudu_py

    grid = ocudu_py.ResourceGrid(
        nof_ports=cfg.nof_layers, nof_symbols=len(cfg.dmrs_symbol_mask), nof_subc=nof_subc
    )
    ocudu_py.DownlinkProcessor().pdsch(
        grid=grid,
        sfn=sfn,
        slot_index=slot_index,
        numerology=numerology,
        # Rendered at 0 dB: whatever level the transmitter used is part of the
        # channel, as it is for a UE.
        **replace(cfg, power_offset_db=0.0).ocudu_args([bytes(cw.tbs_bytes) for cw in cfg.codewords]),
    )
    return grid.to_numpy()


def reference_dmrs(
    cfg: PdschConfig, *, sfn: int, slot_index: int, numerology: int, nof_subc: int, layer: int = 0
) -> np.ndarray:
    """The DM-RS this configuration would transmit on a layer, in position order.

    At the level a lone layer has. Sharing the power among layers is then part of
    the channel, which is what brings the data back to full size.
    """
    grid = _reference_grid(cfg, sfn, slot_index, numerology, nof_subc)[layer] * np.sqrt(cfg.nof_layers)
    return np.array([grid[s, k] for s, k in pdsch_dmrs_positions(cfg, layer)], dtype=np.complex64)


@dataclass
class DlschResult:
    """What came out of a DL-SCH decode attempt."""

    crc_ok: bool
    #: The transport block, empty when the CRC failed.
    transport_block: bytes = b""
    nof_codeblocks: int = 0
    base_graph: str = ""
    #: LDPC iterations per codeblock; ``None`` where that codeblock failed.
    iterations: tuple[int | None, ...] = ()
    #: Spread of the equalised pilots — near zero on a clean channel, large when
    #: the geometry or the cell hypothesis is wrong. Tells a CRC failure caused
    #: by noise apart from one caused by looking in the wrong place.
    dmrs_error: float = float("nan")
    #: The second codeword, which more than four layers have.
    second: "DlschResult | None" = None


def decode_pdsch(
    grid: np.ndarray,
    cfg: PdschConfig,
    *,
    sfn: int = 0,
    slot_index: int = 0,
    numerology: int = 1,
    noise_var: float | None = None,
    max_iterations: int = 10,
    first_crb: int = 0,
) -> DlschResult:
    """Decode one PDSCH out of a slot's resource grid.

    ``grid`` is a (symbols, subcarriers) array for one antenna port — what
    ``ResourceGrid.to_numpy()[0]`` gives — or (ports, symbols, subcarriers) with
    layer *i* on port *i*. The slot coordinates are needed because
    the DM-RS sequence is seeded from them (TS 38.211 §7.4.1.1.1). ``first_crb``
    is the common resource block the grid starts at, since that sequence counts
    from Point A rather than from the carrier. ``noise_var`` scales the soft bits,
    which ocudu then rounds to 8 bits; it defaults to a value the modulation's
    points are still told apart at.
    """
    import ocudu_py

    ports = grid[np.newaxis] if grid.ndim == 2 else grid
    if ports.ndim != 3:
        raise ValueError(f"Expected a (ports, symbols, subcarriers) grid, got shape {grid.shape}.")
    if ports.shape[0] < cfg.nof_layers:
        raise ValueError(f"{cfg.nof_layers} layers need as many receive ports, and the grid has {ports.shape[0]}.")
    if first_crb:
        ports = np.pad(ports, ((0, 0), (0, 0), (first_crb * NRE_PER_RB, 0)))
    last_subc = (max(cfg.crbs) + 1) * NRE_PER_RB
    if ports.shape[2] < last_subc:
        raise ValueError(
            f"The allocation reaches subcarrier {last_subc} but the grid has only {ports.shape[2]}."
        )
    if cfg.start_symbol_index + cfg.nof_symbols > ports.shape[1]:
        raise ValueError("The allocation reaches past the end of the slot.")

    data_pos = pdsch_data_positions(cfg)
    layers, errors = [], []
    for layer in range(cfg.nof_layers):
        dmrs_pos = pdsch_dmrs_positions(cfg, layer)
        if not dmrs_pos:
            raise ValueError("The DM-RS symbol mask puts no DM-RS inside the allocation.")
        reference = reference_dmrs(
            cfg, sfn=sfn, slot_index=slot_index, numerology=numerology, nof_subc=ports.shape[2], layer=layer
        )
        if not np.all(np.abs(reference) > 0):
            raise ValueError("The reference DM-RS has holes; the allocation geometry does not match ocudu's.")
        received = np.array([ports[layer, s, k] for s, k in dmrs_pos], dtype=np.complex64)
        equalised, error = _equalise(ports[layer], data_pos, dmrs_pos, received / reference)
        layers.append(equalised)
        errors.append(error)

    # TS 38.211 Table 7.3.1.3-1: the first codeword has the smaller half.
    first = cfg.nof_layers // len(cfg.codewords)
    results = []
    for q, (codeword, own) in enumerate(zip(cfg.codewords, (layers[:first], layers[first:]))):
        symbols = np.stack(own, axis=1).reshape(-1).astype(np.complex64)
        # 1024QAM's points are half as far apart as 256QAM's.
        spread = noise_var or (0.0125 if codeword.modulation == "1024QAM" else 0.05)
        llrs = ocudu_py.Demodulator().demodulate(
            symbols=symbols,
            noise_vars=np.full(len(symbols), spread, dtype=np.float32),
            modulation=codeword.modulation,
        )
        # TS 38.211 §7.3.1.1
        c_init = ((cfg.rnti << 15) + (q << 14) + cfg.n_id) % (1 << 31)
        decoded = ocudu_py.DlschDecoder().decode(
            llrs=ocudu_py.Scrambler().descramble(llrs=llrs, c_init=c_init),
            tbs_bytes=codeword.tbs_bytes,
            modulation=codeword.modulation,
            nof_layers=len(own),
            rv=codeword.rv,
            target_code_rate=codeword.target_code_rate,
            tbs_lbrm_bytes=(ocudu_py.TBS_LBRM_MAX_BITS if cfg.tbs_lbrm_bits is None else cfg.tbs_lbrm_bits) // 8,
            max_iterations=max_iterations,
        )
        results.append(
            DlschResult(
                crc_ok=bool(decoded["crc_ok"]),
                transport_block=bytes(decoded["transport_block"]),
                nof_codeblocks=int(decoded["nof_codeblocks"]),
                base_graph=str(decoded["base_graph"]),
                iterations=tuple(decoded["iterations"]),
                dmrs_error=float(np.mean(errors)),
            )
        )
    return replace(results[0], second=results[1] if len(results) == 2 else None)


def _equalise(
    grid: np.ndarray,
    data_pos: list[tuple[int, int]],
    dmrs_pos: list[tuple[int, int]],
    estimates: np.ndarray,
) -> tuple[np.ndarray, float]:
    """Divide out the channel at each data RE.

    Two-dimensional but cheaply so: linear interpolation across subcarriers
    within each DM-RS symbol, then linear interpolation across the DM-RS symbols
    in time. With a single DM-RS symbol — the common SIB1 case — the time step
    degenerates to holding the estimate, which is right: there is nothing else to
    interpolate between.
    """
    pilot_symbols = sorted({s for s, _ in dmrs_pos})
    subcarriers = np.array(sorted({k for _, k in data_pos}), dtype=float)

    # One frequency-interpolated channel row per DM-RS symbol.
    rows = np.empty((len(pilot_symbols), subcarriers.size), dtype=np.complex128)
    for i, symbol in enumerate(pilot_symbols):
        idx = [j for j, (s, _) in enumerate(dmrs_pos) if s == symbol]
        pilots_k = np.array([dmrs_pos[j][1] for j in idx], dtype=float)
        pilots_h = estimates[idx]
        rows[i] = np.interp(subcarriers, pilots_k, pilots_h.real) + 1j * np.interp(
            subcarriers, pilots_k, pilots_h.imag
        )

    symbol_axis = np.array(pilot_symbols, dtype=float)
    column_of = {int(k): i for i, k in enumerate(subcarriers)}

    channel_by_symbol: dict[int, np.ndarray] = {}
    for symbol in sorted({s for s, _ in data_pos}):
        channel_by_symbol[symbol] = _interpolate_in_time(rows, symbol_axis, symbol)

    equalised = np.empty(len(data_pos), dtype=np.complex64)
    for i, (symbol, k) in enumerate(data_pos):
        h = channel_by_symbol[symbol][column_of[k]]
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


def _interpolate_in_time(rows: np.ndarray, symbol_axis: np.ndarray, symbol: float) -> np.ndarray:
    """Linear interpolation between DM-RS symbols, held flat outside them."""
    if symbol_axis.size == 1 or symbol <= symbol_axis[0]:
        return rows[0]
    if symbol >= symbol_axis[-1]:
        return rows[-1]
    upper = int(np.searchsorted(symbol_axis, symbol))
    span = symbol_axis[upper] - symbol_axis[upper - 1]
    weight = (symbol - symbol_axis[upper - 1]) / span
    return rows[upper - 1] * (1.0 - weight) + rows[upper] * weight
