"""The time-domain IQ artifact.

Grids become baseband samples through ocudu's OFDM modulator, concatenated in
timeline order. The artifact is a raw sample file plus a JSON sidecar: raw
because that is what every instrument, SDR and analysis tool reads without
negotiation, and a sidecar because a bare `.iq` file that does not say its own
sample rate is close to useless, and burying a header in the samples would
break every one of those tools.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

import numpy as np

from ..document import WaveformDocument
from .grid import GeneratedSlot, GenerationError, GridGenerator, dft_size_for

#: The RMS level, relative to int16 full scale, that a carrier fully loaded with
#: unit-power resource elements can reach. ocudu's modulator writes complex int16
#: and *saturates* (samples come back in full-scale units: 1.0 is 32767), so this
#: is a trade: 18 dB under full scale leaves room for OFDM peaks (a PAPR of about
#: 12 dB at 1e-4) plus power boosts, while int16 quantisation stays near -80 dB.
#: A partly loaded slot sits lower still.
FULL_LOAD_LEVEL_DBFS = -18.0

SAMPLE_DTYPES = {
    "complex64": np.complex64,
    "complex128": np.complex128,
    "int16": np.int16,
}


def slot_in_subframe(slot: int, mu: int) -> int:
    """Convert a slot index within the frame to one within the subframe.

    ocudu's OFDM modulator and demodulator index slots *within the subframe* —
    0 at 15 kHz, 0..1 at 30 kHz, and so on. Handing them a slot index within the
    frame is not a harmless off-by-one: they use it to look up cyclic prefix
    lengths, and past the end of the subframe that reads beyond the symbol table
    and returns both a wrong slot length and unusable samples.

    The upper-PHY processors take the slot within the *frame* instead, because
    that is what `slot_point` means. The two conventions sit one function call
    apart, so the conversion is named rather than inlined.
    """
    return slot % (2**mu)


def modulator_scale(dft_size: int) -> float:
    """What ocudu's modulator applies after its (unnormalised) inverse DFT.

    A unit-power resource element on each of ``N_active`` subcarriers sums to an
    RMS of ``sqrt(N_active)`` out of the inverse DFT, so ``L / sqrt(N_DFT)`` puts a
    full carrier at ``L·sqrt(N_active / N_DFT)``, never above the
    :data:`FULL_LOAD_LEVEL_DBFS` level ``L``. Depending on the DFT size alone
    keeps the scale derivable from the sidecar, with no pass over the samples.
    """
    return 10.0 ** (FULL_LOAD_LEVEL_DBFS / 20.0) / math.sqrt(dft_size)


def demodulator_scale(dft_size: int) -> float:
    """The demodulator scale that inverts :func:`modulator_scale`.

    ocudu's forward and inverse DFTs are both unnormalised, so a round trip
    gains ``N_DFT`` on top of the modulator's scale; ``1 / (N_DFT · scale)``
    returns the grid at the amplitude it was written with. The modulator's int16
    output carries about -80 dB of quantisation, but ocudu's grid stores bf16,
    whose step is far coarser, so each resource element rounds back to exactly
    the value it was written with — the tests assert that, not a tolerance.
    """
    return 1.0 / (dft_size * modulator_scale(dft_size))


@dataclass
class IqWaveform:
    """Baseband samples and everything needed to interpret them."""

    samples: np.ndarray
    sample_rate_hz: float
    centre_frequency_hz: float
    mu: int
    n_rb: int
    dft_size: int
    cyclic_prefix: str
    #: Sample offset of each generated slot, so a consumer can seek to one.
    slot_offsets: list[dict[str, Any]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    #: Receive antennas. 1 = SISO (samples is 1-D); >1 = MIMO (samples is
    #: ``(nof_rx, nof_samples)``, written antenna-major).
    nof_rx: int = 1
    #: The transmit port the samples are of, before any channel.
    port: int = 0

    @property
    def _nof_samples(self) -> int:
        return int(self.samples.shape[-1])

    @property
    def duration_s(self) -> float:
        return self._nof_samples / self.sample_rate_hz

    def metadata(self) -> dict[str, Any]:
        return {
            "format": "interleaved complex, little-endian",
            "dtype": str(self.samples.dtype),
            "sampleCount": self._nof_samples,
            "nofRx": self.nof_rx,
            "link": "downlink",
            "port": self.port,
            "sampleRateHz": self.sample_rate_hz,
            "centreFrequencyHz": self.centre_frequency_hz,
            "durationSeconds": self.duration_s,
            "mu": self.mu,
            "subcarrierSpacingKhz": 15 * (2**self.mu),
            "carrierBandwidthRb": self.n_rb,
            "dftSize": self.dft_size,
            "cyclicPrefix": self.cyclic_prefix,
            "modulatorScale": modulator_scale(self.dft_size),
            "demodulatorScale": demodulator_scale(self.dft_size),
            "slots": self.slot_offsets,
            "warnings": self.warnings,
        }


def generate_iq(
    doc: WaveformDocument,
    *,
    seed: int = 0,
    dft_size: int | None = None,
    slots: Iterable[GeneratedSlot] | None = None,
    generator: GridGenerator | None = None,
    channel: "MimoChannel | None" = None,
    port: int = 0,
) -> IqWaveform:
    """Modulate one transmit port of a document into a contiguous baseband stream.

    ``slots`` lets a caller reuse grids they already generated — the pcap and IQ
    artifacts describe the same signal, and generating the grids twice would
    both waste time and risk the two artifacts disagreeing.
    """
    import ocudu_py

    gen = generator or GridGenerator(doc, seed=seed)
    n_dft = dft_size or dft_size_for(gen.n_rb)
    sample_rate = n_dft * gen.scs_khz * 1e3

    modulator = ocudu_py.OfdmModulator(
        numerology=gen.mu,
        bw_rb=gen.n_rb,
        dft_size=n_dft,
        cyclic_prefix=gen.cyclic_prefix,
        scale=modulator_scale(n_dft),
        # Baseband: the sidecar records the centre frequency instead. Handing
        # ocudu a non-zero centre would apply the phase compensation of
        # TS 38.211 §5.4, which belongs to an upconverting radio, not to a file.
        centre_freq_hz=0.0,
    )

    offsets: list[dict[str, Any]] = []
    cursor = 0
    source = list(slots) if slots is not None else list(gen.generate())
    if not source:
        raise GenerationError("The document has no slots; there is nothing to modulate.")

    # Without a channel, this is what ``port`` transmits. With one, the N_tx transmit
    # ports are mixed into N_rx receive antennas (frequency domain) and each RX
    # antenna is modulated — the sample stream is antenna-major.
    nof_rx = channel.nof_rx if channel is not None else 1
    tx_grid = ocudu_py.ResourceGrid(nof_ports=gen.nof_ports, nof_symbols=gen.nof_symbols, nof_subc=gen.nof_subc)
    rx_grid = (
        ocudu_py.ResourceGrid(nof_ports=nof_rx, nof_symbols=gen.nof_symbols, nof_subc=gen.nof_subc)
        if channel is not None
        else tx_grid
    )
    ant_chunks: list[list[np.ndarray]] = [[] for _ in range(nof_rx)]
    for generated in source:
        sisf = slot_in_subframe(generated.slot, gen.mu)
        if channel is not None:
            rx_grid.set_all_zero()
            rx_grid.from_numpy(channel.apply(generated.grid))
        else:
            tx_grid.set_all_zero()
            tx_grid.from_numpy(generated.grid)
        n_samp = 0
        for r in range(nof_rx):
            samples = np.asarray(modulator.modulate(rx_grid, port if channel is None else r, sisf), dtype=np.complex64)
            ant_chunks[r].append(samples)
            n_samp = len(samples)
        offsets.append(
            {
                "sfn": generated.sfn,
                "slot": generated.slot,
                "absoluteSlot": generated.absolute_slot,
                "direction": generated.direction,
                "sampleOffset": cursor,
                "sampleCount": int(n_samp),
                "slotInSubframe": sisf,
            }
        )
        cursor += n_samp

    per_ant = [np.concatenate(ant_chunks[r]) for r in range(nof_rx)]
    samples = per_ant[0] if nof_rx == 1 else np.stack(per_ant)

    # ocudu saturates to int16 rather than failing, so a clipped sample is only
    # visible as a component sitting on full scale (±1.0 in these units).
    warnings = list(gen.warnings)
    clipped = int(np.count_nonzero((np.abs(samples.real) >= 1.0) | (np.abs(samples.imag) >= 1.0)))
    if clipped:
        warnings.append(
            f"{clipped} sample(s) reached int16 full scale and were clipped by the modulator; "
            f"the grid is more than {-FULL_LOAD_LEVEL_DBFS:g} dB of headroom above a full unit-power carrier."
        )

    return IqWaveform(
        samples=samples,
        sample_rate_hz=sample_rate,
        centre_frequency_hz=doc.centre_frequency_hz,
        mu=gen.mu,
        n_rb=gen.n_rb,
        dft_size=n_dft,
        cyclic_prefix=gen.cyclic_prefix,
        slot_offsets=offsets,
        warnings=warnings,
        nof_rx=nof_rx,
        port=port,
    )


def iq_file_names(stem: str, nof_ports: int) -> list[str]:
    """One file per transmit port, as the Rust generator names them."""
    return [f"{stem}.iq"] if nof_ports == 1 else [f"{stem}.port{port}.iq" for port in range(nof_ports)]


def write_iq(path: str | Path, waveform: IqWaveform, *, dtype: str = "complex64") -> tuple[Path, Path]:
    """Write the samples and their sidecar. Returns both paths.

    ``int16`` is offered because most SDRs and capture tools want it. These are the
    integers ocudu's modulator produced: its level leaves room for OFDM peaks, and
    a scale that does not depend on the samples lets a waveform be written as it is
    generated and keeps two ports comparable.
    """
    if dtype not in SAMPLE_DTYPES:
        raise ValueError(f"Unsupported sample dtype '{dtype}'; expected one of {sorted(SAMPLE_DTYPES)}.")

    iq_path = Path(path)
    iq_path.parent.mkdir(parents=True, exist_ok=True)
    meta = waveform.metadata()

    if dtype == "int16":
        scale = 32767.0
        parts = waveform.samples.astype(np.complex64).view(np.float32)
        np.round(parts.clip(-1, 1) * scale).astype("<i2").tofile(iq_path)
        meta.update({"dtype": "int16", "int16Scale": scale})
    else:
        waveform.samples.astype(SAMPLE_DTYPES[dtype]).tofile(iq_path)
        meta["dtype"] = dtype

    sidecar = iq_path.with_suffix(iq_path.suffix + ".json")
    sidecar.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return iq_path, sidecar


def read_iq(path: str | Path) -> IqWaveform:
    """Read back a written artifact, undoing any int16 scaling."""
    iq_path = Path(path)
    sidecar = iq_path.with_suffix(iq_path.suffix + ".json")
    if not sidecar.exists():
        raise FileNotFoundError(
            f"No sidecar at {sidecar}. Raw samples alone do not say their sample rate, "
            "so the artifact cannot be interpreted without it."
        )
    meta = json.loads(sidecar.read_text(encoding="utf-8"))

    dtype = meta.get("dtype", "complex64")
    if dtype == "int16":
        raw = np.fromfile(iq_path, dtype=np.int16).astype(np.float32)
        samples = (raw[0::2] + 1j * raw[1::2]).astype(np.complex64) / float(meta["int16Scale"])
    else:
        samples = np.fromfile(iq_path, dtype=SAMPLE_DTYPES[dtype]).astype(np.complex64)

    return IqWaveform(
        samples=samples,
        sample_rate_hz=float(meta["sampleRateHz"]),
        centre_frequency_hz=float(meta["centreFrequencyHz"]),
        mu=int(meta["mu"]),
        n_rb=int(meta["carrierBandwidthRb"]),
        dft_size=int(meta["dftSize"]),
        cyclic_prefix=str(meta["cyclicPrefix"]),
        slot_offsets=list(meta.get("slots", [])),
        warnings=list(meta.get("warnings", [])),
        port=int(meta.get("port", 0)),
    )
