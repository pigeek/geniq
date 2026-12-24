"""A chosen payload, put on a real PDSCH and read back, under many RNTIs.

The closure test (``test_encode_decode_closure.py``) already proves the generator
pipeline round-trips every PDU it emits. But it compares against the *filler* the
generator picks when ``payloadHex`` is null, and only over whatever RNTIs the
fixtures happen to use (C-RNTI 1, and 2 in boosted-prb). Two questions it does not answer
on their own:

* If we put a **known message** into a transport block, do we get *that message*
  back — not merely "some self-consistent bytes that pass a CRC"?
* Does the receive chain actually track the **RNTI**? The RNTI seeds the codeword
  scrambling (``c_init`` in TS 38.211 §7.3.1.1), so a receiver that ignored it, or
  a transmitter that hard-coded one, would still round-trip against itself and
  hide the bug.

This module answers both. It injects a recognisable payload through the real
``GridGenerator`` (which honours ``payloadHex``), decodes it back through the real
receiver, and asserts the exact bytes — across SI-RNTI, a P-RNTI, and a spread of
C-RNTI values. The negative half proves the RNTI is load-bearing: decode the same
grid under the wrong RNTI and the CRC must reject it.

There is no attach procedure here and there does not need to be — a signal
generator's job is to produce a waveform whose transport block is exactly what was
authored, and the receiver is told the RNTI the same way a real UE learns it (from
the DCI / the fixed SI-RNTI), rather than searching for it.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import numpy as np
import pytest

import ocudu_py
from geniq_backend import load_document
from geniq_backend.generate import GridGenerator, demodulator_scale, generate_iq, read_iq, write_iq
from geniq_backend.receiver.dci import DlSemiStatic, parse_dl_dci, pdsch_from_dci
from geniq_backend.coreset import CoresetConfig
from geniq_backend.pdsch import PdschConfig
from geniq_backend.receiver.dlsch import decode_pdsch
from geniq_backend.receiver.pdcch import blind_search

#: A carrier with a plain data PDSCH and no SSB overlay to rate-match around, so
#: the transport block occupies the whole allocation and the test is about the
#: payload and the RNTI, nothing else.
FIXTURE = Path(__file__).parent / "fixtures" / "fdd-qpsk.json"

#: One value from each family a downlink transport block can be addressed to, so
#: the scrambling seed (``rnti << 15``) sweeps across its range rather than
#: sitting at one point.
#:
#: * ``0xFFFF`` SI-RNTI — the system-information broadcast identity.
#: * ``0xFFFE`` P-RNTI — paging.
#: * the rest span the C-RNTI range, including the low values the fixtures use and
#:   a couple of arbitrary ones so a value that happens to interact badly with the
#:   LDPC scrambler would show up.
RNTIS = [0x0001, 0x0002, 0x004A, 0x1234, 0x4601, 0xFFFE, 0xFFFF]


def _first_pdsch(slots: list[dict]) -> tuple[int, dict, dict]:
    """The first slot carrying a PDSCH, its slot JSON, and the PDSCH PDU."""
    for index, slot in enumerate(slots):
        for pdu in slot.get("dlTti", {}).get("pdus", []):
            if pdu["pduType"] == "PDSCH":
                return index, slot, pdu
    raise AssertionError(f"{FIXTURE.name} has no PDSCH to exercise")


def _config_for(pdu: dict, rnti: int) -> PdschConfig:
    """A receiver-side config from the PDU, with the RNTI substituted in.

    This is the same field-for-field mapping the closure test uses; only the
    RNTI is a parameter, because that is the thing under test.
    """
    return PdschConfig.from_pdu(pdu, rnti=rnti)


def _message_for(rnti: int, nbytes: int) -> bytes:
    """A recognisable transport block of exactly ``nbytes``.

    Legible on purpose — an ASCII phrase tiled to length, with the RNTI woven in
    so a failure prints something a human can read and so no two RNTIs share a
    payload. Nothing about the content matters to the codec; the point is only
    that it is *ours*, not the generator's sha256 filler.
    """
    stamp = b"GENIQ/PDSCH/%04X:" % rnti
    return (stamp * (nbytes // len(stamp) + 1))[:nbytes]


def _generate_one_pdsch(rnti: int, payload: bytes):
    """Inject ``payload`` under ``rnti`` into the fixture's first PDSCH and generate.

    Returns the ``GridGenerator``, its full list of generated slots, the slot
    index carrying the PDSCH, and the (RNTI-substituted) PDSCH PDU — everything
    either the grid-level or the IQ-level decode needs.
    """
    raw = copy.deepcopy(_RAW)
    slot_index, slot, pdu = _first_pdsch(raw["fapi"]["slots"])
    pdu_index = int(pdu["pduIndex"])

    assert len(payload) == int(pdu["TBSize"]) // 8, "payload must be exactly the transport-block size"
    pdu["RNTI"] = rnti
    tx_by_index = {int(t["pduIndex"]): t for t in slot.get("txData", {}).get("pdus", [])}
    tx_by_index[pdu_index]["payloadHex"] = payload.hex()

    generator = GridGenerator(load_document(raw), seed=11)
    slots = list(generator.generate())
    return generator, slots, slot_index, pdu


_RAW = json.loads(FIXTURE.read_text())
#: Transport-block size of the PDSCH under test, in bytes — fixed by the fixture.
_TB_BYTES = int(_first_pdsch(_RAW["fapi"]["slots"])[2]["TBSize"]) // 8


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_a_chosen_payload_survives_generation_and_decode(rnti: int) -> None:
    """Author a known transport block, generate the signal, read the block back.

    Three assertions, from weakest to strongest:

    * the generator encoded *our* bytes, not filler (``payloadHex`` was honoured);
    * the decode's CRC passes;
    * the recovered transport block equals the one we put in, byte for byte.
    """
    payload = _message_for(rnti, _TB_BYTES)
    generator, slots, slot_index, pdu = _generate_one_pdsch(rnti, payload)
    generated = slots[slot_index]
    pdu_index = int(pdu["pduIndex"])

    assert generated.transport_blocks[pdu_index] == payload, "the generator did not encode the payload we authored"

    result = decode_pdsch(
        generated.grid[0], _config_for(pdu, rnti), sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu
    )
    assert result.crc_ok, f"PDSCH under RNTI 0x{rnti:04X} failed CRC"
    assert result.transport_block == payload, f"recovered transport block differs from the one sent under RNTI 0x{rnti:04X}"


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_the_wrong_rnti_does_not_decode_the_payload(rnti: int) -> None:
    """The RNTI is load-bearing: decode the same grid under a different one and fail.

    The RNTI seeds the codeword scrambling (TS 38.211 §7.3.1.1), so a grid
    transmitted under one RNTI is, to any other, a codeword XORed with the wrong
    pseudo-random sequence. The 24-bit DL-SCH CRC is what catches it — this is the
    property that lets a blind receiver confirm *which* RNTI a PDSCH belongs to.
    """
    payload = _message_for(rnti, _TB_BYTES)
    generator, slots, slot_index, pdu = _generate_one_pdsch(rnti, payload)
    generated = slots[slot_index]

    # Flip bits well inside the RNTI's 16-bit field so the wrong value is still a
    # legal RNTI, not an out-of-range one ocudu might reject outright.
    wrong = rnti ^ 0x0F0F
    result = decode_pdsch(
        generated.grid[0], _config_for(pdu, wrong), sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu
    )
    assert not result.crc_ok, f"a PDSCH sent under 0x{rnti:04X} wrongly decoded under 0x{wrong:04X}"
    assert result.transport_block != payload


# ---- Through the time-domain IQ artifact and back ----


def _demodulate_slot(waveform, generated, generator) -> np.ndarray:
    """Recover one slot's resource grid from the modulated IQ stream.

    Seeks to the slot in the sample record by its recorded offset, then runs
    ocudu's OFDM slot demodulator — the same primitive the SSB receiver uses,
    but over all fourteen symbols. ``slotInSubframe`` is what the demodulator
    needs for the cyclic-prefix lengths (TS 38.211 §5.3.1); the sidecar carries
    it so a consumer never has to recompute it.
    """
    offset = next(
        o for o in waveform.slot_offsets if o["sfn"] == generated.sfn and o["slot"] == generated.slot
    )
    chunk = waveform.samples[offset["sampleOffset"] : offset["sampleOffset"] + offset["sampleCount"]]

    demodulator = ocudu_py.OfdmDemodulator(
        numerology=waveform.mu,
        bw_rb=waveform.n_rb,
        dft_size=waveform.dft_size,
        cyclic_prefix=waveform.cyclic_prefix,
        scale=demodulator_scale(waveform.dft_size),
    )
    grid = ocudu_py.ResourceGrid(
        nof_ports=1, nof_symbols=generator.nof_symbols, nof_subc=generator.nof_subc
    )
    demodulator.demodulate(
        grid=grid, samples=chunk.astype(np.complex64), port=0, slot_index=offset["slotInSubframe"]
    )
    return grid.to_numpy()[0]


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_a_chosen_payload_survives_the_iq_round_trip(rnti: int, tmp_path: Path) -> None:
    """The full artifact path: author a payload, modulate to IQ, write the file,
    read it back, demodulate, and decode.

    This is the strongest closure the backend can assert. The grid-level test
    proves the encode/decode chain; this one adds OFDM modulation, the raw sample
    file plus its sidecar, and OFDM demodulation on top. Because ocudu's DFT pair
    round-trips exactly at ``1/N`` (see ``iq.py``) and complex64 samples are
    written losslessly, the transport block still comes back byte for byte — no
    tolerance, protected by its CRC besides.
    """
    payload = _message_for(rnti, _TB_BYTES)
    generator, slots, slot_index, pdu = _generate_one_pdsch(rnti, payload)
    generated = slots[slot_index]

    waveform = generate_iq(generator.doc, generator=generator, slots=slots)

    # Go through an actual file, sidecar and all — this is what a consumer reads.
    iq_path, _ = write_iq(tmp_path / f"pdsch_{rnti:04x}.iq", waveform, dtype="complex64")
    reloaded = read_iq(iq_path)

    grid = _demodulate_slot(reloaded, generated, generator)
    result = decode_pdsch(
        grid, _config_for(pdu, rnti), sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu
    )
    assert result.crc_ok, f"PDSCH under RNTI 0x{rnti:04X} failed CRC after the IQ round trip"
    assert result.transport_block == payload, (
        f"transport block differs after modulate/demodulate under RNTI 0x{rnti:04X}"
    )


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_the_wrong_rnti_fails_after_the_iq_round_trip(rnti: int) -> None:
    """The RNTI stays load-bearing after modulation: a wrong guess still fails.

    Same property as at grid level, but proven on the demodulated signal — so it
    is the OFDM chain plus the scrambler together, not the encoder in isolation,
    that ties a transport block to its RNTI.
    """
    payload = _message_for(rnti, _TB_BYTES)
    generator, slots, slot_index, pdu = _generate_one_pdsch(rnti, payload)
    generated = slots[slot_index]

    waveform = generate_iq(generator.doc, generator=generator, slots=slots)
    grid = _demodulate_slot(waveform, generated, generator)

    wrong = rnti ^ 0x0F0F
    result = decode_pdsch(
        grid, _config_for(pdu, wrong), sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu
    )
    assert not result.crc_ok, f"a PDSCH sent under 0x{rnti:04X} wrongly decoded under 0x{wrong:04X} from IQ"
    assert result.transport_block != payload


# ---- Blind PDCCH search, then the PDSCH it schedules, all from IQ ----
#
# The tests above hand the receiver the PDSCH geometry directly. A real UE learns
# it from a DCI it first has to *find* — it is told only where the control channel
# might be (the CORESET), not which candidate carries the grant. These tests close
# that: from the demodulated slot, search the CORESET's candidates, let the CRC
# pick the real DCI out, and only then decode the PDSCH.
#
# Honest scope: the found DCI's *bits* are recovered and checked, but the receiver
# has no DCI field-parser, so the PDSCH geometry the decode uses still comes from
# the FAPI PDU (generator-side knowledge), exactly as in the existing chained test
# in test_pdcch.py. What is genuinely blind here is the PDCCH: the CCE location and
# aggregation level are discovered, not assumed, and the RNTI is confirmed by CRC.


def _first_scheduled_pdsch(slots: list[dict]) -> tuple[int, dict, dict, dict]:
    """The first slot carrying both a PDCCH (with a DCI) and a PDSCH."""
    for index, slot in enumerate(slots):
        dl = slot.get("dlTti", {}).get("pdus", [])
        pdcch = next((p for p in dl if p["pduType"] == "PDCCH" and p.get("dci")), None)
        pdsch = next((p for p in dl if p["pduType"] == "PDSCH"), None)
        if pdcch and pdsch:
            return index, slot, pdcch, pdsch
    raise AssertionError(f"{FIXTURE.name} has no slot scheduling a PDSCH from a PDCCH")


def _coreset_for(pdcch: dict, dci: dict) -> CoresetConfig:
    """A blind receiver's view of the CORESET, from the PDCCH PDU."""
    return CoresetConfig.from_pdu(pdcch, dci)


