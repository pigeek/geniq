"""Every compression method of the fronthaul, read back from the capture alone.

ocudu has two of the nine (OD-005), so the reference implementation reads the messages and does the arithmetic
of ETSI TS 103 859 Annex A by itself. Where ocudu has a method, its messages are the same octets.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from conftest import FIXTURE_DIR
from geniq_backend import load_document
from geniq_backend.ofh import OfhConfig, configured_gain, generate_ofh_capture, write_ofh_capture
from geniq_backend.pcap.container import read_packets
from geniq_reference import fronthaul
from test_rust_generator import SEED, rust_grids, geniq_tx  # noqa: F401  (geniq_tx is a fixture)

METHODS = (
    "none", "bfp", "block-scaling", "mu-law", "modulation",
    "bfp-selective", "modulation-selective", "bfp-selective-header", "modulation-selective-header",
)
#: Downlinks with every kind of channel: SS/PBCH block and SIB1, PDSCH of all sorts, CSI-RS, PRS.
DOWNLINKS = ("fdd-qpsk-ssb-si-offset", "pdsch-features", "reference-signals", "beyond-ocudu/pdsch", "beyond-ocudu/csi-rs", "beyond-ocudu/prs")
UPLINKS = ("uplink/pusch", "uplink/pucch", "uplink/srs", "shared-spectrum/interlaces-30khz")


def capture(geniq_tx, path: Path, output: Path, method: str, *, width: int, header: bool, **more):  # noqa: F811
    """The C-plane and U-plane of a document, as the reference reads them."""
    result = geniq_tx("generate", path, output, name="w", fronthaul=True, compression=method, iqWidth=width, compressionHeader=header, **more)
    assert result.returncode == 0, result.stderr
    code = METHODS.index(method)
    # A radio's own samples have no constellation, so block floating point takes the place of modulation compression.
    uplink = {4: 1, 6: 5, 8: 7}.get(code, code)
    said = code in fronthaul.MODULATED or header
    static = fronthaul.Static(None if said else (code, width), None if said else (uplink, width))
    blocks = json.loads(path.read_text())["fapi"]["cellConfig"]["carrierBandwidthRb"]
    announced, received = fronthaul.read_frames((frame for _, frame in read_packets(output / "w.pcap")), static, blocks)
    for part in received:
        assert part.compression[0] == (code if part.direction == fronthaul.DOWNLINK else uplink)
        if part.compression[0] not in fronthaul.MODULATED:
            assert part.compression[1] == width
    return announced, received


def assembled(document: dict, received: list, direction: int, shape: tuple) -> np.ndarray:
    """[slot, port, symbol, subcarrier] of what the U-plane carries."""
    mu = document["fapi"]["cellConfig"]["mu"]
    place = {(slot["SFN"] % 256, slot["Slot"] >> mu, slot["Slot"] % 2**mu): i for i, slot in enumerate(document["fapi"]["slots"])}
    out = np.zeros(shape, complex)
    for part in received:
        if part.direction == direction and part.eaxc < shape[1]:
            line = out[place[part.time[:3]], part.eaxc, part.time[3]]
            where = np.s_[12 * part.start : 12 * (part.start + len(part.elements))]
            assert not line[where].any(), "sent twice"
            line[where] = part.elements.reshape(-1)
    return out


def largest_step(part, width: int) -> float:
    """The distance between two values the block's parameter allows, where they are furthest apart."""
    method, parameter = part.compression[0], np.array(part.parameters)
    if method == fronthaul.NONE:
        return 1 / (2 ** (width - 1) - 1)
    if method in (fronthaul.BFP, fronthaul.BFP_SELECTIVE, fronthaul.BFP_SELECTIVE_HEADER):
        return float(max(2.0**parameter)) / 32767
    if method == fronthaul.BLOCK_SCALING:
        return float(max(np.maximum(parameter * 2.0 ** (9 - width), 1))) / 32767
    return float(max(np.maximum(2.0 ** (17 - width - (parameter & 15)), 1))) / 32767


