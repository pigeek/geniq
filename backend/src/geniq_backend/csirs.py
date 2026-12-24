"""CSI-RS as the projection describes it, and as ocudu takes it (TS 38.211 §7.4.1.5)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

#: By row of TS 38.211 Table 7.4.1.5.3-1: ports, CDM type, densities, bits of the frequency allocation, how
#: many of them are set, subcarriers from one bit to the next, and symbols from l0 and from l1.
ROWS: dict[int, tuple[int, str, tuple[str, ...], int, int, int, int, int]] = {}
_HALF = ("one", "dot5-even", "dot5-odd")
for _row, *_rest in (
    (1, 1, "noCDM", ("three",), 4, 1, 1, 1, 0),
    (2, 1, "noCDM", _HALF, 12, 1, 1, 1, 0),
    (3, 2, "fd-CDM2", _HALF, 6, 1, 2, 1, 0),
    (4, 4, "fd-CDM2", ("one",), 3, 1, 4, 1, 0),
    (5, 4, "fd-CDM2", ("one",), 6, 1, 2, 2, 0),
    (6, 8, "fd-CDM2", ("one",), 6, 4, 2, 1, 0),
    (7, 8, "fd-CDM2", ("one",), 6, 2, 2, 2, 0),
    (8, 8, "cdm4-FD2-TD2", ("one",), 6, 2, 2, 2, 0),
    (9, 12, "fd-CDM2", ("one",), 6, 6, 2, 1, 0),
    (10, 12, "cdm4-FD2-TD2", ("one",), 6, 3, 2, 2, 0),
    (11, 16, "fd-CDM2", _HALF, 6, 4, 2, 2, 0),
    (12, 16, "cdm4-FD2-TD2", _HALF, 6, 4, 2, 2, 0),
    (13, 24, "fd-CDM2", _HALF, 6, 3, 2, 2, 2),
    (14, 24, "cdm4-FD2-TD2", _HALF, 6, 3, 2, 2, 2),
    (15, 24, "cdm8-FD2-TD4", _HALF, 6, 3, 2, 4, 0),
    (16, 32, "fd-CDM2", _HALF, 6, 4, 2, 2, 2),
    (17, 32, "cdm4-FD2-TD2", _HALF, 6, 4, 2, 2, 2),
    (18, 32, "cdm8-FD2-TD4", _HALF, 6, 4, 2, 4, 0),
):
    ROWS[_row] = tuple(_rest)  # type: ignore[assignment]

CDM_SIZE = {"noCDM": 1, "fd-CDM2": 2, "cdm4-FD2-TD2": 4, "cdm8-FD2-TD4": 8}
CSI_TYPES = ("NZP", "ZP", "TRS")


def transmit_ports(pdu: dict[str, Any]) -> int:
    """Transmit ports up to the last one a downlink PDU uses: it has one per PDSCH layer or CSI-RS port."""
    if pdu["pduType"] == "PDSCH":
        return int(pdu["firstTxPort"]) + int(pdu["nrOfLayers"])
    if pdu["pduType"] == "CSI-RS" and pdu["CSIType"] != "ZP":
        return ROWS[int(pdu["Row"])][0]
    return 1


def port_amplitude(pdu: dict[str, Any]) -> float:
    """Amplitude of one port: the ports of a CDM group share the EPRE of their resource elements."""
    return 10 ** (float(pdu["powerControlOffsetSSDb"]) / 20) / math.sqrt(CDM_SIZE[str(pdu["CDMType"])])


@dataclass(frozen=True)
class CsiRsConfig:
    """One non-zero-power resource, in common resource blocks."""

    row: int
    start_rb: int
    nof_rb: int
    k_indexes: tuple[int, ...]
    symbol_l0: int
    symbol_l1: int
    cdm_type: str
    density: str
    scrambling_id: int
    amplitude: float
    cyclic_prefix: str

    @classmethod
    def from_pdu(cls, pdu: dict[str, Any], *, first_crb: int = 0) -> "CsiRsConfig | None":
        if pdu["CSIType"] == "ZP":
            return None
        row = int(pdu["Row"])
        step = ROWS[row][5]
        return cls(
            row=row,
            start_rb=first_crb + int(pdu["StartRB"]),
            nof_rb=int(pdu["NrOfRBs"]),
            k_indexes=tuple(step * i for i, bit in enumerate(pdu["FreqDomain"]) if bit == "1"),
            symbol_l0=int(pdu["SymbL0"]),
            symbol_l1=int(pdu["SymbL1"]),
            cdm_type=str(pdu["CDMType"]),
            density=str(pdu["FreqDensity"]),
            scrambling_id=int(pdu["ScrambId"]),
            amplitude=port_amplitude(pdu),
            cyclic_prefix=str(pdu["CyclicPrefix"]),
        )

    def ocudu_args(self) -> dict[str, Any]:
        return {**self.__dict__, "k_indexes": list(self.k_indexes)}