def _generate_scheduled(rnti: int, payload: bytes):
    """Re-address the first PDCCH+PDSCH pair to ``rnti``, put ``payload`` on the
    PDSCH, and generate.

    Both the DCI and the PDSCH it schedules move to ``rnti`` together — that is
    the invariant a grant expresses, and it is what lets the same RNTI hypothesis
    find the DCI and then descramble the transport block.
    """
    raw = copy.deepcopy(_RAW)
    slot_index, slot, pdcch, pdsch = _first_scheduled_pdsch(raw["fapi"]["slots"])

    assert len(payload) == int(pdsch["TBSize"]) // 8, "payload must be exactly the transport-block size"
    for dci in pdcch["dci"]:
        dci["RNTI"] = rnti
    pdsch["RNTI"] = rnti
    tx_by_index = {int(t["pduIndex"]): t for t in slot.get("txData", {}).get("pdus", [])}
    tx_by_index[int(pdsch["pduIndex"])]["payloadHex"] = payload.hex()

    generator = GridGenerator(load_document(raw), seed=11)
    slots = list(generator.generate())
    return generator, slots, slot_index, pdcch, pdsch


#: Transport-block size of the *scheduled* PDSCH under test, in bytes.
_SCHEDULED_TB_BYTES = int(_first_scheduled_pdsch(_RAW["fapi"]["slots"])[3]["TBSize"]) // 8


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_blind_pdcch_then_pdsch_from_iq(rnti: int, tmp_path: Path) -> None:
    """Find the DCI blindly in the demodulated slot, then read the block it grants.

    The full arriving-UE sequence, on a signal that has been through OFDM:

    1. demodulate the slot out of the IQ file;
    2. blind-search the CORESET — every candidate CCE location and aggregation
       level SearchSpace#0 monitors — under the RNTI hypothesis, keeping only CRC
       passes. Exactly one DCI is there; assert it is found at the CCE location and
       aggregation level that were transmitted, with the DCI bits intact;
    3. decode the PDSCH and assert the authored payload comes back byte for byte.
    """
    payload = _message_for(rnti, _SCHEDULED_TB_BYTES)
    generator, slots, slot_index, pdcch, pdsch = _generate_scheduled(rnti, payload)
    generated = slots[slot_index]
    dci = pdcch["dci"][0]

    waveform = generate_iq(generator.doc, generator=generator, slots=slots)
    iq_path, _ = write_iq(tmp_path / f"sched_{rnti:04x}.iq", waveform, dtype="complex64")
    grid = _demodulate_slot(read_iq(iq_path), generated, generator)

    # --- Blind PDCCH: location and aggregation level are discovered, not given ---
    coreset = _coreset_for(pdcch, dci)
    hits = blind_search(
        grid,
        coreset,
        payload_size_bits=int(dci["PayloadSizeBits"]),
        rnti=rnti,
        sfn=generated.sfn,
        slot_index=generated.slot,
        numerology=generator.mu,
    )
    assert len(hits) == 1, f"blind search found {len(hits)} DCIs under RNTI 0x{rnti:04X}, expected exactly one"
    hit = hits[0]
    assert hit.cce_index == int(dci["CceIndex"]), "DCI found at the wrong CCE location"
    assert hit.aggregation_level == int(dci["AggregationLevel"]), "DCI found at the wrong aggregation level"
    assert hit.payload_string == str(dci["Payload"]), "recovered DCI bits differ from the transmitted ones"

    # --- The PDSCH the DCI scheduled ---
    result = decode_pdsch(
        grid, _config_for(pdsch, rnti), sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu
    )
    assert result.crc_ok, f"scheduled PDSCH under RNTI 0x{rnti:04X} failed CRC"
    assert result.transport_block == payload, f"scheduled transport block differs under RNTI 0x{rnti:04X}"


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_blind_pdcch_finds_nothing_under_the_wrong_rnti(rnti: int) -> None:
    """The blind search is addressed: a DCI sent under one RNTI is invisible to another.

    The CRC mask (TS 38.212 §7.3.2) is what makes a blind search *selective* — it
    is how a UE ignores every other UE's grants in the same CORESET. Search the
    exact same candidates under the wrong RNTI and nothing passes.
    """
    payload = _message_for(rnti, _SCHEDULED_TB_BYTES)
    generator, slots, slot_index, pdcch, pdsch = _generate_scheduled(rnti, payload)
    generated = slots[slot_index]
    dci = pdcch["dci"][0]

    waveform = generate_iq(generator.doc, generator=generator, slots=slots)
    grid = _demodulate_slot(waveform, generated, generator)

    wrong = rnti ^ 0x0F0F
    hits = blind_search(
        grid,
        _coreset_for(pdcch, dci),
        payload_size_bits=int(dci["PayloadSizeBits"]),
        rnti=wrong,
        sfn=generated.sfn,
        slot_index=generated.slot,
        numerology=generator.mu,
    )
    assert hits == [], f"a DCI sent under 0x{rnti:04X} was wrongly found under 0x{wrong:04X}"


