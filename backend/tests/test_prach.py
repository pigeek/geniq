"""PRACH: Rust against the reference, and against what ocudu's receiver makes of it.

A preamble is on no resource grid, so what is compared are the samples, and the subcarriers in the capture.
ocudu can generate some of the sequences and detect preambles in samples; what it lacks is in OD-030 to OD-035.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import numpy as np
import pytest

import ocudu_py
from conftest import FIXTURE_DIR
from geniq_reference import prach
from geniq_reference.slot import generate_uplink_slot
from geniq_backend.fapi import codec
from geniq_backend.ofh.capture import read_ofh_capture
from geniq_backend.pcap import read_packets
from test_rust_generator import SEED, SHARED_SPECTRUM, geniq_tx  # noqa: F401  (geniq_tx is a fixture)

FIXTURES = [
    path for path in [*sorted((FIXTURE_DIR / "prach").glob("*.json")), *SHARED_SPECTRUM]
    if json.loads(path.read_text())["waveform"]["prach"]["enabled"]
]
CONFIGURATIONS = json.loads((FIXTURE_DIR / "tables" / "prach-configurations.json").read_text())
UNITS_PER_SUBFRAME = 30720
#: By how much the first symbol of half a subframe is longer than others, 16κ.
LONG_PREFIX = 16


def preambles(document: dict) -> list[tuple[dict, dict]]:
    """Every PRACH PDU, with its slot."""
    return [
        (slot, pdu) for slot in document["fapi"]["slots"] for pdu in slot["ulTti"]["pdus"] if pdu["pduType"] == "PRACH"
    ]


def samples_of(geniq_tx, document: dict, directory: Path, **options) -> tuple[np.ndarray, dict]:  # noqa: F811
    """Antenna port 0 of the uplink, for a grid at amplitude 1, and the sidecar."""
    directory.mkdir()
    (directory / "document").write_text(json.dumps(document))
    result = geniq_tx("generate", directory / "document", directory, name="w", iq=True, **options)
    assert result.returncode == 0, result.stderr
    [path] = [path for path in (directory / "w.uplink.port0.iq", directory / "w.uplink.iq") if path.exists()]
    about = json.loads(Path(f"{path}.json").read_text())
    return np.fromfile(path, np.complex64) / about["modulatorScale"], about


def sent_by_the_reference(document: dict, rate: float, count: int) -> np.ndarray:
    """The preambles alone, on the same samples."""
    cell, slots = document["fapi"]["cellConfig"], document["fapi"]["slots"]
    out = np.zeros(count, complex)
    first = slots[0]["absoluteSlot"]
    assert first % 2 ** cell["mu"] == 0
    for slot, pdu in preambles(document):
        subframe = (slot["absoluteSlot"] - first) // 2 ** cell["mu"]
        per_subframe = round(rate / 1000)
        begin = subframe * per_subframe
        # The longest lasts for less than five subframes.
        part = out[begin : begin + 5 * per_subframe]
        part += prach.signal(cell, pdu, np.arange(len(part)) * UNITS_PER_SUBFRAME / per_subframe)
    return out


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_the_samples_are_the_references(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """What is on the grid stays as it was, and the preambles come on top."""
    document = json.loads(path.read_text())
    alone = copy.deepcopy(document)
    for slot in alone["fapi"]["slots"]:
        others = [pdu for pdu in slot["ulTti"]["pdus"] if pdu["pduType"] != "PRACH"]
        slot["ulTti"] = {"nPDUs": len(others), "pdus": others}
    ours, about = samples_of(geniq_tx, document, tmp_path / "all")
    expected = sent_by_the_reference(document, about["sampleRateHz"], len(ours))
    assert preambles(document) and np.count_nonzero(expected)
    if any(slot["ulTti"]["pdus"] for slot in alone["fapi"]["slots"]):
        expected += samples_of(geniq_tx, alone, tmp_path / "rest")[0]
    # Single precision, for sums of up to 1151 elements of amplitude 1.
    np.testing.assert_allclose(ours, expected, atol=2e-4)


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_the_grid_has_no_preambles(path: Path) -> None:
    document = json.loads(path.read_text())
    for slot, pdu in preambles(document):
        only = slot | {"ulTti": {"nPDUs": 1, "pdus": [pdu]}}
        assert not np.count_nonzero(generate_uplink_slot(document, only, seed=SEED))


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_the_fapi_artifact_is_the_backends(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    result = geniq_tx("generate", path, tmp_path, name="w", fapi=True)
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "w.fapi").read_bytes() == codec.encode(json.loads(path.read_text())["fapi"])


# --- Any preamble ----------------------------------------------------------------------------------------------


def carrier(document: dict, *, scs_khz: int, blocks: int) -> dict:
    """The document's cell with another numerology, and no slots."""
    document = copy.deepcopy(document)
    mu = (scs_khz // 15).bit_length() - 1
    document["fapi"]["cellConfig"] |= {"mu": mu, "SubcarrierSpacing": scs_khz, "carrierBandwidthRb": blocks}
    document["fapi"]["slots"] = []
    return document


def add(document: dict, subframe: int, pdus: list[dict]) -> None:
    """Appends slots up to the end of a subframe, with the PDUs in those their preambles begin in."""
    cell, slots = document["fapi"]["cellConfig"], document["fapi"]["slots"]
    per_subframe = 2 ** cell["mu"]
    empty = {"nPDUs": 0, "pdus": []}
    for index in range(len(slots), (subframe + 1) * per_subframe):
        slots.append({
            "SFN": index // (10 * per_subframe), "Slot": index % (10 * per_subframe), "absoluteSlot": index, "direction": "U",
            "dlTti": copy.deepcopy(empty), "ulTti": copy.deepcopy(empty), "txData": copy.deepcopy(empty),
        })
    for pdu in pdus:
        start = prach.timing(pdu)[0]
        within = [n for n in range(per_subframe) if prach.symbol_start(cell["mu"], 14 * n) <= start]
        request = slots[subframe * per_subframe + within[-1]]["ulTti"]
        request["pdus"].append(pdu)
        request["nPDUs"] += 1


SHORT = [name for name in prach.FORMATS if name not in prach.SPACING_OF_LONG]


def random_preamble(rng: np.random.Generator, cell: dict, template: dict) -> dict:
    scs = cell["SubcarrierSpacing"]
    fits = [
        (length, spacing, carriers[scs][0])
        for (length, spacing), carriers in prach.MAPPING.items()
        # Above 120 kHz is GAP-13.
        if scs in carriers and carriers[scs][0] <= cell["carrierBandwidthRb"] and spacing <= 120
    ]
    length, spacing, blocks = fits[rng.integers(len(fits))]
    if length == 839:
        name = str(rng.choice([f for f, of in prach.SPACING_OF_LONG.items() if of == spacing]))
        restricted = str(rng.choice(["unrestricted", "typeA", "typeB"]))
        zones, last_start = len(prach.CYCLIC_SHIFTS_LONG[spacing, restricted]), 13
    else:
        name, restricted, zones = str(rng.choice(SHORT)), "unrestricted", 16
        sequence, repetitions, _ = prach.FORMATS[name]
        last_start = 14 * spacing // 15 - sequence * repetitions // 2048 - 2
    return template | {
        "prachFormat": name, "prachSubcarrierSpacing": spacing, "prachSequenceLength": length,
        "prachStartSymbol": int(rng.integers(last_start + 1)), "timeOccasion": 0, "numRa": 0,
        "rbStart": int(rng.integers(cell["carrierBandwidthRb"] - blocks + 1)), "rbSize": blocks,
        "rootSequenceIndex": int(rng.integers(length - 1)), "numCs": int(rng.integers(zones)),
        "restrictedSetConfig": restricted, "preambleIndex": int(rng.integers(64)),
        "powerControlOffsetSSDb": round(float(rng.uniform(-6, 6)), 2),
    }


@pytest.mark.parametrize(("scs_khz", "blocks", "count"), [(15, 106, 12), (30, 106, 25), (60, 65, 25), (120, 132, 25)])
def test_random_preambles_agree_with_the_reference(  # noqa: F811
    geniq_tx, tmp_path: Path, scs_khz: int, blocks: int, count: int
) -> None:
    template = preambles(json.loads(FIXTURES[0].read_text()))[0][1]
    document = carrier(json.loads(FIXTURES[0].read_text()), scs_khz=scs_khz, blocks=blocks)
    rng, subframe = np.random.default_rng(scs_khz), 0
    for _ in range(count):
        pdu = random_preamble(rng, document["fapi"]["cellConfig"], template)
        add(document, subframe, [pdu])
        # The next one, right after this one is over or on top of it.
        subframe += int(rng.integers(1, 4 if pdu["prachSubcarrierSpacing"] < 5 else 2))
    add(document, subframe + 4, [])
    ours, about = samples_of(geniq_tx, document, tmp_path / "w")
    np.testing.assert_allclose(ours, sent_by_the_reference(document, about["sampleRateHz"], len(ours)), atol=3e-4)


# --- What ocudu says ------------------------------------------------------------------------------------------


def test_ocudu_has_the_same_random_access_configurations() -> None:
    """Every row but those it reserves (OD-030)."""
    compared = 0
    for (table, rows), (fr2, paired) in zip(CONFIGURATIONS.items(), [(False, True), (False, False), (True, False)], strict=True):
        for index, row in enumerate(rows):
            # An index has 8 bits there, and prach-ConfigurationIndex-v1610 goes on to 262.
            theirs = ocudu_py.prach_configuration(fr2=fr2, paired=paired, index=index) if index < 256 else None
            if theirs is not None:
                assert theirs == row, f"{table} {index}"
                compared += 1
            else:
                assert index > 255 or "B" in row["format"].replace("B4", ""), f"{table} {index}"
    assert compared == 206 + 199 + 179


def test_ocudu_has_the_same_cyclic_shifts() -> None:
    """N_CS. It reserves nothing the specification has."""
    for (spacing, restricted), shifts in prach.CYCLIC_SHIFTS_LONG.items():
        theirs = [ocudu_py.prach_cyclic_shift(spacing, restricted, zone) for zone in range(16)]
        assert theirs == [*shifts, *[None] * (16 - len(shifts))]
    for spacing in (15, 30, 60, 120):
        assert tuple(ocudu_py.prach_cyclic_shift(spacing, "unrestricted", zone) for zone in range(16)) == prach.CYCLIC_SHIFTS_SHORT[139]


@pytest.mark.parametrize(("name", "length", "spacing"), [("0", 839, 1.25), ("3", 839, 5), ("B4", 139, 30)])
def test_ocudu_generates_the_same_sequences(name: str, length: int, spacing: float) -> None:
    """Every root, with another preamble and zone each time."""
    rng = np.random.default_rng(length)
    for root in range(length - 1):
        zone, preamble = int(rng.integers(16)), int(rng.integers(64))
        pdu = {
            "prachSequenceLength": length, "prachSubcarrierSpacing": spacing, "numCs": zone, "rootSequenceIndex": root,
            "restrictedSetConfig": "unrestricted", "preambleIndex": preamble,
        }
        theirs = ocudu_py.prach_sequence(
            name, root_sequence_index=root, preamble_index=preamble, restricted_set="unrestricted", zero_correlation_zone=zone
        )
        np.testing.assert_allclose(theirs / np.sqrt(length), prach.frequency_domain(pdu), atol=2e-5, err_msg=str(pdu))


def received_by_ocudu(document: dict, samples: np.ndarray, about: dict, slot: dict, pdu: dict) -> np.ndarray:
    """[repetition, subcarrier] of one preamble, found by ocudu in the samples."""
    cell = document["fapi"]["cellConfig"]
    mu, rate = cell["mu"], about["sampleRateHz"]
    receiver = ocudu_py.PrachReceiver(numerology=mu, sample_rate_hz=round(rate), fr2=mu == 3)
    index, long = slot["absoluteSlot"] - document["fapi"]["slots"][0]["absoluteSlot"], pdu["prachSequenceLength"] == 839
    subframe, within = divmod(index, 2**mu)
    # From the preamble on, or from the slot on.
    first_symbol = 14 * within if not long else 0
    begin = prach.timing(pdu)[0] if long else prach.symbol_start(mu, first_symbol)
    if not long and mu > 1 and within % 2 ** (mu - 1) == 0 and pdu["prachStartSymbol"] > first_symbol:
        begin += LONG_PREFIX  # which it forgets here (OD-033)
    begin = round((subframe * UNITS_PER_SUBFRAME + begin) * rate / 30.72e6)
    # Formats B2 and B3 it knows only as what follows A2 and A3. 16 bits per sample: not too quiet.
    name = {"B2": "A2/B2", "B3": "A3/B3"}.get(pdu["prachFormat"], pdu["prachFormat"])
    found = receiver.demodulate(
        samples[begin:] * about["modulatorScale"], slot_index=slot["Slot"], format=name, nof_td_occasions=1, nof_fd_occasions=1,
        start_symbol=0 if long else pdu["prachStartSymbol"] - first_symbol, rb_offset=pdu["rbStart"],
        nof_prb=cell["carrierBandwidthRb"],
    )
    return found[0, 0] / about["modulatorScale"]


def as_sent(cell: dict, pdu: dict, rate: float) -> np.ndarray:
    """What ocudu's demodulator, which keeps the energy, should make of a preamble."""
    level = prach.db_to_amplitude(pdu["powerControlOffsetSSDb"]) * np.sqrt(pdu["prachSubcarrierSpacing"] / cell["SubcarrierSpacing"])
    return level * np.sqrt(rate / (pdu["prachSubcarrierSpacing"] * 1000)) * prach.frequency_domain(pdu)


def detectable(numerology: int, rate: float) -> dict[str, list[int]]:
    """The zones ocudu's detector has a threshold for, by format."""
    receiver, out = ocudu_py.PrachReceiver(numerology=numerology, sample_rate_hz=rate, fr2=numerology == 3), {}
    for name, (_, repetitions, _) in prach.FORMATS.items():
        silence = np.zeros((repetitions, 839 if name in prach.SPACING_OF_LONG else 139), np.complex64)
        for zone in range(16):
            try:
                receiver.detect(silence, format=name, root_sequence_index=0, restricted_set="unrestricted", zero_correlation_zone=zone)
            except ValueError:
                continue
            out.setdefault(name, []).append(zone)
    return out


@pytest.mark.parametrize(("scs_khz", "blocks", "rate", "count"), [(15, 52, 15.36e6, 60), (30, 51, 30.72e6, 60), (120, 66, 122.88e6, 60)])
def test_ocudu_receives_preambles(  # noqa: F811
    geniq_tx, tmp_path: Path, scs_khz: int, blocks: int, rate: float, count: int
) -> None:
    """It finds every element where it looks for it, and which of 64 preambles it is, with no delay."""
    template = preambles(json.loads(FIXTURES[0].read_text()))[0][1]
    document = carrier(json.loads(FIXTURES[0].read_text()), scs_khz=scs_khz, blocks=blocks)
    cell, rng = document["fapi"]["cellConfig"], np.random.default_rng(100 + scs_khz)
    zones = detectable(cell["mu"], round(rate))
    chosen = []
    while len(chosen) < count:
        pdu = random_preamble(rng, cell, template) | {"restrictedSetConfig": "unrestricted"}
        long = pdu["prachSequenceLength"] == 839
        # Of short ones it takes only these, and they have to end in the slot they begin in.
        lasts = prach.FORMATS[pdu["prachFormat"]][1] + 1
        spacing_is_the_carriers = pdu["prachSequenceLength"] == 139 and pdu["prachSubcarrierSpacing"] == scs_khz
        if not long and (not spacing_is_the_carriers or pdu["prachStartSymbol"] % 14 + lasts > 13):
            continue
        if pdu["prachFormat"] in zones:
            pdu["numCs"] = int(rng.choice(zones[pdu["prachFormat"]]))
        chosen.append(pdu)
    subframe = 0
    for pdu in chosen:
        add(document, subframe, [pdu])
        subframe += 5 if pdu["prachSequenceLength"] == 839 else 1
    add(document, subframe, [])

    samples, about = samples_of(geniq_tx, document, tmp_path / "w")
    assert about["sampleRateHz"] == rate
    receiver = ocudu_py.PrachReceiver(numerology=cell["mu"], sample_rate_hz=round(rate), fr2=cell["mu"] == 3)
    detected = 0
    for slot, pdu in preambles(document):
        elements = received_by_ocudu(document, samples, about, slot, pdu)
        expected = as_sent(cell, pdu, rate)
        # Its samples have 16 bits and its elements the 8-bit mantissa of bf16.
        error = np.abs(elements - expected).max() / np.abs(expected).max()
        assert error < 0.01, f"{error}: {pdu}"
        if pdu["prachFormat"] not in zones:
            continue
        preamble = {"root_sequence_index": pdu["rootSequenceIndex"], "restricted_set": "unrestricted", "zero_correlation_zone": pdu["numCs"]}
        # The detector misses some preambles that fall between two of its samples, its own as well.
        own = ocudu_py.prach_sequence(pdu["prachFormat"], preamble_index=pdu["preambleIndex"], **preamble)
        own = receiver.detect(np.tile(own, (len(elements), 1)), format=pdu["prachFormat"], **preamble)
        if max((one["metric"] for one in own), default=0) < 1.2:
            continue
        found = max(receiver.detect(elements, format=pdu["prachFormat"], **preamble), key=lambda one: one["metric"])
        assert found["preamble_index"] == pdu["preambleIndex"], pdu
        assert found["delay_us"] == 0, pdu
        detected += 1
    # Of short ones at 120 kHz it has thresholds for three of the nine formats.
    assert detected >= count / 6


@pytest.mark.parametrize("name", ["redcap", "redcap-shared"])
def test_ocudu_tells_redcap_devices_from_others(geniq_tx, tmp_path: Path, name: str) -> None:  # noqa: F811
    """With settings of their own, or by the preamble where both kinds of device share an occasion."""
    document = json.loads((FIXTURE_DIR / "prach" / f"{name}.json").read_text())
    samples, about = samples_of(geniq_tx, document, tmp_path / "w")
    receiver = ocudu_py.PrachReceiver(numerology=1, sample_rate_hz=round(about["sampleRateHz"]), fr2=False)
    slots, sent = dict((id(pdu), slot) for slot, pdu in preambles(document)), []
    for pdus in occasions(document):
        elements = received_by_ocudu(document, samples, about, slots[id(pdus[0])], pdus[0])
        np.testing.assert_allclose(elements, sum(as_sent(document["fapi"]["cellConfig"], pdu, about["sampleRateHz"]) for pdu in pdus) * np.ones((len(elements), 1)), atol=0.02 * np.abs(elements).max())
        found = receiver.detect(
            elements, format=pdus[0]["prachFormat"], root_sequence_index=pdus[0]["rootSequenceIndex"], restricted_set="unrestricted",
            zero_correlation_zone=pdus[0]["numCs"],
        )
        assert {one["preamble_index"] for one in found} == {pdu["preambleIndex"] for pdu in pdus}
        sent.append([pdu.get("prachResConfigIndex", 0) for pdu in pdus])
    # In each of two slots: one occasion for others alone, one for both, and one for RedCap devices.
    assert sent == {"redcap": [[0], [0], [1], [1], [1]], "redcap-shared": 2 * [[0], [0, 1], [1]]}[name]


# --- Fronthaul ------------------------------------------------------------------------------------------------

#: What §4.3.2 of O-RAN's fronthaul specification makes of the fixtures, worked out by hand: filterIndex,
#: slot of the subframe, startSymbolId, timeOffset, SCS and FFT size codes, numPrbc, numSymbol, freqOffset of
#: each section. Times are in 1/30.72 MHz, where a symbol at 15 kHz has 2192 and the first of half a subframe 2208.
REQUESTS = {
    # 3168 after the start is in symbol 1. k_1 = 12·3 − 6·51, and 24 subcarriers of 1.25 kHz in one of 30 kHz.
    "format-0": [(1, 0, 1, 3168, 0b1100, 10, 72, 1, [2 * 24 * -270, 2 * 24 * -234])],
    # 4688 after the start is in symbol 2, which starts at 4400.
    "format-2": [(1, 0, 2, 4688, 0b1100, 10, 72, 4, [2 * 24 * 174])],
    "format-3": [(2, 0, 1, 3168, 0b1110, 10, 72, 4, [2 * 6 * -306])],
    # Symbols of 1096 from 1112 on. The prefix has 144, and 108 for the last, which is B1.
    "format-a1-b1": [
        (3, 1, 2 + 2 * n, 16 + (2 + 2 * n) * 1096 + (144 if n < 5 else 108), 1, 8, 12, 2, [2 * (12 * (2 + 12 * i) - 306) for i in range(4)])
        for n in range(6)
    ],
    "format-b4-fr2": [(3, 7, 0, 117, 3, 8, 12, 12, [2 * (12 * 7 - 6 * 66)])],
    # Symbol 8 is after both longer prefixes, and A2's is 576. Two subcarriers of 15 kHz in one of 30 kHz.
    "l1151": [(6, 0, 8, 8 * 2192 + 32 + 576, 0, 11, 96, 4, [2 * 2 * (12 * 1 - 306)])],
    # A2's prefix of 288 is 16 longer over half a subframe, and later symbols start 16 later.
    "redcap": [
        (1, 0, 1, 3168, 0b1100, 10, 72, 1, [2 * 24 * (12 * k - 636) for k in (3, 6)]),
        *((3, 1, 4 * n, 4 * n * 1096 + 16 + 288, 1, 8, 12, 4, [2 * (12 * 45 - 636)]) for n in range(3)),
    ],
    # B4's prefix is 468. Block 43 is asked for once, and only what is left at 55 for RedCap devices.
    "redcap-shared": [
        (3, slot, 0, 468 + 16, 1, 8, 12, 12, [2 * (12 * k - 636) for k in blocks]) for slot in (0, 1) for blocks in ((31, 43), (55,))
    ],
    # One in each RB set, a block after its start: at 1 and 50 + 6 + 1. In time as formats A1 and B1 above.
    "interlaces-30khz": [
        (7, 1, 2 + 2 * n, 16 + (2 + 2 * n) * 1096 + (144 if n < 5 else 108), 1, 10, 48, 2, [2 * (12 * k - 636) for k in (1, 57)])
        for n in range(6)
    ],
    # The nominal RB sets start at 0 and 105 + 6, wherever this cell's do. The first two last over 0 or 0.5 ms, and
    # their prefix has 16 more, which puts the third after both.
    "interlaces-15khz": [
        (6, 0, 4 * n, 4 * n * 2192 + min(n + 1, 2) * 16 + 576, 0, 11, 96, 4, [2 * (12 * k - 1296) for k in (2, 113)])
        for n in range(3)
    ],
}


#: The eAxC of each of those messages, counted from PRACH's. What else has settings of its own is in the next one.
FLOWS = {"redcap": [0, 1, 1, 1], "redcap-shared": [0, 1, 0, 1]}


def occasions(document: dict) -> list[list[dict]]:
    """The preambles, with those together that are at the same time on the same blocks."""
    out: dict[tuple, list[dict]] = {}
    for slot, pdu in preambles(document):
        out.setdefault((slot["absoluteSlot"], pdu["prachFormat"], pdu["prachStartSymbol"], pdu["rbStart"]), []).append(pdu)
    return list(out.values())


def without_other_channels(document: dict) -> dict:
    document = copy.deepcopy(document)
    for slot in document["fapi"]["slots"]:
        only = [pdu for pdu in slot["ulTti"]["pdus"] if pdu["pduType"] == "PRACH"]
        slot |= {"ulTti": {"nPDUs": len(only), "pdus": only}, "dlTti": {"nPDUs": 0, "pdus": []}}
    return document


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_the_capture_carries_the_preambles(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """A radio that does as the C-plane says, with the samples, gets what the U-plane carries."""
    width = 14
    document = without_other_channels(json.loads(path.read_text()))
    cell = document["fapi"]["cellConfig"]
    samples, about = samples_of(geniq_tx, document, tmp_path / "iq")
    (tmp_path / "document").write_text(json.dumps(document))
    result = geniq_tx("generate", tmp_path / "document", tmp_path, name="w", fronthaul=True, iqWidth=width)
    assert result.returncode == 0, result.stderr
    messages = list(read_ofh_capture(
        tmp_path / "w.pcap", n_rb=cell["carrierBandwidthRb"], scs_khz=cell["SubcarrierSpacing"], iq_width=width
    ))
    # After the eAxCs of the ports, of which the downlink has as many as the document says and the uplink one.
    first = min(message["eaxc_id"] for message in messages)
    assert first >= 1
    control = [message for message in messages if message["kind"] == "cplane"]
    assert not any(message["downlink"] for message in messages)
    times = [message["timestamp_ns"] for message in messages]
    assert times == sorted(times)

    keys = ("filter_index", "slot_in_subframe", "symbol", "time_offset", "scs", "fft_size")
    requests = [
        (*(message[key] for key in keys), message["sections"][0]["nof_prb"], message["sections"][0]["nof_symbols"],
         [section["frequency_offset"] for section in message["sections"]])
        for message in control
    ]
    assert requests == REQUESTS[path.stem]
    assert [message["eaxc_id"] - first for message in control] == FLOWS.get(path.stem, [0] * len(control))

    rate, pdus = about["sampleRateHz"], iter(occasions(document))
    received, gains = {}, []
    for message in messages:
        if message["kind"] == "uplane":
            where = (message["eaxc_id"], message["frame_id"], message["subframe"], message["slot_in_subframe"], message["symbol"])
            for section in message["sections"]:
                part = received.setdefault((*where, section["section_id"]), {})
                part[section["start_prb"]] = section["iq"]
    first_ms = document["fapi"]["slots"][0]["absoluteSlot"] // 2 ** cell["mu"]
    for message in control:
        assert message["cp_length"] == 0
        codes = {0b1100: 1.25, 0b1110: 5}
        spacing = codes.get(message["scs"], 15 * 2 ** message["scs"])
        in_slots_of = max(spacing, 15) / 15
        start = (10 * message["frame_id"] + message["subframe"] - first_ms) * UNITS_PER_SUBFRAME + message["time_offset"]
        start += prach.symbol_start(round(np.log2(in_slots_of)), 14 * message["slot_in_subframe"])
        period = round(rate / (spacing * 1000))
        for section in message["sections"]:
            assert section["re_mask"] == 0xFFF and section["start_prb"] == 0
            pdu, elements = next(pdus), np.arange(12 * section["nof_prb"])
            for repetition in range(section["nof_symbols"]):
                begin = round(start * rate / 30.72e6) + repetition * period
                cycles = np.outer(elements + section["frequency_offset"] / 2, np.arange(period)) / period
                heard = np.exp(-2j * np.pi * cycles) @ samples[begin : begin + period] / period
                # As an element of the carrier with the same power per Hz.
                heard *= np.sqrt(cell["SubcarrierSpacing"] / spacing)
                key = (message["eaxc_id"], message["frame_id"], message["subframe"], message["slot_in_subframe"], message["symbol"] + repetition)
                parts = received.pop((*key, section["section_id"]))
                sent = np.concatenate([parts[at] for at in sorted(parts)])
                gains.append(np.vdot(heard, sent).real / np.vdot(heard, heard).real)
                np.testing.assert_allclose(sent, gains[-1] * heard, atol=2.0**-7, err_msg=str(pdu))
    assert not received and next(pdus, None) is None
    # One gain for all of it, and the loudest element just below full scale unless the signal is quieter.
    np.testing.assert_allclose(gains, gains[0], rtol=1e-3)
    ratio = max(sum(prach.db_to_amplitude(pdu["powerControlOffsetSSDb"]) for pdu in pdus) for pdus in occasions(document))
    assert gains[0] == pytest.approx(min(1, 0.95 / ratio), rel=1e-3)


@pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)
def test_ocudu_asks_for_preambles_with_the_same_message(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """Octet by octet, one section at a time as it has it."""
    document = json.loads(path.read_text())
    result = geniq_tx("generate", path, tmp_path, name="w", fronthaul=True)
    assert result.returncode == 0, result.stderr
    codec = ocudu_py.OfhCodec(compression="BFP", iq_width=9, ru_nof_prbs=document["fapi"]["cellConfig"]["carrierBandwidthRb"], scs_khz=30)
    compared = 0
    for _, frame in read_packets(tmp_path / "w.pcap"):
        message = frame[26:]
        if frame[19] != 2 or message[5] != 3:  # eCPRI real-time control, section type 3
            continue
        for index in range(message[4]):
            section = message[12 + 12 * index :][:12]
            # Slots are numbered as in the numerology with that many in a subframe.
            within = (message[2] & 0xF) << 2 | message[3] >> 6
            theirs = codec.build_prach_cplane(
                sfn=message[1], slot=(message[2] >> 4) * 8 + within, numerology=3, filter_index=message[0] & 0xF,
                start_symbol=message[3] & 0x3F, scs=message[8] & 0xF, fft_size=message[8] >> 4,
                time_offset=int.from_bytes(message[6:8], "big"), section_id=int.from_bytes(section[:2], "big") >> 4,
                nof_prb=section[3], nof_repetitions=section[5] & 0xF, frequency_offset=int.from_bytes(section[8:11], "big", signed=True),
            )
            assert theirs == message[:4] + b"\x01" + message[5:12] + section
            compared += 1
    assert compared == len(occasions(document))


def test_when_the_frames_are_sent(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """The request 0.5 ms before the symbol it names, and each repetition as soon as it is over."""
    path = FIXTURE_DIR / "prach" / "format-2.json"
    document = without_other_channels(json.loads(path.read_text()))
    (tmp_path / "document").write_text(json.dumps(document))
    assert geniq_tx("generate", tmp_path / "document", tmp_path, name="w", fronthaul=True).returncode == 0
    times = sorted({time for time, _ in read_packets(tmp_path / "w.pcap")})
    # The preamble begins 1 ms into the capture, whose clock is at 0.5 ms then. Symbol 2 is 4400 after that.
    units = [30720 + 4400 - 15360, *(30720 + 4688 + 24576 * n for n in range(1, 5))]
    assert times == [500_000 + units_ * 1_000_000 // 30720 for units_ in units]


def test_prach_can_have_another_eaxc(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    path = FIXTURE_DIR / "prach" / "format-0.json"
    for options, expected in (({}, {0, 1}), ({"eaxcId": 8}, {8, 9}), ({"prachEaxcId": 0x1234}, {0, 0x1234}), ({"prachEaxcId": 0}, {0})):
        assert geniq_tx("generate", path, tmp_path, name="w", fronthaul=True, **options).returncode == 0
        frames = [frame for _, frame in read_packets(tmp_path / "w.pcap")]
        assert {int.from_bytes(frame[22:24], "big") for frame in frames} == expected
        # With one eAxC for all, sections still have to be told apart.
        sections = [int.from_bytes(frame[26:][12:14], "big") >> 4 for frame in frames if frame[19] == 2 and frame[31] == 3]
        assert sections and min(sections) >= 4032
