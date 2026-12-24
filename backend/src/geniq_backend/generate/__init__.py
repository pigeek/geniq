"""Turning a waveform document into a signal.

``grid`` produces per-slot resource grids from the document's FAPI projection;
``iq`` modulates those into baseband samples; ``mib`` builds the MIB the SS/PBCH
block carries. The OFH/pcap artifact is built from the same grids — see
:mod:`geniq_backend.ofh`.
"""

from .grid import EngineRefusal, GeneratedSlot, GenerationError, GridGenerator, deterministic_payload, dft_size_for
from .iq import (
    FULL_LOAD_LEVEL_DBFS,
    IqWaveform,
    demodulator_scale,
    generate_iq,
    iq_file_names,
    modulator_scale,
    read_iq,
    write_iq,
)
from .mib import Mib, MibError, PdcchConfigSib1, build_mib, solve_pdcch_config_sib1

__all__ = [
    "EngineRefusal",
    "FULL_LOAD_LEVEL_DBFS",
    "GeneratedSlot",
    "GenerationError",
    "GridGenerator",
    "IqWaveform",
    "Mib",
    "MibError",
    "PdcchConfigSib1",
    "build_mib",
    "demodulator_scale",
    "deterministic_payload",
    "dft_size_for",
    "generate_iq",
    "iq_file_names",
    "modulator_scale",
    "read_iq",
    "solve_pdcch_config_sib1",
    "write_iq",
]
