"""Uplink helpers: ocudu's receivers behind the names the projection uses, and random PUSCHs, PUCCHs and SRS."""

from __future__ import annotations

from functools import cache
from typing import Any

import numpy as np

import ocudu_py
from geniq_reference.ldpc import coded_information_bits
from geniq_reference.pdsch import positions, split_on_grid
from geniq_reference.pucch import long_dmrs_symbols
from geniq_reference.pusch import assumed_as, is_transform_size
from geniq_reference.slot import uplink_content
from geniq_reference.srs import BANDWIDTHS, MAX_CYCLIC_SHIFTS, POSITIONING_OFFSETS
from geniq_reference.uci import crc_length

UCI_FIELDS = (("harqAck", "harq_ack"), ("sr", "sr"), ("csiPart1", "csi_part1"), ("csiPart2", "csi_part2"))


@cache
def _receiver(channel: str) -> Any:
    return ocudu_py.SrsEstimator() if channel == "SRS" else getattr(ocudu_py, f"{channel.capitalize()}Receiver")()


def _received_grid(document: dict[str, Any], grid: np.ndarray) -> Any:
    """A slot's grid, [antenna port][symbol][subcarrier], as ocudu's: from common resource block 0."""
    first = int(document["fapi"]["cellConfig"]["offsetToCarrier"])
    whole = np.pad(grid.astype(np.complex64), ((0, 0), (0, 0), (12 * first, 0)))
    received = ocudu_py.ResourceGrid(*whole.shape)
    received.from_numpy(whole)
    return received


def assigned(cell: dict[str, Any], pdu: dict[str, Any]) -> list[int]:
    """The blocks of a PUSCH within its bandwidth part, 1 where it is."""
    mask = [0] * int(pdu["BWPSize"])
    if pdu["resourceAlloc"] == 1:
        chosen = range(pdu["rbStart"], pdu["rbStart"] + pdu["rbSize"])
    else:
        groups = split_on_grid(cell["offsetToCarrier"] + pdu["BWPStart"], len(mask), pdu["rbgSize"])
        chosen = [block for i in positions(pdu["rbBitmap"]) for block in groups[i]]
    for block in chosen:
        mask[block] = 1
    return mask


def sent_content(slot: dict[str, Any], pdu: dict[str, Any], seed: int) -> dict[str, Any]:
    """What a PUSCH or PUCCH carries, in the fields that ocudu's receivers have.

    They know HARQ-ACK and two parts of CSI, and whatever else there is takes the place of one of those (OD-043).
    """
    content = uplink_content(slot, pdu, seed)
    if pdu["pduType"] == "PUCCH" or not pdu.get("uci"):
        return content
    fields = dict(zip(("harqAck", "csiPart1", "csiPart2"), assumed_as(pdu, content)[0]))
    if not pdu["ulSchPresent"] and fields["csiPart2"] is None:
        given = [] if fields["harqAck"] is None else list(fields["harqAck"])
        fields["harqAck"] = given + [0] * (2 - len(given))  # TS 38.212 §6.3.2.1.1
    return {"ulSch": content.get("ulSch")} | fields


