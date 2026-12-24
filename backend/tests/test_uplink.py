"""The uplink: Rust against the reference, and against what ocudu's receiver makes of it.

ocudu has no transmitter to compare with (OD-004), so its receiver is the outside opinion: it recovers the
transport block and every bit of control information, or something is not where the specification puts it.
"""

from __future__ import annotations

import copy
import json
import re
from pathlib import Path

import numpy as np
import pytest

import ocudu_py
from conftest import FIXTURE_DIR
from geniq_reference.low_papr import low_papr_sequence
from geniq_reference.precoders import codebook
from geniq_reference.slot import generate_uplink_slot
from geniq_backend.generate.iq import modulator_scale
from geniq_backend.ofh.capture import read_ofh_capture
from geniq_backend.pcap import read_packets
from test_rust_generator import SEED, UPLINK, bf16, geniq_tx  # noqa: F401  (geniq_tx is a fixture)
from uplink import differences, ocudu_measures, ocudu_receives, random_pucch, random_pusch, random_srs, sent_content, srs_problems

RECEIVABLE = [FIXTURE_DIR / "uplink" / name for name in ("pusch.json", "pusch-precoders.json", "pucch.json", "uci-priorities.json")]
RANDOM = {"PUSCH": random_pusch, "PUCCH": random_pucch, "SRS": random_srs}
SRS = FIXTURE_DIR / "uplink" / "srs.json"


def rust_uplink(geniq_tx, path: Path, tmp_path: Path) -> np.ndarray:  # noqa: F811
    """[slot, antenna port, symbol, subcarrier]."""
    document = json.loads(path.read_text())
    cell = document["fapi"]["cellConfig"]
    result = geniq_tx("uplink-grid", path, tmp_path / "grids")
    assert result.returncode == 0, result.stderr
    symbols = 12 if cell["CyclicPrefix"] == "extended" else 14
    shape = (len(document["fapi"]["slots"]), -1, symbols, 12 * cell["carrierBandwidthRb"])
    return np.fromfile(tmp_path / "grids", np.complex64).reshape(shape)