@pytest.mark.parametrize("name", DOWNLINKS)
@pytest.mark.parametrize("method", METHODS)
def test_the_downlink_comes_back(geniq_tx, tmp_path: Path, method: str, name: str) -> None:  # noqa: F811
    path, width = FIXTURE_DIR / f"{name}.json", 9
    document = json.loads(path.read_text())
    sent = rust_grids(geniq_tx, path, tmp_path)
    announced, received = capture(geniq_tx, path, tmp_path, method, width=width, header=False)
    got = assembled(document, received, fronthaul.DOWNLINK, sent.shape)
    gain = np.vdot(sent, got).real / np.vdot(sent, sent).real
    configured = configured_gain(load_document(path))
    if METHODS.index(method) in fronthaul.MODULATED:
        # Here the magnitude has to stay in the unit circle, so the gain is less by √2, unless the signal is quiet.
        assert configured / np.sqrt(2) * 0.999 < gain < configured * 1.001
        # The points are exact and their scale has 11 bits.
        assert np.abs(got).max() <= 1
        assert (np.abs(got - gain * sent) <= 2.0**-10 * gain * np.abs(sent) + 1e-7).all()
        # The C-plane says which elements are used, and no others are.
        for section in (s for s in announced.values()):
            groups = [mask for mask, _, _ in section.scaling]
            assert sum(groups) == section.mask and section.mask and np.bitwise_or.reduce(groups) == section.mask
        return
    assert gain == pytest.approx(configured, rel=0.01)
    step = max(largest_step(part, width) for part in received)
    # Rounding may be a whole step off at the top of the range, for I and for Q.
    assert np.abs(got - gain * sent).max() < 1.5 * step
    assert (got[sent == 0] == 0).all()


@pytest.mark.parametrize("method", [m for m in METHODS if "modulation" not in m])
@pytest.mark.parametrize("width", [3, 8, 9, 14, 16])
def test_the_integers_are_those_of_the_annex(geniq_tx, tmp_path: Path, method: str, width: int) -> None:  # noqa: F811
    path = FIXTURE_DIR / "fdd-qpsk-ssb-si-offset.json"
    document = load_document(path)
    sent = rust_grids(geniq_tx, path, tmp_path)
    _, received = capture(geniq_tx, path, tmp_path, method, width=width, header=False)
    full = 2 ** (width - 1) - 1 if method == "none" else 32767
    parts = (sent.view(np.float32) * np.float32(configured_gain(document))).reshape(*sent.shape, 2)
    samples = np.rint(parts * np.float32(full)).astype(int)
    place = {(slot["SFN"] % 256, slot["Slot"]): i for i, slot in enumerate(document.slots)}
    mu = document.cell_config["mu"]
    loud = 0
    for part in received:
        frame, subframe, slot, symbol = part.time
        line = samples[place[frame, subframe * 2**mu + slot], part.eaxc, symbol].reshape(-1, 12, 2)
        for n, (parameter, integers, mask) in enumerate(zip(part.parameters, part.integers, part.masks, strict=True)):
            block = line[part.start + n]
            if part.compression[0] in fronthaul.SELECTIVE:
                present = sent[place[frame, subframe * 2**mu + slot], part.eaxc, symbol].reshape(-1, 12)[part.start + n] != 0
                assert mask == sum(1 << k for k in range(12) if present[k])
            if method == "none":
                assert (integers == block).all()
                continue
            base = 1 if part.compression[0] in fronthaul.SELECTIVE else part.compression[0]
            expected = fronthaul.compress(base, block, width)
            assert parameter == expected[0] and (integers == expected[1]).all(), f"{part.time}, block {part.start + n}"
            loud += 1
    assert loud > 1000 or method == "none"


@pytest.mark.parametrize("method", METHODS)
def test_every_section_can_say_how_it_is_compressed(geniq_tx, tmp_path: Path, method: str) -> None:  # noqa: F811
    path = FIXTURE_DIR / "beyond-ocudu/pdsch.json"
    contents = []
    for header in (False, True):
        _, received = capture(geniq_tx, path, tmp_path, method, width=11, header=header)
        # Messages have less room with a header, so a section may be cut in other places.
        contents.append({
            (p.eaxc, p.time, p.section, p.start + n): (p.parameters[n], p.integers[n].tolist(), p.masks[n])
            for p in received for n in range(len(p.parameters))
        })
    assert contents[0] == contents[1]


@pytest.mark.parametrize("name", UPLINKS)
@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize("header", [False, True])
def test_the_uplink_comes_back(geniq_tx, tmp_path: Path, method: str, name: str, header: bool) -> None:  # noqa: F811
    path, width = FIXTURE_DIR / f"{name}.json", 12
    document = json.loads(path.read_text())
    result = geniq_tx("uplink-grid", path, tmp_path / "up")
    assert result.returncode == 0, result.stderr
    subcarriers = 12 * document["fapi"]["cellConfig"]["carrierBandwidthRb"]
    sent = np.fromfile(tmp_path / "up", np.complex64).reshape(len(document["fapi"]["slots"]), -1, 14, subcarriers)
    _, received = capture(geniq_tx, path, tmp_path, method, width=width, header=header)
    got = assembled(document, received, fronthaul.UPLINK, sent.shape)
    gain = np.vdot(sent, got).real / np.vdot(sent, sent).real
    step = max(largest_step(part, width) for part in received if part.direction == fronthaul.UPLINK)
    assert np.abs(got - gain * sent).max() < 1.5 * step
    assert gain > 0.05


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize("header", [False, True])
def test_preambles_come_back(geniq_tx, tmp_path: Path, method: str, header: bool) -> None:  # noqa: F811
    """The same elements as without compression, whatever the method."""
    path = FIXTURE_DIR / "prach/format-a1-b1.json"
    captures = []
    for name, width in (("none", 16), (method, 12)):
        announced, received = capture(geniq_tx, path, tmp_path, name, width=width, header=header)
        assert any(section.section_type == 3 for section in announced.values())
        elements = {
            (p.eaxc, p.time, p.section, p.start + n): p.elements[n]
            for p in received if announced[p.eaxc, p.direction, p.time[:3], p.section].section_type == 3
            for n in range(len(p.elements))
        }
        captures.append((elements, received))
    (plain, _), (packed, received) = captures
    assert plain.keys() == packed.keys() and plain
    step = max(largest_step(part, 12) for part in received)
    assert max(np.abs(packed[key] - plain[key]).max() for key in plain) < 1.5 * step


