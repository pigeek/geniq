"""A PDSCH, as both ends of the link describe it.

The transmitter fills this in from the projection and the receiver from a DCI
plus what a UE holds semi-statically. It exists so that the translation into
ocudu's arguments — which resource blocks, which DMRS reference point, which sign
a power ratio has — is written once.

That also means a mistake here is invisible to a loopback: both ends would make
it. What checks this module is the spec-derived expectations in
``tests/test_pdsch_mapping.py`` and the independent reference implementation, not
our own round trip.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any

#: The cases of TS 38.211 §7.3.1.6, by the names the projection uses.
TRANS_TYPES = (
    "nonInterleavedOther",
    "nonInterleavedCommon",
    "interleavedCoreset0",
    "interleavedCommon",
    "interleavedOther",
)
#: PDSCH-to-DMRS EPRE ratio by CDM groups without data, TS 38.214 Table 4.1-1.
#: DMRS is that much stronger than the data of its own layer.
DMRS_BOOST_DB = {1: 0.0, 2: 3.0, 3: 4.77}
#: k_ref^RE by DMRS port and resourceElementOffset, TS 38.211 Table 7.4.1.2.2-1.
PTRS_RE_REF = {
    1: {0: (0, 2, 6, 8), 1: (2, 4, 8, 10), 2: (1, 3, 7, 9), 3: (3, 5, 9, 11)},
    2: {0: (0, 1, 6, 7), 1: (1, 6, 7, 0), 2: (2, 3, 8, 9), 3: (3, 8, 9, 2), 4: (4, 5, 10, 11), 5: (5, 10, 11, 4)},
}


@dataclass(frozen=True)
class RateMatchRegion:
    """REs a PDSCH must not use (TS 38.214 §5.1.4), in common resource blocks."""

    rb_start: int
    rb_size: int
    #: One character per symbol, first = symbol 0.
    symbols: str
    #: Twelve characters, first = subcarrier 0.
    re_mask: str = "1" * 12
    rb_step: int = 1

    @classmethod
    def rectangle(cls, rb_start: int, rb_end: int, symbol_start: int, symbol_end: int,
                  nof_symbols: int = 14) -> "RateMatchRegion":
        """Every RE of a block of RBs and symbols; both ends exclusive."""
        symbols = "".join("1" if symbol_start <= s < symbol_end else "0" for s in range(nof_symbols))
        return cls(rb_start, rb_end - rb_start, symbols)

    @property
    def rbs(self) -> range:
        return range(self.rb_start, self.rb_start + self.rb_size, self.rb_step)

    def overlaps(self, other: "RateMatchRegion") -> bool:
        def meet(a: str, b: str) -> bool:
            return any(x == y == "1" for x, y in zip(a, b))

        return (
            meet(self.symbols, other.symbols)
            and meet(self.re_mask, other.re_mask)
            and not set(self.rbs).isdisjoint(other.rbs)
        )


@dataclass(frozen=True)
class Ptrs:
    """PT-RS parameters, TS 38.211 §7.4.1.2.2."""

    time_density: int
    freq_density: int
    re_offset: int
    #: Associated DMRS port, for antenna port 1000 + this.
    port: int = 0
    #: PT-RS EPRE over PDSCH data EPRE, TS 38.214 Table 4.1-2.
    epre_ratio_db: float = 0.0


@dataclass(frozen=True)
class Codeword:
    modulation: str
    tbs_bytes: int
    #: Target code rate the MCS table gives; picks the LDPC base graph.
    target_code_rate: float
    rv: int = 0


@dataclass(frozen=True)
class PdschConfig:
    """A PDSCH as a UE knows it: the DCI's fields plus the cell's common config.

    Frozen so it can key the reference-grid cache — a blind receiver re-decodes
    the same PDSCH configuration across many slots.
    """

    #: Scrambling identity of the transport block, TS 38.211 §7.3.1.1. For SIB1
    #: this is SI-RNTI (0xFFFF).
    rnti: int
    #: dataScramblingIdentityPDSCH, or the cell identity when SIB1 is scheduled
    #: in a common search space.
    n_id: int
    #: First *common* resource block of the bandwidth part, counted from Point A.
    bwp_start_rb: int
    bwp_size_rb: int
    #: First VRB and count, matching the RIV the DCI carries.
    rb_start: int
    rb_size: int
    start_symbol_index: int
    nof_symbols: int
    modulation: str
    #: Transport block size in bytes, as the UE computes it from TS 38.214 §5.1.3.2.
    tbs_bytes: int
    target_code_rate: float
    rv: int = 0
    #: Codeword 1, above four layers.
    second_codeword: Codeword | None = None
    #: Allocation type 0: one entry per VRB of the bandwidth part, replacing
    #: ``rb_start``/``rb_size``. Empty for a contiguous allocation.
    vrb_mask: tuple[int, ...] = ()
    trans_type: str = "nonInterleavedOther"
    #: N_start^CORESET relative to the bandwidth part, and N_BWP,init^size. Only
    #: the common transmission types read them.
    coreset_start: int = 0
    initial_bwp_size: int = 0
    bundle_size: int = 2
    #: One character per symbol of the slot, most significant first.
    dmrs_symbol_mask: str = "00100000000000"
    dmrs_config_type: int = 1
    #: N_ID^{n_SCID}: whichever of scramblingID0 and scramblingID1 ``n_scid`` picks.
    scrambling_id: int = 0
    n_scid: bool = False
    nof_cdm_groups_without_data: int = 2
    #: DMRS ports p, for antenna ports 1000 + p. Layer i takes the i-th lowest.
    dmrs_ports: tuple[int, ...] = (0,)
    #: DMRS subcarrier 0 is CORESET#0's first RB rather than common RB 0.
    ref_point_prb0: bool = False
    #: TBS_LBRM in bits (TS 38.212 §5.4.2.1); None for ocudu's largest.
    tbs_lbrm_bits: int | None = None
    #: What the transmitter rate matched around. The two ends must agree: the
    #: codeword was mapped as if these REs did not exist, so reading them back as
    #: data shifts every coded bit after them.
    reserved: tuple[RateMatchRegion, ...] = ()
    ptrs: Ptrs | None = None
    #: PDSCH data EPRE over SSS EPRE, in dB.
    power_offset_db: float = 0.0
    cyclic_prefix: str = "normal"

    def __post_init__(self) -> None:
        if self.trans_type not in TRANS_TYPES:
            raise ValueError(f"Unknown PDSCH transmission type {self.trans_type!r}; expected one of {TRANS_TYPES}.")

    @classmethod
    def from_pdu(cls, pdu: dict[str, Any], *, first_crb: int = 0, **overrides: Any) -> "PdschConfig":
        """The projection's PDSCH PDU, field for field.

        The PDU counts resource blocks from the start of the carrier, so
        ``first_crb`` — the carrier's own first common resource block — is added
        to everything that has to be counted from Point A.
        """
        second = pdu.get("secondCodeword")
        ptrs = pdu.get("ptrs")
        type0 = int(pdu["resourceAlloc"]) == 0
        n_scid = int(pdu["SCID"])
        ports = int(pdu["dmrsPorts"])
        config_type = int(pdu["dmrsConfigType"])
        # Low-PAPR DMRS gives each CDM group a sequence of its own (TS 38.211 §7.4.1.1.1). ocudu has one for all
        # ports, so it can do group 0, which keeps its sequence, and group 1, which has that of the other n_SCID.
        cdm_groups = {p // 2 % (1 + config_type) for p in range(12) if ports >> p & 1}
        if pdu["lowPaprDmrs"] and cdm_groups != {0}:
            if cdm_groups != {1}:
                raise ValueError("ocudu has no low-PAPR DMRS, which is a sequence for each CDM group (OD-040).")
            n_scid = 1 - n_scid
        cfg = cls(
            rnti=int(pdu["RNTI"]),
            n_id=int(pdu["nIdPdsch"]),
            bwp_start_rb=first_crb + int(pdu["BWPStart"]),
            bwp_size_rb=int(pdu["BWPSize"]),
            rb_start=int(pdu["rbStart"]),
            rb_size=int(pdu["rbSize"]),
            start_symbol_index=int(pdu["StartSymbolIndex"]),
            nof_symbols=int(pdu["NrOfSymbols"]),
            modulation=str(pdu["modulation"]),
            tbs_bytes=int(pdu["TBSize"]) // 8,
            target_code_rate=float(pdu["targetCodeRate"]),
            rv=int(pdu["rvIndex"]),
            second_codeword=None if second is None else Codeword(
                modulation=str(second["modulation"]),
                tbs_bytes=int(second["TBSize"]) // 8,
                target_code_rate=float(second["targetCodeRate"]),
                rv=int(second["rvIndex"]),
            ),
            vrb_mask=() if not type0 else expand_rbgs(
                str(pdu["rbBitmap"]), int(pdu["rbgSize"]), first_crb + int(pdu["BWPStart"]), int(pdu["BWPSize"])
            ),
            trans_type=str(pdu["pdschTransType"]),
            coreset_start=int(pdu["coresetStartPoint"]),
            initial_bwp_size=int(pdu["initialDlBwpSize"]),
            bundle_size=int(pdu["VRBtoPRBBundleSize"]),
            dmrs_symbol_mask=str(pdu["dlDmrsSymbPos"]),
            dmrs_config_type=config_type,
            scrambling_id=int(pdu["dlDmrsScramblingId1" if n_scid else "dlDmrsScramblingId"]),
            n_scid=bool(n_scid),
            nof_cdm_groups_without_data=int(pdu["numDmrsCdmGrpsNoData"]),
            dmrs_ports=tuple(p for p in range(12) if ports >> p & 1),
            ref_point_prb0=bool(pdu["refPoint"]),
            tbs_lbrm_bits=int(pdu["tbsLbrm"]),
            reserved=tuple(
                RateMatchRegion(
                    rb_start=first_crb + int(r["rbStart"]), rb_size=int(r["rbSize"]), rb_step=int(r["rbStep"]),
                    re_mask=str(r["reMask"]), symbols=str(r["symbPos"]),
                )
                for r in pdu["rateMatchPatterns"]
            ),
            ptrs=None if ptrs is None else Ptrs(
                time_density=int(ptrs["PTRSTimeDensity"]),
                freq_density=int(ptrs["PTRSFreqDensity"]),
                re_offset=int(ptrs["PTRSReOffset"]),
                port=int(ptrs["PTRSPortIndex"]),
                epre_ratio_db=float(ptrs["PTRSEpreRatioDb"]),
            ),
            power_offset_db=float(pdu["powerControlOffsetSSDb"]),
            cyclic_prefix=str(pdu["CyclicPrefix"]),
        )
        return replace(cfg, **overrides) if overrides else cfg

    # ---- Geometry ----

    @property
    def nof_layers(self) -> int:
        return len(self.dmrs_ports)

    @property
    def codewords(self) -> tuple[Codeword, ...]:
        first = Codeword(self.modulation, self.tbs_bytes, self.target_code_rate, self.rv)
        return (first,) if self.second_codeword is None else (first, self.second_codeword)

    @property
    def dmrs_symbols(self) -> tuple[int, ...]:
        return tuple(i for i, bit in enumerate(self.dmrs_symbol_mask) if bit == "1")

    def _cdm_group(self, k: int) -> int:
        """The DMRS CDM group of a subcarrier, TS 38.211 Tables 7.4.1.1.2-1 and -2."""
        return k % 2 if self.dmrs_config_type == 1 else k % 6 // 2

    @property
    def own_cdm_groups(self) -> set[int]:
        return {port // 2 % (1 + self.dmrs_config_type) for port in self.dmrs_ports}

    @property
    def dmrs_re_mask(self) -> str:
        """Subcarriers of a resource block that this PDSCH's own DMRS uses."""
        return "".join("1" if self._cdm_group(k) in self.own_cdm_groups else "0" for k in range(12))

    @property
    def overwritten_dmrs_symbols(self) -> set[int]:
        """DMRS symbols with elements a reserved region takes, which leaves the PDSCH undecodable."""
        crbs, mask = set(self.crbs), self.dmrs_re_mask
        return {
            s
            for r in self.reserved
            if any(a == b == "1" for a, b in zip(r.re_mask, mask)) and not crbs.isdisjoint(r.rbs)
            for s in self.dmrs_symbols
            if r.symbols[s] == "1"
        }

    @property
    def vrbs(self) -> tuple[int, ...]:
        """One entry per VRB up to the last one used."""
        return self.vrb_mask or (0,) * self.rb_start + (1,) * self.rb_size

    @property
    def crbs(self) -> tuple[int, ...]:
        """Common resource blocks the allocation lands on, in VRB order.

        Data is mapped in this order (TS 38.211 §7.3.1.5); DMRS and PT-RS count
        the same blocks from the lowest up, so they need them sorted.
        """
        import ocudu_py

        return tuple(ocudu_py.pdsch_crbs(vrbs=list(self.vrbs), **self._mapping()))

    @property
    def ptrs_symbols(self) -> tuple[int, ...]:
        """Slot symbols carrying PT-RS, by the procedure of TS 38.211 §7.4.1.2.2.

        The spacing restarts from each DMRS occasion — from its second symbol when
        the occasion has two — so the result is not a plain stride through the slot.
        """
        if self.ptrs is None:
            return ()
        step = self.ptrs.time_density
        dmrs = [symbol - self.start_symbol_index for symbol in self.dmrs_symbols]
        out: list[int] = []
        reference, i = 0, 0
        while reference + i * step < self.nof_symbols:
            window = range(max(reference + (i - 1) * step + 1, reference), reference + i * step + 1)
            hits = [symbol for symbol in dmrs if symbol in window]
            if hits:
                reference, i = hits[0], 1
                if reference + 1 in dmrs:
                    reference += 1
                continue
            out.append(self.start_symbol_index + reference + i * step)
            i += 1
        return tuple(out)

    @property
    def ptrs_regions(self) -> tuple[RateMatchRegion, ...]:
        """The REs set aside for PT-RS, one region per resource block that has one."""
        if self.ptrs is None:
            return ()
        # Numbered from the lowest scheduled block up, whatever order the VRBs came in.
        crbs, density = sorted(self.crbs), self.ptrs.freq_density
        first = self.rnti % (len(crbs) % density or density)
        k_ref = PTRS_RE_REF[self.dmrs_config_type][self.ptrs.port][self.ptrs.re_offset]
        re_mask = "".join("1" if k == k_ref else "0" for k in range(12))
        symbols = "".join("1" if s in self.ptrs_symbols else "0" for s in range(len(self.dmrs_symbol_mask)))
        return tuple(RateMatchRegion(crb, 1, symbols, re_mask) for crb in crbs[first::density])

    @property
    def dmrs_boost_db(self) -> float:
        return DMRS_BOOST_DB[self.nof_cdm_groups_without_data]

    def _mapping(self) -> dict[str, Any]:
        start, size, coreset_start = self.bwp_start_rb, self.bwp_size_rb, self.coreset_start
        if self.ref_point_prb0 and coreset_start:
            # ocudu counts a PRB0 reference from the bandwidth part, the spec from
            # CORESET#0. Describing the PDSCH in a bandwidth part that *is*
            # CORESET#0 makes the two the same place.
            start, size, coreset_start = start + coreset_start, self.initial_bwp_size, 0
        return {
            "trans_type": self.trans_type,
            "bwp_start_rb": start,
            "bwp_size_rb": size,
            "coreset_start": coreset_start,
            "initial_bwp_size": self.initial_bwp_size,
            "bundle_size": self.bundle_size,
        }

    # ---- Into ocudu ----

    @property
    def _reserved_for_ocudu(self) -> list[RateMatchRegion]:
        """The reserved regions, less what makes no difference to this PDSCH.

        ocudu refuses any region with a DMRS symbol in it (OD-016). It may well have
        one: outside the PDSCH's blocks, or in the CDM groups that this PDSCH leaves
        to others, such as a CSI-RS. No data goes to either place anyway.
        """
        spare = set(range(self.nof_cdm_groups_without_data)) - self.own_cdm_groups
        crbs = set(self.crbs)
        out: list[RateMatchRegion] = []
        for region in self.reserved:
            if crbs.isdisjoint(region.rbs):
                continue
            on_dmrs = "".join("1" if s == d == "1" else "0" for s, d in zip(region.symbols, self.dmrs_symbol_mask))
            left = "".join(bit if self._cdm_group(k) not in spare else "0" for k, bit in enumerate(region.re_mask))
            if "1" not in on_dmrs or left == region.re_mask:
                out.append(region)
                continue
            others = "".join("1" if s > d else "0" for s, d in zip(region.symbols, on_dmrs))
            parts = (replace(region, symbols=others), replace(region, symbols=on_dmrs, re_mask=left))
            out.extend(part for part in parts if "1" in part.symbols and "1" in part.re_mask)
        return out

    def ocudu_args(self, payloads: list[bytes]) -> dict[str, Any]:
        """Keyword arguments for ``DownlinkProcessor.pdsch``.

        The two power ratios change sign on the way: ocudu's header documents them
        as PDSCH over SSS, but its processor applies ``-ratio``
        (OD-007 in ``docs/conformance/ocudu-deviations.md``).

        PT-RS is also handed over as a reserved region. ocudu shortens the codeword
        for it but maps data straight across it, then overwrites (OD-009).
        """
        import ocudu_py

        if len(payloads) != len(self.codewords):
            raise ValueError(f"{len(self.codewords)} codeword(s) need as many payloads, got {len(payloads)}.")
        ptrs_regions = self.ptrs_regions
        if any(mine.overlaps(other) for mine in ptrs_regions for other in self.reserved):
            raise ValueError(
                "PT-RS falls on resource elements that are not available for this PDSCH. The specification "
                "leaves PT-RS out there; ocudu would write it over whatever they carry (OD-009)."
            )
        lbrm = ocudu_py.TBS_LBRM_MAX_BITS if self.tbs_lbrm_bits is None else self.tbs_lbrm_bits
        return {
            "cyclic_prefix": self.cyclic_prefix,
            "rnti": self.rnti,
            "vrbs": list(self.vrbs),
            **self._mapping(),
            "start_symbol_index": self.start_symbol_index,
            "nof_symbols": self.nof_symbols,
            "codewords": [
                (cw.modulation, cw.rv, cw.target_code_rate, list(payload))
                for cw, payload in zip(self.codewords, payloads)
            ],
            "n_id": self.n_id,
            "dmrs_symbol_mask": self.dmrs_symbol_mask,
            "dmrs_config_type": self.dmrs_config_type,
            "scrambling_id": self.scrambling_id,
            "n_scid": self.n_scid,
            "nof_cdm_groups_without_data": self.nof_cdm_groups_without_data,
            "dmrs_ports": list(self.dmrs_ports),
            "ref_point_prb0": self.ref_point_prb0,
            "ratio_pdsch_dmrs_to_sss_db": -(self.power_offset_db + self.dmrs_boost_db),
            "ratio_pdsch_data_to_sss_db": -self.power_offset_db,
            "tbs_lbrm_bits": lbrm,
            "reserved": [
                (r.rb_start, r.rb_start + r.rb_size, r.rb_step, r.re_mask, r.symbols)
                for r in (*self._reserved_for_ocudu, *ptrs_regions)
            ],
            "ptrs": None if self.ptrs is None else (
                self.ptrs.time_density, self.ptrs.freq_density, self.ptrs.re_offset, self.ptrs.epre_ratio_db
            ),
        }


def expand_rbgs(bitmap: str, rbg_size: int, bwp_start_crb: int, bwp_size: int) -> tuple[int, ...]:
    """Allocation type 0's RBG bitmap as one entry per VRB (TS 38.214 §5.1.2.2.1).

    Resource block groups sit on the common grid, so the first one is short by
    however far the bandwidth part starts into it.
    """
    return tuple(
        int(bitmap[(bwp_start_crb % rbg_size + vrb) // rbg_size]) for vrb in range(bwp_size)
    )
