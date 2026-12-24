"""Projection to resource grids.

Walks the document's per-slot DL_TTI PDUs and hands each one to the matching
ocudu processor. Nothing here computes a 3GPP quantity: occasion expansion
already happened in the editor, and encoding, scrambling, DMRS placement and
modulation are ocudu's. This module's whole job is to route fields and to be
explicit about the two places where the projection does not fully determine the
signal — transport block contents, and the MIB.
"""

from __future__ import annotations

import hashlib
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any, Iterator

import numpy as np

from ..coreset import CoresetConfig
from ..document import WaveformDocument
from ..pdsch import PdschConfig
from ..csirs import CsiRsConfig, transmit_ports
from ..validate import ProjectionError, raise_for_errors
from .mib import FR2_2_START_HZ, FR2_START_HZ, Mib, MibError, build_mib, coreset0_band, solve_pdcch_config_sib1

#: SS/PBCH occupies 20 resource blocks, TS 38.211 §7.4.3.1.
SSB_NUM_RB = 20
#: ocudu's grids, bandwidth parts and allocations all stop here, counted from
#: Point A (`MAX_NOF_PRBS`).
OCUDU_MAX_CRB = 275
#: ocudu's widest subcarrier spacing is 240 kHz.
OCUDU_MAX_MU = 4
#: Longest DCI payload whose polar coding ocudu gets right; the specification has up to 140 bits (OD-012).
OCUDU_MAX_DCI_BITS = 128


class GenerationError(RuntimeError):
    """A projection that cannot be turned into a signal."""


class EngineRefusal(GenerationError):
    """A legal configuration that ocudu, the engine behind this backend, declines.

    Kept apart from :class:`GenerationError` because it says nothing about the
    waveform: the specification allows it and another generator may build it.
    """


@dataclass
class GeneratedSlot:
    """One slot's resource grid, plus what went into it."""

    sfn: int
    slot: int
    absolute_slot: int
    direction: str
    #: (ports, symbols, subcarriers), complex64.
    grid: np.ndarray
    #: Transport blocks actually transmitted, keyed by PDSCH pduIndex. The
    #: receiver test compares against these, so they must be what was encoded
    #: rather than what was requested.
    transport_blocks: dict[int, bytes] = field(default_factory=dict)
    #: The same for codeword 1, where a PDSCH has more than four layers.
    second_transport_blocks: dict[int, bytes] = field(default_factory=dict)
    #: PDSCH indices whose transport block cannot be recovered, because an
    #: overlay overwrites resource elements the encoder needed. Generation still
    #: proceeds — the waveform is useful for spectrum work — but the collision is
    #: recorded rather than left for a receiver to discover.
    undecodable: set[int] = field(default_factory=set)
    mibs: list[Mib] = field(default_factory=list)

    @property
    def key(self) -> tuple[int, int]:
        return (self.sfn, self.slot)


def _ocudu():
    try:
        import ocudu_py
    except ImportError as exc:  # pragma: no cover - environment-dependent
        raise GenerationError(
            "Generating a signal needs the ocudu_py extension. See backend/README.md."
        ) from exc
    return ocudu_py


def deterministic_payload(tb_size_bits: int, *, seed: int, sfn: int, slot: int, pdu_index: int) -> bytes:
    """Filler for a transport block the document leaves unspecified.

    ``payloadHex: null`` means "the generator chooses". It must still choose
    *reproducibly*: the pcap and IQ artifacts are compared against each other
    and regenerated across runs, and random filler would make every comparison
    fail for reasons that have nothing to do with the signal. Deriving the bytes
    from the slot's own coordinates also means one slot's payload cannot depend
    on how many slots were generated before it.
    """
    if tb_size_bits % 8:
        raise GenerationError(f"Transport block of {tb_size_bits} bits is not a whole number of bytes.")
    nbytes = tb_size_bits // 8
    out = bytearray()
    counter = 0
    while len(out) < nbytes:
        digest = hashlib.sha256(f"{seed}:{sfn}:{slot}:{pdu_index}:{counter}".encode()).digest()
        out.extend(digest)
        counter += 1
    return bytes(out[:nbytes])


