"""Generating grids and baseband from a waveform document."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from geniq_backend import load_document
from geniq_backend.generate import (
    GenerationError,
    GridGenerator,
    demodulator_scale,
    deterministic_payload,
    dft_size_for,
    generate_iq,
    read_iq,
    write_iq,
)
from geniq_backend.generate.mib import MibError, solve_pdcch_config_sib1


import ocudu_py


@pytest.fixture
def doc(ssb_document_path: Path):
    return load_document(ssb_document_path)


@pytest.fixture
def small_doc():
    """A 10 MHz carrier — the same code paths, a twentieth of the samples."""
    return load_document(Path(__file__).parent / "fixtures" / "fdd-qpsk.json")


# ---- Payload determinism ----


def test_unspecified_payloads_are_reproducible() -> None:
    """`payloadHex: null` means the generator chooses — but always the same way.

    The pcap and IQ artifacts are compared against each other and regenerated
    across runs. Random filler would make every one of those comparisons fail
    for reasons unrelated to the signal.
    """
    a = deterministic_payload(2048, seed=7, sfn=1, slot=2, pdu_index=0)
    b = deterministic_payload(2048, seed=7, sfn=1, slot=2, pdu_index=0)
    assert a == b and len(a) == 256


@pytest.mark.parametrize(
    "changed",
    [{"seed": 8}, {"sfn": 2}, {"slot": 3}, {"pdu_index": 1}],
)
def test_payload_depends_on_every_coordinate(changed: dict) -> None:
    base = dict(seed=7, sfn=1, slot=2, pdu_index=0)
    assert deterministic_payload(512, **base) != deterministic_payload(512, **{**base, **changed})


def test_a_payload_that_is_not_whole_bytes_is_refused() -> None:
    with pytest.raises(GenerationError, match="not a whole number of bytes"):
        deterministic_payload(101, seed=0, sfn=0, slot=0, pdu_index=0)


# ---- MIB ----


def test_the_mib_points_at_a_coreset_a_ue_can_actually_find(doc) -> None:
    """The whole point of solving pdcch-ConfigSIB1 rather than inventing it.

    A UE recovers CORESET#0 by looking the index up in TS 38.213 Tables
    13-1..13-10, so the generator must emit an index whose entry *is* the
    CORESET the PDCCH occupies.
    """
    gen = GridGenerator(doc)
    solved = gen.pdcch_config_sib1
    assert solved is not None, f"no MIB solution: {gen.warnings}"

    si = doc.waveform["si"]["sib1"]
    assert solved.n_rb_coreset == si["coreset0"]["nRb"]
    assert solved.n_symb_coreset == si["coreset0"]["nSymb"]
    assert solved.rb_offset == si["coreset0"]["rbOffset"]
    assert (solved.o, solved.m) == (si["searchSpace0"]["O"], si["searchSpace0"]["M"])


def test_pdcch_config_sib1_packs_both_indices_into_one_byte(doc) -> None:
    solved = GridGenerator(doc).pdcch_config_sib1
    assert solved.byte == (solved.coreset0_index << 4) | solved.searchspace0_index
    assert 0 <= solved.byte <= 255


def test_an_unreachable_coreset_is_reported_not_approximated() -> None:
    """48 RB exists in Table 13-4 only at offsets 12, 14 and 16.

    Silently substituting a nearby index would produce a MIB pointing at a
    CORESET that is not where the PDCCH is: a signal that measures correctly
    and decodes nowhere.
    """
    with pytest.raises(MibError, match="not reachable from any MIB"):
        solve_pdcch_config_sib1(
            band=78, ssb_scs_khz=30, pdcch_scs_khz=30, k_ssb=0,
            n_rb_coreset=48, n_symb_coreset=2, rb_offset=0,
        )


def test_an_unannounced_sib1_leaves_the_field_zero(ssb_document_path: Path) -> None:
    raw = json.loads(ssb_document_path.read_text())
    raw["waveform"]["si"]["sib1"]["enabled"] = False
    assert GridGenerator(load_document(raw)).pdcch_config_sib1 is None


def test_mib_is_24_bits(doc) -> None:
    slot = GridGenerator(doc).generate_slot(doc.slots[0])
    assert slot.mibs, "the SSB fixture must produce a MIB"
    assert all(len(m.bits) == ocudu_py.MIB_PAYLOAD_SIZE for m in slot.mibs)
    assert set(slot.mibs[0].bit_string) <= {"0", "1"}


def test_the_mib_sfn_tracks_the_slot(doc) -> None:
    gen = GridGenerator(doc)
    for slot in doc.slots:
        generated = gen.generate_slot(slot)
        for mib in generated.mibs:
            assert mib.sfn == generated.sfn


# ---- Grid generation ----


def test_every_fixture_generates(any_document_path: Path) -> None:
    gen = GridGenerator(load_document(any_document_path))
    slots = list(gen.generate())
    assert slots
    assert any(np.count_nonzero(s.grid) for s in slots), "a waveform with an entirely empty grid is a bug"


def test_grid_geometry_matches_the_carrier(doc) -> None:
    gen = GridGenerator(doc)
    slot = gen.generate_slot(doc.slots[0])
    assert slot.grid.shape == (1, gen.nof_symbols, doc.n_rb * 12)
    assert slot.grid.dtype == np.complex64


def test_generation_is_deterministic(doc) -> None:
    first = list(GridGenerator(doc, seed=3).generate())
    second = list(GridGenerator(doc, seed=3).generate())
    assert all(np.array_equal(a.grid, b.grid) for a, b in zip(first, second))


def test_a_different_seed_changes_the_data_but_not_the_geometry(doc) -> None:
    a = GridGenerator(doc, seed=1).generate_slot(doc.slots[0])
    b = GridGenerator(doc, seed=2).generate_slot(doc.slots[0])
    assert not np.array_equal(a.grid, b.grid)
    # The occupied positions are set by the schedule, not the payload.
    assert np.array_equal(a.grid != 0, b.grid != 0)


def test_transport_blocks_are_recorded_at_their_declared_size(doc) -> None:
    gen = GridGenerator(doc)
    for slot_json in doc.slots:
        slot = gen.generate_slot(slot_json)
        declared = {
            int(p["pduIndex"]): int(p["TBSize"]) // 8
            for p in slot_json["dlTti"]["pdus"]
            if p["pduType"] == "PDSCH"
        }
        assert {k: len(v) for k, v in slot.transport_blocks.items()} == declared


def test_an_explicit_payload_of_the_wrong_size_is_refused(doc) -> None:
    slot = next(s for s in doc.slots if s["txData"]["pdus"])
    slot["txData"]["pdus"][0]["payloadHex"] = "00ff"
    with pytest.raises(GenerationError, match="declares a"):
        GridGenerator(doc).generate_slot(slot)


def test_an_explicit_payload_is_used_verbatim(doc) -> None:
    slot = next(s for s in doc.slots if s["txData"]["pdus"])
    pdu = slot["txData"]["pdus"][0]
    payload = bytes(range(256)) * (int(pdu["TBSize"]) // 8 // 256) + b"\x00" * (int(pdu["TBSize"]) // 8 % 256)
    pdu["payloadHex"] = payload.hex()
    generated = GridGenerator(doc).generate_slot(slot)
    assert generated.transport_blocks[int(pdu["pduIndex"])] == payload


# ---- Baseband ----


@pytest.mark.parametrize("n_rb", [11, 51, 52, 106, 273])
def test_dft_size_covers_the_carrier(n_rb: int) -> None:
    size = dft_size_for(n_rb)
    assert size >= n_rb * 12
    assert size & (size - 1) == 0, "a power of two keeps every receiver FFT on the fast path"


def test_iq_sample_rate_follows_from_the_dft(small_doc) -> None:
    wf = generate_iq(small_doc)
    assert wf.sample_rate_hz == wf.dft_size * 15e3 * (2**wf.mu)
    # 20 slots at mu=0 is 20 ms; at mu=1, 10 ms. Either way a whole number of frames.
    assert wf.duration_s == pytest.approx(len(wf.slot_offsets) / (1000 * 2**wf.mu), rel=1e-9)


def test_slot_offsets_tile_the_stream_exactly(small_doc) -> None:
    wf = generate_iq(small_doc)
    cursor = 0
    for entry in wf.slot_offsets:
        assert entry["sampleOffset"] == cursor
        cursor += entry["sampleCount"]
    assert cursor == len(wf.samples), "a gap or overlap here misaligns every downstream slot"


def test_demodulating_recovers_the_transmitted_grid_exactly(small_doc) -> None:
    """The scale convention, verified rather than assumed.

    ocudu's DFT pair is unnormalised, so the round trip gains a factor of the
    DFT size on top of the modulator's scale; `demodulator_scale` undoes exactly
    that. The int16 samples in between are absorbed by the bf16 grid, so this
    asserts a floating point noise floor, not a tolerance — anything larger
    means the convention drifted, or the level left too little int16 headroom.
    """
    gen = GridGenerator(small_doc, seed=5)
    slots = list(gen.generate())
    wf = generate_iq(small_doc, generator=gen, slots=slots)

    demod = ocudu_py.OfdmDemodulator(
        numerology=wf.mu, bw_rb=wf.n_rb, dft_size=wf.dft_size,
        cyclic_prefix=wf.cyclic_prefix, scale=demodulator_scale(wf.dft_size),
    )
    checked = 0
    for entry, generated in zip(wf.slot_offsets, slots):
        if not np.count_nonzero(generated.grid):
            continue
        segment = wf.samples[entry["sampleOffset"] : entry["sampleOffset"] + entry["sampleCount"]]
        grid = ocudu_py.ResourceGrid(1, gen.nof_symbols, gen.nof_subc)
        demod.demodulate(grid, segment, 0, entry["slotInSubframe"])
        rx, tx = grid.to_numpy(), generated.grid
        occupied = tx != 0
        evm = np.sqrt((np.abs(rx[occupied] - tx[occupied]) ** 2).mean() / (np.abs(tx[occupied]) ** 2).mean())
        assert evm < 1e-5, f"slot {entry['slot']} EVM {evm:.2e}"
        checked += 1
    assert checked, "no occupied slot was checked"


def test_iq_generation_is_deterministic(small_doc) -> None:
    assert np.array_equal(generate_iq(small_doc, seed=4).samples, generate_iq(small_doc, seed=4).samples)


def test_an_empty_document_will_not_silently_produce_an_empty_file(small_doc) -> None:
    small_doc.fapi["slots"] = []
    with pytest.raises(GenerationError, match="nothing to modulate"):
        generate_iq(small_doc)


# ---- The artifact on disk ----


def test_complex64_file_round_trips_exactly(tmp_path: Path, small_doc) -> None:
    wf = generate_iq(small_doc)
    path, sidecar = write_iq(tmp_path / "wf.iq", wf)
    assert sidecar.exists()
    back = read_iq(path)
    assert np.array_equal(back.samples, wf.samples)
    assert (back.sample_rate_hz, back.dft_size, back.mu) == (wf.sample_rate_hz, wf.dft_size, wf.mu)


def test_int16_file_round_trips_within_quantisation(tmp_path: Path, small_doc) -> None:
    wf = generate_iq(small_doc)
    path, _ = write_iq(tmp_path / "wf16.iq", wf, dtype="int16")
    back = read_iq(path)
    # They were 16-bit integers when the modulator wrote them.
    np.testing.assert_allclose(back.samples, wf.samples, atol=1e-7)


def test_samples_without_a_sidecar_are_refused(tmp_path: Path, small_doc) -> None:
    """Raw samples do not say their own sample rate.

    Reading them without the sidecar would mean guessing, and a guessed sample
    rate produces a plausible-looking, entirely wrong analysis.
    """
    path, sidecar = write_iq(tmp_path / "wf.iq", generate_iq(small_doc))
    sidecar.unlink()
    with pytest.raises(FileNotFoundError, match="sidecar"):
        read_iq(path)


def test_sidecar_records_what_a_consumer_needs(tmp_path: Path, small_doc) -> None:
    wf = generate_iq(small_doc)
    meta = wf.metadata()
    for key in ("sampleRateHz", "centreFrequencyHz", "dftSize", "cyclicPrefix", "mu", "slots", "dtype"):
        assert key in meta
    assert meta["demodulatorScale"] == demodulator_scale(wf.dft_size)


def test_an_unknown_dtype_is_refused(tmp_path: Path, small_doc) -> None:
    with pytest.raises(ValueError, match="Unsupported sample dtype"):
        write_iq(tmp_path / "wf.iq", generate_iq(small_doc), dtype="float8")
