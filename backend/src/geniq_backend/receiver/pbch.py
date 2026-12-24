"""PBCH: from an SS/PBCH block in the grid to a decoded MIB.

The block's structure is TS 38.211 §7.4.3.1. Over its four symbols, relative to
the block's own lowest subcarrier:

===========  ===========================================
Symbol       Contents
===========  ===========================================
0            PSS on subcarriers 56..182
1            PBCH, all 240 subcarriers
2            SSS on 56..182, PBCH on 0..47 and 192..239
3            PBCH, all 240 subcarriers
===========  ===========================================

Within every PBCH symbol, one subcarrier in four carries DMRS, at an offset of
``N_ID_cell mod 4``. That leaves 576 - 144 = 432 QPSK data resource elements,
which is exactly the 864 coded bits the polar rate matcher produces.

Nothing here reproduces a sequence or a code: the DMRS reference comes from
ocudu's SSB processor, the soft demapping from its demodulator, and the polar
decode from its decoder. What this module owns is the geometry above and the
channel estimate.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, replace
from functools import lru_cache

import numpy as np

#: Subcarriers spanned by an SS/PBCH block.
SSB_SUBCARRIERS = 240
SSB_SYMBOLS = 4
#: PSS and SSS occupy 127 subcarriers, centred in the block.
SYNC_START = 56
SYNC_LENGTH = 127
#: Coded PBCH bits, TS 38.212 §7.1.5.
PBCH_E = 864


def pbch_data_positions(pci: int) -> list[tuple[int, int]]:
    """(symbol, subcarrier) of every PBCH *data* resource element, in mapping order.

    Excludes DMRS. The order matters: the encoder writes coded bits across
    subcarriers then symbols, so reading them back in any other order shuffles
    the codeword and the polar decoder sees noise.
    """
    dmrs_offset = pci % 4
    positions: list[tuple[int, int]] = []
    for symbol, subcarriers in _pbch_symbol_ranges():
        for k in subcarriers:
            if k % 4 != dmrs_offset:
                positions.append((symbol, k))
    return positions


def pbch_dmrs_positions(pci: int) -> list[tuple[int, int]]:
    """(symbol, subcarrier) of every PBCH DMRS resource element."""
    dmrs_offset = pci % 4
    return [
        (symbol, k)
        for symbol, subcarriers in _pbch_symbol_ranges()
        for k in subcarriers
        if k % 4 == dmrs_offset
    ]


def _pbch_symbol_ranges() -> list[tuple[int, range | list[int]]]:
    """PBCH-bearing subcarriers per symbol of the block."""
    side_bands = list(range(0, SYNC_START - 8)) + list(range(SYNC_START + SYNC_LENGTH + 9, SSB_SUBCARRIERS))
    return [
        (1, range(SSB_SUBCARRIERS)),
        # Symbol 2 keeps only the bands either side of SSS, with an 8-subcarrier
        # guard on each side of the sync sequence.
        (2, side_bands),
        (3, range(SSB_SUBCARRIERS)),
    ]


@lru_cache(maxsize=64)
def _reference_block(pci: int, l_max: int, ssb_index: int, mu: int, n_rb: int, case: str) -> np.ndarray:
    """A clean SS/PBCH block for this cell, as ocudu generates it.

    Used for its DMRS, which depends only on the cell identity and the block
    index — never on the MIB contents. Cached because a blind receiver tries
    many candidate cells and rendering a block is not cheap.
    """
    import ocudu_py

    from ..generate.mib import build_mib

    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=n_rb * 12)
    processor = ocudu_py.DownlinkProcessor()
    # The MIB payload does not affect DMRS, so any valid one will do here.
    mib = build_mib(sfn=0, ssb_block_index=ssb_index, scs_common_khz=15 * (2**mu), k_ssb=0, pdcch_config_sib1=0)
    processor.ssb(
        grid=grid,
        sfn=0,
        slot_index=0,
        numerology=mu,
        pci=pci,
        beta_pss_db=0.0,
        ssb_idx=ssb_index,
        l_max=l_max,
        common_scs_khz=15 * (2**mu),
        subcarrier_offset=0,
        offset_to_point_a=0,
        pattern_case=case,
        mib_payload=list(mib.bits),
        ports=[0],
        cell_bandwidth_prb=n_rb,
    )
    return grid.to_numpy()[0]


def reference_dmrs(pci: int, *, l_max: int = 8, ssb_index: int = 0, mu: int = 1, n_rb: int = 52,
                   case: str = "C") -> np.ndarray:
    """The PBCH DMRS symbols this cell would transmit, in position order."""
    block = _reference_block(pci, l_max, ssb_index, mu, n_rb, case)
    # The reference block is rendered at offset 0, so the block's own subcarrier
    # k sits at grid subcarrier k. Its symbols start at the case's first
    # candidate symbol, which for slot 0 candidate 0 is symbol 2.
    base = _first_symbol(block)
    return np.array([block[base + s, k] for s, k in pbch_dmrs_positions(pci)], dtype=np.complex64)


def _first_symbol(block: np.ndarray) -> int:
    """Where the rendered block starts in its slot."""
    occupied = np.flatnonzero(np.abs(block).sum(axis=1) > 0)
    if occupied.size == 0:
        raise ValueError("The reference SSB is empty; the processor rejected the configuration.")
    return int(occupied[0])


@dataclass
class PbchResult:
    """What came out of a PBCH decode attempt."""

    crc_ok: bool
    pci: int
    #: The 24 MIB bits, most significant first. Empty when the CRC failed.
    mib_bits: tuple[int, ...] = ()
    sfn: int = 0
    half_radio_frame: bool = False
    #: Present when L_max is 64: the three most significant SSB index bits.
    ssb_index_msb: int | None = None
    #: Present otherwise: the most significant bit of k_SSB.
    k_ssb_msb: int | None = None
    #: Which SS/PBCH candidate this turned out to be. A blind receiver recovers
    #: it rather than being told; see `decode_pbch_blind`.
    ssb_index: int = 0
    #: Mean squared error of the channel-equalised DMRS — a quality figure that
    #: says whether a CRC failure was noise or a wrong hypothesis.
    dmrs_error: float = float("nan")

    @property
    def mib_string(self) -> str:
        return "".join(str(b) for b in self.mib_bits)


def decode_pbch(
    block: np.ndarray,
    pci: int,
    *,
    l_max: int = 8,
    ssb_index: int = 0,
    mu: int = 1,
    n_rb: int = 52,
    case: str = "C",
    noise_var: float = 0.01,
) -> PbchResult:
    """Decode the PBCH of one SS/PBCH block.

    ``block`` is a (4, 240) array: the four symbols of the block, at its own
    subcarrier origin. The caller is responsible for having found it — that is
    acquisition's job.

    The channel estimate is the DMRS ratio, interpolated across subcarriers.
    Linear interpolation is enough because the DMRS comb is one in four: at
    30 kHz that is a pilot every 120 kHz, far finer than the coherence bandwidth
    of any channel a UE would still be camped on.
    """
    import ocudu_py

    if block.shape != (SSB_SYMBOLS, SSB_SUBCARRIERS):
        raise ValueError(f"Expected a ({SSB_SYMBOLS}, {SSB_SUBCARRIERS}) block, got {block.shape}.")

    dmrs_pos = pbch_dmrs_positions(pci)
    data_pos = pbch_data_positions(pci)
    reference = reference_dmrs(pci, l_max=l_max, ssb_index=ssb_index, mu=mu, n_rb=n_rb, case=case)

    received_dmrs = np.array([block[s, k] for s, k in dmrs_pos], dtype=np.complex64)
    # Where the reference is zero the block was not rendered there; guard so a
    # geometry mistake shows up as an error rather than a divide warning.
    if not np.all(np.abs(reference) > 0):
        raise ValueError("The reference DMRS has holes; the block geometry does not match ocudu's.")
    estimates = received_dmrs / reference

    equalised, dmrs_error = _equalise(block, data_pos, dmrs_pos, estimates)

    demodulator = ocudu_py.Demodulator()
    llrs = demodulator.demodulate(
        symbols=equalised.astype(np.complex64),
        noise_vars=np.full(len(equalised), noise_var, dtype=np.float32),
        modulation="QPSK",
    )
    if len(llrs) != PBCH_E:
        raise ValueError(f"PBCH demodulation produced {len(llrs)} soft bits, expected {PBCH_E}.")

    decoded = ocudu_py.PbchDecoder().decode(llrs=llrs, pci=pci, l_max=l_max, ssb_idx=ssb_index)
    if not decoded["crc_ok"]:
        return PbchResult(crc_ok=False, pci=pci, dmrs_error=dmrs_error)

    return PbchResult(
        crc_ok=True,
        pci=pci,
        mib_bits=tuple(int(b) for b in decoded["mib"]),
        sfn=int(decoded["sfn"]),
        half_radio_frame=bool(decoded["half_radio_frame"]),
        ssb_index_msb=decoded.get("ssb_index_msb"),
        k_ssb_msb=decoded.get("k_ssb_msb"),
        dmrs_error=dmrs_error,
    )


def _equalise(
    block: np.ndarray,
    data_pos: list[tuple[int, int]],
    dmrs_pos: list[tuple[int, int]],
    estimates: np.ndarray,
) -> tuple[np.ndarray, float]:
    """Divide out the channel at each data position.

    Interpolation is per symbol: the channel varies across frequency within a
    symbol, but a four-symbol block is far shorter than any coherence time, so
    interpolating across symbols would mix independent estimates for nothing.
    """
    by_symbol: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    for symbol in sorted({s for s, _ in dmrs_pos}):
        idx = [i for i, (s, _) in enumerate(dmrs_pos) if s == symbol]
        by_symbol[symbol] = (np.array([dmrs_pos[i][1] for i in idx]), estimates[idx])

    equalised = np.empty(len(data_pos), dtype=np.complex64)
    for i, (symbol, k) in enumerate(data_pos):
        pilots_k, pilots_h = by_symbol[symbol]
        h = np.interp(k, pilots_k, pilots_h.real) + 1j * np.interp(k, pilots_k, pilots_h.imag)
        equalised[i] = block[symbol, k] / h if abs(h) > 0 else 0

    # How far the equalised pilots sit from unity: near zero on a clean channel,
    # and large when the cell hypothesis is wrong.
    residual = float(np.mean(np.abs(estimates / np.mean(estimates) - 1.0) ** 2)) if estimates.size else float("nan")
    return equalised, residual


def decode_pbch_blind(
    block: np.ndarray,
    pci: int,
    *,
    l_max: int = 8,
    mu: int = 1,
    n_rb: int = 52,
    case: str = "C",
    noise_var: float = 0.01,
    candidates: range | None = None,
) -> PbchResult:
    """Decode without being told which SS/PBCH candidate this is.

    A receiver that has just acquired a cell knows where a block is, not which
    one it is — and the index matters twice over: it selects the DMRS sequence
    the channel estimate is built from, and it offsets the bit scrambling
    (TS 38.211 §7.3.3.1). Guessing wrong gives a codeword XORed with a
    pseudo-random sequence, which fails CRC exactly as a wrong cell would.

    So the candidates are tried and the CRC decides, which is what makes this
    sound: a 24-bit checksum admits a wrong hypothesis about once in sixteen
    million, and there are at most eight of them. The result carries the index
    that won, since everything downstream — the half-frame flag, and the frame
    timing itself — depends on knowing which block was heard.
    """
    search = candidates if candidates is not None else range(min(l_max, 8))
    best = PbchResult(crc_ok=False, pci=pci)
    for ssb_index in search:
        result = decode_pbch(
            block, pci, l_max=l_max, ssb_index=ssb_index, mu=mu, n_rb=n_rb, case=case, noise_var=noise_var
        )
        if result.crc_ok:
            return replace(result, ssb_index=ssb_index)
        # Keep the hypothesis whose pilots fitted best, so a total failure still
        # reports the most plausible one rather than the last one tried.
        if math.isnan(best.dmrs_error) or result.dmrs_error < best.dmrs_error:
            best = result
    return best
