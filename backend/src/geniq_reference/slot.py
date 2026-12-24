"""One slot of the ``fapi`` section, as a resource grid per transmit port."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Any

import numpy as np


class UnsupportedPdu(NotImplementedError):
    """A channel this reference does not generate."""


@dataclass
class SlotContext:
    """Where and when a channel is, and the grid it is written to."""

    cell: dict[str, Any]
    sfn: int
    #: Slot within the frame, n_s,f of TS 38.211.
    slot: int
    mu: int
    nof_symbols: int
    #: First common resource block of the carrier, and how many it has.
    first_crb: int
    nof_rb: int
    cell_id: int
    #: [transmit port][symbol][subcarrier from the carrier's first]; SSS amplitude is 1.
    grid: np.ndarray
    #: The transmit port that port 0 of the channel being written is on.
    first_port: int = 0
    _owner: dict[tuple[int, int, int], str] = field(default_factory=dict)

    #: Several devices can be on one element of the uplink, where their signals add. One device never is twice.
    additive: bool = False

    def put(self, port: int, symbol: int, crb: int, k: int, value: complex, owner: str) -> None:
        """Write subcarrier k (0 to 11) of a common resource block.

        Two channels on one resource element is an error in the document or in this
        reference, never something to resolve by drawing order.
        """
        subcarrier = 12 * (crb - self.first_crb) + k
        if not 0 <= subcarrier < 12 * self.nof_rb:
            raise ValueError(f"{owner} reaches CRB {crb}, outside the carrier.")
        key = (self.first_port + port, symbol, subcarrier)
        if key in self._owner and not (self.additive and self._owner[key] != owner):
            raise ValueError(f"{owner} and {self._owner[key]} both use symbol {symbol}, subcarrier {subcarrier}.")
        self._owner[key] = owner
        self.grid[key] += value

    def blank(self, symbol: int, crb: int, owner: str) -> None:
        """Keep a common resource block empty on every port. One owner can do so more than once."""
        first = 12 * (crb - self.first_crb)
        for port in range(self.grid.shape[0]):
            for subcarrier in range(first, first + 12):
                other = self._owner.setdefault((port, symbol, subcarrier), owner)
                if other != owner:
                    raise ValueError(f"{owner} and {other} both use symbol {symbol}, subcarrier {subcarrier}.")


def filler_payload(tb_size_bits: int, seed: int, sfn: int, slot: int, index: int) -> bytes:
    """The content the contract gives a transport block that names none."""
    out, counter = b"", 0
    while len(out) < tb_size_bits // 8:
        out += hashlib.sha256(f"{seed}:{sfn}:{slot}:{index}:{counter}".encode()).digest()
        counter += 1
    return out[: tb_size_bits // 8]


def transport_blocks(document: dict[str, Any], slot: dict[str, Any], *, seed: int = 0) -> dict[tuple[int, int], bytes]:
    """What every PDSCH of a slot carries, by (pduIndex, codeword)."""
    given = {(int(p["pduIndex"]), int(p["CwIndex"])): p["payloadHex"] for p in slot["txData"]["pdus"]}
    out = {}
    for pdu in slot["dlTti"]["pdus"]:
        if pdu["pduType"] != "PDSCH" or "pn23Start" in pdu:
            continue
        index = int(pdu["pduIndex"])
        for q, codeword in enumerate([pdu, pdu["secondCodeword"]] if pdu.get("secondCodeword") else [pdu]):
            hex_text, size = given.get((index, q)), int(codeword["TBSize"])
            out[index, q] = (
                bytes.fromhex(hex_text) if hex_text
                else filler_payload(size, seed, int(slot["SFN"]), int(slot["Slot"]), index + 1000 * q)
            )
    return out


def filler_bits(count: int, seed: int, sfn: int, slot: int, index: int) -> np.ndarray:
    """The content the contract gives a field of UCI that names none."""
    return np.unpackbits(np.frombuffer(filler_payload(8 * (count // 8 + 1), seed, sfn, slot, index), np.uint8))[:count]


def first_port(pdu: dict[str, Any]) -> int:
    """Where the contract puts the first layer of a PDSCH, or a device's first antenna port."""
    return int(pdu["firstTxPort"]) if pdu["pduType"] in ("PDSCH", "PUSCH", "PUCCH", "SRS") else 0


def nof_uplink_ports(document: dict[str, Any]) -> int:
    """Up to the last one any device sends on."""
    pdus = [pdu for slot in document["fapi"]["slots"] for pdu in slot["ulTti"]["pdus"]]
    own = [first_port(pdu) + int(pdu.get("nrOfAntennaPorts", pdu.get("numAntPorts", 1))) for pdu in pdus]
    return max([1, *own])


def nof_transmit_ports(document: dict[str, Any]) -> int:
    """Up to the last one with a layer of a PDSCH or a port of a CSI-RS."""
    from .csi_rs import nof_ports

    needed = [1]
    for slot in document["fapi"]["slots"]:
        for pdu in slot["dlTti"]["pdus"]:
            if pdu["pduType"] == "PDSCH":
                needed.append(first_port(pdu) + int(pdu["nrOfLayers"]))
            elif pdu["pduType"] == "CSI-RS":
                needed.append(nof_ports(pdu))
    return max(needed)


def slot_context(document: dict[str, Any], slot: dict[str, Any], ports: int, **more: Any) -> SlotContext:
    cell = document["fapi"]["cellConfig"]
    nof_symbols = 14 if cell["CyclicPrefix"] == "normal" else 12
    nof_rb = int(cell["carrierBandwidthRb"])
    return SlotContext(
        cell=cell, sfn=int(slot["SFN"]), slot=int(slot["Slot"]), mu=int(cell["mu"]), nof_symbols=nof_symbols,
        first_crb=int(cell["offsetToCarrier"]), nof_rb=nof_rb, cell_id=int(cell["physCellId"]),
        grid=np.zeros((ports, nof_symbols, 12 * nof_rb), dtype=complex), **more,
    )


