"""PUSCH with its DM-RS, PT-RS and UCI: a PDU of the ``fapi`` section to resource elements (TS 38.211 §6.3.1, §6.4.1.1-2).

``map_pusch`` reads top to bottom in the order of the clauses. Blocks are numbered from common resource block 0
and symbols from the start of the slot; ``docs/design/fapi-projection.md`` says what each field counts from.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from fractions import Fraction
from typing import Any

import numpy as np

from .ldpc import coded_information_bits, encode_transport_block
from .low_papr import group_hopping_term, low_papr_sequence, low_papr_type_2
from .pdsch import (
    DMRS_OVER_DATA_DB,
    DMRS_PORTS,
    MODULATION_ORDERS,
    NOF_DMRS_PORTS,
    PTRS_K_REF_RE,
    allocated_symbols,
    bandwidth_part_start,
    dmrs_c_init,
    dmrs_elements,
    positions,
    ptrs_symbols,
    split_on_grid,
)
from .precoders import codebook
from .sequences import bits_of, db_to_amplitude, gold, modulate, qpsk_sequence
from .slot import SlotContext
from .uci import X, Y, PuschUci, multiplex

Pdu = dict[str, Any]

ORDERS = {"pi/2-BPSK": 1, **MODULATION_ORDERS}

#: β' of §6.4.1.2.2.2: the outermost point of the constellation over that of π/2-BPSK (TS 38.214 Table 6.2.3.2-2).
OUTERMOST = {1: 1.0, 2: 1.0, 4: 3 / math.sqrt(5), 6: 7 / math.sqrt(21), 8: 15 / math.sqrt(85)}

#: Table 6.4.1.2.1.2-1: w by samples per group and n_RNTI mod that number.
PTRS_COVER = {
    2: ((1, 1), (1, -1)),
    4: ((1, 1, 1, 1), (1, -1, 1, -1), (1, 1, -1, -1), (1, -1, -1, 1)),
}


@dataclass(frozen=True)
class Hop:
    """Symbols that are on the same resource blocks. A PUSCH that does not hop is one."""

    symbols: range
    #: Common resource blocks, ascending.
    blocks: list[int]


# --- Resources -------------------------------------------------------------------------------------------------


#: M of §4.4.4.6: the interlaces there are, by subcarrier spacing in kHz.
INTERLACES = {15: 10, 30: 5}


def interlaced_blocks(pdu: Pdu) -> list[int]:
    """Blocks of the bandwidth part that a bitmap selects for an interlaced channel."""
    if int(pdu["SubcarrierSpacing"]) not in INTERLACES:
        raise ValueError(f"There are no interlaces at {pdu['SubcarrierSpacing']} kHz (Table 4.4.4.6-1).")
    if len(pdu["rbBitmap"]) != int(pdu["BWPSize"]):
        raise ValueError(f"The bitmap has {len(pdu['rbBitmap'])} characters for {pdu['BWPSize']} blocks.")
    return positions(pdu["rbBitmap"])


def assigned_blocks(ctx: SlotContext, pdu: Pdu) -> list[int]:
    """The common resource blocks of the first hop (§6.3.1.7, TS 38.214 §6.1.2.2): virtual is physical."""
    start, size = bandwidth_part_start(ctx, pdu), int(pdu["BWPSize"])
    kind = int(pdu["resourceAlloc"])
    if kind == 1:
        blocks = [int(pdu["rbStart"]) + i for i in range(int(pdu["rbSize"]))]
    elif kind == 2:  # interlaces: the document has a bit for each block of the bandwidth part
        if pdu["frequencyHopping"]:
            raise ValueError("Resource allocation type 2 does not hop (TS 38.214 §6.3).")
        blocks = interlaced_blocks(pdu)
        if len(blocks) != int(pdu["rbSize"]):
            raise ValueError(f"The bitmap selects {len(blocks)} blocks and rbSize says {pdu['rbSize']}.")
    else:
        if pdu["transformPrecoding"] or pdu["frequencyHopping"]:
            raise ValueError("Resource allocation type 0 goes with neither transform precoding nor hopping (TS 38.214 §6.1.2.2, §6.3).")
        groups = split_on_grid(start, size, int(pdu["rbgSize"]))
        if len(pdu["rbBitmap"]) != len(groups):
            raise ValueError(f"The bitmap has {len(pdu['rbBitmap'])} characters for {len(groups)} resource block groups.")
        blocks = [block for i in positions(pdu["rbBitmap"]) for block in groups[i]]
        if len(blocks) != int(pdu["rbSize"]):
            raise ValueError(f"The bitmap selects {len(blocks)} blocks and rbSize says {pdu['rbSize']}.")
    if not blocks or blocks[-1] >= size:
        raise ValueError("The PUSCH reaches outside its bandwidth part.")
    return [start + block for block in blocks]


def hops_of(ctx: SlotContext, pdu: Pdu) -> list[Hop]:
    """One hop, or two of ⌊N/2⌋ and N - ⌊N/2⌋ symbols (TS 38.214 §6.3.1)."""
    symbols, blocks = allocated_symbols(ctx, pdu), assigned_blocks(ctx, pdu)
    if not pdu["frequencyHopping"]:
        return [Hop(symbols, blocks)]
    middle = len(symbols) // 2
    second = bandwidth_part_start(ctx, pdu) + int(pdu["secondHopPRB"])
    if int(pdu["secondHopPRB"]) + len(blocks) > int(pdu["BWPSize"]):
        raise ValueError("The second hop reaches outside the bandwidth part.")
    return [Hop(symbols[:middle], blocks), Hop(symbols[middle:], [second + i for i in range(len(blocks))])]


# --- Precoding -------------------------------------------------------------------------------------------------


def precoder(pdu: Pdu) -> np.ndarray:
    """W as [antenna port][layer] (§6.3.1.5).

    Without a codebook W is the identity, and the contract divides the power among the layers.
    """
    layers, ports = int(pdu["nrOfLayers"]), int(pdu["nrOfAntennaPorts"])
    if not 1 <= layers <= 4 or (pdu["transformPrecoding"] and layers != 1):
        raise ValueError(f"A PUSCH does not have {layers} layers (§6.3.1.3).")
    if pdu["tpmi"] is None:
        if ports != layers:
            raise ValueError("Without a codebook every layer has an antenna port of its own.")
        return np.eye(layers) / math.sqrt(layers)
    return codebook(ports, layers, bool(pdu["transformPrecoding"]))[int(pdu["tpmi"])]


def put_precoded(ctx: SlotContext, w: np.ndarray, symbol: int, block: int, k: int, layers: np.ndarray, owner: str) -> None:
    for port, value in enumerate(w @ layers):
        ctx.put(port, symbol, block, k, value, owner)


# --- DM-RS -----------------------------------------------------------------------------------------------------


def dmrs_ports(pdu: Pdu) -> list[int]:
    """The DM-RS port of each layer (Table 6.4.1.1.3-5, TS 38.212 §7.3.1.1.2)."""
    key = int(pdu["dmrsConfigType"]), int(pdu["numFrontLoadDmrsSymbols"])
    ports = [p for p in range(16) if int(pdu["dmrsPorts"]) >> p & 1]
    if len(ports) != int(pdu["nrOfLayers"]) or any(p >= NOF_DMRS_PORTS[key] for p in ports):
        raise ValueError(f"DM-RS ports {ports} do not suit {pdu['nrOfLayers']} layers and type {key[0]} on {key[1]} symbols.")
    if any(DMRS_PORTS[key[0]][p][0] >= int(pdu["numDmrsCdmGrpsNoData"]) for p in ports):
        raise ValueError("A DM-RS port is in a CDM group that carries data.")
    if pdu["transformPrecoding"] and (key[0] != 1 or int(pdu["numDmrsCdmGrpsNoData"]) != 2):
        raise ValueError("With transform precoding DM-RS is of type 1 and its symbols carry no data (TS 38.214 §6.2.2).")
    return ports


def dmrs_symbols(ctx: SlotContext, pdu: Pdu) -> list[tuple[int, int]]:
    """Every DM-RS symbol l with its l' (§6.4.1.1.3)."""
    marked = positions(pdu["ulDmrsSymbPos"])
    if not marked or not set(marked) <= set(allocated_symbols(ctx, pdu)):
        raise ValueError(f"DM-RS on symbols {marked} is not inside the PUSCH.")
    if int(pdu["numFrontLoadDmrsSymbols"]) == 1:
        return [(symbol, 0) for symbol in marked]
    pairs = list(zip(marked[0::2], marked[1::2]))
    if len(marked) % 2 or any(second != first + 1 for first, second in pairs):
        raise ValueError(f"Double-symbol DM-RS needs pairs of symbols, not {marked}.")
    return [(symbol, l_prime) for pair in pairs for l_prime, symbol in enumerate(pair)]