def test_a_section_has_blocks_that_are_scaled_alike(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    """64QAM and its DM-RS and PT-RS: 3 bits for the data's section, and those of QPSK where it is alone."""
    path = FIXTURE_DIR / "beyond-ocudu/pdsch.json"
    announced, received = capture(geniq_tx, path, tmp_path, "modulation", width=9, header=False)
    of = lambda part: announced[part.eaxc, part.direction, part.time[:3], part.section]  # noqa: E731
    widths = {(part.compression[1], len(of(part).scaling)) for part in received}
    assert {width for width, _ in widths} == {1, 2, 3, 4, 5} & {width for width, _ in widths} and len(widths) >= 4
    for part in received:
        # The constellation with the most points is shifted, and only that (Annex A.5). BPSK never is.
        shifts = [shifted for _, shifted, _ in of(part).scaling]
        assert any(shifts) or part.compression[1] == 2


def test_elements_that_are_not_sent_take_no_room(geniq_tx, tmp_path: Path) -> None:  # noqa: F811
    path = FIXTURE_DIR / "beyond-ocudu/csi-rs.json"
    sizes = {}
    for method in METHODS:
        capture(geniq_tx, path, tmp_path, method, width=9, header=True)
        sizes[method] = (tmp_path / "w.pcap").stat().st_size
    assert sizes["bfp-selective-header"] < sizes["bfp-selective"] < 0.6 * sizes["bfp"]
    # A block of QPSK has only 3 octets, so a mask of 2 for each does not pay. One for the section does.
    assert sizes["modulation-selective-header"] < sizes["modulation"] < sizes["modulation-selective"] < 0.5 * sizes["bfp"]


@pytest.mark.parametrize("mtu", [1500, 9000])
@pytest.mark.parametrize("method", METHODS)
def test_messages_fit_the_mtu(geniq_tx, tmp_path: Path, method: str, mtu: int) -> None:  # noqa: F811
    path = FIXTURE_DIR / "beyond-ocudu/pdsch.json"
    capture(geniq_tx, path, tmp_path, method, width=16, header=True, mtu=mtu)
    # What Ethernet carries is what follows its 18 octets of header.
    assert max(len(frame) - 18 for _, frame in read_packets(tmp_path / "w.pcap")) <= mtu


@pytest.mark.parametrize(("method", "ocudu"), [("none", "none"), ("bfp", "BFP")])
@pytest.mark.parametrize("width", [8, 9, 12, 14, 16])
@pytest.mark.parametrize("header", [False, True])
def test_ocudu_writes_the_same_capture(geniq_tx, tmp_path: Path, method: str, ocudu: str, width: int, header: bool) -> None:  # noqa: F811
    path = FIXTURE_DIR / "pdsch-features.json"
    options = {"compression": method, "iqWidth": width, "compressionHeader": header}
    result = geniq_tx("generate", path, tmp_path, name="w", fronthaul=True, likeOcudu=True, **options)
    assert result.returncode == 0, result.stderr
    config = OfhConfig(compression=ocudu, iq_width=width, compression_header=header)
    theirs = write_ofh_capture(tmp_path / "ocudu.pcap", generate_ofh_capture(load_document(path), seed=SEED, config=config))
    assert (tmp_path / "w.pcap").read_bytes() == theirs.read_bytes()


@pytest.mark.parametrize(("options", "reason"), [
    ({"compression": "zip"}, "unknown compression zip"),
    ({"compression": "mu-law", "iqWidth": 2}, "outside 3 to 16"),
    ({"compression": "bfp", "iqWidth": 17}, "outside 1 to 16"),
])
def test_what_there_is_not_is_refused(geniq_tx, tmp_path: Path, options: dict, reason: str) -> None:  # noqa: F811
    result = geniq_tx("generate", FIXTURE_DIR / "fdd-qpsk.json", tmp_path, name="w", fronthaul=True, **options)
    assert result.returncode != 0 and reason in result.stderr