def generate_uplink_slot(document: dict[str, Any], slot: dict[str, Any], *, seed: int = 0) -> np.ndarray:
    """What the devices send in one entry of ``fapi.slots``: [antenna port][symbol][subcarrier], complex128."""
    ctx = slot_context(document, slot, nof_uplink_ports(document), additive=True)
    for pdu in slot["ulTti"]["pdus"]:
        ctx.first_port = first_port(pdu)
        if pdu["pduType"] == "PUSCH":
            from .pusch import map_pusch

            map_pusch(ctx, pdu, uplink_content(slot, pdu, seed))
        elif pdu["pduType"] == "PUCCH":
            from .pucch import map_pucch

            map_pucch(ctx, pdu, uplink_content(slot, pdu, seed))
        elif pdu["pduType"] == "SRS":
            from .srs import map_srs

            map_srs(ctx, pdu)
        elif pdu["pduType"] != "PRACH":  # which is not on this grid: see prach.py
            raise UnsupportedPdu(f"{pdu['pduType']} is not in the reference yet.")
    return ctx.grid


#: The fields of UCI in the order that numbers their filler, with the names each channel has for length and content.
UCI_FIELDS = {
    "PUSCH": {name: (f"{name}BitLength", f"{name}Payload") for name in ("harqAck", "csiPart1", "csiPart2", "otherHarqAck")},
    "PUCCH": {
        "harqAck": ("BitLenHarq", "harqPayload"), "csiPart1": ("BitLenCsiPart1", "csiPart1Payload"),
        "csiPart2": ("BitLenCsiPart2", "csiPart2Payload"), "sr": ("SrBitLen", "srPayload"),
        "lowPriorityHarq": ("BitLenLowPriorityHarq", "lowPriorityHarqPayload"),
    },
}


def uplink_content(slot: dict[str, Any], pdu: dict[str, Any], seed: int) -> dict[str, Any]:
    """The transport block of a PUSCH, as bytes, and each field of UCI, as bits. None where there is none."""
    at, kind = (seed, int(slot["SFN"]), int(slot["Slot"])), pdu["pduType"]
    index, out = int(pdu["pduIndex"]), {}
    if kind == "PUSCH":
        out["ulSch"] = None
        if pdu["ulSchPresent"]:
            entry = next((p for p in slot["txData"]["pdus"] if int(p["pduIndex"]) == index), {})
            # What was sent before has the filler of the first time.
            first = entry.get("repeats") or {"SFN": slot["SFN"], "Slot": slot["Slot"], "pduIndex": index}
            own = (seed, int(first["SFN"]), int(first["Slot"]), int(first["pduIndex"]))
            out["ulSch"] = bytes.fromhex(entry["payloadHex"]) if entry.get("payloadHex") else filler_payload(int(pdu["TBSize"]), *own)
    uci = pdu if kind == "PUCCH" else pdu.get("uci") or {}
    for part, (name, (length_field, content_field)) in enumerate(UCI_FIELDS[kind].items()):
        length, text = int(uci.get(length_field, 0)), uci.get(content_field)
        out[name] = None
        if name == "sr" and int(pdu["FormatType"]) <= 1:
            continue  # there a positive SR changes the signal and is no bit of its own
        if length:
            out[name] = np.array([int(b) for b in text], np.uint8) if text \
                else filler_bits(length, *at, index + 10000 * (part + 1))
            if len(out[name]) != length:
                raise ValueError(f"{name} is {len(out[name])} bits and should be {length}.")
    if uci.get("cgUciPayload"):
        out["cgUci"] = np.array([int(b) for b in uci["cgUciPayload"]], np.uint8)
    return out


def generate_slot(document: dict[str, Any], slot: dict[str, Any], *, seed: int = 0) -> np.ndarray:
    """The downlink of one entry of ``fapi.slots``: [port][symbol][subcarrier], complex128."""
    ctx = slot_context(document, slot, nof_transmit_ports(document))
    payloads = transport_blocks(document, slot, seed=seed)

    # An SS/PBCH block may go on in later slots of the subframe it starts in.
    for other in document["fapi"]["slots"]:
        if other is slot or 0 < slot["absoluteSlot"] - other["absoluteSlot"] <= int(slot["Slot"]) % 2**ctx.mu:
            for pdu in other["dlTti"]["pdus"]:
                if pdu["pduType"] == "SSB":
                    from .ssb import map_ssb

                    map_ssb(ctx, document, other, pdu)

    for pdu in slot["dlTti"]["pdus"]:
        kind = pdu["pduType"]
        if kind == "SSB":
            continue
        ctx.first_port = first_port(pdu)
        if kind == "PDCCH":
            from .pdcch import map_pdcch

            map_pdcch(ctx, pdu)
        elif kind == "PDSCH":
            from .pdsch import map_pdsch

            own = [payloads[key] for key in sorted(payloads) if key[0] == int(pdu["pduIndex"])]
            map_pdsch(ctx, pdu, own)
        elif kind == "CSI-RS":
            from .csi_rs import map_csi_rs

            map_csi_rs(ctx, pdu)
        elif kind == "PRS":
            from .prs import map_prs

            map_prs(ctx, pdu)
        else:
            raise UnsupportedPdu(f"{kind} is not in the reference yet.")
    return ctx.grid
