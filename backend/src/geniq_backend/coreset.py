"""A CORESET, as both ends of the link describe it.

The transmitter reads it from the projection and the receiver from the MIB or RRC.
The translation into ocudu's arguments is here so that it is written once; like
:mod:`.pdsch`, that puts a mistake here out of reach of a loopback test.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

#: TS 38.211 §7.3.2.2: a CCE is six REGs.
NOF_REG_PER_CCE = 6


@dataclass(frozen=True)
class CoresetConfig:
    """A CORESET and the search space over it, as the MIB resolves them.

    Frozen so it can key the reference-DM-RS cache; a blind search re-renders the
    same CORESET for every candidate it tries.
    """

    bwp_start_rb: int
    bwp_size_rb: int
    start_symbol_index: int
    duration: int
    #: One of ``"coreset0"``, ``"nonInterleaved"`` or ``"interleaved"``
    #: (TS 38.211 §7.3.2.2).
    cce_to_reg_mapping: str = "coreset0"
    #: n_shift. For CORESET#0 the spec fixes it to the cell identity.
    shift_index: int = 0
    #: TS 38.331 ``frequencyDomainResources``: one bit per group of six RBs.
    #: Used by both the non-interleaved and the general interleaved mappings.
    frequency_resources: tuple[int, ...] = ()
    #: reg-BundleSize (L) and interleaverSize (R) — the general interleaved
    #: mapping only. CORESET#0 fixes them at 6 and 2.
    reg_bundle_size: int = 6
    interleaver_size: int = 2
    #: pdcch-DMRS-ScramblingID, or the cell identity in a common search space.
    n_id_dmrs: int = 0
    #: The scrambling identity for the coded bits, TS 38.211 §7.3.2.3.
    n_id_data: int = 0
    #: n_RNTI, zero in a common search space.
    n_rnti: int = 0
    cyclic_prefix: str = "normal"

    @classmethod
    def from_pdu(cls, pdu: dict[str, Any], dci: dict[str, Any], *, first_crb: int = 0) -> "CoresetConfig":
        """The projection's PDCCH PDU and one of its DCIs, field for field.

        ``frequencyDomainResources`` counts groups of six RBs from the first common
        resource block that is a multiple of six (TS 38.213 §10.1); ocudu's mapping
        counts them from the start of the bandwidth part. Starting the bandwidth
        part there makes the two agree (OD-008). CORESET#0 is exempt: the MIB places
        it on whatever block it likes, and its groups count from there.
        """
        start = first_crb + int(pdu["BWPStart"])
        groups = [int(bit) for bit in str(pdu["FreqDomainResource"])]
        is_coreset0 = str(pdu["CoreSetType"]) == "coreset0"
        if is_coreset0:
            size = 6 * sum(groups)
        else:
            aligned = -(-start // 6) * 6
            size = int(pdu["BWPSize"]) - (aligned - start)
            start = aligned
        return cls(
            bwp_start_rb=start,
            bwp_size_rb=size,
            start_symbol_index=int(pdu["StartSymbolIndex"]),
            duration=int(pdu["DurationSymbols"]),
            cce_to_reg_mapping="coreset0" if is_coreset0 else str(pdu["CceRegMappingType"]),
            shift_index=int(pdu["ShiftIndex"]),
            frequency_resources=tuple(groups[: size // 6]),
            reg_bundle_size=int(pdu["RegBundleSize"]),
            interleaver_size=int(pdu["InterleaverSize"]),
            n_id_dmrs=int(pdu["dmrsScramblingId"]),
            n_id_data=int(dci["ScramblingId"]),
            n_rnti=int(dci["ScramblingRNTI"]),
            cyclic_prefix=str(pdu["CyclicPrefix"]),
        )

    def ocudu_args(self) -> dict[str, Any]:
        """The CORESET half of the arguments ``DownlinkProcessor.pdcch`` takes."""
        # ocudu's validator sizes every CORESET from the bitmap, even CORESET#0,
        # whose mapping takes its bandwidth from the bandwidth part instead.
        groups = self.frequency_resources or (1,) * (self.bwp_size_rb // 6)
        return {
            "cyclic_prefix": self.cyclic_prefix,
            "bwp_start_rb": self.bwp_start_rb,
            "bwp_size_rb": self.bwp_size_rb,
            "start_symbol_index": self.start_symbol_index,
            "duration": self.duration,
            "frequency_resources": list(groups),
            "cce_to_reg_mapping": self.cce_to_reg_mapping,
            "reg_bundle_size": self.reg_bundle_size,
            "interleaver_size": self.interleaver_size,
            "shift_index": self.shift_index,
            "n_id_pdcch_dmrs": self.n_id_dmrs,
            "n_id_pdcch_data": self.n_id_data,
            "n_rnti": self.n_rnti,
        }

    @property
    def nof_rb(self) -> int:
        if self.cce_to_reg_mapping == "coreset0":
            return self.bwp_size_rb
        return 6 * sum(1 for bit in self.frequency_resources if bit)

    @property
    def nof_cce(self) -> int:
        """N_CCE: how many control channel elements the CORESET holds."""
        return self.nof_rb * self.duration // NOF_REG_PER_CCE
