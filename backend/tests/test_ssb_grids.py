"""SS/PBCH blocks whose subcarriers are not the carrier's: another spacing, or a k_SSB between two subcarriers.

Such a block is on no grid of the carrier. What is compared are its elements, the samples, and the sections of the
capture that carry it. ocudu makes the elements too, on a grid of the block's own spacing (OD-037).
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import numpy as np
import pytest

import ocudu_py
import geniq_reference
from conftest import FIXTURE_DIR
from geniq_backend import load_document
from geniq_backend.fapi import codec
from geniq_backend.generate import GridGenerator
from geniq_backend.generate.grid import EngineRefusal
from geniq_backend.pcap.container import read_packets
from geniq_reference import fronthaul, ssb
from geniq_reference.coreset0_tables import CORESET_ZERO, N_SYMB, SEARCH_SPACE_ZERO
from test_rust_generator import SEED, rust_grids, geniq_tx  # noqa: F401  (geniq_tx is a fixture)

FIXTURES = sorted((FIXTURE_DIR / "ssb").glob("*.json"))
NO_CAPTURE = {"240-on-60khz-extended": "240 kHz", "480-on-120khz": "480 kHz", "120-on-480khz": "480 kHz"}
UNITS_PER_SUBFRAME = 30720
each_fixture = pytest.mark.parametrize("path", FIXTURES, ids=lambda p: p.stem)


def blocks_of(document: dict) -> list[tuple[dict, dict]]:
    """Every SSB PDU, with its slot."""
    return [(slot, pdu) for slot in document["fapi"]["slots"] for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB"]


def elements_of(geniq_tx, path: Path, output: Path) -> np.ndarray:  # noqa: F811
    result = geniq_tx("blocks", path, output)
    assert result.returncode == 0, result.stderr
    return np.fromfile(output, np.complex64).reshape(-1, 4, 240)


def samples_of(geniq_tx, document: dict, directory: Path, **options) -> tuple[list[np.ndarray], dict]:  # noqa: F811
    """Every port of the downlink, for a grid at amplitude 1, and the sidecar."""
    directory.mkdir()
    (directory / "document").write_text(json.dumps(document))
    result = geniq_tx("generate", directory / "document", directory, name="w", iq=True, **options)
    assert result.returncode == 0, result.stderr
    paths = sorted(path for path in directory.glob("w*.iq") if "uplink" not in path.name)
    about = json.loads(Path(f"{paths[0]}.json").read_text())
    return [np.fromfile(path, np.complex64) / about["modulatorScale"] for path in paths], about


def sent_by_the_reference(document: dict, rate: float, count: int, carrier_hz: float) -> np.ndarray:
    """The blocks alone, on the same samples."""
    mu, first = document["fapi"]["cellConfig"]["mu"], document["fapi"]["slots"][0]["absoluteSlot"]
    per_subframe, out = round(rate / 1000), np.zeros(count, complex)
    times = np.arange(per_subframe) * UNITS_PER_SUBFRAME / per_subframe
    for slot, pdu in blocks_of(document):
        part = out[(slot["absoluteSlot"] - first) // 2**mu * per_subframe :][:per_subframe]
        part += ssb.signal(document, slot, pdu, times, carrier_hz=carrier_hz)[: len(part)]
    return out


def without_blocks(document: dict) -> dict:
    """The rest keeps clear of them, which the document says for each channel."""
    document = copy.deepcopy(document)
    for slot in document["fapi"]["slots"]:
        others = [pdu for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] != "SSB"]
        slot["dlTti"] = {"nPDUs": len(others), "pdus": others}
    return document


@each_fixture
def test_the_elements_are_the_references(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    ours, sent = elements_of(geniq_tx, path, tmp_path / "blocks"), blocks_of(document)
    assert len(ours) == len(sent) > 0
    for block, (slot, pdu) in zip(ours, sent, strict=True):
        assert not ssb.is_on_the_carriers_grid(document["fapi"]["cellConfig"], pdu)
        np.testing.assert_allclose(block, ssb.block_of(document, slot, pdu), atol=1e-6)


@each_fixture
def test_the_carriers_grid_keeps_clear_of_them(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """The reference refuses two channels on one element, and has the block own all it overlaps."""
    document = json.loads(path.read_text())
    grids = rust_grids(geniq_tx, path, tmp_path)
    assert np.count_nonzero(grids)
    for grid, slot in zip(grids, document["fapi"]["slots"], strict=True):
        reference = geniq_reference.generate_slot(document, slot, seed=SEED)
        np.testing.assert_allclose(grid, reference, atol=2e-6, err_msg=f"slot {slot['SFN']}.{slot['Slot']}")


@each_fixture
@pytest.mark.parametrize("compensated", [False, True])
def test_the_samples_are_the_references(geniq_tx, path: Path, tmp_path: Path, compensated: bool) -> None:  # noqa: F811
    """On every port, on top of what the grid gives."""
    document = json.loads(path.read_text())
    options = {"phaseCompensation": compensated}
    ours, about = samples_of(geniq_tx, document, tmp_path / "all", **options)
    rest, _ = samples_of(geniq_tx, without_blocks(document), tmp_path / "rest", **options)
    carrier_hz = document["fapi"]["cellConfig"]["carrierCentreFrequencyMHz"] * 1e6 if compensated else 0.0
    blocks = sent_by_the_reference(document, about["sampleRateHz"], len(ours[0]), carrier_hz)
    assert np.count_nonzero(blocks) and len(ours) == len(rest)
    for port, others in zip(ours, rest, strict=True):
        np.testing.assert_allclose(port, others + blocks, atol=3e-4)


@each_fixture
def test_the_fapi_artifact_is_the_backends(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    result = geniq_tx("generate", path, tmp_path, name="w", fapi=True)
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "w.fapi").read_bytes() == codec.encode(json.loads(path.read_text())["fapi"])


# --- Any block -------------------------------------------------------------------------------------------------

#: Carrier spacing, block spacing, case, L_max and frequency in MHz.
PAIRS = [
    (15, 15, "A", 4, 2600), (15, 30, "B", 4, 2600), (15, 30, "C", 8, 3500), (30, 15, "A", 8, 3500), (30, 30, "B", 4, 2600),
    (60, 15, "A", 4, 2600), (60, 30, "C", 8, 3500), (60, 120, "D", 64, 28000), (60, 240, "E", 64, 28000),
    (120, 120, "D", 64, 28000), (120, 240, "E", 64, 28000), (120, 480, "F", 64, 60000), (120, 960, "G", 64, 60000),
    (480, 120, "D", 64, 60000), (480, 960, "G", 64, 60000), (960, 120, "D", 64, 60000), (960, 480, "F", 64, 60000),
]


def random_blocks(rng: np.random.Generator, pair: tuple) -> dict:
    """A carrier with nothing but blocks, somewhere on it."""
    scs, spacing, case, l_max, mhz = pair
    document = copy.deepcopy(without_blocks(json.loads(FIXTURES[0].read_text())))
    mu = (scs // 15).bit_length() - 1
    # Every place §7.4.3.1 has: blocks counted in 15 or 60 kHz, and offsets within one of the common spacing.
    offset_unit = 15 if mhz < 6000 else 60
    common = spacing if mhz > 52600 else 15 if (scs, offset_unit) == (60, 15) else scs
    unit = 15 if offset_unit == 15 else common
    k_ssb = int(rng.integers(12 * common // unit))
    first_crb = int(rng.integers(20))
    low = int(rng.integers(-(-first_crb * scs // common), first_crb * scs // common + 8)) * 12 * common
    start, end = low + k_ssb * unit, low + k_ssb * unit + 240 * spacing
    first_block, last_block = start // (12 * scs), -(-end // (12 * scs))
    cell = document["fapi"]["cellConfig"]
    cell |= {
        "mu": mu, "SubcarrierSpacing": scs, "carrierBandwidthRb": max(24, last_block - first_crb + int(rng.integers(5))),
        "offsetToCarrier": first_crb, "carrierCentreFrequencyMHz": mhz, "physCellId": int(rng.integers(1008)),
    }
    cell["ssbConfig"] |= {
        "Lmax": l_max, "ssbCase": case, "ssbSubcarrierSpacing": spacing, "SsbSubcarrierOffset": k_ssb,
        "ssbOffsetPointA": low // 12 // offset_unit,
    }
    document["waveform"]["si"]["sib1"]["enabled"] = False
    template, empty = blocks_of(json.loads(FIXTURES[0].read_text()))[0][1], {"nPDUs": 0, "pdus": []}
    slots = document["fapi"]["slots"] = [{
        "SFN": 512, "Slot": n + 5 * 2**mu, "absoluteSlot": 512 * 10 * 2**mu + n + 5 * 2**mu, "direction": "D",
        "dlTti": copy.deepcopy(empty), "ulTti": copy.deepcopy(empty), "txData": copy.deepcopy(empty),
    } for n in range(2**mu)]
    for index, symbol in enumerate(ssb.candidate_first_symbols(case, l_max)):
        slot, start_symbol = divmod(symbol * scs / spacing, 14)
        if slot < len(slots) and rng.random() < 0.6:
            slots[int(slot)]["dlTti"]["pdus"].append(template | {
                "PhysCellId": cell["physCellId"], "SsbBlockIndex": index, "SsbSubcarrierOffset": k_ssb,
                "ssbOffsetPointA": low // 12 // offset_unit, "StartSymbolIndex": start_symbol, "NrOfSymbols": 4 * scs / spacing,
                "ssbSubcarrierSpacing": spacing, "rbStart": first_block - first_crb, "rbSize": last_block - first_block,
                "BetaPssDb": int(rng.choice([0, 3])),
            })
    for slot in slots:
        slot["dlTti"]["nPDUs"] = len(slot["dlTti"]["pdus"])
    return document


@pytest.mark.parametrize("pair", PAIRS, ids=lambda p: f"{p[1]}-on-{p[0]}-{p[2]}")
def test_random_places_agree_with_the_reference(geniq_tx, tmp_path: Path, pair: tuple) -> None:  # noqa: F811
    """On the grid or off it, wherever k_SSB and offsetToPointA put the block."""
    rng, sent = np.random.default_rng(pair[:2]), 0
    for n in range(4):
        document = random_blocks(rng, pair)
        ours, about = samples_of(geniq_tx, document, tmp_path / str(n), phaseCompensation=True)
        mhz = document["fapi"]["cellConfig"]["carrierCentreFrequencyMHz"]
        expected = sent_by_the_reference(document, about["sampleRateHz"], len(ours[0]), mhz * 1e6)
        np.testing.assert_allclose(ours[0], expected, atol=2e-4)
        for slot in document["fapi"]["slots"]:
            geniq_reference.generate_slot(document, slot)  # which checks what the document says of it
        sent += len(blocks_of(document))
    assert sent > 1


@pytest.mark.parametrize(
    ("scs", "spacing", "case", "l_max", "mhz", "coreset_table", "space_table"),
    [
        (30, 15, "A", 4, 2600, "13-2", "13-11"), (15, 30, "B", 4, 2600, "13-3", "13-11"), (15, 30, "C", 8, 4700, "13-5", "13-11"),
        (60, 120, "D", 64, 28000, "13-7", "13-12"), (60, 240, "E", 64, 28000, "13-9", "13-12"), (120, 240, "E", 64, 28000, "13-10", "13-12"),
    ],
)
def test_the_mib_can_point_to_every_sib1_of_another_spacing(  # noqa: F811
    geniq_tx, tmp_path: Path, scs: int, spacing: int, case: str, l_max: int, mhz: float, coreset_table: str, space_table: str,
) -> None:
    """Every row of the tables of TS 38.213 §13 for blocks that have another spacing than the PDCCH."""
    document = random_blocks(np.random.default_rng(1), (scs, spacing, case, l_max, mhz))
    [(slot, pdu), *_] = blocks_of(document)
    slot["dlTti"] = {"nPDUs": 1, "pdus": [pdu]}
    document["fapi"]["slots"] = [slot]
    rows = [(16 * i, row, SEARCH_SPACE_ZERO[space_table][0]) for i, row in enumerate(CORESET_ZERO[coreset_table])]
    rows += [(i, CORESET_ZERO[coreset_table][0], row) for i, row in enumerate(SEARCH_SPACE_ZERO[space_table])]
    pdu["SsbSubcarrierOffset"] = document["fapi"]["cellConfig"]["ssbConfig"]["SsbSubcarrierOffset"] = k_ssb = 1
    seen = set()
    for value, (pattern, blocks, symbols, offset), (o, sets, m, (_, odd)) in rows:
        document["waveform"]["si"]["sib1"] = sib1 = {
            "enabled": True,
            "coreset0": {"muxPattern": pattern, "nRb": blocks, "nSymb": symbols, "rbOffset": offset[1] if isinstance(offset, tuple) else offset},
            "searchSpace0": {"O": o, "M": m, "nSlots": sets, "firstSymbol": symbols if odd == N_SYMB else odd},
        }
        assert geniq_reference.mib.pdcch_config_sib1(sib1, spacing, scs, k_ssb, mhz) == (value, None)
        (tmp_path / "document").write_text(json.dumps(document))
        [ours] = elements_of(geniq_tx, tmp_path / "document", tmp_path / "blocks")
        np.testing.assert_allclose(ours, ssb.block_of(document, slot, pdu), atol=1e-6, err_msg=f"pdcch-ConfigSIB1 {value}")
        seen.add(ours.tobytes())
    assert len(seen) == len(rows) - 1  # the first of each list is the same


# --- What ocudu says -------------------------------------------------------------------------------------------


@pytest.mark.parametrize("path", [path for path in FIXTURES if "shared" not in path.stem], ids=lambda p: p.stem)
def test_ocudu_makes_the_same_elements(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """On a grid of the block's own spacing, where any k_SSB is a place. It has no blocks of shared spectrum (OD-045)."""
    document = json.loads(path.read_text())
    cell = document["fapi"]["cellConfig"]
    for ours, (slot, pdu) in zip(elements_of(geniq_tx, path, tmp_path / "blocks"), blocks_of(document), strict=True):
        spacing, k_ssb = int(pdu["ssbSubcarrierSpacing"]), int(pdu["SsbSubcarrierOffset"])
        mu = ssb.SPACINGS.index(spacing)
        if mu > 4:
            continue  # it has no such spacing (OD-003)
        first = 14 * (slot["Slot"] % (10 * 2 ** cell["mu"])) + pdu["StartSymbolIndex"]
        own_slot, symbol = divmod(round(first * spacing / cell["SubcarrierSpacing"]), 14)
        config_sib1, _ = geniq_reference.mib.pdcch_config_sib1(
            document["waveform"]["si"]["sib1"], spacing, cell["SubcarrierSpacing"], k_ssb, cell["carrierCentreFrequencyMHz"],
        )
        if "MibSubcarrierOffset" in pdu:
            # Where the block is does not matter here, so ocudu can have another k_SSB with the same fifth bit (OD-049).
            k_ssb, config_sib1 = 16 + k_ssb % 2, 0
        bits = geniq_reference.mib.mib_bits(
            slot["SFN"], cell["SubcarrierSpacing"], pdu.get("MibSubcarrierOffset", k_ssb), cell["dmrsTypeAPosition"], config_sib1,
            cell["carrierCentreFrequencyMHz"],
        )
        grid = ocudu_py.ResourceGrid(nof_ports=1, nof_symbols=14, nof_subc=12 * 60)
        settings = dict(
            grid=grid, sfn=slot["SFN"], numerology=mu, pci=pdu["PhysCellId"], beta_pss_db=float(pdu["BetaPssDb"]),
            ssb_idx=pdu["SsbBlockIndex"], l_max=cell["ssbConfig"]["Lmax"], common_scs_khz=min(spacing, 120),
            subcarrier_offset=k_ssb, offset_to_point_a=0, pattern_case=cell["ssbConfig"]["ssbCase"],
            mib_payload=[int(b) for b in bits], ports=[0], cell_bandwidth_prb=60,
        )
        if symbol > 10:
            continue  # its grids have one slot, and this block is in two
        ocudu_py.DownlinkProcessor().ssb(slot_index=own_slot, **settings)
        theirs = grid.to_numpy()[0, symbol : symbol + 4]
        [start] = {int(k) - 56 for k in np.flatnonzero(theirs[0])[:1]}
        # Its elements have the 8-bit mantissa of bf16.
        np.testing.assert_allclose(ours, theirs[:, start : start + 240], atol=2**-8)


