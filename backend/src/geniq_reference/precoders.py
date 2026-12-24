"""The codebooks of a PUSCH: W for a number of antenna ports and layers and a TPMI (TS 38.211 §6.3.1.5)."""

from __future__ import annotations

import math

import numpy as np

_VALUE = {"0": 0, "1": 1, "-1": -1, "j": 1j, "-j": -1j}


def _columns(text: str) -> list[np.ndarray]:
    """Single-layer precoders, one per line, their antenna ports from left to right."""
    return [np.array([[_VALUE[entry]] for entry in line.split()]) for line in text.strip().splitlines()]


def _matrices(text: str) -> list[np.ndarray]:
    """Precoders of several layers, one per line: a row per antenna port, rows separated by `/`."""
    return [
        np.array([[_VALUE[entry] for entry in row.split()] for row in line.split("/")])
        for line in text.strip().splitlines()
    ]


#: Table 6.3.1.5-1: one layer, two ports.
ONE_LAYER_TWO_PORTS = [w / math.sqrt(2) for w in _columns("""
    1 0
    0 1
    1 1
    1 -1
    1 j
    1 -j
""")]

#: Table 6.3.1.5-3: one layer, four ports, transform precoding disabled.
ONE_LAYER_FOUR_PORTS = [w / 2 for w in _columns("""
    1 0 0 0
    0 1 0 0
    0 0 1 0
    0 0 0 1
    1 0 1 0
    1 0 -1 0
    1 0 j 0
    1 0 -j 0
    0 1 0 1
    0 1 0 -1
    0 1 0 j
    0 1 0 -j
    1 1 1 1
    1 1 j j
    1 1 -1 -1
    1 1 -j -j
    1 j 1 j
    1 j j -1
    1 j -1 -j
    1 j -j 1
    1 -1 1 -1
    1 -1 j -j
    1 -1 -1 1
    1 -1 -j j
    1 -j 1 -j
    1 -j j 1
    1 -j -1 j
    1 -j -j -1
""")]

#: Table 6.3.1.5-2: the same with transform precoding enabled.
ONE_LAYER_FOUR_PORTS_TRANSFORM = [w / 2 for w in _columns("""
    1 0 0 0
    0 1 0 0
    0 0 1 0
    0 0 0 1
    1 0 1 0
    1 0 -1 0
    1 0 j 0
    1 0 -j 0
    0 1 0 1
    0 1 0 -1
    0 1 0 j
    0 1 0 -j
    1 1 1 -1
    1 1 j j
    1 1 -1 1
    1 1 -j -j
    1 j 1 j
    1 j j 1
    1 j -1 -j
    1 j -j -1
    1 -1 1 1
    1 -1 j -j
    1 -1 -1 -1
    1 -1 -j j
    1 -j 1 -j
    1 -j j -1
    1 -j -1 j
    1 -j -j 1
""")]

#: Table 6.3.1.5-4: two layers, two ports.
TWO_LAYERS_TWO_PORTS = [
    w * scale for w, scale in zip(_matrices("""
    1 0 / 0 1
    1 1 / 1 -1
    1 1 / j -j
"""), (1 / math.sqrt(2), 1 / 2, 1 / 2))]

#: Table 6.3.1.5-5: two layers, four ports.
TWO_LAYERS_FOUR_PORTS = [
    w * (1 / 2 if tpmi < 14 else 1 / (2 * math.sqrt(2))) for tpmi, w in enumerate(_matrices("""
    1 0 / 0 1 / 0 0 / 0 0
    1 0 / 0 0 / 0 1 / 0 0
    1 0 / 0 0 / 0 0 / 0 1
    0 0 / 1 0 / 0 1 / 0 0
    0 0 / 1 0 / 0 0 / 0 1
    0 0 / 0 0 / 1 0 / 0 1
    1 0 / 0 1 / 1 0 / 0 -j
    1 0 / 0 1 / 1 0 / 0 j
    1 0 / 0 1 / -j 0 / 0 1
    1 0 / 0 1 / -j 0 / 0 -1
    1 0 / 0 1 / -1 0 / 0 -j
    1 0 / 0 1 / -1 0 / 0 j
    1 0 / 0 1 / j 0 / 0 1
    1 0 / 0 1 / j 0 / 0 -1
    1 1 / 1 1 / 1 -1 / 1 -1
    1 1 / 1 1 / j -j / j -j
    1 1 / j j / 1 -1 / j -j
    1 1 / j j / j -j / -1 1
    1 1 / -1 -1 / 1 -1 / -1 1
    1 1 / -1 -1 / j -j / -j j
    1 1 / -j -j / 1 -1 / -j j
    1 1 / -j -j / j -j / 1 -1
"""))]

#: Table 6.3.1.5-6: three layers, four ports.
THREE_LAYERS_FOUR_PORTS = [
    w * (1 / 2 if tpmi < 3 else 1 / (2 * math.sqrt(3))) for tpmi, w in enumerate(_matrices("""
    1 0 0 / 0 1 0 / 0 0 1 / 0 0 0
    1 0 0 / 0 1 0 / 1 0 0 / 0 0 1
    1 0 0 / 0 1 0 / -1 0 0 / 0 0 1
    1 1 1 / 1 -1 1 / 1 1 -1 / 1 -1 -1
    1 1 1 / 1 -1 1 / j j -j / j -j -j
    1 1 1 / -1 1 -1 / 1 1 -1 / -1 1 1
    1 1 1 / -1 1 -1 / j j -j / -j j j
"""))]

#: Table 6.3.1.5-7: four layers, four ports.
FOUR_LAYERS_FOUR_PORTS = [
    w * scale for w, scale in zip(_matrices("""
    1 0 0 0 / 0 1 0 0 / 0 0 1 0 / 0 0 0 1
    1 1 0 0 / 0 0 1 1 / 1 -1 0 0 / 0 0 1 -1
    1 1 0 0 / 0 0 1 1 / j -j 0 0 / 0 0 j -j
    1 1 1 1 / 1 -1 1 -1 / 1 1 -1 -1 / 1 -1 -1 1
    1 1 1 1 / 1 -1 1 -1 / j j -j -j / j -j -j j
"""), (1 / 2, 1 / (2 * math.sqrt(2)), 1 / (2 * math.sqrt(2)), 1 / 4, 1 / 4))]


def codebook(ports: int, layers: int, transform_precoding: bool) -> list[np.ndarray]:
    """The precoders to choose from, by TPMI, each [antenna port][layer]."""
    if transform_precoding and layers != 1:
        raise ValueError("Transform precoding has one layer (§6.3.1.3).")
    tables = {
        (1, 1): [np.eye(1)],
        (2, 1): ONE_LAYER_TWO_PORTS,
        (4, 1): ONE_LAYER_FOUR_PORTS_TRANSFORM if transform_precoding else ONE_LAYER_FOUR_PORTS,
        (2, 2): TWO_LAYERS_TWO_PORTS,
        (4, 2): TWO_LAYERS_FOUR_PORTS,
        (4, 3): THREE_LAYERS_FOUR_PORTS,
        (4, 4): FOUR_LAYERS_FOUR_PORTS,
    }
    if (ports, layers) not in tables:
        raise ValueError(f"There is no codebook for {layers} layers on {ports} antenna ports.")
    return tables[ports, layers]