# ---- The DCI's own bits drive the PDSCH decode ----
#
# The tests above still read the PDSCH geometry from the FAPI PDU. This one closes
# that last gap: the geometry — resource blocks, symbols, modulation, code rate,
# transport-block size, redundancy version — is *parsed out of the DCI payload*
# and nothing else. The only things taken from configuration are what the DCI
# genuinely does not carry and a UE holds semi-statically: the BWP, the cell
# identity, and the DMRS pattern (see DlSemiStatic).


#: dmrs-AdditionalPosition the fixtures configure (dmrsAddPos: 1).
#: RRC-level config a UE is told; it is not carried in the grant, and the FAPI
#: projection stores only the resulting symbol bitmap, not this input.
_DMRS_ADDITIONAL_POSITION = 1


def _semi_static_for(pdsch: dict) -> DlSemiStatic:
    """The context a UE holds from RRC/MIB/CORESET — never the grant's geometry.

    Deliberately excludes every field the DCI carries: no rbStart/rbSize, no start
    symbol or length, no MCS, no TBS, no RV, no antenna ports or CDM groups, and
    not even the DMRS *bitmap* — the receiver derives that from the mapping type
    and length (both DCI-driven) plus the RRC additional-position count.
    """
    return DlSemiStatic(
        n_bwp=int(pdsch["BWPSize"]),
        bwp_start_rb=int(pdsch["BWPStart"]),
        n_id=int(pdsch["nIdPdsch"]),
        mcs_table=str(pdsch["mcsTable"]),
        dmrs_type_a_position=int(pdsch["dmrsTypeAPosition"]),
        dmrs_config_type=int(pdsch["dmrsConfigType"]),
        dmrs_additional_position=_DMRS_ADDITIONAL_POSITION,
        dmrs_scrambling_ids=(int(pdsch["dlDmrsScramblingId"]), int(pdsch["dlDmrsScramblingId1"])),
    )