@each_fixture
def test_the_backend_leaves_them_to_the_rust_generator(path: Path, tmp_path: Path) -> None:
    document = json.loads(path.read_text())
    for slot in document["fapi"]["slots"]:
        only = [pdu for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB"]
        slot["dlTti"] = {"nPDUs": len(only), "pdus": only}
    (tmp_path / "document").write_text(json.dumps(document))
    with pytest.raises(EngineRefusal, match="OD-0(37|03|45)"):
        list(GridGenerator(load_document(tmp_path / "document"), seed=SEED).generate())


# --- Fronthaul -------------------------------------------------------------------------------------------------

#: What §7.4.2 of O-RAN's fronthaul specification makes of the first blocks, worked out by hand: subframe, slot of the
#: numerology, startSymbolId and timeOffset of the first section; µ, cpLength; freqOffset in half subcarriers.
#: Times are in units of 1/30.72 MHz.
REQUESTS = {
    # Symbols 4 and 8 of 30 kHz. The first of the slot has 1112, the others 1096. Point A is (9 + 53)·180 kHz below
    # the centre, and the block (9 + 40)·180 + 45 kHz above it.
    "30-on-15khz": ([(0, 0, 4, 4400), (0, 0, 8, 8784), (0, 1, 2, 2208), (0, 1, 6, 6592)], 1, 72, 2 * (45 - 13 * 180) / 30),
    "15-on-30khz": ([(0, 0, 2, 4400), (0, 0, 8, 17568), (1, 0, 2, 4400), (1, 0, 8, 17568)], 0, 144, 2 * (75 - 13 * 360) / 15),
    "30khz-between": ([(0, 0, 2, 2208), (0, 0, 8, 8784), (0, 1, 2, 2208)], 1, 72, 2 * (105 - 5.5 * 360) / 30),
    # Symbols of 137, and 16 more for the first of half a subframe. The second block goes on in the next slot.
    "240-on-120khz": (
        [(0, 0, 8, 1112), (0, 0, 12, 1660), (0, 1, 0, 0), (0, 1, 2, 274), (0, 1, 6, 822), (0, 2, 4, 548)],
        4, 9, 2 * (600 - 23 * 1440) / 240,
    ),
    # The tenth candidate. Its common blocks have 15 kHz, so it starts in the middle of one of the carrier's.
    "15-on-30khz-shared": ([(4, 0, 8, 17568)], 0, 144, 2 * (150 - 12.5 * 360) / 15),
    "15-on-60khz": ([(0, 0, 2, 4400), (0, 0, 8, 17568), (1, 0, 2, 4400)], 0, 144, 2 * (105 - 5.25 * 720) / 15),
    # Symbols of 274. No block goes on in another slot.
    "120-on-60khz-beside-sib1": (
        [(0, 0, 4, 1112), (0, 0, 8, 2208), (0, 1, 2, 548), (0, 1, 6, 1644), (0, 2, 4, 1096), (0, 2, 8, 2192)],
        3, 18, 2 * (240 - 26 * 720) / 120,
    ),
    "240-on-120khz-beside-sib1": (
        [(0, 0, 8, 1112), (0, 0, 12, 1660), (0, 1, 0, 0), (0, 1, 2, 274), (0, 1, 6, 822), (0, 2, 4, 548), (0, 2, 8, 1096),
         (0, 2, 12, 1644), (0, 3, 0, 0), (0, 3, 2, 274), (0, 4, 8, 1096), (0, 4, 12, 1644), (0, 5, 0, 0)],
        4, 9, 2 * (0 - 7 * 1440) / 240,
    ),
    # Blocks 10 and 70 of a carrier of 106.
    "redcap-between": ([(0, 0, 2, 2208), (0, 0, 8, 8784)], 1, 72, 2 * (105 - 43 * 360) / 30),
}
#: The same of what comes on top for RedCap devices, in the flows after those of the cell's own.
MORE_REQUESTS = {"redcap-between": [([(0, 0, 2, 2208), (0, 0, 8, 8784)], 1, 72, 2 * (45 + 17 * 360) / 30)]}


@pytest.mark.parametrize("method", ["bfp", "modulation"])
@pytest.mark.parametrize("path", [path for path in FIXTURES if path.stem not in NO_CAPTURE], ids=lambda p: p.stem)
def test_the_capture_has_the_blocks_in_a_flow_of_their_own(geniq_tx, path: Path, tmp_path: Path, method: str) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    cell = document["fapi"]["cellConfig"]
    options = {"compression": method, "iqWidth": 14} if method == "bfp" else {"compression": method}
    result = geniq_tx("generate", path, tmp_path, name="w", fronthaul=True, compressionHeader=True, **options)
    assert result.returncode == 0, result.stderr
    packets = list(read_packets(tmp_path / "w.pcap"))
    assert [time for time, _ in packets] == sorted(time for time, _ in packets)
    announced, received = fronthaul.read_frames((frame for _, frame in packets), fronthaul.Static(), cell["carrierBandwidthRb"])
    grids = rust_grids(geniq_tx, path, tmp_path)
    ports = grids.shape[1]
    # After the flows of the ports and that of PRACH.
    base = ports + 1
    requests = [REQUESTS[path.stem], *MORE_REQUESTS.get(path.stem, [])]
    assert {eaxc for eaxc, *_ in announced if eaxc >= base} == set(range(base, base + len(requests) * ports))
    assert all(what.section_type == 1 for key, what in announced.items() if key[0] < ports)
    sent = blocks_of(document)
    places = sorted({pdu["rbStart"] for _, pdu in sent}, key=[pdu["rbStart"] for _, pdu in sent].index)
    assert len(places) == len(requests)
    for i, (request, place) in enumerate(zip(requests, places, strict=True)):
        check_flow(document, announced, received, grids, base + i * ports, request, [x for x in sent if x[1]["rbStart"] == place])


def check_flow(document: dict, announced: dict, received: list, grids: np.ndarray, base: int, request: tuple, sent: list) -> None:
    """The blocks at one frequency, from every port."""
    cell, ports = document["fapi"]["cellConfig"], grids.shape[1]
    groups, mu, prefix, offset = request
    own = {key: what for key, what in announced.items() if base <= key[0] < base + ports}
    for what in own.values():
        assert (what.section_type, what.mu, what.fft_size, what.prefix, what.frequency_offset) == (3, mu, 8, prefix, offset)
    # Where each block starts in each slot it is in: the first of its symbols there.
    firsts = {}
    for (eaxc, _, (_, subframe, slot), section), what in own.items():
        if eaxc == base:
            key = (subframe, slot, section // 128)
            firsts[key] = min(firsts.get(key, (99, 0)), (what.first_symbol, what.time_offset))
    assert sorted((subframe, slot, *first) for (subframe, slot, _), first in firsts.items()) == sorted(groups)
    assert all(first == key[2] for key, (first, _) in firsts.items())

    # And the elements, scaled as those of the grid are.
    grid = grids[:, 0]
    carried = np.zeros_like(grid)
    for part in received:
        if part.eaxc == 0:
            _, subframe, slot, symbol = part.time
            first = 12 * part.start
            carried[subframe * 2 ** cell["mu"] + slot, symbol, first : first + 12 * len(part.masks)] += part.elements.reshape(-1)
    gain = (np.vdot(grid, carried) / np.vdot(grid, grid)).real
    for port in range(ports):
        seen = {}
        for part in received:
            if part.eaxc == base + port:
                _, subframe, slot, symbol = part.time
                line = seen.setdefault((subframe, 14 * slot + symbol), np.zeros(240, complex))
                line[12 * part.start : 12 * (part.start + len(part.masks))] += part.elements.reshape(-1)
        lines = [seen[key] for key in sorted(seen)]
        expected = np.concatenate([ssb.block_of(document, slot, pdu) for slot, pdu in sent])
        assert len(lines) == len(expected)
        ratio = np.vdot(expected, lines) / np.vdot(expected, expected)
        assert abs(ratio - gain) < 1e-3 * gain
        np.testing.assert_allclose(np.array(lines) / ratio.real, expected, atol=2e-3)


@pytest.mark.parametrize("name", NO_CAPTURE)
def test_what_a_message_cannot_say_is_refused(geniq_tx, tmp_path: Path, name: str) -> None:  # noqa: F811
    """No spacing above 240 kHz, and no quarter of a subcarrier."""
    path = FIXTURE_DIR / "ssb" / f"{name}.json"
    result = geniq_tx("generate", path, tmp_path, name="w", fronthaul=True)
    assert result.returncode != 0 and NO_CAPTURE[name] in result.stderr and "leave the capture out" in result.stderr
    assert geniq_tx("generate", path, tmp_path, name="w", iq=True, fapi=True).returncode == 0


@pytest.mark.parametrize("field", ["ssbSubcarrierSpacing", "SsbSubcarrierOffset"])
def test_a_document_that_contradicts_itself_is_refused(geniq_tx, tmp_path: Path, field: str) -> None:  # noqa: F811
    """The MIB is made from the cell's configuration and the block placed by the PDU."""
    document = json.loads((FIXTURE_DIR / "ssb" / "30khz-between.json").read_text())
    document["fapi"]["cellConfig"]["ssbConfig"][field] = 15
    (tmp_path / "document").write_text(json.dumps(document))
    result = geniq_tx("generate", tmp_path / "document", tmp_path, name="w", iq=True)
    assert result.returncode == 2 and "not what `ssbConfig` says" in result.stderr


def test_the_flow_can_be_another(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    path = FIXTURE_DIR / "ssb" / "30khz-between.json"
    assert geniq_tx("generate", path, tmp_path, name="w", fronthaul=True, ssbEaxcId=0x1230).returncode == 0
    flows = {int.from_bytes(frame[22:24], "big") for _, frame in read_packets(tmp_path / "w.pcap")}
    assert {0x1230, 0x1231} <= flows and all(flow < 2 or flow in (0x1230, 0x1231) for flow in flows)
