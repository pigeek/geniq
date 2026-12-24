"""The O-RAN 7.2x fronthaul capture.

The claim under test is the one the artifact exists to support: a capture
replayable to a radio, which can be read back and shown to carry the resource
grid it was generated from — parsed by ocudu's decoders rather than by ours.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from conftest import fixture_paths
from geniq_backend import load_document
from geniq_backend.generate import GridGenerator
from geniq_backend.ofh.capture import FULL_SCALE_HEADROOM, Section, data_sections, symbol_start_ns
from geniq_backend.ofh import (
    OfhConfig,
    configured_gain,
    generate_ofh_capture,
    read_ofh_capture,
    verify_ofh_capture,
    write_ofh_capture,
)
from geniq_backend.pcap.container import PcapError, read_packets, summarize
from geniq_backend.pcap.ethernet import ETHERTYPE_ECPRI, parse_frame


import ocudu_py


@pytest.fixture
def doc():
    """10 MHz at 15 kHz — 10 slots of 14 symbols is enough to exercise every path."""
    return load_document(Path(__file__).parent / "fixtures" / "fdd-qpsk.json")


@pytest.fixture
def generated(doc):
    gen = GridGenerator(doc, seed=2)
    return gen, list(gen.generate())


@pytest.fixture
def capture_path(tmp_path: Path, doc, generated):
    gen, slots = generated
    return write_ofh_capture(tmp_path / "fh.pcap", generate_ofh_capture(doc, generator=gen, slots=slots))


# ---- The codec boundary ----


def test_direction_bit_is_where_the_binding_says_it_is() -> None:
    """Pin the one bit `decode_uplane` reinterprets.

    ocudu's U-plane builder always stamps downlink and its decoder always
    demands uplink, so verifying a downlink capture means clearing that bit.
    This asserts its position against ocudu's own builder: if a future release
    moves dataDirection, this fails rather than the verifier silently reading
    garbage.
    """
    codec = ocudu_py.OfhCodec(compression="BFP", iq_width=9, ru_nof_prbs=52, scs_khz=15)
    message = codec.build_uplane(
        iq=np.zeros(52 * 12, dtype=np.complex64), sfn=0, slot=0, numerology=0,
        symbol_id=0, start_prb=0, nof_prb=52, downlink=True,
    )
    # O-RAN WG4 §6.3.2: dataDirection is the top bit of octet 0, and 1 is downlink.
    assert message[0] & 0x80, "ocudu's builder no longer marks the message downlink"
    assert codec.decode_uplane(message)["downlink"] is True


def test_uplane_round_trips_through_ocudus_decoder() -> None:
    codec = ocudu_py.OfhCodec(compression="BFP", iq_width=9, ru_nof_prbs=52, scs_khz=15)
    rng = np.random.default_rng(0)
    iq = (rng.normal(size=52 * 12) + 1j * rng.normal(size=52 * 12)).astype(np.complex64)
    iq /= np.abs(iq).max()

    decoded = codec.decode_uplane(
        codec.build_uplane(iq=iq, sfn=3, slot=7, numerology=0, symbol_id=5, start_prb=0, nof_prb=52)
    )
    assert (decoded["sfn"], decoded["slot"], decoded["symbol_id"]) == (3, 7, 5)
    section = decoded["sections"][0]
    assert (section["start_prb"], section["nof_prbs"]) == (0, 52)

    # Block floating point at 9 bits keeps roughly 8 bits of mantissa per block,
    # so a round trip should land near -48 dB and nowhere near lossless.
    evm = np.sqrt((np.abs(np.asarray(section["iq"]) - iq) ** 2).mean())
    assert 1e-4 < evm < 1e-2, f"BFP-9 EVM {evm:.2e} is not what 9-bit compression gives"


def test_ecpri_round_trips_both_message_types() -> None:
    codec = ocudu_py.OfhCodec(ru_nof_prbs=52, scs_khz=15)
    for is_control in (True, False):
        payload = bytes(range(64))
        decoded = codec.decode_ecpri(
            codec.build_ecpri(payload=payload, identifier=0x1234, seq_id=42, is_control=is_control)
        )
        assert decoded["is_control"] is is_control
        assert decoded["identifier"] == 0x1234
        assert decoded["seq_id"] == 42
        assert decoded["payload"] == payload


def test_uncompressed_transport_is_limited_only_by_ocudus_sample_type() -> None:
    """With compression off, only ocudu's own storage type costs precision.

    This separates "our framing is right" from "compression is lossy". It is not
    exact even so: ocudu hands decoded IQ back as `cbf16_t`, a brain float with
    an 8-bit mantissa, so roughly 2**-8 of relative error is the floor for *any*
    message read through this API regardless of the compression setting. A
    framing or ordering defect would be orders of magnitude larger.
    """
    codec = ocudu_py.OfhCodec(compression="none", iq_width=16, ru_nof_prbs=52, scs_khz=15)
    rng = np.random.default_rng(1)
    iq = (rng.normal(size=52 * 12) + 1j * rng.normal(size=52 * 12)).astype(np.complex64)
    iq /= np.abs(iq).max() * 1.01

    decoded = codec.decode_uplane(
        codec.build_uplane(iq=iq, sfn=0, slot=0, numerology=0, symbol_id=0, start_prb=0, nof_prb=52)
    )
    received = np.asarray(decoded["sections"][0]["iq"])
    # bf16 keeps 8 mantissa bits: 2**-8 is about 3.9e-3 relative to full scale.
    assert np.abs(received - iq).max() < 5e-3


# ---- The capture ----


def test_only_what_is_transmitted_is_sent() -> None:
    """Worked out by hand: 2 is the first symbol, the run of 10 blocks lasts two symbols, and so on."""
    grid = np.zeros((14, 50 * 12), dtype=np.complex64)
    for symbol, start, end in ((2, 0, 10), (3, 0, 10), (3, 20, 25), (4, 0, 12)):
        grid[symbol, 12 * start + 5 : 12 * end : 12] = 1
    assert data_sections(grid) == [Section(2, 2, 0, 10), Section(3, 1, 20, 5), Section(4, 1, 0, 12)]
    assert data_sections(np.zeros_like(grid)) == []


def test_a_section_has_at_most_255_blocks_or_the_whole_carrier() -> None:
    """numPrbc has 8 bits, and 0 for "all" (O-RAN section type 1)."""
    grid = np.ones((1, 273 * 12), dtype=np.complex64)
    assert data_sections(grid) == [Section(0, 1, 0, 273)]
    grid[0, :12] = 0
    assert data_sections(grid) == [Section(0, 1, 1, 255), Section(0, 1, 256, 17)]


@pytest.mark.parametrize(
    ("slot", "symbol", "mu", "nof_symbols", "expected"),
    [
        # 160 + 2048 samples at 30.72 MHz, then 144 + 2048 each: 71.875 µs and 143.229 µs.
        (0, 1, 0, 14, 71_875),
        (0, 2, 0, 14, 143_229),
        # The second half subframe is 0.5 ms in, whatever the numerology.
        (0, 7, 0, 14, 500_000),
        (1, 0, 1, 14, 500_000),
        (3, 0, 1, 14, 1_500_000),
        # 176 + 2048 samples at 61.44 MHz.
        (0, 1, 1, 14, 36_197),
        # Extended: twelve equal symbols in a 0.25 ms slot.
        (5, 3, 2, 12, 1_312_500),
    ],
)
def test_symbols_start_when_the_numerology_says(slot, symbol, mu, nof_symbols, expected) -> None:
    assert symbol_start_ns(slot, symbol, mu, nof_symbols) == expected


def test_every_port_is_a_flow_of_its_own(tmp_path: Path) -> None:
    """Up to four layers, one per port, each on the eAxC after the last (GAP-19, once)."""
    doc = load_document(Path(__file__).parent / "fixtures" / "pdsch-layers.json")
    gen = GridGenerator(doc, seed=3)
    slots = list(gen.generate())
    config = OfhConfig(eaxc_id=0x20)
    path = write_ofh_capture(tmp_path / "4t.pcap", generate_ofh_capture(doc, generator=gen, slots=slots, config=config))
    seen = {m["eaxc_id"] for m in read_ofh_capture(path, n_rb=gen.n_rb, scs_khz=gen.scs_khz)}
    assert seen == {0x20, 0x21, 0x22, 0x23}
    result = verify_ofh_capture(
        path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc), config=config
    )
    assert result.ok, result.errors[:3]


@pytest.mark.parametrize("mtu", [1400, 400])
def test_messages_fit_the_mtu(tmp_path: Path, doc, generated, mtu: int) -> None:
    gen, slots = generated
    path = write_ofh_capture(
        tmp_path / "small.pcap", generate_ofh_capture(doc, generator=gen, slots=slots, config=OfhConfig(mtu=mtu))
    )
    # 18 octets of tagged Ethernet header come on top.
    longest = max(len(frame) for _, frame in read_packets(path))
    assert mtu - 28 <= longest - 18 <= mtu
    result = verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert result.ok, result.errors[:3]


def test_time_goes_on_when_the_sfn_starts_again(tmp_path: Path, doc, generated) -> None:
    from dataclasses import replace

    gen, slots = generated
    slots = [replace(slots[0], sfn=1023), replace(slots[0], sfn=0), replace(slots[0], sfn=1)]
    captures = generate_ofh_capture(doc, generator=gen, slots=slots)
    first = [capture.frames[0][0] for capture in captures]
    assert np.diff(first).tolist() == [10_000_000, 10_000_000]
    path = write_ofh_capture(tmp_path / "wrap.pcap", captures)
    assert verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc)).ok


def test_capture_is_a_readable_pcap_of_vlan_tagged_ecpri(capture_path: Path) -> None:
    summary = summarize(capture_path)
    assert summary.packets > 0
    for _, frame in read_packets(capture_path):
        parsed = parse_frame(frame)
        assert parsed.ethertype == ETHERTYPE_ECPRI
        assert parsed.vlan is not None and parsed.vlan.vid == 1


def test_frames_are_in_transmission_order(capture_path: Path) -> None:
    """A capture out of time order is not replayable."""
    stamps = [ts for ts, _ in read_packets(capture_path)]
    assert stamps == sorted(stamps)


def test_control_precedes_the_data_it_describes(tmp_path: Path, doc, generated) -> None:
    """O-RAN gives the RU a window in which C-plane must arrive first.

    A capture that sends both at the same instant is rejected by a real radio,
    and the failure looks like a timing problem rather than a generator bug.
    """
    gen, slots = generated
    config = OfhConfig(cplane_advance_ns=500_000)
    path = write_ofh_capture(tmp_path / "fh.pcap", generate_ofh_capture(doc, generator=gen, slots=slots, config=config))
    messages = list(read_ofh_capture(path, n_rb=gen.n_rb, scs_khz=gen.scs_khz))
    sent = {
        kind: {(m["frame_id"], m["slot"], m["symbol"]): m["timestamp_ns"] for m in messages if m["kind"] == kind}
        for kind in ("cplane", "uplane")
    }
    assert sent["cplane"]
    for start, control in sent["cplane"].items():
        assert sent["uplane"][start] - control == 500_000


def test_capture_is_deterministic(tmp_path: Path, doc) -> None:
    """Regenerating must give a byte-identical file.

    The writer never reads a clock, so two runs of the same document produce the
    same capture — otherwise every diff of a regenerated artifact is noise.
    """
    def build(name: str) -> bytes:
        gen = GridGenerator(doc, seed=9)
        slots = list(gen.generate())
        path = write_ofh_capture(tmp_path / name, generate_ofh_capture(doc, generator=gen, slots=slots))
        return path.read_bytes()

    assert build("a.pcap") == build("b.pcap")


def test_ecpri_sequence_numbers_advance_across_the_capture(capture_path: Path) -> None:
    """The sequence ID is the first octet; the second is the E bit and subsequence 0 (§5.1.3.1.7).

    Read from the frame, not through ocudu: both halves of its codec would agree on
    a swapped pair.
    """
    seen: dict[int, list[int]] = {0: [], 2: []}
    for _, frame in read_packets(capture_path):
        message = parse_frame(frame).payload
        sequence, fragment = message[6], message[7]
        assert fragment == 0x80
        seen[message[1]].append(sequence)
    # Counted separately for user data (0) and control (2).
    for sequences in seen.values():
        assert sequences == [i % 256 for i in range(len(sequences))]


# ---- Verification ----


def test_capture_reproduces_the_transmitted_grid(capture_path: Path, doc, generated) -> None:
    gen, slots = generated
    result = verify_ofh_capture(capture_path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert result.ok, f"{result.errors[:3]} missing={result.missing[:3]}"
    assert result.symbols_checked == sum(np.count_nonzero(s.grid.any(axis=2)) for s in slots)
    assert result.slots_checked == len(slots)
    # BFP-9 territory: good enough to be compression, far too poor to be lossless.
    assert -60 < result.max_evm_db < -40


def test_verification_notices_a_corrupted_payload(tmp_path: Path, doc, generated) -> None:
    """The check must actually depend on the IQ, not just on the headers."""
    gen, slots = generated
    captures = generate_ofh_capture(doc, generator=gen, slots=slots)

    # Flip a byte deep in the IQ of the last U-plane message, past every header.
    ts, frame = captures[0].frames[-1]
    corrupted = bytearray(frame)
    corrupted[80] ^= 0xFF
    captures[0].frames[-1] = (ts, bytes(corrupted))

    path = write_ofh_capture(tmp_path / "bad.pcap", captures)
    result = verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert not result.ok
    assert any("EVM" in e for e in result.errors)


def test_verification_notices_a_dropped_slot(tmp_path: Path, doc, generated) -> None:
    gen, slots = generated
    captures = generate_ofh_capture(doc, generator=gen, slots=slots)
    captures[-1].frames = []
    path = write_ofh_capture(tmp_path / "short.pcap", captures)
    result = verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert result.missing == [(slots[-1].sfn, slots[-1].slot)]


def test_verification_notices_a_lost_message(tmp_path: Path, doc, generated) -> None:
    gen, slots = generated
    captures = generate_ofh_capture(doc, generator=gen, slots=slots)
    del captures[0].frames[-2]
    path = write_ofh_capture(tmp_path / "lost.pcap", captures)
    result = verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert any("sequence number" in e for e in result.errors)
    assert any("EVM" in e for e in result.errors)


def test_verification_notices_data_nobody_announced(tmp_path: Path, doc, generated) -> None:
    gen, slots = generated
    captures = generate_ofh_capture(doc, generator=gen, slots=slots)
    # Without the C-plane of the last slot, a radio would not know what its samples are.
    captures[-1].frames = [f for f in captures[-1].frames if parse_frame(f[1]).payload[1] == 0]
    path = write_ofh_capture(tmp_path / "mute.pcap", captures)
    result = verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert any("was not announced" in e for e in result.errors)


def test_an_empty_slot_absent_from_the_capture_is_not_reported_missing(tmp_path: Path, doc, generated) -> None:
    """A slot the generator left silent produces no signal, so its absence is fine.

    Constructed rather than hoped for: the first slot is forced empty (an all-zero
    grid) and left out of the capture entirely, so the "absent and empty" path is
    always exercised whatever the fixture happens to contain. The contrast — a
    *non-empty* slot dropped the same way is reported — is
    `test_verification_notices_a_dropped_symbol`.
    """
    from dataclasses import replace

    gen, slots = generated
    assert len(slots) >= 2

    empty = replace(slots[0], grid=np.zeros_like(slots[0].grid))
    expected = [empty, *slots[1:]]

    # The capture carries every slot except the empty one, so it is genuinely
    # absent from the file rather than merely silent within it.
    path = write_ofh_capture(tmp_path / "fh.pcap", generate_ofh_capture(doc, generator=gen, slots=slots[1:]))
    result = verify_ofh_capture(path, expected, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))

    assert (empty.sfn, empty.slot) not in result.missing
    # The slots that are present still verify, so an empty absent slot causes no
    # trouble at all — not merely "not flagged missing".
    assert result.ok, f"{result.errors[:3]} missing={result.missing[:3]}"


def test_uncompressed_capture_is_near_exact(tmp_path: Path, doc, generated) -> None:
    gen, slots = generated
    config = OfhConfig(compression="none", iq_width=16)
    path = write_ofh_capture(
        tmp_path / "raw.pcap", generate_ofh_capture(doc, generator=gen, slots=slots, config=config)
    )
    result = verify_ofh_capture(
        path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, compression="none", iq_width=16, evm_limit=5e-3,
        iq_scale=configured_gain(doc),
    )
    assert result.ok, result.errors[:3]
    # Better than BFP-9 by a wide margin, but floored by ocudu's bf16 sample type.
    assert result.max_evm_db < -50


# ---- Configuration ----


@pytest.mark.parametrize("bad", [{"vlan_pcp": 8}, {"vlan_pcp": -1}, {"vlan_id": 0}, {"vlan_id": 4095}])
def test_invalid_transport_config_is_refused(bad: dict) -> None:
    with pytest.raises(ValueError):
        OfhConfig(**bad)


def test_vlan_and_macs_are_carried_through(tmp_path: Path, doc, generated) -> None:
    gen, slots = generated
    config = OfhConfig(vlan_id=100, vlan_pcp=5, destination_mac="00:11:22:33:44:55", source_mac="66:77:88:99:aa:bb")
    path = write_ofh_capture(
        tmp_path / "vlan.pcap", generate_ofh_capture(doc, generator=gen, slots=slots, config=config)
    )
    _, frame = next(iter(read_packets(path)))
    parsed = parse_frame(frame)
    assert parsed.vlan.vid == 100 and parsed.vlan.pcp == 5
    assert parsed.destination == bytes.fromhex("001122334455")
    assert parsed.source == bytes.fromhex("66778899aabb")


# ---- Full scale ----


def test_a_grid_louder_than_full_scale_still_round_trips(tmp_path: Path) -> None:
    """Block floating point wraps above unit full scale rather than saturating.

    A 100 MHz test model peaks near 1.5, so sending the grid unscaled does not
    merely quantise the loud resource elements — it returns them with the wrong
    sign, at roughly ten times the error. The 52 RB fixture peaks below 1 and
    never showed it, which is why this test uses the widest one.
    """
    doc = load_document(Path(__file__).parent / "fixtures" / "full-band-64qam.json")
    gen = GridGenerator(doc, seed=1)
    slots = list(gen.generate())
    assert max(np.abs(s.grid).max() for s in slots if s.grid.size) > 1.0, "fixture no longer exceeds full scale"

    path = write_ofh_capture(tmp_path / "loud.pcap", generate_ofh_capture(doc, generator=gen, slots=slots))
    result = verify_ofh_capture(path, slots, n_rb=gen.n_rb, scs_khz=gen.scs_khz, iq_scale=configured_gain(doc))
    assert result.ok, f"{result.errors[:3]}"
    assert result.max_evm_db < -40


@pytest.mark.parametrize("path", fixture_paths(), ids=lambda p: p.stem)
def test_the_gain_follows_from_the_configured_powers(path: Path) -> None:
    """Known before the first slot exists, and enough for every slot of every port."""
    doc = load_document(path)
    gain = configured_gain(doc)
    grids = [slot.grid for slot in GridGenerator(doc, seed=1).generate()]
    loudest = max(max(np.abs(g.real).max(), np.abs(g.imag).max()) for g in grids)
    # ocudu's 16-bit floats round by up to one part in 256.
    assert loudest * gain <= FULL_SCALE_HEADROOM * (1 + 2**-8)
    # Never amplified, and when attenuated no more than the headroom asks for.
    assert gain == 1 or loudest * gain == pytest.approx(FULL_SCALE_HEADROOM, rel=2**-7)