@pytest.mark.parametrize("rnti", RNTIS, ids=lambda r: f"0x{r:04X}")
def test_pdsch_geometry_comes_from_the_decoded_dci(rnti: int, tmp_path: Path) -> None:
    """Blind-find the DCI from IQ, parse it, and decode the PDSCH it *describes*.

    The full grant-following path a UE runs, with nothing about the PDSCH assumed:

    1. demodulate the slot and blind-search the CORESET for the DCI;
    2. parse the recovered payload bits into a downlink assignment;
    3. turn that assignment into a PDSCH configuration — RIV → resource blocks,
       time-domain row → symbols, MCS → modulation/code-rate/TBS — supplying only
       semi-static identity and DMRS from configuration;
    4. assert the DCI-derived geometry equals what was transmitted, and that the
       PDSCH decodes to the authored payload.

    The decode is driven entirely by the parsed DCI: the transmitted PDSCH PDU is
    consulted only to *check* the recovered geometry, never to supply it.
    """
    payload = _message_for(rnti, _SCHEDULED_TB_BYTES)
    generator, slots, slot_index, pdcch, pdsch = _generate_scheduled(rnti, payload)
    generated = slots[slot_index]
    dci_pdu = pdcch["dci"][0]

    waveform = generate_iq(generator.doc, generator=generator, slots=slots)
    iq_path, _ = write_iq(tmp_path / f"dci_{rnti:04x}.iq", waveform, dtype="complex64")
    grid = _demodulate_slot(read_iq(iq_path), generated, generator)

    coreset = _coreset_for(pdcch, dci_pdu)
    hits = blind_search(
        grid,
        coreset,
        payload_size_bits=int(dci_pdu["PayloadSizeBits"]),
        rnti=rnti,
        sfn=generated.sfn,
        slot_index=generated.slot,
        numerology=generator.mu,
    )
    assert len(hits) == 1, f"expected one DCI under RNTI 0x{rnti:04X}, found {len(hits)}"

    # Parse the recovered bits. The monitored format and the config-dependent
    # field widths are semi-static UE knowledge, not scheduling.
    dci = parse_dl_dci(
        hits[0].payload_bits,
        str(dci_pdu["dciFormat"]),
        n_bwp=int(pdsch["BWPSize"]),
        num_dl_bwps=1,
        dmrs_config_type=int(pdsch["dmrsConfigType"]),
        num_codewords=int(pdsch["NrOfCodewords"]),
    )
    cfg = pdsch_from_dci(dci, _semi_static_for(pdsch), rnti=rnti)

    # The recovered geometry is what was transmitted — checked against the PDU,
    # which played no part in producing `cfg`.
    assert (cfg.rb_start, cfg.rb_size) == (int(pdsch["rbStart"]), int(pdsch["rbSize"])), "wrong RBs from RIV"
    assert (cfg.start_symbol_index, cfg.nof_symbols) == (
        int(pdsch["StartSymbolIndex"]),
        int(pdsch["NrOfSymbols"]),
    ), "wrong symbols from the time-domain row"
    assert cfg.modulation == str(pdsch["modulation"]), "wrong modulation from the MCS"
    assert cfg.tbs_bytes == int(pdsch["TBSize"]) // 8, "wrong transport-block size from the MCS"
    assert cfg.rv == int(pdsch["rvIndex"]), "wrong redundancy version"
    # The DMRS bitmap was derived from the mapping table, not copied from the PDU.
    assert cfg.dmrs_symbol_mask == str(pdsch["dlDmrsSymbPos"]), "derived DMRS placement differs from the transmitted one"

    # And the DCI-driven configuration actually decodes the block.
    result = decode_pdsch(
        grid, cfg, sfn=generated.sfn, slot_index=generated.slot, numerology=generator.mu
    )
    assert result.crc_ok, f"PDSCH described by the parsed DCI failed CRC under RNTI 0x{rnti:04X}"
    assert result.transport_block == payload, f"payload differs when decoded from the parsed DCI under 0x{rnti:04X}"