def ocudu_receives(document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any], grid: np.ndarray) -> dict[str, Any]:
    """What ocudu decodes from a slot's grid. Every port is one of its antennas."""
    cell, first = document["fapi"]["cellConfig"], int(document["fapi"]["cellConfig"]["offsetToCarrier"])
    when = {"numerology": cell["mu"], "sfn": slot["SFN"], "slot_index": slot["Slot"], "cyclic_prefix": cell["CyclicPrefix"]}
    where = {
        "bwp_start_rb": first + pdu["BWPStart"], "bwp_size_rb": pdu["BWPSize"],
        "start_symbol": pdu["StartSymbolIndex"], "nof_symbols": pdu["NrOfSymbols"],
    }
    receive = _receiver(pdu["pduType"]).receive
    given = sent_content(slot, pdu, 0)
    bits = {name: 0 if given.get(name) is None else len(given[name]) for name, _ in UCI_FIELDS}
    if pdu["pduType"] == "PUCCH":
        return receive(
            _received_grid(document, grid), **when, **where, format=pdu["FormatType"], rnti=pdu["RNTI"],
            first_prb=pdu["prbStart"], nof_prb=pdu["prbSize"],
            second_hop_prb=pdu["secondHopPRB"] if pdu["freqHopFlag"] else None, n_id_hopping=pdu["hoppingId"],
            n_id_scrambling=pdu["dataScramblingId"], n_id_dmrs=pdu["DmrsScramblingId"],
            initial_cyclic_shift=pdu["InitialCyclicShift"], time_domain_occ=pdu["TimeDomainOccIdx"],
            occ_index=pdu["PreDftOccIdx"], occ_length=pdu["PreDftOccLen"], additional_dmrs=pdu["AddDmrsFlag"],
            pi2_bpsk=pdu["pi2Bpsk"], max_code_rate=pdu["maxCodeRate"],
            uci=(bits["harqAck"], pdu["SrBitLen"], bits["csiPart1"], bits["csiPart2"]),
        )
    uci, transformed = pdu.get("uci") or {}, pdu["transformPrecoding"]
    return receive(
        _received_grid(document, grid), **when, **where, rnti=pdu["RNTI"], vrbs=assigned(cell, pdu),
        dmrs_symbols=pdu["ulDmrsSymbPos"], transform_precoding=transformed,
        dmrs_id=pdu["puschIdentity" if transformed else "ulDmrsScramblingId1" if pdu["SCID"] else "ulDmrsScramblingId"], n_scid=bool(pdu["SCID"]),
        dmrs_type=pdu["dmrsConfigType"], nof_cdm_groups_without_data=pdu["numDmrsCdmGrpsNoData"],
        dmrs_ports=pdu["dmrsPorts"], modulation=pdu["modulation"], code_rate=pdu["targetCodeRate"], n_id=pdu["nIdPusch"],
        rv=pdu["rvIndex"], tbs_bytes=pdu["TBSize"] // 8, tbs_lbrm_bytes=pdu["tbsLbrm"] // 8,
        uci=(
            bits["harqAck"], bits["csiPart1"], bits["csiPart2"], uci.get("alphaScaling", 1.0),
            *(map(float, assumed_as(pdu, uplink_content(slot, pdu, 0))[1]) if uci else (1.0, 1.0, 1.0)),
        ),
    )


def ocudu_measures(document: dict[str, Any], slot: dict[str, Any], pdu: dict[str, Any], grid: np.ndarray) -> dict[str, Any]:
    """What ocudu makes of an SRS in a slot's grid."""
    return _receiver("SRS").estimate(
        _received_grid(document, grid), numerology=document["fapi"]["cellConfig"]["mu"], sfn=slot["SFN"], slot_index=slot["Slot"],
        nof_antenna_ports=pdu["numAntPorts"], start_symbol=pdu["timeStartPosition"], nof_symbols=pdu["numSymbols"],
        c_srs=pdu["configIndex"], b_srs=pdu["bandwidthIndex"], b_hop=pdu["frequencyHopping"], comb_size=pdu["combSize"],
        comb_offset=pdu["combOffset"], cyclic_shift=pdu["cyclicShift"], freq_position=pdu["frequencyPosition"],
        freq_shift=pdu["frequencyShift"], sequence_id=pdu["sequenceId"], hopping=pdu["groupOrSequenceHopping"],
    )


def srs_problems(pdu: dict[str, Any], grid: np.ndarray, measured: dict[str, Any]) -> list[str]:
    """How a measurement differs from antenna port i arriving at port i, on time and at the power it should have."""
    ports, receivers = pdu["numAntPorts"], len(grid)
    matrix, problems = measured["channel_matrix"], []
    if np.abs(matrix / matrix[0, 0] - np.eye(receivers, ports)).max() > 0.01 or abs(np.angle(matrix[0, 0])) > 0.01:
        problems.append(f"the channel is {matrix.round(3).tolist()}")
    # The ports share the power, and the estimate is a mean over all pairs of ports.
    expected = pdu["powerControlOffsetSSDb"] - 10 * np.log10(ports * receivers)
    if abs(measured["rsrp_db"] - expected) > 0.05:
        problems.append(f"the power is {measured['rsrp_db']:.2f} dB and not {expected:.2f}")
    if abs(measured["time_alignment_s"]) > 1e-9:
        problems.append(f"it is {measured['time_alignment_s'] * 1e9:.1f} ns late")
    return problems