def _next_power_of_two(value: int) -> int:
    return 1 << (value - 1).bit_length()


def dft_size_for(n_rb: int) -> int:
    """Smallest power-of-two DFT that holds the carrier.

    Oversampling beyond the occupied bandwidth is harmless — the extra bins are
    zero — and a power of two keeps every FFT in the receiver on the fast path.
    """
    return max(128, _next_power_of_two(n_rb * 12))


class GridGenerator:
    """Turns a document's slots into resource grids."""

    def __init__(self, doc: WaveformDocument, *, seed: int = 0, nof_ports: int | None = None) -> None:
        self.doc = doc
        self.seed = seed
        self.warnings: list[str] = []

        cell = doc.cell_config
        self.n_rb = int(cell["carrierBandwidthRb"])
        self.mu = int(cell["mu"])
        self.scs_khz = int(cell["SubcarrierSpacing"])
        self.cyclic_prefix = str(cell["CyclicPrefix"])
        self.nof_symbols = 12 if self.cyclic_prefix == "extended" else 14
        self.nof_subc = self.n_rb * 12
        #: The carrier's first common resource block. DMRS sequences, PRB bundles
        #: and CORESET groups all count from Point A, so ocudu is given a grid that
        #: starts there and the carrier is cut out of it afterwards.
        self.first_crb = int(cell["offsetToCarrier"])

        # Before anything reaches ocudu. Its processors assert rather than throw,
        # so an out-of-range value from a hand-edited document would abort the
        # interpreter instead of naming the field that is wrong.
        try:
            self.warnings.extend(str(w) for w in raise_for_errors(doc.fapi))
        except ProjectionError as exc:
            raise GenerationError(str(exc)) from exc

        # Transmit ports: up to the last one with a layer of a PDSCH or a port of a
        # CSI-RS. Each has a port of its own, so there is nothing to precode.
        self.nof_ports = nof_ports or max(
            (transmit_ports(pdu) for slot in doc.slots for pdu in slot["dlTti"]["pdus"]), default=1
        )

        if self.mu > OCUDU_MAX_MU:
            raise EngineRefusal(f"ocudu has no subcarrier spacing of {self.scs_khz} kHz (OD-003).")
        if self.first_crb + self.n_rb > OCUDU_MAX_CRB:
            raise EngineRefusal(
                f"The carrier ends at common resource block {self.first_crb + self.n_rb}, and ocudu's grids "
                f"stop at {OCUDU_MAX_CRB} from Point A. Move Point A closer to the carrier to generate with ocudu."
            )

        self._ocudu_py = _ocudu()
        self._processor = self._ocudu_py.DownlinkProcessor()
        self._mib_config = self._resolve_mib_config()

    # ---- MIB ----

    def _resolve_mib_config(self) -> dict[str, Any] | None:
        """Work out the MIB contents once, up front.

        Doing it here rather than per SSB means a configuration a UE could not
        follow is reported before a single sample is generated, instead of after
        a full waveform has been written.
        """
        ssb = self.doc.cell_config.get("ssbConfig")
        if not ssb or not ssb.get("enabled"):
            return None

        si = self.doc.waveform.get("si", {})
        sib1 = si.get("sib1", {}) if isinstance(si, dict) else {}
        if not sib1.get("enabled"):
            sib1 = {}
        coreset0 = sib1.get("coreset0") or {}
        ss0 = sib1.get("searchSpace0") or {}

        if sib1 and self.doc.centre_frequency_hz >= FR2_2_START_HZ:
            raise EngineRefusal("ocudu's MIB cannot say where SIB1 is above 52.6 GHz: it has no Table 13-10A (OD-036).")

        band = coreset0_band(self.doc.centre_frequency_hz)
        k_ssb = int(ssb.get("SsbSubcarrierOffset", 0))

        if not coreset0 or not ss0:
            # No SI authored: the MIB still has to say something, and a
            # pdcch-ConfigSIB1 of zero is the conventional "no SIB1 here".
            self.warnings.append(
                "No SIB1 configuration in the document; the MIB will carry pdcch-ConfigSIB1 = 0 "
                "and a receiver will find no SIB1."
            )
            return {"pdcch_config_sib1": 0, "band": band, "k_ssb": k_ssb, "solved": None}

        try:
            solved = solve_pdcch_config_sib1(
                band=band,
                ssb_scs_khz=int(ssb.get("ssbSubcarrierSpacing", self.scs_khz)),
                pdcch_scs_khz=self.scs_khz,
                k_ssb=k_ssb,
                n_rb_coreset=int(coreset0.get("nRb", 0)),
                n_symb_coreset=int(coreset0.get("nSymb", 0)),
                multiplexing_pattern=coreset0.get("muxPattern"),
                rb_offset=coreset0.get("rbOffset"),
                o=ss0.get("O"),
                m=ss0.get("M"),
                sets_per_slot=ss0.get("nSlots"),
                first_symbol=ss0.get("firstSymbol"),
                is_fr2=self.doc.centre_frequency_hz >= FR2_START_HZ,
            )
        except MibError as exc:
            # Not fatal: a waveform without a followable SIB1 is still a valid
            # thing to generate and measure. It just cannot be blind-decoded,
            # and saying so beats emitting a MIB that points somewhere wrong.
            self.warnings.append(f"{exc} Generating with pdcch-ConfigSIB1 = 0.")
            return {"pdcch_config_sib1": 0, "band": band, "k_ssb": k_ssb, "solved": None}

        return {"pdcch_config_sib1": solved.byte, "band": band, "k_ssb": k_ssb, "solved": solved}

    @property
    def pdcch_config_sib1(self) -> "PdcchConfigSib1 | None":  # noqa: F821 - documented in mib.py
        """The solved CORESET#0 / SearchSpace#0 pair, if there is one."""
        return self._mib_config["solved"] if self._mib_config else None

    # ---- Per-slot generation ----

    def generate_slot(self, slot: dict[str, Any]) -> GeneratedSlot:
        grid = self._ocudu_py.ResourceGrid(
            nof_ports=self.nof_ports,
            nof_symbols=self.nof_symbols,
            nof_subc=self.first_crb * 12 + self.nof_subc,
        )
        sfn, slot_index = int(slot["SFN"]), int(slot["Slot"])
        out = GeneratedSlot(
            sfn=sfn,
            slot=slot_index,
            absolute_slot=int(slot.get("absoluteSlot", slot_index)),
            direction=str(slot.get("direction", "D")),
            grid=np.zeros((self.nof_ports, self.nof_symbols, self.nof_subc), dtype=np.complex64),
        )

        tx_data = {
            (int(p["pduIndex"]), int(p["CwIndex"])): p for p in slot.get("txData", {}).get("pdus", [])
        }

        # Draw order matters: PDCCH and reference signals paint over PDSCH, the
        # same priority the editor draws with (see `drawOrder` in types.ts).
        pdus = slot.get("dlTti", {}).get("pdus", [])
        for pdu in [p for p in pdus if p["pduType"] == "PDSCH"]:
            self._pdsch(grid, out, pdu, tx_data)
        for pdu in [p for p in pdus if p["pduType"] == "CSI-RS"]:
            self._csi_rs(grid, out, pdu)
        for pdu in [p for p in pdus if p["pduType"] == "PRS"]:
            self._prs(grid, out, pdu)
        for pdu in [p for p in pdus if p["pduType"] == "PDCCH"]:
            self._pdcch(grid, out, pdu)
        for pdu in [p for p in pdus if p["pduType"] == "SSB"]:
            self._ssb(grid, out, pdu)

        # Uplink PDUs are counted alongside downlink ones: dropping PUSCH without
        # a word would look like the generator working, since a downlink-only
        # artifact is a perfectly plausible output.
        ul_pdus = slot.get("ulTti", {}).get("pdus", [])
        for kind in sorted({p["pduType"] for p in ul_pdus}):
            # Silently skipping would produce a waveform missing a channel the
            # user placed, which looks like a generator bug rather than a gap.
            self.warnings.append(
                f"Slot {sfn}.{slot_index}: {kind} is in the projection but the backend does not generate it yet; "
                "it is absent from the signal."
            )

        out.grid = grid.to_numpy()[:, :, self.first_crb * 12 :]
        return out

    def generate(self) -> Iterator[GeneratedSlot]:
        for slot in self.doc.slots:
            yield self.generate_slot(slot)

    # ---- Channels ----

    def _ssb(self, grid, out: GeneratedSlot, pdu: dict[str, Any]) -> None:
        ssb_cfg = self.doc.cell_config.get("ssbConfig") or {}
        ssb_scs = int(pdu["ssbSubcarrierSpacing"])
        block_index = int(pdu["SsbBlockIndex"])
        case = str(ssb_cfg.get("ssbCase", "C")).replace("case ", "")
        position_qcl = ssb_cfg.get("ssbPositionQcl")
        if position_qcl is not None and int(ssb_cfg["Lmax"]) != 64:
            raise EngineRefusal(
                f"Slot {out.sfn}.{out.slot}: the SSB is one of shared spectrum, and ocudu's PBCH has no room for the "
                "index of 10 or 20 candidates (OD-045)."
            )
        # Both are legal, and need a grid and samples of their own next to the carrier's, which `tx/` makes.
        if ssb_scs != self.scs_khz:
            raise EngineRefusal(
                f"Slot {out.sfn}.{out.slot}: the SSB has {ssb_scs} kHz subcarriers on a {self.scs_khz} kHz carrier, "
                "and ocudu has one grid for both (OD-037)."
            )
        if self.doc.centre_frequency_hz < FR2_START_HZ and int(pdu["SsbSubcarrierOffset"]) * 15 % self.scs_khz:
            # ocudu rounds it down without a word, which is another SSB.
            raise EngineRefusal(
                f"Slot {out.sfn}.{out.slot}: k_SSB = {pdu['SsbSubcarrierOffset']} puts the SSB between two subcarriers "
                "of the carrier, and ocudu would move it to the lower one (OD-037)."
            )

        # An SSB of RedCap devices' own says that there is no SIB1, by a k_SSB that is no place.
        said = pdu.get("MibSubcarrierOffset")
        if said is not None and int(ssb_cfg["Lmax"]) != 64 and int(said) >> 4 != int(pdu["SsbSubcarrierOffset"]) >> 4:
            raise EngineRefusal(
                f"Slot {out.sfn}.{out.slot}: the SSB is at k_SSB = {pdu['SsbSubcarrierOffset']} and its PBCH says {said}. "
                "ocudu has one number for both, and takes the fifth bit of PBCH from the place (OD-049)."
            )
        if said is not None:
            k_ssb, pdcch_config_sib1 = int(said), 0
        elif self._mib_config:
            k_ssb, pdcch_config_sib1 = int(self._mib_config["k_ssb"]), int(self._mib_config["pdcch_config_sib1"])
        else:
            k_ssb, pdcch_config_sib1 = 0, 0

        mib = build_mib(
            sfn=out.sfn,
            ssb_block_index=block_index,
            # In shared spectrum above 52.6 GHz the field says scs15or60 for 32 blocks (TS 38.213 Table 4.1-2).
            scs_common_khz=60 if position_qcl is not None and int(position_qcl) == 32 else self.scs_khz,
            k_ssb=k_ssb,
            pdcch_config_sib1=pdcch_config_sib1,
            dmrs_typea_position=int(self.doc.cell_config["dmrsTypeAPosition"]),
            # A half-frame flag of 1 means the block is in the second 5 ms.
            half_radio_frame=(out.slot >= (10 * (2**self.mu)) // 2),
        )
        out.mibs.append(mib)

        with self._engine(f"Slot {out.sfn}.{out.slot} SSB {block_index}"):
            self._processor.ssb(
                grid=grid,
                sfn=out.sfn,
                slot_index=out.slot,
                numerology=self.mu,
                pci=int(pdu["PhysCellId"]),
                beta_pss_db=float(pdu.get("BetaPssDb", 0.0)),
                ssb_idx=block_index,
                l_max=int(ssb_cfg["Lmax"]),
                common_scs_khz=self.scs_khz,
                subcarrier_offset=int(pdu.get("SsbSubcarrierOffset", 0)),
                offset_to_point_a=int(pdu["ssbOffsetPointA"]),
                pattern_case=case,
                mib_payload=list(mib.bits),
                ports=list(range(self.nof_ports)),
                cell_bandwidth_prb=self.first_crb + self.n_rb,
            )

    @staticmethod
    @contextmanager
    def _engine(what: str) -> Iterator[None]:
        """Name the PDU when ocudu, or our translation into its terms, declines it."""
        try:
            yield
        except ValueError as exc:
            raise EngineRefusal(f"{what}: {exc}") from exc

    def _pdcch(self, grid, out: GeneratedSlot, pdu: dict[str, Any]) -> None:
        where = f"Slot {out.sfn}.{out.slot} PDCCH"
        if pdu["precoderGranularity"] == "allContiguousRBs":
            raise EngineRefusal(f"{where}: ocudu sends DMRS only where the PDCCH is, not in all contiguous blocks (OD-011).")
        for dci in pdu.get("dci", []):
            if "pn23Start" in dci:
                raise EngineRefusal(f"{where}: ocudu always encodes a DCI, and this one is test bits without coding (OD-047).")
            length = len(dci["Payload"])
            # With its CRC, a DCI may fill the coded bits exactly; ocudu then reads out of bounds.
            if length > OCUDU_MAX_DCI_BITS or length + 24 == 108 * int(dci["AggregationLevel"]):
                raise EngineRefusal(
                    f"{where}: ocudu cannot encode a DCI of {length} bits at aggregation level "
                    f"{dci['AggregationLevel']} (OD-012)."
                )
        for dci in pdu.get("dci", []):
            power = float(dci["powerControlOffsetSSDb"])
            with self._engine(f"Slot {out.sfn}.{out.slot} PDCCH for RNTI {int(dci['RNTI'])}"):
                self._processor.pdcch(
                    grid=grid,
                    sfn=out.sfn,
                    slot_index=out.slot,
                    numerology=self.mu,
                    **CoresetConfig.from_pdu(pdu, dci, first_crb=self.first_crb).ocudu_args(),
                    rnti=int(dci["RNTI"]),
                    cce_index=int(dci["CceIndex"]),
                    aggregation_level=int(dci["AggregationLevel"]),
                    dmrs_power_offset_db=power,
                    data_power_offset_db=power,
                    payload_bits=str(dci["Payload"]),
                )

    def _csi_rs(self, grid, out: GeneratedSlot, pdu: dict[str, Any]) -> None:
        cfg = CsiRsConfig.from_pdu(pdu, first_crb=self.first_crb)
        if cfg is None:  # zero power: it only keeps PDSCH away
            return
        with self._engine(f"Slot {out.sfn}.{out.slot} CSI-RS"):
            self._processor.csi_rs(
                grid=grid, sfn=out.sfn, slot_index=out.slot, numerology=self.mu, **cfg.ocudu_args()
            )

    def _prs(self, grid, out: GeneratedSlot, pdu: dict[str, Any]) -> None:
        where = f"Slot {out.sfn}.{out.slot} PRS"
        start, length = int(pdu["StartSymbolIndex"]), int(pdu["NrOfSymbols"])
        if "0" in pdu["symbPos"][start : start + length]:
            raise EngineRefusal(f"{where}: ocudu sends PRS on every symbol, also where an SSB of the cell is (OD-014).")
        with self._engine(where):
            self._processor.prs(
                grid=grid,
                sfn=out.sfn,
                slot_index=out.slot,
                numerology=self.mu,
                cyclic_prefix=self.cyclic_prefix,
                start_rb=self.first_crb + int(pdu["StartRB"]),
                nof_rb=int(pdu["NrOfRBs"]),
                sequence_id=int(pdu["SequenceId"]),
                comb_size=int(pdu["CombSize"]),
                comb_offset=int(pdu["CombOffset"]),
                start_symbol=start,
                nof_symbols=length,
                power_offset_db=float(pdu["powerControlOffsetSSDb"]),
            )

    def _payload(self, out: GeneratedSlot, pdu_index: int, codeword: int, tb_size_bits: int, tx_data) -> bytes:
        """The authored transport block, or reproducible filler where there is none."""
        entry = tx_data.get((pdu_index, codeword))
        payload_hex = entry.get("payloadHex") if entry else None
        if not payload_hex:
            # Codeword 1 needs its own bytes: two equal codewords would hide a swap.
            return deterministic_payload(
                tb_size_bits, seed=self.seed, sfn=out.sfn, slot=out.slot, pdu_index=pdu_index + 1000 * codeword
            )
        payload = bytes.fromhex(payload_hex)
        if len(payload) != tb_size_bits // 8:
            raise GenerationError(
                f"Slot {out.sfn}.{out.slot} PDSCH {pdu_index}: TX_Data carries {len(payload)} bytes "
                f"but the PDU declares a {tb_size_bits // 8}-byte transport block."
            )
        return payload

    def _pdsch(self, grid, out: GeneratedSlot, pdu: dict[str, Any], tx_data: dict[tuple[int, int], Any]) -> None:
        pdu_index = int(pdu["pduIndex"])
        if "pn23Start" in pdu:
            raise EngineRefusal(
                f"Slot {out.sfn}.{out.slot} PDSCH {pdu_index}: ocudu always encodes a transport block, "
                "and this PDSCH has test bits without coding (OD-047)."
            )
        with self._engine(f"Slot {out.sfn}.{out.slot} PDSCH {pdu_index}"):
            cfg = PdschConfig.from_pdu(pdu, first_crb=self.first_crb)

        payloads = [
            self._payload(out, pdu_index, i, 8 * cw.tbs_bytes, tx_data) for i, cw in enumerate(cfg.codewords)
        ]
        out.transport_blocks[pdu_index] = payloads[0]
        if len(payloads) == 2:
            out.second_transport_blocks[pdu_index] = payloads[1]

        # The projection already lists what this PDSCH maps around. DMRS cannot be
        # mapped around: it has to be transmitted, so a region over it makes the
        # PDSCH unschedulable rather than merely inefficient (TS 38.214 §5.1.4).
        # The waveform still has value for spectrum work, so it is generated, and
        # reported as something no receiver can decode.
        colliding = cfg.overwritten_dmrs_symbols
        if colliding:
            self.warnings.append(
                f"Slot {out.sfn}.{out.slot}: PDSCH {pdu_index} has its DMRS overwritten by an overlay on "
                f"symbol(s) {sorted(colliding)}. No receiver can decode this transport block; a scheduler "
                "would not place PDSCH across the SS/PBCH block or a CORESET here."
            )
            out.undecodable.add(pdu_index)
            cfg = replace(cfg, reserved=())

        # ocudu writes every port of the elements it maps to, so a PDSCH that shares
        # them with another device's gets a grid of its own.
        first, layers = int(pdu["firstTxPort"]), int(pdu["nrOfLayers"])
        target = grid if first == 0 else self._ocudu_py.ResourceGrid(
            nof_ports=layers, nof_symbols=self.nof_symbols, nof_subc=self.first_crb * 12 + self.nof_subc
        )
        with self._engine(f"Slot {out.sfn}.{out.slot} PDSCH {pdu_index}"):
            self._processor.pdsch(
                grid=target,
                sfn=out.sfn,
                slot_index=out.slot,
                numerology=self.mu,
                **cfg.ocudu_args(payloads),
            )
        if target is not grid:
            whole = grid.to_numpy()
            whole[first : first + layers] += target.to_numpy()
            grid.from_numpy(whole)
