"""Everything the generator encodes, decoded back.

The per-channel suites prove each decoder works on a signal built for it. This
one asserts the property that actually matters for a signal generator: run the
*real* documents through the *real* generator, and every PDU it emitted comes
back bit for bit.

It is also a guard against the failure mode that a test suite normally cannot
see. :func:`test_no_generated_channel_lacks_a_decoder` fails when the generator
learns to emit a channel that nothing here reads back.
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

import numpy as np
import pytest

import geniq_reference
from conftest import fixture_paths, render_pdsch
from geniq_backend import load_document
from geniq_backend.generate import GridGenerator
from geniq_backend.pdsch import PdschConfig, RateMatchRegion
from geniq_backend.receiver.dlsch import decode_pdsch
from geniq_backend.receiver.pbch import SSB_SUBCARRIERS, SSB_SYMBOLS, decode_pbch
from geniq_backend.coreset import CoresetConfig
from geniq_backend.receiver.pdcch import decode_candidate
from geniq_backend.validate import DL_PDU_TYPES


#: What the receiver decodes, and what it can only compare with a known sequence.
DECODABLE = {"PDCCH", "PDSCH", "SSB"}
REFERENCE_SIGNALS = {"CSI-RS", "PRS"}


def generated(path: Path):
    doc = load_document(path)
    generator = GridGenerator(doc, seed=11)
    return doc, generator, list(generator.generate())


def decode_ssb(grid: np.ndarray, pdu: dict, doc, generator, sfn: int, slot_index: int):
    """Pull the SS/PBCH block out of the carrier grid and read its MIB."""
    # `ssbOffsetPointA` counts resource blocks of 15 kHz from Point A, or of 60 kHz in
    # FR2, whatever the carrier's numerology (TS 38.211 §7.4.3.1); the grid starts at the carrier.
    # k_SSB counts 15 kHz too, or in FR2 the common spacing, which is the carrier's.
    in_fr2 = float(doc.cell_config["carrierCentreFrequencyMHz"]) > 24250
    per_block = 2**generator.mu // (4 if in_fr2 else 1)
    k_ssb = int(pdu["SsbSubcarrierOffset"]) // (1 if in_fr2 else 2**generator.mu)
    first_subcarrier = int(pdu["ssbOffsetPointA"]) * 12 // per_block + k_ssb - generator.first_crb * 12
    start = int(pdu["StartSymbolIndex"])
    block = grid[start : start + SSB_SYMBOLS, first_subcarrier : first_subcarrier + SSB_SUBCARRIERS]

    case = str(doc.cell_config["ssbConfig"]["ssbCase"]).replace("case ", "")
    return decode_pbch(
        block,
        int(pdu["PhysCellId"]),
        l_max=int(doc.cell_config["ssbConfig"]["Lmax"]),
        ssb_index=int(pdu["SsbBlockIndex"]),
        mu=generator.mu,
        n_rb=generator.n_rb,
        case=case,
    )


def decode_pdcch(grid: np.ndarray, pdu: dict, dci: dict, generator, sfn: int, slot_index: int):
    return decode_candidate(
        grid,
        CoresetConfig.from_pdu(pdu, dci, first_crb=generator.first_crb),
        rnti=int(dci["RNTI"]),
        aggregation_level=int(dci["AggregationLevel"]),
        cce_index=int(dci["CceIndex"]),
        payload_size_bits=int(dci["PayloadSizeBits"]),
        sfn=sfn,
        slot_index=slot_index,
        numerology=generator.mu,
        first_crb=generator.first_crb,
    )


def decode_dlsch(grid: np.ndarray, pdu: dict, generator, sfn: int, slot_index: int):
    cfg = PdschConfig.from_pdu(pdu, first_crb=generator.first_crb)
    return decode_pdsch(
        grid, cfg, sfn=sfn, slot_index=slot_index, numerology=generator.mu, first_crb=generator.first_crb
    )


# ---- The closure property ----


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_every_encoded_pdu_decodes(path: Path) -> None:
    """Generate a real document, then read back every PDU it produced.

    No tolerance anywhere: DCI payloads and transport blocks are compared bit
    for bit, and each is protected by its own CRC besides.
    """
    doc, generator, slots = generated(path)
    counts = {"SSB": 0, "PDCCH": 0, "PDSCH": 0}
    failures: list[str] = []

    for generated_slot, slot_json in zip(slots, doc.slots):
        grid = generated_slot.grid[0]
        sfn, slot_index = generated_slot.sfn, generated_slot.slot
        where = f"{path.stem} slot {sfn}.{slot_index}"
        # One for each SSB, in order. Two at different frequencies can have the same index.
        mibs = iter(generated_slot.mibs)

        for pdu in slot_json["dlTti"]["pdus"]:
            kind = pdu["pduType"]

            if kind == "SSB":
                result = decode_ssb(grid, pdu, doc, generator, sfn, slot_index)
                if not result.crc_ok:
                    failures.append(f"{where}: SSB {pdu['SsbBlockIndex']} MIB CRC failed")
                elif result.mib_bits != next(mibs).bits:
                    failures.append(f"{where}: SSB {pdu['SsbBlockIndex']} MIB differs from the transmitted one")
                counts["SSB"] += 1

            elif kind == "PDCCH":
                for dci in pdu["dci"]:
                    result = decode_pdcch(grid, pdu, dci, generator, sfn, slot_index)
                    if not result.crc_ok:
                        failures.append(f"{where}: DCI for RNTI {dci['RNTI']} failed CRC")
                    elif "".join(str(b) for b in result.payload_bits) != str(dci["Payload"]):
                        failures.append(f"{where}: DCI payload differs from the transmitted one")
                    counts["PDCCH"] += 1

            elif kind == "PDSCH":
                index = int(pdu["pduIndex"])
                if index in generated_slot.undecodable:
                    # The generator already said this one cannot be recovered —
                    # an overlay overwrites its DMRS. Asserted separately in
                    # `test_nothing_is_silently_undecodable`; not decoded here.
                    continue
                # The receiver takes layer i to be on antenna i.
                result = decode_dlsch(generated_slot.grid[int(pdu["firstTxPort"]) :], pdu, generator, sfn, slot_index)
                sent = [generated_slot.transport_blocks[index], generated_slot.second_transport_blocks.get(index)]
                for codeword, (got, expected) in enumerate(zip([result, result.second], sent)):
                    if expected is None:
                        assert got is None
                    elif not got.crc_ok:
                        failures.append(f"{where}: PDSCH {index} codeword {codeword} failed CRC")
                    elif got.transport_block != expected:
                        failures.append(f"{where}: PDSCH {index} codeword {codeword} differs")
                counts["PDSCH"] += 1

    assert not failures, "\n".join(failures[:10])
    assert sum(counts.values()) > 0, "the fixture produced nothing to decode"


def test_no_generated_channel_lacks_a_decoder() -> None:
    """A channel the generator can emit but nothing here reads back is a gap.

    Silently generating something unverifiable is the one outcome this project
    should not allow, so the invariant is enforced here rather than trusted.
    """
    assert DL_PDU_TYPES == DECODABLE | REFERENCE_SIGNALS


def test_reference_signals_are_what_a_ue_expects() -> None:
    """They carry nothing to decode. A UE divides them by the sequence it knows and gets the channel.

    Here there is none, so each port has to come out as exactly 1. The sequence is the
    reference implementation's.
    """
    path = Path(__file__).parent / "fixtures" / "reference-signals.json"
    document = json.loads(path.read_text())
    doc, _, slots = generated(path)
    seen: Counter[str] = Counter()
    for slot, out in zip(doc.slots, slots, strict=True):
        for pdu in slot["dlTti"]["pdus"]:
            if pdu["pduType"] not in REFERENCE_SIGNALS or pdu.get("CSIType") == "ZP":
                continue
            alone = {**slot, "dlTti": {**slot["dlTti"], "pdus": [pdu]}}
            expected = geniq_reference.generate_slot(document, alone, seed=11)
            used = expected != 0
            np.testing.assert_allclose(out.grid[used] / expected[used], 1, atol=0.01)
            seen[pdu["pduType"]] += 1
    assert set(seen) == REFERENCE_SIGNALS


def test_the_closure_test_would_notice_a_corrupted_grid() -> None:
    """A closure test that passes on a broken signal proves nothing.

    Zeroing the data-bearing symbols must make every decode fail, otherwise the
    comparisons above are not actually reaching the grid.
    """
    path = Path(__file__).parent / "fixtures" / "fdd-qpsk.json"
    doc, generator, slots = generated(path)

    slot_json = next(s for s in doc.slots if any(p["pduType"] == "PDSCH" for p in s["dlTti"]["pdus"]))
    generated_slot = next(s for s in slots if (s.sfn, s.slot) == (slot_json["SFN"], slot_json["Slot"]))
    pdu = next(p for p in slot_json["dlTti"]["pdus"] if p["pduType"] == "PDSCH")

    corrupted = generated_slot.grid[0].copy()
    start, count = int(pdu["StartSymbolIndex"]), int(pdu["NrOfSymbols"])
    corrupted[start : start + count, :] = 0
    result = decode_dlsch(corrupted, pdu, generator, generated_slot.sfn, generated_slot.slot)
    assert not result.crc_ok


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_nothing_is_silently_undecodable(path: Path) -> None:
    """A transport block we cannot recover must be *reported*, never quiet.

    Some fixtures schedule a full-band PDSCH straight across the SS/PBCH
    block, which overwrites the PDSCH DMRS. That is not schedulable — the
    editor's own validator flags it (`validate.ts`) — and no receiver could read
    it. Generating anyway is reasonable, since the waveform still has value for
    spectrum work; doing so without saying anything is not.
    """
    _, generator, slots = generated(path)
    flagged = {(s.sfn, s.slot, index) for s in slots for index in s.undecodable}
    if not flagged:
        return
    for sfn, slot_index, index in flagged:
        assert any(
            f"Slot {sfn}.{slot_index}" in w and f"PDSCH {index}" in w for w in generator.warnings
        ), f"slot {sfn}.{slot_index} PDSCH {index} is undecodable but was never reported"


def test_pdsch_rate_matches_around_an_ssb_it_does_not_share_dmrs_with() -> None:
    """The legal half of the collision: rate matching, per TS 38.214 §5.1.4.

    An SS/PBCH block overlapping a PDSCH's *data* symbols is schedulable — the
    encoder simply maps around those resource elements. This proves that path
    end to end: without the reservation the codeword would be mapped onto REs
    the SSB then overwrites, and the transport block would not decode.
    """
    n_rb, mu, pci = 52, 1, 1
    tbs = 1200
    payload = bytes((i * 37 + 11) % 256 for i in range(tbs))
    # DMRS on symbol 2 only, SSB on symbols 8..11 — they share the allocation in
    # frequency but never a symbol.
    ssb_rb_start = 16
    cfg = PdschConfig(
        rnti=1, n_id=pci, bwp_start_rb=0, bwp_size_rb=n_rb, rb_start=0, rb_size=n_rb,
        start_symbol_index=2, nof_symbols=12, modulation="QPSK", tbs_bytes=tbs, target_code_rate=0.3,
        nof_cdm_groups_without_data=1,
        reserved=(RateMatchRegion.rectangle(ssb_rb_start, ssb_rb_start + 20, 8, 12),),
    )
    # Overwrite those resource elements, exactly as the SSB would.
    grid = render_pdsch(cfg, payload, n_rb=n_rb, mu=mu)[0].copy()
    grid[8:12, ssb_rb_start * 12 : (ssb_rb_start + 20) * 12] = 0.5 + 0.5j

    result = decode_pdsch(grid, cfg, sfn=0, slot_index=0, numerology=mu)
    assert result.crc_ok
    assert result.transport_block == payload