def differences(content: dict[str, Any], received: dict[str, Any]) -> list[str]:
    """The parts of a PUSCH or PUCCH that did not arrive as they were sent."""
    wrong = []
    if content.get("ulSch") is not None and not (received["crc_ok"] and received["transport_block"] == content["ulSch"]):
        wrong.append("the transport block")
    if not received.get("valid", True):
        wrong.append("everything")
    for field, name in UCI_FIELDS:
        if content.get(field) is not None and received[name] != "".join(map(str, content[field])):
            wrong.append(field)
    return wrong


def random_interlaces(rng: np.random.Generator, size: int, start: int, scs_khz: int, count: int) -> list[int]:
    """Blocks of a bandwidth part, from common resource block `start`, that are on `count` interlaces (TS 38.211 §4.4.4.6)."""
    m = {15: 10, 30: 5}[scs_khz]
    chosen = set(rng.choice(m, count, replace=False).tolist())
    return [block for block in range(size) if (start + block) % m in chosen]


def bitmap(size: int, blocks: list[int]) -> str:
    return "".join("01"[block in blocks] for block in range(size))


# --- Random PUSCHs ---------------------------------------------------------------------------------------------

#: Sizes TS 38.214 §5.1.3.2 can give, small and large, so that code blocks come out equal.
BLOCK_SIZES = (24, 56, 128, 256, 408, 552, 640, 808, 1032, 1480, 2024, 2976, 3752, 3824, 3904, 6016, 8456, 12040, 16136, 25104)
#: DM-RS symbols of a full slot with 1 to 4 of them, with and without a second symbol each (TS 38.211 Tables 6.4.1.1.3-3, -4).
DMRS_SYMBOLS = {1: ((2,), (2, 11), (2, 7, 11), (2, 5, 8, 11)), 2: ((2, 3), (2, 3, 10, 11))}
#: Table 6.4.1.1.3-1 by configuration type: ports of one symbol per CDM group, and how many groups there are.
CDM_GROUPS = {1: 2, 2: 3}
BETA_OFFSETS = (1, 1.375, 2, 3.125, 6.25, 20)
CODE_RATES = {1: (0.12, 0.31), 2: (0.12, 0.33, 0.6), 4: (0.33, 0.64), 6: (0.45, 0.85), 8: (0.67, 0.92)}
MODULATIONS = {1: "pi/2-BPSK", 2: "QPSK", 4: "16QAM", 6: "64QAM", 8: "256QAM"}
CODEBOOK_SIZES = {(2, 1): 6, (2, 2): 3, (4, 1): 28, (4, 2): 22, (4, 3): 7, (4, 4): 5}


