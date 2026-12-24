"""PDSCH with its DM-RS and PT-RS: a PDU of the ``fapi`` section to resource elements (TS 38.211 §7.3.1, §7.4.1.1-2).

``map_pdsch`` reads top to bottom in the order of the clauses. Blocks are numbered from common resource
block 0 throughout; ``docs/design/fapi-projection.md`` says what each field of the PDU counts from.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from .ldpc import encode_transport_block
from .sequences import bits_of, db_to_amplitude, gold, modulate, pn23, qpsk_sequence
from .slot import SlotContext

Pdu = dict[str, Any]

#: Table 7.3.1.3-1: layers of each codeword, by number of layers.
LAYERS_PER_CODEWORD = {1: (1,), 2: (2,), 3: (3,), 4: (4,), 5: (2, 3), 6: (3, 3), 7: (3, 4), 8: (4, 4)}

#: Table 7.3.1.2-1.
MODULATION_ORDERS = {"QPSK": 2, "16QAM": 4, "64QAM": 6, "256QAM": 8, "1024QAM": 10}

#: Tables 7.4.1.1.2-1 and -2, by configuration type and port - 1000: CDM group λ, Δ, w_f(k'), w_t(l').
DMRS_PORTS = {
    1: (
        (0, 0, (+1, +1), (+1, +1)),
        (0, 0, (+1, -1), (+1, +1)),
        (1, 1, (+1, +1), (+1, +1)),
        (1, 1, (+1, -1), (+1, +1)),
        (0, 0, (+1, +1), (+1, -1)),
        (0, 0, (+1, -1), (+1, -1)),
        (1, 1, (+1, +1), (+1, -1)),
        (1, 1, (+1, -1), (+1, -1)),
    ),
    2: (
        (0, 0, (+1, +1), (+1, +1)),
        (0, 0, (+1, -1), (+1, +1)),
        (1, 2, (+1, +1), (+1, +1)),
        (1, 2, (+1, -1), (+1, +1)),
        (2, 4, (+1, +1), (+1, +1)),
        (2, 4, (+1, -1), (+1, +1)),
        (0, 0, (+1, +1), (+1, -1)),
        (0, 0, (+1, -1), (+1, -1)),
        (1, 2, (+1, +1), (+1, -1)),
        (1, 2, (+1, -1), (+1, -1)),
        (2, 4, (+1, +1), (+1, -1)),
        (2, 4, (+1, -1), (+1, -1)),
    ),
}

#: Table 7.4.1.1.2-5: how many ports, from 1000, each configuration type has with one or two symbols.
NOF_DMRS_PORTS = {(1, 1): 4, (1, 2): 8, (2, 1): 6, (2, 2): 12}

#: TS 38.214 Table 4.1-1, the other way up: DM-RS EPRE over PDSCH EPRE in dB, by configuration type and
#: number of CDM groups without data.
DMRS_OVER_DATA_DB = {1: {1: 0.0, 2: 3.0}, 2: {1: 0.0, 2: 3.0, 3: 4.77}}

#: Table 7.4.1.2.2-1: k_ref^RE by configuration type, port - 1000, and resourceElementOffset 00 to 11.
PTRS_K_REF_RE = {
    1: ((0, 2, 6, 8), (2, 4, 8, 10), (1, 3, 7, 9), (3, 5, 9, 11)),
    2: ((0, 1, 6, 7), (1, 6, 7, 0), (2, 3, 8, 9), (3, 8, 9, 2), (4, 5, 10, 11), (5, 10, 11, 4)),
}


def positions(bitmap: str) -> list[int]:
    """Where a bitmap of the contract has a 1."""
    return [i for i, bit in enumerate(bitmap) if bit == "1"]


# --- Resource blocks -------------------------------------------------------------------------------------------


def bandwidth_part_start(ctx: SlotContext, pdu: Pdu) -> int:
    """N_BWP^start: the common resource block the bandwidth part starts at (§4.4.4.4)."""
    return ctx.first_crb + int(pdu["BWPStart"])


def split_on_grid(start: int, size: int, group: int) -> list[range]:
    """`size` blocks in groups of `group` that sit on the grid `start` counts from, so the ends may be short.

    The RBGs of TS 38.214 §5.1.2.2.1 and the bundles of §7.3.1.6 are both cut this way. Blocks number from 0.
    """
    nof_groups = -(-(size + start % group) // group)
    edges = [max(0, i * group - start % group) for i in range(nof_groups)] + [size]
    return [range(edges[i], edges[i + 1]) for i in range(nof_groups)]


def assigned_virtual_blocks(ctx: SlotContext, pdu: Pdu) -> list[int]:
    """The virtual resource blocks the PDSCH is given, ascending (TS 38.214 §5.1.2.2.1 and §5.1.2.2.2)."""
    size = int(pdu["rbSize"])
    if int(pdu["resourceAlloc"]) == 1:
        return list(range(int(pdu["rbStart"]), int(pdu["rbStart"]) + size))
    if pdu["pdschTransType"] != "nonInterleavedOther":
        # DCI format 1_0 has type 1 only, and the mapping bit of 1_1 is "only applicable to" type 1
        # (TS 38.214 §5.1.2.2, TS 38.212 §7.3.1.2.2).
        raise ValueError(f"Resource allocation type 0 does not go with {pdu['pdschTransType']}.")
    groups = split_on_grid(bandwidth_part_start(ctx, pdu), int(pdu["BWPSize"]), int(pdu["rbgSize"]))
    bitmap = str(pdu["rbBitmap"])
    if len(bitmap) != len(groups):
        raise ValueError(f"The bitmap has {len(bitmap)} characters for {len(groups)} resource block groups.")
    blocks = [block for i in positions(bitmap) for block in groups[i]]
    if len(blocks) != size:
        raise ValueError(f"The bitmap selects {len(blocks)} blocks and rbSize says {size}.")
    return blocks


def interleave_blocks(offset: int, size: int, bundle: int) -> list[int]:
    """Physical block of each of `size` virtual blocks, both from 0 (§7.3.1.6).

    `offset` is where block 0 is on the grid the bundles are cut on.
    """
    bundles = split_on_grid(offset, size, bundle)
    n_bundle, r_rows = len(bundles), 2
    c_columns = n_bundle // r_rows
    physical_of = []
    for j, virtual in enumerate(bundles):
        c, r = divmod(j, r_rows)
        f = n_bundle - 1 if j == n_bundle - 1 else r * c_columns + c
        assert len(bundles[f]) == len(virtual)
        physical_of += bundles[f]
    return physical_of


def physical_blocks(ctx: SlotContext, pdu: Pdu) -> list[int]:
    """The common resource block behind each assigned virtual block, in the order of the latter (§7.3.1.6)."""
    case = pdu["pdschTransType"]
    bwp_start, bwp_size = bandwidth_part_start(ctx, pdu), int(pdu["BWPSize"])
    coreset_start = int(pdu["coresetStartPoint"])
    if case in ("nonInterleavedOther", "interleavedOther"):
        if coreset_start != 0:
            raise ValueError(f"{case} counts from the bandwidth part, and coresetStartPoint is {coreset_start}.")
        size = bwp_size
    elif case in ("nonInterleavedCommon", "interleavedCommon", "interleavedCoreset0"):
        size = int(pdu["initialDlBwpSize"])
    else:
        raise ValueError(f"Unknown pdschTransType {case!r}.")

    first = bwp_start + coreset_start
    if case == "interleavedOther":
        mapping = interleave_blocks(bwp_start, size, int(pdu["VRBtoPRBBundleSize"]))
    elif case == "interleavedCommon":
        mapping = interleave_blocks(bwp_start + coreset_start, size, 2)
    elif case == "interleavedCoreset0":
        mapping = interleave_blocks(0, size, 2)
    else:
        mapping = list(range(size))

    virtual = assigned_virtual_blocks(ctx, pdu)
    if not virtual or virtual[0] < 0 or virtual[-1] >= size:
        raise ValueError(f"The assigned blocks are not inside the {size} that {case} maps.")
    blocks = [first + mapping[n] for n in virtual]
    if min(blocks) < bwp_start or max(blocks) >= bwp_start + bwp_size:
        raise ValueError("The PDSCH reaches outside its bandwidth part (§4.4.5).")
    return blocks


def allocated_symbols(ctx: SlotContext, pdu: Pdu) -> range:
    """The symbols of the PDSCH, from the start of the slot."""
    start, count = int(pdu["StartSymbolIndex"]), int(pdu["NrOfSymbols"])
    if count < 1 or start < 0 or start + count > ctx.nof_symbols:
        raise ValueError(f"Symbols {start} to {start + count - 1} do not fit in a slot of {ctx.nof_symbols}.")
    return range(start, start + count)


def subcarriers_of(ctx: SlotContext, blocks: list[int]) -> np.ndarray:
    """The subcarriers of common resource blocks, counted from the carrier's first, block by block."""
    first = 12 * (np.asarray(blocks) - ctx.first_crb)
    if first.min() < 0 or first.max() >= 12 * ctx.nof_rb:
        raise ValueError("The PDSCH reaches outside the carrier.")
    return (first[:, None] + np.arange(12)).reshape(-1)


