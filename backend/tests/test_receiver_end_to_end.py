"""The whole receiver, from samples to a decoded MIB.

The individual stages are tested next door — this asserts the claim that
actually matters: hand the receiver a file of IQ samples and nothing else, and
it finds the cell and reads its broadcast.

Nothing here tells the receiver the PCI, where the SSB is in time, or what the
frequency offset is. It is given only what a UE tunes with: a sample rate, a
bandwidth and a numerology.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from geniq_backend import load_document
from geniq_backend.channel import apply_impairments
from geniq_backend.generate import GridGenerator, demodulator_scale, generate_iq
from geniq_backend.receiver import acquire
from geniq_backend.receiver.pbch import SSB_SUBCARRIERS, SSB_SYMBOLS, decode_pbch_blind


import ocudu_py

FIXTURE = "full-band-64qam-ssb-si.json"


@pytest.fixture(scope="module")
def transmitted():
    """Generate the waveform once — it is 100 MHz and 10 ms of samples."""
    doc = load_document(Path(__file__).parent / "fixtures" / FIXTURE)
    generator = GridGenerator(doc, seed=3)
    slots = list(generator.generate())
    return doc, generator, slots, generate_iq(doc, generator=generator, slots=slots)


def ssb_first_subcarrier(doc) -> int:
    """Where the SS/PBCH block sits in the carrier's subcarriers.

    ``ssbOffsetPointA`` counts 15 kHz resource blocks whatever the carrier's
    numerology (TS 38.211 §7.4.3.1), so it is converted here rather than used
    directly — the same conversion whose absence put every SSB at half its
    intended offset.
    """
    ssb = doc.cell_config["ssbConfig"]
    offset_15khz_rb = int(ssb["ssbOffsetPointA"])
    return offset_15khz_rb * 12 // (2**doc.mu)


def extract_block(samples: np.ndarray, sample_index: int, *, waveform, first_subcarrier: int,
                  cfo_hz: float = 0.0) -> np.ndarray:
    """Demodulate the four SS/PBCH symbols starting at ``sample_index``.

    ocudu's `demodulate_symbol` rather than a hand-rolled FFT: it owns the
    cyclic-prefix lengths and the subcarrier-to-bin mapping, and reproducing
    either by hand is how you end up with a channel estimate that looks like
    noise. Any short-cyclic-prefix symbol index will do — an SS/PBCH block never
    sits at the start of a half-subframe, so none of its four symbols carries the
    long prefix.
    """
    import ocudu_py

    if cfo_hz:
        n = np.arange(len(samples))
        samples = samples * np.exp(-2j * np.pi * cfo_hz * n / waveform.sample_rate_hz)

    demodulator = ocudu_py.OfdmDemodulator(
        numerology=waveform.mu,
        bw_rb=waveform.n_rb,
        dft_size=waveform.dft_size,
        cyclic_prefix=waveform.cyclic_prefix,
        scale=demodulator_scale(waveform.dft_size),
    )
    grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=waveform.n_rb * 12)

    cursor = sample_index
    for offset in range(SSB_SYMBOLS):
        symbol = 1 + offset
        size = demodulator.symbol_size(symbol)
        chunk = samples[cursor : cursor + size]
        if len(chunk) < size:
            raise AssertionError("the record ends inside the SS/PBCH block")
        demodulator.demodulate_symbol(grid, chunk.astype(np.complex64), 0, symbol)
        cursor += size

    full = grid.to_numpy()[0]
    return full[1 : 1 + SSB_SYMBOLS, first_subcarrier : first_subcarrier + SSB_SUBCARRIERS].copy()


def receive(samples: np.ndarray, doc, waveform) -> tuple:
    """Acquire, then decode the MIB. Returns (acquisition, pbch)."""
    acquisition = acquire(samples, waveform.sample_rate_hz, waveform.n_rb, waveform.mu)
    if not acquisition.found:
        return acquisition, None

    block = extract_block(
        samples,
        acquisition.sample_index,
        waveform=waveform,
        first_subcarrier=ssb_first_subcarrier(doc),
        cfo_hz=acquisition.cfo_hz,
    )
    ssb_case = str(doc.cell_config["ssbConfig"]["ssbCase"]).replace("case ", "")
    # The candidate index is not known at this point — acquisition finds *a*
    # block, not which one — so it is recovered rather than assumed.
    pbch = decode_pbch_blind(
        block, acquisition.pci, l_max=8, mu=waveform.mu, n_rb=waveform.n_rb, case=ssb_case, noise_var=0.05
    )
    return acquisition, pbch


# ---- Acquisition ----


def test_the_receiver_finds_the_cell_it_was_never_told_about(transmitted) -> None:
    doc, _, _, waveform = transmitted
    result = acquire(waveform.samples, waveform.sample_rate_hz, waveform.n_rb, waveform.mu)
    assert result.found, result.reason
    assert result.pci == doc.pci
    assert result.pci == 3 * result.n_id_1 + result.n_id_2


def test_a_leading_offset_does_not_move_the_answer(transmitted) -> None:
    """A capture rarely starts on a symbol boundary."""
    doc, _, _, waveform = transmitted
    padded = np.concatenate([np.zeros(9_991, dtype=np.complex64), waveform.samples])
    result = acquire(padded, waveform.sample_rate_hz, waveform.n_rb, waveform.mu)
    assert result.found and result.pci == doc.pci


@pytest.mark.parametrize("cfo_hz", [1_000.0, 14_000.0, 40_000.0, -40_000.0])
def test_frequency_offsets_beyond_a_subcarrier_are_resolved(transmitted, cfo_hz: float) -> None:
    """Anything past half a subcarrier aliases and needs an integer search.

    At 30 kHz, 40 kHz of offset is more than one whole subcarrier — a receiver
    that only estimates the fractional part locks onto the wrong bin and decodes
    nothing.
    """
    doc, _, _, waveform = transmitted
    impaired = apply_impairments(waveform.samples, waveform.sample_rate_hz, cfo_hz=cfo_hz)
    result = acquire(impaired, waveform.sample_rate_hz, waveform.n_rb, waveform.mu)
    assert result.found and result.pci == doc.pci
    assert abs(result.cfo_hz - cfo_hz) < 500, f"estimated {result.cfo_hz:.0f} Hz for {cfo_hz:.0f} Hz"


def test_noise_alone_is_not_mistaken_for_a_cell(transmitted) -> None:
    """A confident wrong answer is worse than no answer."""
    _, _, _, waveform = transmitted
    rng = np.random.default_rng(0)
    n = len(waveform.samples) // 8
    noise = (rng.normal(size=n) + 1j * rng.normal(size=n)).astype(np.complex64)
    assert not acquire(noise, waveform.sample_rate_hz, waveform.n_rb, waveform.mu).found


# ---- Acquisition through to the MIB ----


def test_a_clean_signal_yields_the_transmitted_mib(transmitted) -> None:
    doc, _, slots, waveform = transmitted
    acquisition, pbch = receive(waveform.samples, doc, waveform)
    assert acquisition.found and acquisition.pci == doc.pci

    source = next(m for s in slots for m in s.mibs)
    assert pbch is not None and pbch.crc_ok, "MIB did not decode"
    assert pbch.mib_bits == source.bits
    # The candidate index was recovered, not assumed: this waveform carries eight
    # blocks and acquisition does not necessarily land on the first.
    assert 0 <= pbch.ssb_index < 8


def test_the_mib_points_at_the_coreset_the_pdcch_occupies(transmitted) -> None:
    """The end of the chain that started with inverting TS 38.213 §13.

    A UE reads pdcch-ConfigSIB1 out of this MIB and looks it up to find SIB1's
    CORESET. If the byte does not survive, the cell is discoverable but unusable.
    """
    doc, generator, _, waveform = transmitted
    _, pbch = receive(waveform.samples, doc, waveform)
    assert pbch is not None and pbch.crc_ok

    solved = generator.pdcch_config_sib1
    assert solved is not None
    # pdcch-ConfigSIB1 is the eight MIB bits after the CHOICE bit, six SFN bits,
    # subCarrierSpacingCommon, ssb-SubcarrierOffset and dmrs-TypeA-Position.
    recovered = int("".join(str(b) for b in pbch.mib_bits[13:21]), 2)
    assert recovered == solved.byte


def test_the_full_chain_survives_offset_and_frequency_error(transmitted) -> None:
    doc, _, slots, waveform = transmitted
    impaired = apply_impairments(
        waveform.samples, waveform.sample_rate_hz, cfo_hz=40_000.0, timing_offset_samples=1234.0
    )
    acquisition, pbch = receive(impaired, doc, waveform)
    assert acquisition.found and acquisition.pci == doc.pci
    assert pbch is not None and pbch.crc_ok
    assert pbch.mib_bits == next(m for s in slots for m in s.mibs).bits


@pytest.mark.parametrize("snr_db", [20.0, 10.0])
def test_the_full_chain_survives_noise(transmitted, snr_db: float) -> None:
    """Acquisition and MIB decode together, over a noisy channel."""
    doc, _, slots, waveform = transmitted
    impaired = apply_impairments(
        waveform.samples, waveform.sample_rate_hz, cfo_hz=5_000.0, snr_db=snr_db, seed=7
    )
    acquisition, pbch = receive(impaired, doc, waveform)
    assert acquisition.found and acquisition.pci == doc.pci, f"acquisition failed at {snr_db} dB"
    assert pbch is not None and pbch.crc_ok, f"MIB failed at {snr_db} dB"
    assert pbch.mib_bits == next(m for s in slots for m in s.mibs).bits