def random_pusch(
    rng: np.random.Generator, template: dict[str, Any], *, for_ocudu: bool, interlaced_from: int | None = None,
) -> dict[str, Any]:
    """A PUSCH the specification allows, with `template`'s bandwidth part.

    ``interlaced_from`` puts it on interlaces, and is the common resource block the bandwidth part starts at.
    ``for_ocudu`` leaves out what its receiver lacks (OD-018 to OD-020) and keeps the code rate decodable.
    """
    def pick(options):
        return options[int(rng.integers(len(options)))]

    def chance(p: float) -> bool:
        return bool(rng.random() < p)

    size, transformed = int(template["BWPSize"]), chance(0.4)
    while True:
        layers = 1 if transformed else int(rng.integers(1, 5))
        config_type = 1 if transformed or for_ocudu else pick((1, 2))
        double = 1 if for_ocudu else pick((1, 2))
        groups = 2 if transformed or for_ocudu else int(rng.integers(1, CDM_GROUPS[config_type] + 1))
        half = 2 * CDM_GROUPS[config_type]
        allowed = [p for p in range(half * double) if p % half // 2 < groups]
        if layers <= len(allowed):
            break
    ports = list(range(layers)) if for_ocudu else sorted(rng.choice(allowed, layers, replace=False).tolist())
    blocks = int(rng.integers(1, size + 1))
    on_interlaces: list[int] = []
    if interlaced_from is not None:
        scs = int(template["SubcarrierSpacing"])
        on_interlaces = random_interlaces(rng, size, interlaced_from, scs, int(rng.integers(1, 5)))
        blocks = len(on_interlaces)
    while transformed and not is_transform_size(blocks):
        blocks -= 1
    q_m = pick((1, 2, 4, 6, 8) if transformed else (2, 4, 6, 8))
    # In sixteenths of a 1/1024, as the MCS tables have halves.
    rate = round(pick(CODE_RATES[q_m]) * 2048) / 2048
    dmrs = pick(DMRS_SYMBOLS[double])
    hopping = not for_ocudu and not on_interlaces and chance(0.3)
    if hopping:
        dmrs = pick(((2, 7), (2, 6, 7, 11))) if double == 1 else (2, 3, 7, 8)
    codebook_ports = pick([p for p in (2, 4) if p >= layers]) if chance(0.4) else None
    elements = 12 * blocks * (14 - len(dmrs)) * layers
    fits = [b for b in BLOCK_SIZES if (b + 24) <= 0.5 * rate * elements * q_m]
    # Alone on a PUSCH, control information fills it, and ocudu has room for 8192 coded bits (OD-020).
    has_block = bool(fits) and (chance(0.85) or (for_ocudu and elements * q_m > 8192))
    pdu = {
        **template,
        "RNTI": int(rng.integers(1, 65520)), "nIdPusch": int(rng.integers(1024)), "targetCodeRate": rate,
        "qamModOrder": q_m, "modulation": MODULATIONS[q_m], "transformPrecoding": transformed, "nrOfLayers": layers,
        "nrOfAntennaPorts": codebook_ports or layers,
        "tpmi": int(rng.integers(CODEBOOK_SIZES[codebook_ports, layers])) if codebook_ports else None,
        "ulDmrsSymbPos": "".join("01"[s in dmrs] for s in range(14)), "dmrsConfigType": config_type,
        "ulDmrsScramblingId": int(rng.integers(65536)), "ulDmrsScramblingId1": int(rng.integers(65536)),
        "SCID": 0 if transformed else int(rng.integers(2)), "lowPaprDmrs": False,
        "puschIdentity": int(rng.integers(1008)), "numDmrsCdmGrpsNoData": groups,
        "groupOrSequenceHopping": pick(("neither", "groupHopping", "sequenceHopping")) if transformed and not for_ocudu else "neither",
        "dmrsPorts": sum(1 << p for p in ports), "numFrontLoadDmrsSymbols": double, "resourceAlloc": 1,
        "rbStart": int(rng.integers(size - blocks + 1)), "rbSize": blocks, "StartSymbolIndex": 0, "NrOfSymbols": 14,
        "frequencyHopping": hopping, "secondHopPRB": int(rng.integers(size - blocks + 1)) if hopping else 0,
        "rvIndex": 0 if for_ocudu else int(rng.integers(4)), "ulSchPresent": has_block,
        "TBSize": pick(fits) if has_block else 0, "powerControlOffsetSSDb": pick((-6, 0, 3)),
    }
    for field in ("rbBitmap", "rbgSize", "ptrs", "transformPtrs", "uci"):
        pdu.pop(field, None)
    if on_interlaces:
        # With transform precoding the highest blocks are left out (TS 38.214 §6.1.2.2.3).
        pdu |= {"resourceAlloc": 2, "rbStart": 0, "rbgSize": 1, "rbBitmap": bitmap(size, on_interlaces[:blocks])}
    if not for_ocudu and transformed and blocks >= 8 and chance(0.5):
        groups_and_samples = pick(((2, 2), (2, 4), (4, 2), (4, 4), (8, 4)))
        pdu["transformPtrs"] = dict(zip(("numPtrsGroups", "numSamplesPerGroup"), groups_and_samples)) | {"PTRSTimeDensity": pick((1, 2))}
    elif not for_ocudu and not transformed and chance(0.4):
        with_offsets = [p for p in ports if p < (4 if config_type == 1 else 6)]
        chosen = sorted(rng.choice(with_offsets, min(len(with_offsets), pick((1, 2))), replace=False).tolist()) if with_offsets else []
        if chosen:
            pdu["ptrs"] = {
                "PTRSTimeDensity": pick((1, 2, 4)), "PTRSFreqDensity": pick((2, 4)), "PTRSReOffset": int(rng.integers(4)),
                "PTRSEpreRatioDb": 0, "ports": [{"PTRSPortIndex": i, "PTRSDmrsPort": p} for i, p in enumerate(chosen)],
            }
    if not for_ocudu and layers == 1 and 0 < pdu["TBSize"] <= 3824 and chance(0.4):
        pdu["numSlotsTBoMS"] = pick((2, 4, 8))
        pdu["slotOfTBoMS"] = int(rng.integers(pdu["numSlotsTBoMS"]))
    if has_block and chance(0.4):
        return pdu
    # Control information gets a third of the PUSCH at most, so that there is room for the rest and all of it is sent.
    if "transformPtrs" in pdu:
        elements -= groups_and_samples[0] * groups_and_samples[1] * (14 - len(dmrs))
    elif "ptrs" in pdu:
        elements -= layers * blocks * (14 - len(dmrs))
    room = 0.35 * (pdu["TBSize"] if has_block else rate * q_m * elements / layers)
    for _ in range(20):
        ack, csi1, csi2 = pick((0, 1, 2, 3, 9, 12, 19, 30)), pick((0, 1, 2, 7, 11, 13, 20, 60)), pick((0, 0, 1, 5, 14, 90))
        if for_ocudu and not has_block:
            csi2 = 0
        if not has_block or csi2:
            csi1 = csi1 or 4  # CSI has a first part, and without a transport block there is CSI
        beta = [pick(BETA_OFFSETS) for _ in range(3)]
        weights = [(bits + 11) * factor if bits else 0 for bits, factor in zip((ack, csi1, csi2), beta)]
        # Next to a transport block, a field's coded bits are to all of them as its weight is to the block's size.
        if for_ocudu and has_block and max(weights) * elements * q_m > 8000 * pdu["TBSize"]:
            continue
        # ocudu looks for part 2 from where part 1 ends, and what is kept for up to two bits comes before that (OD-044).
        if for_ocudu and csi2 and ack <= 2 and weights[1] * (14 - len(dmrs)) > 2 * pdu["TBSize"]:
            continue
        # Coded bits per bit and β. A slot of a transport block over several has less than the offset asks for.
        each = layers / rate if not has_block else (
            elements * q_m / (pdu.get("numSlotsTBoMS", 1) * coded_information_bits(pdu["TBSize"], rate))
        )
        # Small blocks go without a CRC, and ocudu takes too short ones for no signal at all.
        thin = any(
            bits and (factor * each < 1.2 or (for_ocudu and bits <= 11 and bits * factor * each < 3 * bits + 4))
            for bits, factor in zip((ack, csi1, csi2), beta)
        )
        if sum(weights) <= room and not thin:
            break
    else:
        ack, csi1, csi2, beta = 0, 0 if has_block else 4, 0, [2, 2, 2]
    if ack or csi1:
        pdu["uci"] = {
            "harqAckBitLength": ack, "csiPart1BitLength": csi1, "csiPart2BitLength": csi2,
            "harqAckPayload": None, "csiPart1Payload": None, "csiPart2Payload": None,
            **dict(zip(("betaOffsetHarqAck", "betaOffsetCsi1", "betaOffsetCsi2"), beta)),
            "alphaScaling": pick((0.5, 0.65, 0.8, 1) if has_block or not for_ocudu else (0.5, 0.65, 0.8)),  # OD-020
            # As if it were what is left of a longer repetition of type B.
            "nominalElements": int(12 * blocks * rng.integers(8, 27)) if has_block and not for_ocudu and chance(0.3) else 0,
        }
        if chance(0.5):
            pdu["uci"] = in_other_words(rng, pdu["uci"], has_block)
    return pdu


def in_other_words(rng: np.random.Generator, uci: dict[str, Any], has_block: bool) -> dict[str, Any]:
    """CG-UCI or HARQ-ACK of another priority that takes the places of this HARQ-ACK and CSI, and as many bits.

    The cases are those of TS 38.212 §6.3.2.7, read backwards.
    """
    places = [uci[f"{name}BitLength"] for name in ("harqAck", "csiPart1", "csiPart2")]
    betas = [uci[f"betaOffset{name}"] for name in ("HarqAck", "Csi1", "Csi2")]
    first, second, third = places
    cases = []
    if first and not (not has_block and not second):
        cases.append({"priorityIndex": 0, "other": 0, "own": None, "csi": (1, 2)})
    if first and second and (has_block or third):
        cases.append({"priorityIndex": 0, "other": 0, "own": 1, "csi": (2, None)})
    if second and third:
        cases.append({"priorityIndex": 1, "other": 2, "own": 0, "csi": (1, None)})
    if second and not third and has_block:
        cases.append({"priorityIndex": 1, "other": 1, "own": 0, "csi": (None, None)})
    if first >= 7 and has_block:
        cases.append({"priorityIndex": None, "other": None, "own": 0, "csi": (1, 2)})
    if not cases:
        return uci
    case = cases[int(rng.integers(len(cases)))]
    unused = BETA_OFFSETS[int(rng.integers(len(BETA_OFFSETS)))]
    size = lambda at: 0 if at is None else places[at]  # noqa: E731
    beta = lambda at: unused if at is None else betas[at]  # noqa: E731
    out = uci | {
        "harqAckBitLength": size(case["own"]), "betaOffsetHarqAck": beta(case["own"] if case["own"] is not None else 0),
        "csiPart1BitLength": size(case["csi"][0]), "betaOffsetCsi1": beta(case["csi"][0]),
        "csiPart2BitLength": size(case["csi"][1]), "betaOffsetCsi2": beta(case["csi"][1]),
    }
    if case["other"] is not None:
        out |= {
            "priorityIndex": case["priorityIndex"], "otherHarqAckBitLength": size(case["other"]),
            "otherHarqAckPayload": None, "betaOffsetOtherHarqAck": beta(case["other"]),
        }
    own = out["harqAckBitLength"]
    if own >= 7 and has_block and (case["other"] is None or rng.random() < 0.5):
        # All of it is CG-UCI, or there is HARQ-ACK behind it.
        count = own if rng.random() < 0.5 and own <= 24 else int(rng.integers(7, min(own, 24) + 1))
        out |= {
            "harqAckBitLength": own - count, "cgUciPayload": "".join(map(str, rng.integers(2, size=count))),
            "betaOffsetCgUci": out["betaOffsetHarqAck"] if own == count else unused,
        }
        if own == count:
            out["betaOffsetHarqAck"] = unused if case["own"] != 0 or first == 0 else out["betaOffsetHarqAck"]
    return out


# --- Random PUCCHs ---------------------------------------------------------------------------------------------

#: Fewest and most symbols by format (TS 38.211 Table 6.3.2.1-1).
PUCCH_LENGTHS = ((1, 2), (4, 14), (1, 2), (4, 14), (4, 14))
#: maxCodeRate (TS 38.213 Table 9.2.5.2-1).
PUCCH_CODE_RATES = (0.08, 0.15, 0.25, 0.35, 0.45, 0.6, 0.8)


def random_pucch(
    rng: np.random.Generator, template: dict[str, Any], *, for_ocudu: bool, interlaced_from: int | None = None,
) -> dict[str, Any]:
    """A PUCCH the specification allows, with `template`'s bandwidth part and a normal cyclic prefix.

    ``interlaced_from`` puts it on interlaces, and is the common resource block the bandwidth part starts at.
    ``for_ocudu`` leaves out what its receiver lacks (OD-023 to OD-025), and what it takes for no signal at all:
    it wants more coded bits for a few bits of UCI than the lowest rates give.
    """
    def pick(options):
        return options[int(rng.integers(len(options)))]

    def chance(p: float) -> bool:
        return bool(rng.random() < p)

    size, form = int(template["BWPSize"]), int(rng.integers(5 if interlaced_from is None else 4))
    length = int(rng.integers(PUCCH_LENGTHS[form][0], PUCCH_LENGTHS[form][1] + 1))
    several = form in (2, 3) or (not for_ocudu and chance(0.3))
    blocks = min(int(rng.integers(1, 17)) if several else 1, size)
    while form >= 3 and not is_transform_size(blocks):
        blocks -= 1
    on_interlaces: list[int] = []
    if interlaced_from is not None:
        # An RB set of 50 or 51 blocks at 30 kHz, and 105 or 106 at 15: ten or eleven of each interlace.
        spacing = int(template["SubcarrierSpacing"])
        count, one_set = pick((1, 2)) if form >= 2 else 1, min(size, {15: 105, 30: 50}[spacing] + int(rng.integers(2)))
        first = int(rng.integers(size - one_set + 1))
        on_interlaces = [first + b for b in random_interlaces(rng, one_set, interlaced_from + first, spacing, count)]
        if form == 3:
            on_interlaces = on_interlaces[: 10 * count]
        blocks = len(on_interlaces)
    hopping, sequences = length > 1 and not on_interlaces and chance(0.5), pick(("neither", "group", "sequence")) if not for_ocudu and form != 2 else "neither"
    first_hop = length // 2 if hopping else length
    codes = min(first_hop // 2, (length - first_hop) // 2 if hopping else length)
    pdu = {
        **template,
        "RNTI": int(rng.integers(1, 65520)), "FormatType": form, "prbStart": int(rng.integers(size - blocks + 1)),
        "prbSize": blocks, "StartSymbolIndex": int(rng.integers(14 - length + 1)), "NrOfSymbols": length,
        "freqHopFlag": hopping, "secondHopPRB": int(rng.integers(size - blocks + 1)) if hopping else 0,
        "groupHopFlag": sequences == "group", "sequenceHopFlag": sequences == "sequence",
        "hoppingId": int(rng.integers(1024)) if form != 2 else 0,
        "InitialCyclicShift": int(rng.integers(12)) if form <= 1 else 0,
        "dataScramblingId": int(rng.integers(1024)) if form >= 2 else 0,
        "DmrsScramblingId": int(rng.integers(65536)) if form == 2 else 0,
        "TimeDomainOccIdx": int(rng.integers(codes)) if form == 1 else 0, "PreDftOccIdx": 0, "PreDftOccLen": 0,
        "AddDmrsFlag": form >= 3 and chance(0.5), "pi2Bpsk": form >= 3 and chance(0.4),
        "maxCodeRate": pick(PUCCH_CODE_RATES) if form >= 2 else 0,
        "SrBitLen": 0, "BitLenHarq": 0, "BitLenCsiPart1": 0, "BitLenCsiPart2": 0, "srPayload": None, "harqPayload": None,
        "csiPart1Payload": None, "csiPart2Payload": None, "powerControlOffsetSSDb": pick((-6, 0, 3)),
    }
    if on_interlaces:
        pdu |= {"prbStart": 0, "rbBitmap": bitmap(size, on_interlaces)}
        if form >= 2 and blocks <= 11 and chance(0.7):
            pdu["PreDftOccLen"] = pick((2, 4))
            pdu["PreDftOccIdx"] = int(rng.integers(pdu["PreDftOccLen"]))
    for field in ("BitLenLowPriorityHarq", "lowPriorityHarqPayload"):
        pdu.pop(field, None)
    if form <= 1:
        pdu["BitLenHarq"], pdu["SrBitLen"] = pick(((1, 0), (2, 0), (1, 1), (2, 1), (0, 1)))
        return pdu
    if form == 4:
        pdu["PreDftOccLen"] = pick((2, 4))
        pdu["PreDftOccIdx"] = int(rng.integers(pdu["PreDftOccLen"]))
    q_m = 1 if pdu["pi2Bpsk"] else 2
    if form == 2:
        coded = 16 * blocks * length // max(1, pdu["PreDftOccLen"])
    else:
        coded = 12 * blocks * (length - len(long_dmrs_symbols(pdu))) * q_m // max(1, pdu["PreDftOccLen"])
    room = int(coded * pdu["maxCodeRate"])
    for _ in range(100):
        ack, sr = pick((0, 1, 2, 5, 12, 19, 40, 200)), int(rng.integers(5))
        csi1, csi2 = pick((0, 4, 11, 20, 100, 500)), pick((0, 0, 1, 2, 7, 15, 60, 300)) if form >= 3 else 0
        csi2 = 0 if for_ocudu else csi2
        csi1 = csi1 or (4 if csi2 else 0)
        first = ack + sr + csi1
        needed = first + crc_length(first) * (2 if first >= 360 else 1)
        # Part 2 has what part 1 leaves, at whatever code rate that comes to.
        share = 2 * (csi2 + 11) + 32 if csi2 else 0
        if for_ocudu and first <= 11 and coded <= 3 * first + 4:
            continue
        if first > 2 and needed <= room and (not csi2 or needed / pdu["maxCodeRate"] + 2 * q_m + share <= coded):
            break
    else:
        if for_ocudu:
            return random_pucch(rng, template, for_ocudu=True)
        # The least there can be, on a PUCCH with little room: three bits, whatever the code rate.
        ack, sr, csi1, csi2 = 3, 0, 0, 0
        pdu["maxCodeRate"] = 0.8
    pdu |= {"BitLenHarq": ack, "SrBitLen": sr, "BitLenCsiPart1": csi1, "BitLenCsiPart2": csi2}
    if for_ocudu:
        return pdu
    # HARQ-ACK of two priorities in place of CSI. ocudu knows no second part that is like this (OD-025).
    low, first = pick((1, 2, 5, 13, 40)), ack + sr
    needed = first + crc_length(first) * (2 if first >= 360 else 1)
    if ack and first + low > 2 and needed / pdu["maxCodeRate"] + 2 * q_m + 3 * (low + 11) + 32 <= coded and chance(0.5):
        pdu |= {"BitLenCsiPart1": 0, "BitLenCsiPart2": 0, "BitLenLowPriorityHarq": low, "lowPriorityHarqPayload": None}
    return pdu


# --- Random SRS ------------------------------------------------------------------------------------------------


def random_srs(rng: np.random.Generator, template: dict[str, Any], *, for_ocudu: bool, symbols: int = 14) -> dict[str, Any]:
    """An SRS the specification allows, with `template`'s bandwidth part, where `template` starts as well.

    ``for_ocudu`` leaves out what its estimator lacks: OD-027 to OD-029.
    """
    def pick(options):
        return options[int(rng.integers(len(options)))]

    def chance(p: float) -> bool:
        return bool(rng.random() < p)

    size, positioning = int(template["BWPSize"]), not for_ocudu and chance(0.25)
    comb = pick((2, 4) if for_ocudu else (2, 4, 8))
    counts = tuple(POSITIONING_OFFSETS[comb]) if positioning else (1, 2, 4) if for_ocudu else (1, 2, 4, 8, 10, 12, 14)
    count = pick([n for n in counts if n <= symbols])
    row = pick([c for c, m in enumerate(BANDWIDTHS) if m[0] <= size])
    b_srs = 0 if positioning else int(rng.integers(4))
    scaling = pick([p for p in (1, 2, 4) if 12 * BANDWIDTHS[row][2 * b_srs] % (6 * comb * p) == 0]) if not for_ocudu and not positioning else 1
    aperiodic = chance(0.3)
    return {
        **template, "RNTI": int(rng.integers(1, 65520)), "forPositioning": positioning,
        "numAntPorts": 1 if positioning else pick((1, 2, 4)), "numSymbols": count,
        "numRepetitions": count if positioning else pick([r for r in range(1, count + 1) if count % r == 0]),
        "timeStartPosition": int(rng.integers(symbols - count + 1)), "configIndex": row,
        "sequenceId": int(rng.integers(65536 if positioning else 1024)), "bandwidthIndex": b_srs, "combSize": comb,
        "combOffset": int(rng.integers(comb)), "cyclicShift": int(rng.integers(MAX_CYCLIC_SHIFTS[comb])),
        "frequencyPosition": 0 if positioning else int(rng.integers(68)),
        "frequencyShift": int(rng.integers(size - BANDWIDTHS[row][0] + 1)) + (template["frequencyShift"] if for_ocudu else 0),
        "frequencyHopping": 0 if positioning else 3 if for_ocudu else int(rng.integers(4)),
        "freqScalingFactor": scaling, "startRBIndex": int(rng.integers(scaling)), "startRBHopping": scaling > 1 and chance(0.5),
        "groupOrSequenceHopping": "neither" if for_ocudu else pick(("neither", "groupHopping", "sequenceHopping")),
        "resourceType": "aperiodic" if aperiodic else pick(("periodic", "semiPersistent")),
        "Tsrs": 0 if aperiodic else 1, "Toffset": 0, "powerControlOffsetSSDb": pick((-6, 0, 3)),
    }