def unavailable_elements(ctx: SlotContext, pdu: Pdu) -> np.ndarray:
    """[symbol][subcarrier of the carrier] not available for PDSCH (TS 38.214 §5.1.4, from ``rateMatchPatterns``)."""
    out = np.zeros((ctx.nof_symbols, 12 * ctx.nof_rb), dtype=bool)
    for pattern in pdu["rateMatchPatterns"]:
        start = int(pattern["rbStart"])
        for block in range(start, start + int(pattern["rbSize"]), int(pattern["rbStep"])):
            if not 0 <= block < ctx.nof_rb:
                raise ValueError(f"A rate-match pattern names block {block}, outside the carrier.")
            for symbol in positions(pattern["symbPos"]):
                for k in positions(pattern["reMask"]):
                    out[symbol, 12 * block + k] = True
    return out


# --- DM-RS -----------------------------------------------------------------------------------------------------


def dmrs_ports(pdu: Pdu) -> list[int]:
    """The DM-RS port of each layer, less 1000 (Table 7.4.1.1.2-5, TS 38.212 §7.3.1.2.2)."""
    config_type, nof_symbols = int(pdu["dmrsConfigType"]), int(pdu["numFrontLoadDmrsSymbols"])
    if (config_type, nof_symbols) not in NOF_DMRS_PORTS:
        raise ValueError(f"No DM-RS configuration type {config_type} with {nof_symbols} symbols.")
    ports = [p for p in range(16) if int(pdu["dmrsPorts"]) >> p & 1]
    if len(ports) != int(pdu["nrOfLayers"]):
        raise ValueError(f"{len(ports)} DM-RS ports for {pdu['nrOfLayers']} layers.")
    for p in ports:
        if p >= NOF_DMRS_PORTS[config_type, nof_symbols]:
            raise ValueError(f"Port {1000 + p} does not exist with type {config_type} on {nof_symbols} symbols.")
        if DMRS_PORTS[config_type][p][0] >= int(pdu["numDmrsCdmGrpsNoData"]):
            raise ValueError(f"Port {1000 + p} is in a CDM group that carries data.")
    return ports