@pytest.mark.parametrize("path", UPLINK, ids=lambda p: p.stem)
def test_rust_and_the_reference_agree(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        reference = generate_uplink_slot(document, slot, seed=SEED)
        # Preambles have a grid of their own.
        assert np.any(reference) == any(pdu["pduType"] != "PRACH" for pdu in slot["ulTti"]["pdus"])
        np.testing.assert_allclose(grid, reference, atol=2e-6, err_msg=f"slot {slot['SFN']}.{slot['Slot']}")


@pytest.mark.parametrize("path", RECEIVABLE, ids=lambda p: p.stem)
def test_ocudu_receives_every_pusch_and_pucch(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        for pdu in slot["ulTti"]["pdus"]:
            wrong = differences(sent_content(slot, pdu, SEED), ocudu_receives(document, slot, pdu, grid))
            assert not wrong, f"slot {slot['SFN']}.{slot['Slot']}, {pdu['pduType']} {pdu['pduIndex']}: {wrong}"


def test_ocudu_receives_single_repetitions(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """Each piece of a repeated transport block can be received alone, if it has what ocudu can receive (OD-020, OD-041)."""
    path = FIXTURE_DIR / "uplink" / "repetitions.json"
    document = json.loads(path.read_text())
    received = []
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        for pdu in slot["ulTti"]["pdus"]:
            extras = pdu.get("uci") or pdu.get("ptrs") or pdu.get("transformPtrs") or pdu["numSlotsTBoMS"] > 1
            if extras or pdu["numDmrsCdmGrpsNoData"] != 2 or pdu["targetCodeRate"] > 0.4:
                continue
            wrong = differences(sent_content(slot, pdu, SEED), ocudu_receives(document, slot, pdu, grid))
            assert not wrong, f"slot {slot['SFN']}.{slot['Slot']}, PUSCH {pdu['pduIndex']}: {wrong}"
            received.append((pdu["StartSymbolIndex"], pdu["NrOfSymbols"]))
    assert received == [(8, 6), (0, 14), (0, 3), (3, 9), (12, 2), (0, 14), (0, 7)]


def test_each_device_on_shared_blocks_is_its_own(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """Every device is on its own ports and nowhere else, and is what it would be alone.

    ocudu knows no other device on the blocks and takes DM-RS ports from 0 only (OD-019), so it gets the
    antennas of one such device at a time.
    """
    path = FIXTURE_DIR / "uplink" / "mu-mimo.json"
    document = json.loads(path.read_text())
    received = 0
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        total = np.zeros_like(grid)
        for pdu in slot["ulTti"]["pdus"]:
            only = {**slot, "ulTti": {**slot["ulTti"], "pdus": [pdu]}}
            alone = np.zeros_like(grid)
            own = generate_uplink_slot({"fapi": {**document["fapi"], "slots": [only]}}, only, seed=SEED)
            alone[: len(own)] = own
            used = np.flatnonzero(np.abs(alone).sum(axis=(1, 2)))
            count = pdu.get("nrOfAntennaPorts", 1)
            assert list(used) == list(range(pdu["firstTxPort"], pdu["firstTxPort"] + count))
            total += alone
            if pdu["pduType"] == "PUCCH" or pdu["dmrsPorts"] in (1, 3):
                wrong = differences(sent_content(slot, pdu, SEED), ocudu_receives(document, slot, pdu, alone))
                assert not wrong, f"slot {slot['SFN']}.{slot['Slot']}, {pdu['pduType']} {pdu['pduIndex']}: {wrong}"
                received += 1
        np.testing.assert_allclose(grid, total, atol=2e-6)
    assert received == 6


@pytest.mark.parametrize("path", [SRS, RECEIVABLE[2]], ids=lambda p: p.stem)
def test_ocudu_measures_every_srs(geniq_tx, path: Path, tmp_path: Path) -> None:  # noqa: F811
    """A wrong sequence, comb or cyclic shift would show as another power, another channel or a delay."""
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        for pdu in slot["ulTti"]["pdus"]:
            if pdu["pduType"] == "SRS":
                wrong = srs_problems(pdu, grid, ocudu_measures(document, slot, pdu, grid))
                assert not wrong, f"slot {slot['SFN']}.{slot['Slot']}, SRS {pdu['pduIndex']}: {wrong}"


def random_document(tmp_path: Path, channel: str, *, count: int, for_ocudu: bool, seed: int, **more) -> Path:
    document = json.loads((FIXTURE_DIR / "uplink" / f"{channel.lower()}.json").read_text())
    slot, rng = document["fapi"]["slots"][0], np.random.default_rng(seed)
    template = slot["ulTti"]["pdus"][0]
    document["fapi"]["slots"] = [
        copy.deepcopy(slot) | {
            "SFN": i // 20, "Slot": i % 20, "absoluteSlot": i, "txData": {"nPDUs": 0, "pdus": []},
            "dlTti": {"nPDUs": 0, "pdus": []},
            "ulTti": {"nPDUs": 1, "pdus": [RANDOM[channel](rng, template, for_ocudu=for_ocudu, **more)]},
        }
        for i in range(count)
    ]
    path = tmp_path / "random.json"
    path.write_text(json.dumps(document))
    return path


@pytest.mark.parametrize(("channel", "count"), [("PUSCH", 150), ("PUCCH", 400), ("SRS", 400)])
def test_random_channels_agree_with_the_reference(geniq_tx, tmp_path: Path, channel: str, count: int) -> None:  # noqa: F811
    path = random_document(tmp_path, channel, count=count, for_ocudu=False, seed=1)
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        reference = generate_uplink_slot(document, slot, seed=SEED)
        np.testing.assert_allclose(grid, reference, atol=3e-6, err_msg=json.dumps(slot["ulTti"]["pdus"][0]))


@pytest.mark.parametrize(("channel", "count"), [("PUSCH", 100), ("PUCCH", 300)])
@pytest.mark.parametrize("start", [0, 13])
def test_random_interlaces_agree_with_the_reference(geniq_tx, tmp_path: Path, channel: str, count: int, start: int) -> None:  # noqa: F811
    path = random_document(tmp_path, channel, count=count, for_ocudu=False, seed=4 + start, interlaced_from=start)
    document = json.loads(path.read_text())
    document["fapi"]["cellConfig"]["offsetToCarrier"] = start
    path.write_text(json.dumps(document))
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        reference = generate_uplink_slot(document, slot, seed=SEED)
        np.testing.assert_allclose(grid, reference, atol=3e-6, err_msg=json.dumps(slot["ulTti"]["pdus"][0]))


def beside_each_other(document: dict, tmp_path: Path) -> Path:
    """The same channels on as many blocks in a row, from the first of the bandwidth part."""
    twin = copy.deepcopy(document)
    for slot in twin["fapi"]["slots"]:
        for pdu in slot["ulTti"]["pdus"]:
            del pdu["rbBitmap"]
            if pdu["pduType"] == "PUSCH":
                pdu["resourceAlloc"] = 1
    path = tmp_path / "twin.json"
    path.write_text(json.dumps(twin))
    return path


def test_ocudu_receives_interlaced_puschs(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """ocudu decodes no PUSCH with gaps (OD-018), but it can say that each part of one is right.

    It receives the same PUSCH without gaps, whose data are the same block for block, and with transform
    precoding its DM-RS too. Without, DM-RS depends on the place, and ocudu measures it there.
    """
    path = random_document(tmp_path, "PUSCH", count=150, for_ocudu=True, seed=5, interlaced_from=0)
    document = json.loads(path.read_text())
    twin = beside_each_other(document, tmp_path)
    grids = zip(rust_uplink(geniq_tx, path, tmp_path), rust_uplink(geniq_tx, twin, tmp_path), strict=True)
    slots = zip(document["fapi"]["slots"], json.loads(twin.read_text())["fapi"]["slots"], strict=True)
    for (grid, side), (slot, side_slot) in zip(grids, slots, strict=True):
        pdu, side_pdu = slot["ulTti"]["pdus"][0], side_slot["ulTti"]["pdus"][0]
        wrong = differences(sent_content(side_slot, side_pdu, SEED), ocudu_receives(document, side_slot, side_pdu, side))
        assert not wrong, f"{wrong} of {json.dumps(side_pdu)}"
        blocks = [i for i, bit in enumerate(pdu["rbBitmap"]) if bit == "1"]
        by_block = grid.reshape(*grid.shape[:2], -1, 12)
        assert np.count_nonzero(by_block) == np.count_nonzero(by_block[:, :, blocks]) > 0
        if pdu["transformPrecoding"]:
            same = range(14)
        else:
            same = [s for s in range(14) if pdu["ulDmrsSymbPos"][s] == "0"]
            assert ocudu_receives(document, slot, pdu, grid)["sinr_db"] > 90, json.dumps(pdu)
        moved = side.reshape(*side.shape[:2], -1, 12)[:, :, : len(blocks)]
        np.testing.assert_allclose(by_block[:, same][:, :, blocks], moved[:, same], atol=1e-6, err_msg=json.dumps(pdu))


def test_ocudu_receives_interlaced_pucchs(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """Every block of formats 0 and 1 is one to ocudu, with a cyclic shift 5 further than the last of the interlace.

    Format 3 is the same as on blocks in a row, and so are the data of format 2.
    """
    path = random_document(tmp_path, "PUCCH", count=300, for_ocudu=True, seed=6, interlaced_from=0)
    document = json.loads(path.read_text())
    slots = document["fapi"]["slots"]
    document["fapi"]["slots"] = [s for s in slots if (p := s["ulTti"]["pdus"][0])["prbSize"] <= 11 and p["PreDftOccLen"] == 0]
    path.write_text(json.dumps(document))
    twin = beside_each_other(document, tmp_path)
    grids = zip(rust_uplink(geniq_tx, path, tmp_path), rust_uplink(geniq_tx, twin, tmp_path), strict=True)
    received = [0] * 4
    for (grid, side), slot in zip(grids, document["fapi"]["slots"], strict=True):
        pdu = slot["ulTti"]["pdus"][0]
        blocks = [i for i, bit in enumerate(pdu["rbBitmap"]) if bit == "1"]
        content, form = sent_content(slot, pdu, SEED), pdu["FormatType"]
        received[form] += 1
        if form <= 1:
            for i, block in enumerate(blocks):
                n_irb = blocks[0] // 5 + i
                one = pdu | {"prbStart": block, "prbSize": 1, "InitialCyclicShift": (pdu["InitialCyclicShift"] + 5 * n_irb) % 12}
                wrong = differences(content, ocudu_receives(document, slot, one, grid))
                assert not wrong, f"{wrong} on block {block} of {json.dumps(pdu)}"
            continue
        wrong = differences(content, ocudu_receives(document, slot, pdu, side))
        assert not wrong, f"{wrong} of {json.dumps(pdu)}"
        same = [k for k in range(12) if form == 3 or k % 3 != 1]
        here, there = (g.reshape(*g.shape[:2], -1, 12)[..., same] for g in (grid, side))
        np.testing.assert_allclose(here[:, :, blocks], there[:, :, : len(blocks)], atol=1e-6, err_msg=json.dumps(pdu))
    assert min(received) > 10


@pytest.mark.parametrize(("channel", "count"), [("PUSCH", 200), ("PUCCH", 400)])
def test_ocudu_receives_random_channels(geniq_tx, tmp_path: Path, channel: str, count: int) -> None:  # noqa: F811
    path = random_document(tmp_path, channel, count=count, for_ocudu=True, seed=2)
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        pdu = slot["ulTti"]["pdus"][0]
        wrong = differences(sent_content(slot, pdu, SEED), ocudu_receives(document, slot, pdu, grid))
        assert not wrong, f"{wrong} of {json.dumps(pdu)}"


def test_ocudu_measures_random_srs(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    path = random_document(tmp_path, "SRS", count=400, for_ocudu=True, seed=2)
    document = json.loads(path.read_text())
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        pdu = slot["ulTti"]["pdus"][0]
        wrong = srs_problems(pdu, grid, ocudu_measures(document, slot, pdu, grid))
        assert not wrong, f"{wrong} of {json.dumps(pdu)}"


@pytest.mark.parametrize(("prefix", "start"), [("extended", 0), ("normal", 30)])
def test_srs_in_other_cells(geniq_tx, tmp_path: Path, prefix: str, start: int) -> None:  # noqa: F811
    """Twelve symbols in a slot, and a bandwidth part that its frequency shift may count from (TS 38.211 §6.4.1.4.3)."""
    path = random_document(tmp_path, "SRS", count=100, for_ocudu=False, seed=3, symbols=12 if prefix == "extended" else 14)
    document = json.loads(path.read_text())
    document["fapi"]["cellConfig"] |= {"CyclicPrefix": prefix, "mu": 2, "carrierBandwidthRb": 51 + start}
    from_crb_0 = 0
    for slot in document["fapi"]["slots"]:
        pdu = slot["ulTti"]["pdus"][0]
        pdu |= {"BWPStart": start, "CyclicPrefix": prefix}
        first = document["fapi"]["cellConfig"]["offsetToCarrier"] + start
        if slot["Slot"] % 2:
            pdu["frequencyShift"] += first
        from_crb_0 += pdu["frequencyShift"] >= first
    assert 50 <= from_crb_0 < 100
    path.write_text(json.dumps(document))
    for grid, slot in zip(rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        reference = generate_uplink_slot(document, slot, seed=SEED)
        np.testing.assert_allclose(grid, reference, atol=3e-6, err_msg=json.dumps(slot["ulTti"]["pdus"][0]))


def test_format_0_says_what_it_should(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """Every HARQ-ACK with and without a positive SR, whose shifts come from tables both generators copied."""
    document = json.loads((FIXTURE_DIR / "uplink" / "pucch.json").read_text())
    slot = document["fapi"]["slots"][0]
    pdu = slot["ulTti"]["pdus"][0] | {"pduIndex": 0, "NrOfSymbols": 2, "InitialCyclicShift": 7}
    messages = [(ack, sr) for ack in ("", "0", "1", "00", "01", "10", "11") for sr in (0, 1) if ack or sr]
    document["fapi"]["slots"] = [
        copy.deepcopy(slot) | {"Slot": i, "ulTti": {"nPDUs": 1, "pdus": [
            pdu | {"BitLenHarq": len(ack), "harqPayload": ack or None, "SrBitLen": sr},
        ]}}
        for i, (ack, sr) in enumerate(messages)
    ]
    path = tmp_path / "format-0.json"
    path.write_text(json.dumps(document))
    for (ack, sr), grid, slot in zip(messages, rust_uplink(geniq_tx, path, tmp_path), document["fapi"]["slots"], strict=True):
        # The receiver is told that there may be an SR and has to say whether there is.
        received = ocudu_receives(document, slot, slot["ulTti"]["pdus"][0] | {"SrBitLen": 1}, grid)
        assert (received["valid"], received["harq_ack"], received["sr"]) == (True, ack, str(sr))


# --- Samples and fronthaul -------------------------------------------------------------------------------------


def generated(geniq_tx, document: dict, directory: Path, **options) -> dict[str, bytes]:  # noqa: F811
    """The files the Rust generator writes for a document, by name."""
    directory.mkdir()
    (directory / "document").write_text(json.dumps(document))
    result = geniq_tx("generate", directory / "document", directory / "out", name="w", **options)
    assert result.returncode == 0, result.stderr
    return {path.name: path.read_bytes() for path in (directory / "out").iterdir()}


@pytest.mark.parametrize("phase_compensation", [False, True])
def test_uplink_samples_are_ocudus(geniq_tx, tmp_path: Path, phase_compensation: bool) -> None:  # noqa: F811
    document = json.loads(RECEIVABLE[0].read_text())
    cell = document["fapi"]["cellConfig"]
    assert cell["uplinkCarrierCentreFrequencyMHz"] != cell["carrierCentreFrequencyMHz"]
    files = generated(geniq_tx, document, tmp_path / "w", iq=True, likeOcudu=True, phaseCompensation=phase_compensation)
    grids = bf16(rust_uplink(geniq_tx, RECEIVABLE[0], tmp_path))
    ports = grids.shape[1]
    names = [f"w.uplink.port{port}.iq" for port in range(ports)]
    assert sorted(name for name in files if ".uplink." in name) == sorted(names + [f"{name}.json" for name in names])

    about = json.loads(files[f"{names[0]}.json"])
    assert about["link"] == "uplink" and about["centreFrequencyHz"] == cell["uplinkCarrierCentreFrequencyMHz"] * 1e6
    modulator = ocudu_py.OfdmModulator(
        numerology=cell["mu"], bw_rb=cell["carrierBandwidthRb"], dft_size=about["dftSize"],
        cyclic_prefix=cell["CyclicPrefix"], scale=modulator_scale(about["dftSize"]),
        centre_freq_hz=about["centreFrequencyHz"] if phase_compensation else 0.0,
    )
    grid = ocudu_py.ResourceGrid(*grids.shape[1:])
    expected = [[] for _ in names]
    for slot, content in zip(document["fapi"]["slots"], grids, strict=True):
        grid.from_numpy(content)
        for port in range(ports):
            expected[port].append(np.asarray(modulator.modulate(grid, port, slot["Slot"] % 2 ** cell["mu"]), np.complex64))
    for name, chunks in zip(names, expected, strict=True):
        ours = np.frombuffer(files[name], np.float32)
        assert np.abs(ours - np.concatenate(chunks).view(np.float32)).max() * 32767 < 0.52


def test_the_capture_carries_the_uplink(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """Read by ocudu's decoder, which is made for this direction. Samples come only where the O-DU asked for them."""
    path, width = RECEIVABLE[0], 14
    document = json.loads(path.read_text())
    cell = document["fapi"]["cellConfig"]
    files = generated(geniq_tx, document, tmp_path / "w", fronthaul=True, iqWidth=width)
    (tmp_path / "w.pcap").write_bytes(files["w.pcap"])
    sent = rust_uplink(geniq_tx, path, tmp_path)
    place = {(slot["SFN"] % 256, slot["Slot"]): i for i, slot in enumerate(document["fapi"]["slots"])}
    asked, received = np.zeros(sent.shape, bool), np.zeros_like(sent)
    messages = read_ofh_capture(
        tmp_path / "w.pcap", n_rb=cell["carrierBandwidthRb"], scs_khz=15 * 2 ** cell["mu"], iq_width=width
    )
    for message in messages:
        if message["downlink"]:
            continue
        slot, port = place[message["frame_id"], message["slot"]], message["eaxc_id"]
        for section in message["sections"]:
            where = np.s_[12 * section["start_prb"] : 12 * (section["start_prb"] + section["nof_prb"])]
            first = message["symbol"]
            if message["kind"] == "cplane":
                asked[slot, port, first : first + section["nof_symbols"], where] = True
            else:
                assert asked[slot, port, first, where].all(), "samples nobody asked for"
                received[slot, port, first, where] = section["iq"]
    # One gain for all of it, which leaves nothing above full scale. ocudu's decoder rounds to bf16.
    gain = np.vdot(sent, received).real / np.vdot(sent, sent).real
    assert np.abs(received - gain * sent).max() < 2.0**-8
    assert 0.3 < np.abs(np.stack([received.real, received.imag])).max() < 1

    distributed, radio = (bytes.fromhex(f"aabbccddee{n}") for n in ("02", "01"))
    for _, frame in read_packets(tmp_path / "w.pcap"):
        # The eCPRI message type, after 18 octets of Ethernet, and dataDirection, after 8 of eCPRI.
        from_radio = frame[19] == 0 and not frame[26] & 0x80
        assert (frame[6:12], frame[:6]) == ((radio, distributed) if from_radio else (distributed, radio))


def test_the_links_do_not_disturb_each_other(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """A document with both gives what two documents with one each give."""
    both = json.loads(RECEIVABLE[0].read_text())
    down, up = copy.deepcopy(both), copy.deepcopy(both)
    for slot in down["fapi"]["slots"]:
        slot["ulTti"] = {"nPDUs": 0, "pdus": []}
    for slot in up["fapi"]["slots"]:
        slot["dlTti"], slot["txData"] = ({"nPDUs": 0, "pdus": []} for _ in range(2))

    artifacts = [
        generated(geniq_tx, document, tmp_path / name, iq=True, fronthaul=True)
        for name, document in (("both", both), ("down", down), ("up", up))
    ]
    captures = [files.pop("w.pcap") for files in artifacts]
    assert artifacts[2] and all(".uplink." in name for name in artifacts[2]) and not any(".uplink." in name for name in artifacts[1])
    assert artifacts[0] == artifacts[1] | artifacts[2]
    packets = []
    for name, capture in zip(("both", "down", "up"), captures, strict=True):
        (tmp_path / f"{name}.pcap").write_bytes(capture)
        # The sequence number of control messages counts both links of an eAxC, so it is left out.
        packets.append([(time, frame[:24] + frame[25:]) for time, frame in read_packets(tmp_path / f"{name}.pcap")])
    times = [time for time, _ in packets[0]]
    assert times == sorted(times)
    assert sorted(packets[0]) == sorted(packets[1] + packets[2])


# --- Tables with a copy in ocudu -------------------------------------------------------------------------------


@pytest.mark.parametrize("length", [6, 12, 18, 24, 30, 36, 48, 72, 96, 216, 540, 1620])
def test_low_papr_sequences_are_ocudus(length: int) -> None:
    for u in range(30):
        for v in range(2 if length >= 72 else 1):
            for shift in (0, 5):
                ours = low_papr_sequence(u, v, 2 * np.pi * shift / 12, length)
                np.testing.assert_allclose(ours, ocudu_py.low_papr_sequence(u, v, shift, length), atol=3e-6)


def test_codebooks_are_ocudus() -> None:
    """Its receiver cannot tell a wrong precoder, because DM-RS has the same one. Its scheduler has the tables."""
    source = Path(__file__).resolve().parents[2] / "third_party/ocudu/lib/ran/pusch/pusch_tpmi_select.cpp"
    text, r = source.read_text(), np.sqrt(0.5)
    values = {"zero": 0, "dot5": 0.5, "dot25": 0.25, "sqrt1_2": r, "sqrt1_8": r / 2, "sqrt1_12": 12**-0.5}
    values |= {f"{name}j": 1j * value for name, value in values.items()}
    compared = 0
    for table in re.finditer(r"codebook_(\d)layer_(\d)port\w* = \{(.*?)\};", text, re.S):
        layers, ports = int(table[1]), int(table[2])
        theirs = re.findall(r"precoding_weight_matrix\(\s*\{([^}]*)\}", table[3])
        ours = codebook(ports, layers, False)
        assert len(theirs) == len(ours)
        for tpmi, entries in enumerate(theirs):
            names = [name.strip() for name in entries.split(",") if name.strip()]
            matrix = [-values[name[1:]] if name.startswith("-") else values[name] for name in names]
            np.testing.assert_allclose(ours[tpmi], np.reshape(matrix, (ports, layers)), atol=1e-12)
            compared += 1
    assert compared == 71, "the tables in ocudu's source are not where they were"
