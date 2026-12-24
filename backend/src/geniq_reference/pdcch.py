"""PDCCH: from a DCI payload to resource elements (TS 38.212 §7.3, TS 38.211 §7.3.2 and §7.4.1.3)."""

from __future__ import annotations

from typing import Any

import numpy as np

from .polar import encode
from .sequences import crc, db_to_amplitude, gold, modulate, pn23, qpsk_sequence
from .slot import SlotContext, UnsupportedPdu

#: k mod 12 of the DM-RS, 4k' + 1 (TS 38.211 §7.4.1.3.2); the other nine carry the DCI.
DMRS_SUBCARRIERS = (1, 5, 9)
DATA_SUBCARRIERS = tuple(k for k in range(12) if k not in DMRS_SUBCARRIERS)

#: A resource element group: (OFDM symbol in the slot, common resource block).
Reg = tuple[int, int]


# --- The DCI, TS 38.212 §7.3.2 to §7.3.4 ---------------------------------------------------------


def attach_crc(a: np.ndarray, rnti: int) -> np.ndarray:
    """c_0 … c_{K-1}: CRC24C over 24 ones and the payload, last 16 bits masked by the RNTI (TS 38.212 §7.3.2)."""
    p = crc(np.concatenate([np.ones(24, dtype=np.uint8), a]), "24C")
    x_rnti = np.array([(rnti >> (15 - i)) & 1 for i in range(16)], dtype=np.uint8)
    p[8:] ^= x_rnti
    return np.concatenate([a, p])


def coded_bits(a: np.ndarray, rnti: int, aggregation_level: int) -> np.ndarray:
    """b(0) … b(M_bit - 1) (TS 38.212 §7.3.2 to §7.3.4).

    E is what the REGs hold: 6 REGs per CCE, 9 data resource elements each, 2 bits per QPSK symbol.
    """
    return encode(attach_crc(a, rnti), aggregation_level * 6 * 9 * 2, n_max=9, i_il=1)


def pdcch_symbols(b: np.ndarray, n_id: int, n_rnti: int) -> np.ndarray:
    """d(0) … d(M_symb - 1): scrambling and QPSK (TS 38.211 §7.3.2.3 and §7.3.2.4)."""
    c_init = (n_rnti * 2**16 + n_id) % 2**31
    return modulate(b ^ gold(c_init, len(b)), 2)


# --- The CORESET, TS 38.211 §7.3.2.2 and TS 38.213 §10.1 -----------------------------------------