def dmrs_symbols(ctx: SlotContext, pdu: Pdu) -> list[tuple[int, int]]:
    """Every DM-RS symbol l with its l' (§7.4.1.1.2)."""
    marked = positions(pdu["dlDmrsSymbPos"])
    if not marked or not set(marked) <= set(allocated_symbols(ctx, pdu)):
        raise ValueError(f"DM-RS on symbols {marked} is not inside the PDSCH.")
    if int(pdu["numFrontLoadDmrsSymbols"]) == 1:
        return [(symbol, 0) for symbol in marked]
    pairs = list(zip(marked[0::2], marked[1::2]))
    if len(marked) % 2 or any(second != first + 1 for first, second in pairs):
        raise ValueError(f"Double-symbol DM-RS needs pairs of symbols, not {marked}.")
    return [(symbol, l_prime) for pair in pairs for l_prime, symbol in enumerate(pair)]


def dmrs_c_init(position: int, identities: tuple[int, int], n_scid: int, cdm_group: int, low_papr: bool) -> int:
    """c_init of §7.4.1.1.1 and §6.4.1.1.1.1, for symbol `position` of the frame.

    With dmrs-Downlink or dmrs-Uplink (``low_papr``), λ̄ is the CDM group, and group 1 swaps n_SCID.
    """
    lambda_bar = cdm_group if low_papr else 0
    n_bar = 1 - n_scid if lambda_bar == 1 else n_scid
    n_id = identities[n_bar]
    return (2**17 * (position + 1) * (2 * n_id + 1) + 2**17 * (lambda_bar // 2) + 2 * n_id + n_bar) % 2**31


def dmrs_sequence(ctx: SlotContext, pdu: Pdu, symbol: int, port: int, length: int) -> np.ndarray:
    """r(n) for one symbol of an antenna port (§7.4.1.1.1)."""
    identities = int(pdu["dlDmrsScramblingId"]), int(pdu["dlDmrsScramblingId1"])
    group = DMRS_PORTS[int(pdu["dmrsConfigType"])][port][0]
    position = ctx.nof_symbols * ctx.slot + symbol
    return qpsk_sequence(dmrs_c_init(position, identities, int(pdu["SCID"]), group, bool(pdu["lowPaprDmrs"])), length)


def dmrs_reference_block(ctx: SlotContext, pdu: Pdu) -> int:
    """The common resource block k counts from: block 0, or CORESET 0's first (§7.4.1.1.2)."""
    if int(pdu["refPoint"]) == 0:
        return 0
    return bandwidth_part_start(ctx, pdu) + int(pdu["coresetStartPoint"])


def dmrs_elements(config_type: int, delta: int, block: int) -> list[tuple[int, int, int]]:
    """(subcarrier in the block, 2n + k', k') of the block-th block from the reference point (§7.4.1.1.2).

    k = 4n + 2k' + Δ for configuration type 1, and k = 6n + k' + Δ for type 2.
    """
    n_step, k_step = (4, 2) if config_type == 1 else (6, 1)
    n_per_block = 12 // n_step
    return [
        (n_step * n + k_step * k_prime + delta - 12 * block, 2 * n + k_prime, k_prime)
        for n in range(block * n_per_block, (block + 1) * n_per_block)
        for k_prime in (0, 1)
    ]


def dmrs_amplitude(pdu: Pdu) -> float:
    """β_PDSCH^DMRS, on the data amplitude (TS 38.214 Table 4.1-1)."""
    config_type, groups = int(pdu["dmrsConfigType"]), int(pdu["numDmrsCdmGrpsNoData"])
    if groups not in DMRS_OVER_DATA_DB[config_type]:
        raise ValueError(f"DM-RS configuration type {config_type} does not have {groups} CDM groups.")
    return data_amplitude(pdu) * db_to_amplitude(DMRS_OVER_DATA_DB[config_type][groups])


def elements_without_data(ctx: SlotContext, pdu: Pdu, blocks: list[int]) -> np.ndarray:
    """[symbol][subcarrier] kept clear for the DM-RS of this and other devices (TS 38.214 §5.1.6.2)."""
    config_type = int(pdu["dmrsConfigType"])
    out = np.zeros((ctx.nof_symbols, 12 * ctx.nof_rb), dtype=bool)
    deltas = {delta for group, delta, _, _ in DMRS_PORTS[config_type] if group < int(pdu["numDmrsCdmGrpsNoData"])}
    in_block = [k for delta in deltas for k, _, _ in dmrs_elements(config_type, delta, 0)]
    for symbol, _ in dmrs_symbols(ctx, pdu):
        for block in blocks:
            for k in in_block:
                out[symbol, 12 * (block - ctx.first_crb) + k] = True
    return out


def map_dmrs(ctx: SlotContext, pdu: Pdu, blocks: list[int], unavailable: np.ndarray, owner: str) -> None:
    """a = β w_f(k') w_t(l') r(2n + k') on every port (§7.4.1.1.2)."""
    config_type, reference, beta = int(pdu["dmrsConfigType"]), dmrs_reference_block(ctx, pdu), dmrs_amplitude(pdu)
    if min(blocks) < reference:
        raise ValueError("The PDSCH starts below the reference point of its DM-RS.")
    for symbol, l_prime in dmrs_symbols(ctx, pdu):
        for layer, p in enumerate(dmrs_ports(pdu)):
            r = dmrs_sequence(ctx, pdu, symbol, p, 6 * (max(blocks) - reference + 1))
            _, delta, w_f, w_t = DMRS_PORTS[config_type][p]
            for block in blocks:
                for k, m, k_prime in dmrs_elements(config_type, delta, block - reference):
                    if unavailable[symbol, 12 * (block - ctx.first_crb) + k]:
                        raise ValueError(
                            f"DM-RS port {1000 + p} on symbol {symbol}, CRB {block} falls on resource elements that "
                            "are not available for PDSCH, which no receiver handles (TS 38.214 §5.1.4)."
                        )
                    ctx.put(layer, symbol, block, k, beta * w_f[k_prime] * w_t[l_prime] * r[m], owner)


# --- PT-RS -----------------------------------------------------------------------------------------------------


def ptrs_symbols(pdsch: range, dmrs: list[tuple[int, int]], nof_dmrs_symbols: int, l_ptrs: int) -> list[int]:
    """The symbols of PT-RS, from the start of the slot (§7.4.1.2.2, steps 1 to 5)."""
    # For each DM-RS symbol, the one PT-RS restarts from: itself, or the second of a double-symbol DM-RS.
    restart = {symbol: symbol + (nof_dmrs_symbols - 1 - l_prime) for symbol, l_prime in dmrs}
    times = []
    i, l_ref = 0, pdsch.start
    while l_ref + i * l_ptrs in pdsch:
        interval = range(max(l_ref + (i - 1) * l_ptrs + 1, l_ref), l_ref + i * l_ptrs + 1)
        met = [symbol for symbol in interval if symbol in restart]
        if met:
            i, l_ref = 1, restart[met[0]]
            continue
        times.append(l_ref + i * l_ptrs)
        i += 1
    return times


def ptrs_subcarriers(pdu: Pdu, nof_rb: int) -> list[tuple[int, int]]:
    """(which of the scheduled blocks, subcarrier in it) of PT-RS (§7.4.1.2.2)."""
    ptrs, table = pdu["ptrs"], PTRS_K_REF_RE[int(pdu["dmrsConfigType"])]
    k_ptrs, p, offset = int(ptrs["PTRSFreqDensity"]), int(ptrs["PTRSPortIndex"]), int(ptrs["PTRSReOffset"])
    if k_ptrs not in (2, 4):
        raise ValueError(f"PT-RS is on every second or fourth block, not every {k_ptrs}.")
    if p not in dmrs_ports(pdu):
        raise ValueError(f"PT-RS goes with DM-RS port {1000 + p}, which the PDSCH does not use.")
    if p >= len(table) or offset not in range(4):
        raise ValueError(f"Table 7.4.1.2.2-1 has nothing for DM-RS port {1000 + p} and offset {offset}.")
    k_ref_re = table[p][offset]
    n_rnti = int(pdu["RNTI"])
    k_ref_rb = n_rnti % k_ptrs if nof_rb % k_ptrs == 0 else n_rnti % (nof_rb % k_ptrs)
    return [(block, k_ref_re) for block in range(k_ref_rb, nof_rb, k_ptrs)]


def ptrs_elements(ctx: SlotContext, pdu: Pdu, blocks: list[int], unavailable: np.ndarray) -> list[tuple[int, int, int]]:
    """(symbol, CRB, subcarrier) of PT-RS, without those not available for PDSCH (§7.4.1.2.2)."""
    if not pdu.get("ptrs"):
        return []
    l_ptrs, duration = int(pdu["ptrs"]["PTRSTimeDensity"]), int(pdu["NrOfSymbols"])
    if l_ptrs not in (1, 2, 4):
        raise ValueError(f"PT-RS is on every first, second or fourth symbol, not every {l_ptrs}.")
    if (duration == 2 and l_ptrs in (2, 4)) or (duration == 4 and l_ptrs == 4):
        raise ValueError(f"No PT-RS with {duration} symbols and L_PT-RS = {l_ptrs} (TS 38.214 §5.1.6.3).")
    scheduled = sorted(blocks)
    symbols = ptrs_symbols(
        allocated_symbols(ctx, pdu), dmrs_symbols(ctx, pdu), int(pdu["numFrontLoadDmrsSymbols"]), l_ptrs
    )
    return [
        (symbol, scheduled[n], k)
        for symbol in symbols
        for n, k in ptrs_subcarriers(pdu, len(blocks))
        if not unavailable[symbol, 12 * (scheduled[n] - ctx.first_crb) + k]
    ]


def map_ptrs(ctx: SlotContext, pdu: Pdu, blocks: list[int], elements: list[tuple[int, int, int]], owner: str) -> None:
    """a = β_PT-RS r_k on the port PT-RS goes with (§7.4.1.2.1, §7.4.1.2.2).

    r_k is r(2m + k') of the first DM-RS symbol at the same subcarrier: the sequence alone, without the
    DM-RS's own w_f, w_t and power.
    """
    if not elements:
        return
    config_type, p = int(pdu["dmrsConfigType"]), int(pdu["ptrs"]["PTRSPortIndex"])
    port, reference = dmrs_ports(pdu).index(p), dmrs_reference_block(ctx, pdu)
    beta = data_amplitude(pdu) * db_to_amplitude(float(pdu["ptrs"]["PTRSEpreRatioDb"]))
    l_0 = dmrs_symbols(ctx, pdu)[0][0]
    r = dmrs_sequence(ctx, pdu, l_0, p, 6 * (max(blocks) - reference + 1))
    delta = DMRS_PORTS[config_type][p][1]
    for symbol, block, k in elements:
        m = {at: m for at, m, _ in dmrs_elements(config_type, delta, block - reference)}[k]
        ctx.put(port, symbol, block, k, beta * r[m], owner)


# --- Data ------------------------------------------------------------------------------------------------------


def data_amplitude(pdu: Pdu) -> float:
    """The amplitude of PDSCH on each layer: its EPRE over the SSS, which the layers share."""
    return db_to_amplitude(float(pdu["powerControlOffsetSSDb"])) / math.sqrt(int(pdu["nrOfLayers"]))


def codewords_of(pdu: Pdu, payloads: list[bytes]) -> list[tuple[Pdu, bytes, int]]:
    """Each codeword's fields, payload and number of layers (Table 7.3.1.3-1)."""
    nof_layers = int(pdu["nrOfLayers"])
    if nof_layers not in LAYERS_PER_CODEWORD:
        raise ValueError(f"A PDSCH has 1 to 8 layers, not {nof_layers}.")
    fields = [pdu, pdu["secondCodeword"]] if pdu.get("secondCodeword") else [pdu]
    layers = LAYERS_PER_CODEWORD[nof_layers]
    if "pn23Start" in pdu:
        payloads = [b""] * len(fields)
    if not len(layers) == len(fields) == len(payloads) == int(pdu["NrOfCodewords"]):
        raise ValueError(f"{nof_layers} layers need {len(layers)} codeword(s).")
    for codeword, payload in zip(fields, payloads):
        if "pn23Start" not in pdu and 8 * len(payload) != int(codeword["TBSize"]):
            raise ValueError(f"A payload of {len(payload)} bytes for a transport block of {codeword['TBSize']} bits.")
        if MODULATION_ORDERS.get(codeword["modulation"]) != int(codeword["qamModOrder"]):
            raise ValueError(f"{codeword['modulation']} is not of order {codeword['qamModOrder']}.")
        if int(codeword["rvIndex"]) not in range(4):
            raise ValueError(f"There is no redundancy version {codeword['rvIndex']}.")
    return list(zip(fields, payloads, layers))


def scramble(b: np.ndarray, n_rnti: int, q: int, n_id: int) -> np.ndarray:
    """b̃ = b + c with c_init = n_RNTI·2^15 + q·2^14 + n_ID (§7.3.1.1)."""
    return b ^ gold(n_rnti * 2**15 + q * 2**14 + n_id, len(b))


def map_layers(symbols: list[np.ndarray], layers: tuple[int, ...]) -> np.ndarray:
    """x as [layer][i] from d of each codeword: symbols go to its layers in turn (§7.3.1.3)."""
    return np.concatenate([d.reshape(-1, count).T for d, count in zip(symbols, layers)])


def modulated_layers(pdu: Pdu, payloads: list[bytes], nof_elements: int) -> np.ndarray:
    """x as [layer][i] for the resource elements each layer has (TS 38.212 §7.2, TS 38.211 §7.3.1.1 to §7.3.1.3)."""
    if nof_elements == 0:
        raise ValueError("No resource elements are left for data.")
    codewords, symbols, sent = codewords_of(pdu, payloads), [], 0
    for q, (codeword, payload, n_l) in enumerate(codewords):
        q_m = int(codeword["qamModOrder"])
        g = nof_elements * n_l * q_m
        if "pn23Start" in pdu:
            # TS 38.141-1 §4.9.2.3.2: test bits in place of coded ones.
            coded = pn23(int(pdu["pn23Start"]) + sent, g)
        else:
            coded = encode_transport_block(
                bits_of(payload), code_rate=float(codeword["targetCodeRate"]), q_m=q_m, n_l=n_l,
                rv=int(codeword["rvIndex"]), g=g, tbs_lbrm=int(pdu["tbsLbrm"]),
            )
        sent += g
        symbols.append(modulate(scramble(coded, int(pdu["RNTI"]), q, int(pdu["nIdPdsch"])), q_m))
    return map_layers(symbols, tuple(n_l for _, _, n_l in codewords))


def map_pdsch(ctx: SlotContext, pdu: Pdu, payloads: list[bytes]) -> None:
    """One PDSCH, one payload per codeword, layer i on transmit port i."""
    owner = f"PDSCH {pdu['pduIndex']}"
    blocks = physical_blocks(ctx, pdu)
    subcarriers = subcarriers_of(ctx, blocks)
    unavailable = unavailable_elements(ctx, pdu)

    map_dmrs(ctx, pdu, blocks, unavailable, owner)
    ptrs = ptrs_elements(ctx, pdu, blocks, unavailable)
    map_ptrs(ctx, pdu, blocks, ptrs, owner)

    # §7.3.1.5: subcarriers over the virtual blocks in ascending order, then symbols, over what is left.
    # Every layer keeps clear of PT-RS, whichever port it is on.
    taken = unavailable | elements_without_data(ctx, pdu, blocks)
    for symbol, block, k in ptrs:
        taken[symbol, 12 * (block - ctx.first_crb) + k] = True
    elements = [(l, int(k)) for l in allocated_symbols(ctx, pdu) for k in subcarriers[~taken[l, subcarriers]]]

    x = data_amplitude(pdu) * modulated_layers(pdu, payloads, len(elements))
    for port, layer in enumerate(x):
        for (l, k), value in zip(elements, layer):
            ctx.put(port, l, ctx.first_crb + k // 12, k % 12, value, owner)
