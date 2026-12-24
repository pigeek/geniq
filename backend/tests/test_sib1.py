"""SIB1 from the generated signal, following only what a phone knows.

Nothing here reads the SIB1 PDUs except to compare against at the end. The
receiver starts from the SS/PBCH block's position and identity plus the MIB, and
works out CORESET#0, the DCI and the PDSCH from the specification.

The odd fixture is the one that matters: CORESET#0 on an odd common resource
block is where SIB1's own interleaving and DMRS rules part from everyone else's.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from geniq_backend import load_document
from geniq_backend.coreset import CoresetConfig
from geniq_backend.generate import GridGenerator
from geniq_backend.receiver.dci import P_RNTI, DlSemiStatic, fd_ra_bits_type1, parse_dl_dci, pdsch_from_dci
from geniq_backend.receiver.dlsch import decode_pdsch
from geniq_backend.receiver.pdcch import blind_search

FIXTURES = Path(__file__).parent / "fixtures"
SI_RNTI = 0xFFFF


@pytest.mark.parametrize("name", ["fdd-qpsk-ssb-si", "fdd-qpsk-ssb-si-odd", "fdd-qpsk-ssb-si-offset", "full-band-64qam-ssb-si"])
def test_sib1_is_recovered_from_the_mib_down(name: str) -> None:
    doc = load_document(FIXTURES / f"{name}.json")
    generator = GridGenerator(doc, seed=5)
    slots = list(generator.generate())
    pci = doc.pci

    ssb = next(p for s in doc.slots for p in s["dlTti"]["pdus"] if p["pduType"] == "SSB")
    # pdcch-ConfigSIB1 index 0 for these carriers: 24 RBs, two symbols, offset 0.
    start, size = int(ssb["rbStart"]), 24
    coreset0 = CoresetConfig(
        bwp_start_rb=start, bwp_size_rb=size, start_symbol_index=0, duration=2, cce_to_reg_mapping="coreset0",
        shift_index=pci, n_id_dmrs=pci, n_id_data=pci,
    )
    semi = DlSemiStatic(
        n_bwp=size, bwp_start_rb=start, n_id=pci, common=True, initial_bwp_size=size, type0_coreset0=True,
        dmrs_type_a_position=2, dmrs_scrambling_ids=(pci, pci),
    )

    found = 0
    for generated, authored in zip(slots, doc.slots):
        at = dict(sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu)
        sent = [p for p in authored["dlTti"]["pdus"] if p["pduType"] == "PDSCH" and p["RNTI"] == SI_RNTI]
        # 28 bits plus the frequency assignment, whatever the RNTI (TS 38.212 §7.3.1.2.1).
        hits = blind_search(
            generated.grid[0], coreset0, payload_size_bits=28 + fd_ra_bits_type1(size), rnti=SI_RNTI, **at
        )
        assert len(hits) == len(sent), f"slot {generated.slot}"
        for hit, pdu in zip(hits, sent):
            dci = parse_dl_dci(hit.payload_bits, "1_0", n_bwp=size, layout="si")
            assert dci.system_information_indicator == 0
            assert dci.vrb_to_prb_interleaved
            result = decode_pdsch(generated.grid[0], pdsch_from_dci(dci, semi, rnti=SI_RNTI), **at)
            assert result.crc_ok, f"slot {generated.slot}"
            assert result.transport_block == generated.transport_blocks[int(pdu["pduIndex"])]
            found += 1
    assert found >= 3, "the fixture carries no SIB1, so this test proved nothing"


@pytest.mark.parametrize(("slot", "rnti", "layout", "interleaved"), [(7, P_RNTI, "p", True), (8, 15, "ra", False)])
def test_paging_and_random_access_are_found_in_coreset0(slot: int, rnti: int, layout: str, interleaved: bool) -> None:
    """A device that has read the MIB and SIB1, and has no CORESET but the MIB's.

    It counts the blocks of these grants from CORESET#0 and over its size, as for SIB1. Unlike there,
    the pilots and the bundles count from common RB 0 (TS 38.211 §7.3.1.6 and §7.4.1.1.2).
    """
    doc = load_document(FIXTURES / "coreset-0.json")
    cell = doc.fapi["cellConfig"]
    first_crb, pci = int(cell["offsetToCarrier"]), doc.pci
    ssb = next(p for s in doc.slots for p in s["dlTti"]["pdus"] if p["pduType"] == "SSB")
    start, size = int(ssb["rbStart"]), 24
    assert first_crb % 2 == 1 and pci > 0, "nothing told the rules apart"

    generator = GridGenerator(doc, seed=5)
    generated = next(s for i, s in enumerate(generator.generate()) if i == slot)
    at = dict(sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu)
    coreset0 = CoresetConfig(
        bwp_start_rb=start, bwp_size_rb=size, start_symbol_index=0, duration=2, cce_to_reg_mapping="coreset0",
        shift_index=pci, n_id_dmrs=pci, n_id_data=pci,
    )
    [hit] = blind_search(generated.grid[0], coreset0, payload_size_bits=28 + fd_ra_bits_type1(size), rnti=rnti, **at)
    dci = parse_dl_dci(hit.payload_bits, "1_0", n_bwp=size, layout=layout)
    assert dci.vrb_to_prb_interleaved == interleaved
    # Their PDSCH is in the initial bandwidth part that SIB1 gives: the whole carrier here.
    semi = DlSemiStatic(
        n_bwp=int(cell["carrierBandwidthRb"]), bwp_start_rb=first_crb, n_id=pci, common=True, coreset_start=start, initial_bwp_size=size,
        dmrs_type_a_position=2, dmrs_scrambling_ids=(pci, pci),
    )
    result = decode_pdsch(generated.grid[0], pdsch_from_dci(dci, semi, rnti=rnti), first_crb=first_crb, **at)
    assert result.crc_ok
    [pdu] = [p for p in doc.slots[slot]["dlTti"]["pdus"] if p["pduType"] == "PDSCH" and p["RNTI"] == rnti]
    assert result.transport_block == generated.transport_blocks[int(pdu["pduIndex"])]