def dmrs_sequence(ctx: SlotContext, pdu: Pdu, symbol: int, port: int, length: int) -> np.ndarray:
    """r(n) of a port without transform precoding (§6.4.1.1.1.1), seeded like that of a PDSCH."""
    identities = int(pdu["ulDmrsScramblingId"]), int(pdu["ulDmrsScramblingId1"])
    group = DMRS_PORTS[int(pdu["dmrsConfigType"])][port][0]
    position = ctx.nof_symbols * ctx.slot + symbol
    return qpsk_sequence(dmrs_c_init(position, identities, int(pdu["SCID"]), group, bool(pdu["lowPaprDmrs"])), length)


def transformed_dmrs_sequence(ctx: SlotContext, pdu: Pdu, symbol: int, nof_rb: int) -> np.ndarray:
    """r(n) with transform precoding (§6.4.1.1.1.2). `symbol` is the first of a double-symbol DM-RS."""
    type_2, n_scid, m_zc = bool(pdu["lowPaprDmrs"]), int(pdu["SCID"]), 6 * nof_rb
    # dmrs-UplinkTransformPrecoding goes with π/2-BPSK and has identities of its own.
    n_id_rs = int(pdu["ulDmrsScramblingId1" if n_scid else "ulDmrsScramblingId"] if type_2 else pdu["puschIdentity"])
    position = ctx.nof_symbols * ctx.slot + symbol
    f_gh = v = 0
    mode = pdu["groupOrSequenceHopping"]
    if mode == "groupHopping":
        f_gh = group_hopping_term(n_id_rs // 30, position)
    elif mode == "sequenceHopping":
        v = int(gold(n_id_rs, position + 1)[position]) if m_zc >= 72 else 0
    elif mode != "neither":
        raise ValueError(f"Unknown hopping mode {mode!r}.")
    if type_2:
        c_init = (2**17 * (position + 1) * (2 * n_id_rs + 1) + 2 * n_id_rs + n_scid) % 2**31
        return low_papr_type_2((f_gh + n_id_rs) % 30, c_init, m_zc)
    return low_papr_sequence((f_gh + n_id_rs) % 30, v, 0.0, m_zc)


def dmrs_amplitude(pdu: Pdu) -> float:
    """β_PUSCH^DMRS, on the data amplitude (TS 38.214 Table 6.2.2-1)."""
    return data_amplitude(pdu) * db_to_amplitude(DMRS_OVER_DATA_DB[int(pdu["dmrsConfigType"])][int(pdu["numDmrsCdmGrpsNoData"])])


def map_dmrs(ctx: SlotContext, pdu: Pdu, hops: list[Hop], w: np.ndarray, owner: str) -> None:
    """a = β W ã with ã = w_f(k') w_t(l') r(2n + k') (§6.4.1.1.3)."""
    config_type, transformed = int(pdu["dmrsConfigType"]), bool(pdu["transformPrecoding"])
    ports, beta = dmrs_ports(pdu), dmrs_amplitude(pdu)
    for symbol, l_prime in dmrs_symbols(ctx, pdu):
        (hop,) = [h for h in hops if symbol in h.symbols]
        sequences = [
            transformed_dmrs_sequence(ctx, pdu, symbol - l_prime, len(hop.blocks)) if transformed
            else dmrs_sequence(ctx, pdu, symbol, p, 6 * (hop.blocks[-1] + 1))
            for p in ports
        ]
        for i, block in enumerate(hop.blocks):
            # The sequence starts at the PUSCH's lowest block with transform precoding, and is as long as the
            # PUSCH, so it goes on from one block of an interlace to the next. Without, it starts at block 0.
            place = i if transformed else block
            at: dict[int, np.ndarray] = {}
            for layer, p in enumerate(ports):
                _, delta, w_f, w_t = DMRS_PORTS[config_type][p]
                for k, m, k_prime in dmrs_elements(config_type, delta, place):
                    at.setdefault(k, np.zeros(len(ports), complex))[layer] = w_f[k_prime] * w_t[l_prime] * sequences[layer][m]
            for k, layers in at.items():
                put_precoded(ctx, w, symbol, block, k, beta * layers, owner)


# --- PT-RS -----------------------------------------------------------------------------------------------------


def ptrs_times(ctx: SlotContext, pdu: Pdu, l_ptrs: int) -> list[int]:
    """The symbols of PT-RS (§6.4.1.2.2.1 and §6.4.1.2.2.2, which have the same steps as PDSCH)."""
    return ptrs_symbols(allocated_symbols(ctx, pdu), dmrs_symbols(ctx, pdu), int(pdu["numFrontLoadDmrsSymbols"]), l_ptrs)


def ptrs_elements(ctx: SlotContext, pdu: Pdu, hops: list[Hop]) -> list[tuple[int, int, int, int]]:
    """(symbol, block, subcarrier, DM-RS port) of PT-RS without transform precoding (§6.4.1.2.2.1)."""
    ptrs = pdu.get("ptrs")
    if not ptrs:
        return []
    if pdu["transformPrecoding"]:
        raise ValueError("With transform precoding PT-RS goes in before the transform.")
    l_ptrs, k_ptrs, duration = int(ptrs["PTRSTimeDensity"]), int(ptrs["PTRSFreqDensity"]), int(pdu["NrOfSymbols"])
    if l_ptrs not in (1, 2, 4) or k_ptrs not in (2, 4):
        raise ValueError(f"There is no PT-RS on every {l_ptrs}. symbol and {k_ptrs}. block.")
    if (duration <= 2 and l_ptrs in (2, 4)) or (duration <= 4 and l_ptrs == 4):
        raise ValueError(f"No PT-RS with {duration} symbols and L_PT-RS = {l_ptrs} (TS 38.214 §6.2.3.1).")
    n_rnti, out = int(pdu["RNTI"]), []
    for port in ptrs["ports"]:
        p = int(port["PTRSDmrsPort"])
        if p not in dmrs_ports(pdu):
            raise ValueError(f"PT-RS goes with DM-RS port {p}, which the PUSCH does not use.")
        k_ref_re = PTRS_K_REF_RE[int(pdu["dmrsConfigType"])][p][int(ptrs["PTRSReOffset"])]
        for symbol in ptrs_times(ctx, pdu, l_ptrs):
            (hop,) = [h for h in hops if symbol in h.symbols]
            n_rb = len(hop.blocks)
            k_ref_rb = n_rnti % (k_ptrs if n_rb % k_ptrs == 0 else n_rb % k_ptrs)
            out += [(symbol, hop.blocks[i], k_ref_re, p) for i in range(k_ref_rb, n_rb, k_ptrs)]
    return out


def map_ptrs(ctx: SlotContext, pdu: Pdu, hops: list[Hop], elements, w: np.ndarray, owner: str) -> None:
    """a = β_PT-RS W r̃: the DM-RS sequence of the hop's first DM-RS symbol, on the layer PT-RS goes with (§6.4.1.2.1.1)."""
    if not elements:
        return
    config_type, ports = int(pdu["dmrsConfigType"]), dmrs_ports(pdu)
    beta = data_amplitude(pdu) * db_to_amplitude(float(pdu["ptrs"]["PTRSEpreRatioDb"]))
    sequences: dict[tuple[int, int], np.ndarray] = {}
    for symbol, block, k, p in elements:
        (hop,) = [h for h in hops if symbol in h.symbols]
        first = next(symbol for symbol, _ in dmrs_symbols(ctx, pdu) if symbol in hop.symbols)
        if (first, p) not in sequences:
            sequences[first, p] = dmrs_sequence(ctx, pdu, first, p, 6 * (hop.blocks[-1] + 1))
        r = sequences[first, p]
        m = {at: m for at, m, _ in dmrs_elements(config_type, DMRS_PORTS[config_type][p][1], block)}[k]
        layers = np.zeros(len(ports), complex)
        layers[ports.index(p)] = beta * r[m]
        put_precoded(ctx, w, symbol, block, k, layers, owner)


def transform_ptrs_positions(nof_groups: int, nof_samples: int, m_sc: int) -> list[int]:
    """m of every sample, in the order of m' (Table 6.4.1.2.2.2-1)."""
    if (nof_groups, nof_samples) in ((2, 2), (4, 2)):
        return [(2 * g + 1) * m_sc // (2 * nof_groups) + k - 1 for g in range(nof_groups) for k in (0, 1)]
    if (nof_groups, nof_samples) not in ((2, 4), (4, 4), (8, 4)):
        raise ValueError(f"There is no PT-RS pattern of {nof_groups} groups of {nof_samples}.")
    inner = [
        s * m_sc // nof_groups + m_sc // (2 * nof_groups) + k for s in range(1, nof_groups - 1) for k in (-2, -1, 0, 1)
    ]
    return [0, 1, 2, 3, *inner, m_sc - 4, m_sc - 3, m_sc - 2, m_sc - 1]


def transform_ptrs(ctx: SlotContext, pdu: Pdu, m_sc: int) -> tuple[list[int], dict[int, np.ndarray]]:
    """Where in x̃ PT-RS goes, and its values for every symbol that has it (§6.4.1.2.1.2, §6.4.1.2.2.2)."""
    ptrs = pdu.get("transformPtrs")
    if not ptrs:
        return [], {}
    groups, samples, l_ptrs = int(ptrs["numPtrsGroups"]), int(ptrs["numSamplesPerGroup"]), int(ptrs["PTRSTimeDensity"])
    if l_ptrs not in (1, 2):
        raise ValueError(f"timeDensityTransformPrecoding is 1 or 2, not {l_ptrs}.")
    at, times = transform_ptrs_positions(groups, samples, m_sc), ptrs_times(ctx, pdu, l_ptrs)
    if len(set(at)) != len(at) or at[0] < 0:
        raise ValueError(f"{groups} groups of {samples} do not fit in {m_sc} subcarriers.")
    if not times:
        return at, {}
    n_id = int(pdu["puschIdentity"])
    # l is the lowest symbol with PT-RS, so every symbol carries the same samples.
    c_init = (2**17 * (ctx.nof_symbols * ctx.slot + times[0] + 1) * (2 * n_id + 1) + 2 * n_id) % 2**31
    m = np.arange(groups * samples)
    w = np.array(PTRS_COVER[samples][int(pdu["RNTI"]) % samples])
    r = w[m % samples] * modulate(gold(c_init, len(m)), 1)
    return at, {symbol: OUTERMOST[int(pdu["qamModOrder"])] * r for symbol in times}


# --- Data and control ------------------------------------------------------------------------------------------


def data_amplitude(pdu: Pdu) -> float:
    """The amplitude of PUSCH ahead of the precoder: its EPRE over the SSS."""
    return db_to_amplitude(float(pdu["powerControlOffsetSSDb"]))


def scramble(g: np.ndarray, n_rnti: int, n_id: int) -> np.ndarray:
    """b̃ of §6.3.1.1, where a placeholder x becomes 1 and y repeats the bit before it."""
    c = gold(n_rnti * 2**15 + n_id, len(g))
    out = np.zeros(len(g), dtype=np.uint8)
    for i, bit in enumerate(g):
        out[i] = 1 if bit == X else out[i - 1] if bit == Y else bit ^ c[i]
    return out


def assumed_as(pdu: Pdu, content: dict[str, Any]) -> tuple[list[np.ndarray | None], list[Fraction]]:
    """What is taken as HARQ-ACK, as CSI part 1 and as CSI part 2, and the β_offset of each.

    CG-UCI and HARQ-ACK of another priority than the PUSCH's use the places of the three ordinary fields
    (TS 38.212 §6.3.2.1.3 to §6.3.2.1.5, §6.3.2.4.1.4 to §6.3.2.4.1.6, §6.3.2.7).
    """
    uci = pdu["uci"]
    beta = {name: Fraction(str(uci[f"betaOffset{name}"])) for name in ("HarqAck", "Csi1", "Csi2")}
    ack, csi1, csi2, cg, other = (content.get(n) for n in ("harqAck", "csiPart1", "csiPart2", "cgUci", "otherHarqAck"))

    # CG-UCI is alone, with an offset of its own, or in front of HARQ-ACK of the same priority, with that one's.
    of_pusch, beta_of_pusch = ack, beta["HarqAck"]
    if cg is not None:
        of_pusch = cg if ack is None else np.concatenate([cg, ack])
        beta_of_pusch = Fraction(str(uci["betaOffsetCgUci"])) if ack is None else beta["HarqAck"]
    if other is None:
        return [of_pusch, csi1, csi2], [beta_of_pusch, beta["Csi1"], beta["Csi2"]]

    beta_other = Fraction(str(uci["betaOffsetOtherHarqAck"]))
    if int(uci["priorityIndex"]) == 0 and of_pusch is None:
        # "HARQ-ACK bits associated with priority index 1, and CSI if any ... on a PUSCH associated with priority index 0"
        return [other, csi1, csi2], [beta_other, beta["Csi1"], beta["Csi2"]]
    if csi2 is not None:
        raise ValueError("The clauses have no case with CSI part 2 here (TS 38.213 §9 leaves it or the HARQ-ACK out).")
    if int(uci["priorityIndex"]) == 0:
        # What has priority 0 besides CSI is taken as CSI part 1, and CSI part 1 as CSI part 2, with its own offset.
        return [other, of_pusch, csi1], [beta_other, beta_of_pusch, beta["Csi1"]]
    # On a PUSCH of priority 1, HARQ-ACK of priority 0 is CSI part 2, or CSI part 1 if there is none.
    if csi1 is not None:
        return [of_pusch, csi1, other], [beta_of_pusch, beta["Csi1"], beta_other]
    return [of_pusch, other, None], [beta_of_pusch, beta_other, beta["Csi2"]]


def codeword(ctx: SlotContext, pdu: Pdu, hops: list[Hop], elements: list[list[int]], content: dict[str, Any]) -> np.ndarray:
    """g of TS 38.212 §6.2.7: the transport block, the UCI or both, over the elements of each symbol."""
    n_l, q_m, tb = int(pdu["nrOfLayers"]), int(pdu["qamModOrder"]), content["ulSch"]
    rate = Fraction(float(pdu["targetCodeRate"]))
    if ORDERS.get(pdu["modulation"]) != q_m or int(pdu["rvIndex"]) not in range(4):
        raise ValueError(f"{pdu['modulation']} with order {q_m} and rv {pdu['rvIndex']} is not a PUSCH's.")
    if tb is not None and 8 * len(tb) != int(pdu["TBSize"]):
        raise ValueError(f"A payload of {len(tb)} bytes for a transport block of {pdu['TBSize']} bits.")

    slots, slot_of_block = int(pdu["numSlotsTBoMS"]), int(pdu["slotOfTBoMS"])
    if slot_of_block not in range(slots) or (slots > 1 and n_l > 1):
        raise ValueError(f"{n_l} layers in slot {slot_of_block} of a transport block over {slots}.")

    def ul_sch(g: int) -> np.ndarray:
        if g == 0:  # UCI can fill a repetition of type B that was cut short
            return np.zeros(0, np.uint8)
        return encode_transport_block(
            bits_of(tb), code_rate=float(rate), q_m=q_m, n_l=n_l, rv=int(pdu["rvIndex"]), g=g,
            tbs_lbrm=int(pdu["tbsLbrm"]) or None, slots_before=slot_of_block, h=n_l * q_m * sum(map(len, elements)),
        )

    uci = pdu.get("uci")
    if not uci:
        if tb is None:
            raise ValueError("A PUSCH carries a transport block, UCI or both.")
        return ul_sch(n_l * q_m * sum(map(len, elements)))
    first = allocated_symbols(ctx, pdu).start
    fields, beta = assumed_as(pdu, content)
    layout = PuschUci(
        elements=elements, dmrs={symbol - first for symbol, _ in dmrs_symbols(ctx, pdu)},
        hops=[h.symbols.start - first for h in hops], n_l=n_l, q_m=q_m, code_rate=rate,
        alpha=Fraction(str(uci["alphaScaling"])),
        ul_sch_bits=None if tb is None else coded_information_bits(8 * len(tb), float(rate)),
        beta_ack=beta[0], beta_csi1=beta[1], beta_csi2=beta[2],
        slots=slots, nominal=int(uci["nominalElements"]) or None,
    )
    return multiplex(layout, *fields, ul_sch)


def map_pusch(ctx: SlotContext, pdu: Pdu, content: dict[str, Any]) -> None:
    """One PUSCH on its antenna ports."""
    owner = f"PUSCH {pdu['pduIndex']}"
    hops, w, transformed = hops_of(ctx, pdu), precoder(pdu), bool(pdu["transformPrecoding"])
    n_l, q_m, m_sc = int(pdu["nrOfLayers"]), int(pdu["qamModOrder"]), 12 * int(pdu["rbSize"])

    map_dmrs(ctx, pdu, hops, w, owner)
    ptrs = ptrs_elements(ctx, pdu, hops)
    map_ptrs(ctx, pdu, hops, ptrs, w, owner)
    sample_positions, samples = transform_ptrs(ctx, pdu, m_sc)

    # The subcarriers of each symbol that carry data, counted within the PUSCH: §6.3.1.6, or §6.3.1.4 for
    # the samples ahead of the transform.
    marked = {symbol for symbol, _ in dmrs_symbols(ctx, pdu)}
    config_type = int(pdu["dmrsConfigType"])
    without_data = {
        k for group, delta, _, _ in DMRS_PORTS[config_type] if group < int(pdu["numDmrsCdmGrpsNoData"])
        for k, _, _ in dmrs_elements(config_type, delta, 0)
    }
    on_ptrs = {(symbol, block, k) for symbol, block, k, _ in ptrs}
    place = [(hop, symbol) for hop in hops for symbol in hop.symbols]
    elements = [
        [
            i for i in range(m_sc)
            if not (symbol in marked and i % 12 in without_data)
            and (symbol, hop.blocks[i // 12], i % 12) not in on_ptrs
            and not (symbol in samples and i in set(sample_positions))
        ]
        for hop, symbol in place
    ]

    g = codeword(ctx, pdu, hops, elements, content)
    d = modulate(scramble(g, int(pdu["RNTI"]), int(pdu["nIdPusch"])), q_m)
    x, at = d.reshape(-1, n_l), 0  # §6.3.1.3: symbols go to the layers in turn
    amplitude = data_amplitude(pdu)
    for (hop, symbol), carrying in zip(place, elements):
        values, at = x[at : at + len(carrying)], at + len(carrying)
        if not carrying:
            continue
        if transformed:
            whole = np.zeros(m_sc, complex)
            whole[carrying] = values[:, 0]
            if symbol in samples:
                whole[sample_positions] = samples[symbol]
            # §6.3.1.4: y(k) = 1/√M_sc Σ x̃(i) e^{-j2πik/M_sc}.
            if not is_transform_size(int(pdu["rbSize"])):
                raise ValueError(f"{pdu['rbSize']} blocks are not 2^a·3^b·5^c (§6.3.1.4).")
            carrying, values = list(range(m_sc)), (np.fft.fft(whole) / math.sqrt(m_sc))[:, None]
        for i, layers in zip(carrying, values):
            put_precoded(ctx, w, symbol, hop.blocks[i // 12], i % 12, amplitude * layers, owner)
    assert at == len(x)


def is_transform_size(nof_rb: int) -> bool:
    for factor in (2, 3, 5):
        while nof_rb % factor == 0:
            nof_rb //= factor
    return nof_rb == 1