def coreset_blocks(pdu: dict[str, Any], offset_to_carrier: int) -> list[int]:
    """The common resource blocks of the CORESET, in ascending order (TS 38.213 §10.1 and §13)."""
    bwp_start, bwp_size = offset_to_carrier + int(pdu["BWPStart"]), int(pdu["BWPSize"])
    is_coreset0 = pdu["CoreSetType"] == "coreset0"
    first = bwp_start if is_coreset0 else 6 * -(-bwp_start // 6)
    groups = [i for i, bit in enumerate(pdu["FreqDomainResource"]) if bit == "1"]
    blocks = [first + 6 * i + j for i in groups for j in range(6)]
    if not blocks:
        raise ValueError("The CORESET has no resource blocks.")
    if blocks[-1] >= bwp_start + bwp_size:
        raise ValueError(f"The CORESET reaches CRB {blocks[-1]}, past the bandwidth part's last, "
                         f"{bwp_start + bwp_size - 1}.")
    if is_coreset0 and len(blocks) != bwp_size:
        raise ValueError(f"CORESET#0 is {bwp_size} blocks wide, but {len(blocks)} are marked as its own.")
    return blocks


def cce_to_reg_parameters(pdu: dict[str, Any], cell_id: int) -> tuple[int, int, int]:
    """L, R and n_shift; R = 0 stands for no interleaving (TS 38.211 §7.3.2.2)."""
    interleaved = pdu["CceRegMappingType"] == "interleaved"
    fields = (int(pdu["RegBundleSize"]), int(pdu["InterleaverSize"]), int(pdu["ShiftIndex"]))
    if pdu["CoreSetType"] == "coreset0" and (not interleaved or fields != (6, 2, cell_id)):
        raise ValueError(f"CORESET#0 is interleaved with L = 6, R = 2 and n_shift = {cell_id}, not as the PDU says.")
    if not interleaved:
        return 6, 0, 0
    l, r, _ = fields
    nof_symbols = int(pdu["DurationSymbols"])
    if l not in ((2, 6) if nof_symbols == 1 else (nof_symbols, 6)):
        raise ValueError(f"REG bundles of {l} do not exist in a CORESET of {nof_symbols} symbols.")
    if r not in (2, 3, 6):
        raise ValueError(f"The interleaver size is 2, 3 or 6, not {r}.")
    return fields


def bundle_interleaver(x: int, l: int, r_size: int, n_shift: int, nof_regs: int) -> int:
    """f(x) (TS 38.211 §7.3.2.2)."""
    if not r_size:
        return x
    if nof_regs % (l * r_size):
        raise ValueError(f"C = {nof_regs} / ({l} x {r_size}) is not an integer: these REGs cannot be interleaved.")
    c_size = nof_regs // (l * r_size)
    c, r = divmod(x, r_size)
    return (r * c_size + c + n_shift) % (nof_regs // l)


def regs_of_cce(j: int, l: int, r_size: int, n_shift: int, nof_regs: int) -> list[int]:
    """The six REGs of CCE j, as numbered in the CORESET (TS 38.211 §7.3.2.2)."""
    bundles = [bundle_interleaver(6 * j // l + i, l, r_size, n_shift, nof_regs) for i in range(6 // l)]
    return [l * bundle + i for bundle in bundles for i in range(l)]


def pdcch_regs(dci: dict[str, Any], pdu: dict[str, Any], blocks: list[int], cell_id: int) -> list[Reg]:
    """The REGs of one PDCCH, lowest symbol first, then lowest block (TS 38.211 §7.3.2.1 and §7.3.2.2)."""
    first_cce, level = int(dci["CceIndex"]), int(dci["AggregationLevel"])
    start, nof_symbols = int(pdu["StartSymbolIndex"]), int(pdu["DurationSymbols"])
    nof_regs = len(blocks) * nof_symbols
    if level not in (1, 2, 4, 8, 16):
        raise ValueError(f"There is no aggregation level {level} (TS 38.211 Table 7.3.2.1-1).")
    if not 0 <= first_cce <= nof_regs // 6 - level:
        raise ValueError(f"CCEs {first_cce} to {first_cce + level - 1} do not fit a CORESET of {nof_regs // 6}.")
    l, r_size, n_shift = cce_to_reg_parameters(pdu, cell_id)
    numbers = [
        n for j in range(first_cce, first_cce + level) for n in regs_of_cce(j, l, r_size, n_shift, nof_regs)
    ]
    # REGs are numbered in time first: symbol by symbol within a block, then on to the next block.
    return sorted((start + n % nof_symbols, blocks[n // nof_symbols]) for n in numbers)


# --- DM-RS, TS 38.211 §7.4.1.3 -------------------------------------------------------------------


def dmrs_sequence(symbol: int, slot: int, symbols_per_slot: int, n_id: int, length: int) -> np.ndarray:
    """r_l(m) for m = 0 … length-1 (TS 38.211 §7.4.1.3.1)."""
    c_init = (2**17 * (symbols_per_slot * slot + symbol + 1) * (2 * n_id + 1) + 2 * n_id) % 2**31
    return qpsk_sequence(c_init, length)


def contiguous_regs(regs: list[Reg], pdu: dict[str, Any], blocks: list[int]) -> list[Reg]:
    """All REGs of the runs of adjacent CORESET blocks that hold a REG of the PDCCH (TS 38.211 §7.4.1.3.2)."""
    runs: list[list[int]] = []
    for crb in blocks:
        if runs and runs[-1][-1] == crb - 1:
            runs[-1].append(crb)
        else:
            runs.append([crb])
    used = {crb for _, crb in regs}
    start = int(pdu["StartSymbolIndex"])
    return [
        (symbol, crb)
        for symbol in range(start, start + int(pdu["DurationSymbols"]))
        for run in runs if used & set(run)
        for crb in run
    ]


def map_dmrs(ctx: SlotContext, pdu: dict[str, Any], blocks: list[int], amplitudes: dict[Reg, float]) -> None:
    """a_{k,l} = β r_l(3n + k') at k = 12n + 4k' + 1, k counted from the reference point (TS 38.211 §7.4.1.3.2)."""
    reference = blocks[0] if pdu["CoreSetType"] == "coreset0" else 0
    for symbol in sorted({symbol for symbol, _ in amplitudes}):
        r = dmrs_sequence(
            symbol, ctx.slot, ctx.nof_symbols, int(pdu["dmrsScramblingId"]), 3 * (blocks[-1] - reference + 1)
        )
        for crb in sorted(crb for s, crb in amplitudes if s == symbol):
            for k_prime, k in enumerate(DMRS_SUBCARRIERS):
                value = amplitudes[symbol, crb] * r[3 * (crb - reference) + k_prime]
                ctx.put(0, symbol, crb, k, value, "PDCCH DM-RS")


# --- The PDU -------------------------------------------------------------------------------------


def check_pdu(ctx: SlotContext, pdu: dict[str, Any]) -> None:
    """What the rest of this file relies on."""
    for name in ("SubcarrierSpacing", "CyclicPrefix"):
        if pdu[name] != ctx.cell[name]:
            raise UnsupportedPdu(f"A PDCCH with {name} {pdu[name]} needs a grid of its own; "
                                 f"the carrier's is {ctx.cell[name]}.")
    start, nof_symbols = int(pdu["StartSymbolIndex"]), int(pdu["DurationSymbols"])
    if nof_symbols not in (1, 2, 3):
        raise ValueError(f"A CORESET lasts 1, 2 or 3 symbols, not {nof_symbols} (TS 38.211 §7.3.2.2).")
    if not 0 <= start <= ctx.nof_symbols - nof_symbols:
        raise ValueError(f"A CORESET of {nof_symbols} symbols from symbol {start} does not fit the slot.")
    if nof_symbols == 3 and pdu["CoreSetType"] != "coreset0" and int(ctx.cell["dmrsTypeAPosition"]) != 3:
        raise ValueError("A CORESET of 3 symbols needs dmrs-TypeA-Position 3 (TS 38.211 §7.3.2.2).")


def map_pdcch(ctx: SlotContext, pdu: dict[str, Any]) -> None:
    """Every PDCCH of one CORESET, on transmit port 0."""
    check_pdu(ctx, pdu)
    blocks = coreset_blocks(pdu, ctx.first_crb)
    dmrs_amplitudes: dict[Reg, float] = {}
    placed = []
    for dci in pdu["dci"]:
        payload = np.array([int(bit) for bit in dci["Payload"]], dtype=np.uint8)
        if len(payload) != int(dci["PayloadSizeBits"]):
            raise ValueError(f"PayloadSizeBits is {dci['PayloadSizeBits']}, but the payload has {len(payload)} bits.")
        if "pn23Start" in dci:
            # TS 38.141-1 §4.9.2.3.1: test bits in place of coded ones, for each element that is not DM-RS.
            b = pn23(int(dci["pn23Start"]), int(dci["AggregationLevel"]) * 6 * 9 * 2)
        else:
            b = coded_bits(payload, int(dci["RNTI"]), int(dci["AggregationLevel"]))
        d = pdcch_symbols(b, int(dci["ScramblingId"]), int(dci["ScramblingRNTI"]))
        regs = pdcch_regs(dci, pdu, blocks, ctx.cell_id)
        amplitude = db_to_amplitude(float(dci["powerControlOffsetSSDb"]))
        # In increasing order of first k, then l, around the DM-RS (TS 38.211 §7.3.2.5).
        elements = [(symbol, crb, k) for symbol, crb in regs for k in DATA_SUBCARRIERS]
        for (symbol, crb, k), value in zip(elements, d, strict=True):
            ctx.put(0, symbol, crb, k, amplitude * value, f"PDCCH for RNTI {dci['RNTI']}")
        dmrs_amplitudes.update(dict.fromkeys(regs, amplitude))
        placed.append((regs, amplitude))

    if pdu["precoderGranularity"] == "allContiguousRBs":
        for regs, amplitude in placed:
            for reg in contiguous_regs(regs, pdu, blocks):
                dmrs_amplitudes.setdefault(reg, amplitude)
    map_dmrs(ctx, pdu, blocks, dmrs_amplitudes)
