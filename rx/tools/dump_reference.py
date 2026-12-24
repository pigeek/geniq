#!/usr/bin/env python3
"""Produce ground-truth vectors for the Rust decoder (geniq-rx).

Given a waveform document (the JSON the editor exports), this:

  1. projects it to per-slot resource grids and modulates them to a time-domain
     IQ capture (the exact same path `generate_iq` uses), and
  2. dumps, for every generated slot, the *transmitted* grid, the transport
     blocks actually encoded, and the slot's FAPI DL PDUs (PDCCH/PDSCH ground
     truth) into a manifest.

Because ocudu's modulate/demodulate round trip is exact up to the int16
quantisation of its modulator output (about -80 dB once the sidecar's
modulatorScale is undone), a correct Rust OFDM demodulator must recover the
dumped grid to that floor. Later stages (PDCCH blind decode, PDSCH decode) check the
recovered RNTIs and transport blocks against this manifest.

Run from `backend/` with the extension on the path, e.g.:

    PYTHONPATH=build/ext ./.venv/bin/python ../rx/tools/dump_reference.py \
        tests/fixtures/full-band-64qam-ssb-si.json \
        --out /tmp/.../refvectors
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from geniq_backend.document import load_document
from geniq_backend.generate.grid import GeneratedSlot, GridGenerator, dft_size_for
from geniq_backend.coreset import CoresetConfig
from geniq_backend.pdsch import PdschConfig
from geniq_backend.receiver.pdcch import candidate_prbs
from geniq_backend.generate.iq import generate_iq, write_iq


def _fapi_slots_by_key(doc_json: dict) -> dict[tuple[int, int], list[dict]]:
    """Map (sfn, slot) -> the slot's DL PDUs from the document's fapi section.

    The generator expands SSB/SI/PRACH occasions, so a generated slot's ground
    truth is the fapi section, not the authored `waveform` section. DL PDUs live
    under ``dlTti.pdus``.
    """
    out: dict[tuple[int, int], list[dict]] = {}
    for slot in doc_json.get("fapi", {}).get("slots", []):
        key = (int(slot.get("SFN", 0)), int(slot.get("Slot", 0)))
        dl = slot.get("dlTti") or {}
        out[key] = dl.get("pdus", []) if isinstance(dl, dict) else []
    return out


def _pdcch_ground_truth(pdus: list[dict]) -> list[dict]:
    """Per-DCI ground truth a blind PDCCH decoder must recover on its own.

    Computes the candidate PRBs the transmitter actually used (via ocudu's
    CCE-to-PRB mapping) and the resolved CORESET, so the Rust decoder's blind
    result can be scored — never fed in.
    """
    out: list[dict] = []
    for pdu in pdus:
        if pdu.get("pduType") != "PDCCH":
            continue
        for dci in pdu["dci"]:
            coreset = CoresetConfig.from_pdu(pdu, dci)
            al, cce = int(dci["AggregationLevel"]), int(dci["CceIndex"])
            out.append(
                {
                    "rnti": int(dci["RNTI"]),
                    "aggregationLevel": al,
                    "cceIndex": cce,
                    "dciFormat": str(dci["dciFormat"]),
                    "payloadSizeBits": int(dci["PayloadSizeBits"]),
                    "payloadBits": str(dci["Payload"]),
                    "nIdData": coreset.n_id_data,
                    "nRnti": coreset.n_rnti,
                    "nIdDmrs": coreset.n_id_dmrs,
                    "candidatePrbs": list(candidate_prbs(coreset, al, cce)),
                    "coreset": {
                        "bwpStartRb": coreset.bwp_start_rb,
                        "bwpSizeRb": coreset.bwp_size_rb,
                        "startSymbolIndex": coreset.start_symbol_index,
                        "duration": coreset.duration,
                        "cceRegMapping": coreset.cce_to_reg_mapping,
                        "regBundleSize": coreset.reg_bundle_size,
                        "interleaverSize": coreset.interleaver_size,
                        "shiftIndex": coreset.shift_index,
                        "freqGroups": list(coreset.frequency_resources),
                    },
                }
            )
    return out


def _pdsch_ground_truth(pdus: list[dict], dmrs_type_a_position: int) -> list[dict]:
    """PDSCH schedule ground truth, to score the parsed DCI and PDSCH decode."""
    out: list[dict] = []
    for pdu in pdus:
        if pdu.get("pduType") != "PDSCH":
            continue
        cfg = PdschConfig.from_pdu(pdu)
        second = pdu.get("secondCodeword")
        out.append(
            {
                "pduIndex": int(pdu["pduIndex"]),
                "rnti": cfg.rnti,
                "rbStart": cfg.rb_start,
                "rbSize": cfg.rb_size,
                "crbs": list(cfg.crbs),
                "startSymbol": cfg.start_symbol_index,
                "nofSymbols": cfg.nof_symbols,
                "modulation": cfg.modulation,
                "qamModOrder": int(pdu["qamModOrder"]),
                "targetCodeRate": cfg.target_code_rate,
                "mcsIndex": int(pdu["mcsIndex"]),
                "mcsTable": str(pdu["mcsTable"]),
                "tbsBits": int(pdu["TBSize"]),
                "tbsLbrmBits": cfg.tbs_lbrm_bits,
                "rv": cfg.rv,
                "secondCodeword": second and {
                    "qamModOrder": int(second["qamModOrder"]),
                    "targetCodeRate": float(second["targetCodeRate"]),
                    "tbsBits": int(second["TBSize"]),
                    "rv": int(second["rvIndex"]),
                },
                "nIdPdsch": cfg.n_id,
                "mappingType": str(pdu["mappingType"]),
                "dmrsConfigType": cfg.dmrs_config_type,
                "dmrsPorts": list(cfg.dmrs_ports),
                "numDmrsCdmGrpsNoData": cfg.nof_cdm_groups_without_data,
                "dmrsSymbols": list(cfg.dmrs_symbols),
                "numFrontLoadDmrsSymbols": int(pdu["numFrontLoadDmrsSymbols"]),
                "dmrsRefCrb": cfg.bwp_start_rb + cfg.coreset_start if cfg.ref_point_prb0 else 0,
                "dmrsTypeAPosition": dmrs_type_a_position,
                "dmrsScramblingId": cfg.scrambling_id,
                "scid": int(cfg.n_scid),
                "unavailable": [
                    {
                        "crbs": list(region.rbs),
                        "symbols": [s for s, bit in enumerate(region.symbols) if bit == "1"],
                        "subcarriers": [k for k, bit in enumerate(region.re_mask) if bit == "1"],
                    }
                    for region in (*cfg.reserved, *cfg.ptrs_regions)
                ],
                "derivedFrom": pdu.get("derivedFrom"),
            }
        )
    return out


def _ssb_ground_truth(pdus: list[dict], mibs: list, l_max: int, scs_khz: int) -> list[dict]:
    """SSB block geometry + transmitted MIB bits, to score the PBCH decode.

    The 24 MIB bits are the exact ``a_hat`` ocudu's PBCH encoder consumed, so a
    correct blind PBCH decode must reproduce them bit-for-bit. Block subcarrier
    origin follows from k_SSB, which counts 15 kHz in FR1. The receiver has no other range.
    """
    out: list[dict] = []
    mib_iter = iter(mibs)
    for pdu in pdus:
        if pdu.get("pduType") != "SSB":
            continue
        mib = next(mib_iter, None)
        k_ssb = int(pdu.get("SsbSubcarrierOffset", 0))
        out.append(
            {
                "pci": int(pdu["PhysCellId"]),
                "ssbBlockIndex": int(pdu["SsbBlockIndex"]),
                "startSymbol": int(pdu["StartSymbolIndex"]),
                "subcOrigin": int(pdu["rbStart"]) * 12 + k_ssb * 15 // scs_khz,
                "kSsb": k_ssb,
                "lMax": l_max,
                "mibBits": mib.bit_string if mib is not None else "",
            }
        )
    return out


def _reference_slots(doc_json: dict) -> list[GeneratedSlot]:
    """The slots as the reference implementation makes them, for what ocudu cannot."""
    import geniq_reference
    from geniq_reference.slot import transport_blocks
    from geniq_reference.ssb import mib_of

    out = []
    for slot in doc_json["fapi"]["slots"]:
        blocks = transport_blocks(doc_json, slot)
        mibs = [mib_of(doc_json, slot, pdu) for pdu in slot["dlTti"]["pdus"] if pdu["pduType"] == "SSB"]
        out.append(
            GeneratedSlot(
                sfn=int(slot["SFN"]),
                slot=int(slot["Slot"]),
                absolute_slot=int(slot["absoluteSlot"]),
                direction=str(slot["direction"]),
                grid=geniq_reference.generate_slot(doc_json, slot).astype(np.complex64),
                mibs=[SimpleNamespace(bit_string="".join(map(str, mib))) for mib in mibs],
                transport_blocks={index: tb for (index, q), tb in blocks.items() if q == 0},
                second_transport_blocks={index: tb for (index, q), tb in blocks.items() if q == 1},
            )
        )
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("doc", type=Path, help="waveform document JSON")
    ap.add_argument("--out", type=Path, required=True, help="output directory for vectors")
    ap.add_argument("--dtype", default="complex64", help="IQ sample dtype")
    ap.add_argument(
        "--snr-db",
        type=float,
        default=None,
        help="If set, add complex AWGN to the IQ at this SNR (dB) vs mean signal power.",
    )
    ap.add_argument("--noise-seed", type=int, default=0, help="RNG seed for the AWGN.")
    ap.add_argument(
        "--mimo-rx",
        type=int,
        default=4,
        help="Receive antennas for a MIMO (multi-layer) document. The transmit "
        "ports are mixed through a random flat N_rx×N_tx channel.",
    )
    ap.add_argument("--channel-seed", type=int, default=0, help="RNG seed for the MIMO channel.")
    ap.add_argument(
        "--channel-profile",
        default="flat",
        help="MIMO channel: 'flat' (i.i.d. Rayleigh) or a TS 38.901 TDL profile "
        "(TDL-A / TDL-C) for a frequency-selective channel.",
    )
    ap.add_argument(
        "--delay-spread-ns",
        type=float,
        default=100.0,
        help="RMS delay spread (ns) for a TDL profile.",
    )
    ap.add_argument(
        "--reference",
        action="store_true",
        help="Generate with geniq_reference instead of ocudu, which cannot do everything the specification has.",
    )
    args = ap.parse_args()

    out: Path = args.out
    out.mkdir(parents=True, exist_ok=True)

    doc_json = json.loads(args.doc.read_text(encoding="utf-8"))
    doc = load_document(doc_json)

    gen = GridGenerator(doc)
    if gen.first_crb:
        raise SystemExit("The Rust receiver takes the carrier to start at Point A; offsetToCarrier must be 0.")
    slots = _reference_slots(doc_json) if args.reference else list(gen.generate())
    if not slots:
        raise SystemExit("document produced no slots")

    n_dft = dft_size_for(gen.n_rb)
    # A multi-port (multi-layer) document goes through a random flat spatial
    # channel into `--mimo-rx` receive antennas; SISO stays single-antenna.
    channel = None
    if gen.nof_ports > 1:
        from geniq_backend.channel.mimo import MimoChannel

        if args.channel_profile == "flat":
            channel = MimoChannel.rayleigh(gen.nof_ports, args.mimo_rx, seed=args.channel_seed)
        else:
            channel = MimoChannel.tdl(
                gen.nof_ports,
                args.mimo_rx,
                gen.nof_subc,
                gen.scs_khz * 1e3,
                profile=args.channel_profile,
                delay_spread_ns=args.delay_spread_ns,
                seed=args.channel_seed,
            )
    iq = generate_iq(doc, slots=slots, generator=gen, channel=channel)

    # Optional AWGN: makes the capture realistic so decode success can be swept
    # against SNR. Power is measured over the transmitted (non-zero) samples so
    # empty slots don't deflate it.
    if args.snr_db is not None:
        active = iq.samples[np.abs(iq.samples) > 0]
        sig_power = float(np.mean(np.abs(active) ** 2)) if active.size else 1.0
        n0 = sig_power / (10.0 ** (args.snr_db / 10.0))
        rng = np.random.default_rng(args.noise_seed)
        noise = np.sqrt(n0 / 2.0) * (
            rng.standard_normal(iq.samples.shape) + 1j * rng.standard_normal(iq.samples.shape)
        )
        iq.samples = (iq.samples + noise).astype(np.complex64)

    iq_path, sidecar_path = write_iq(out / "capture.iq", iq, dtype=args.dtype)

    fapi_by_key = _fapi_slots_by_key(doc_json)

    manifest: dict = {
        "source_doc": str(args.doc),
        "iq_file": iq_path.name,
        "sidecar": sidecar_path.name,
        "n_rb": gen.n_rb,
        "mu": gen.mu,
        "pci": int(doc.pci),
        "scs_khz": gen.scs_khz,
        "dft_size": n_dft,
        "nof_rx": iq.nof_rx,
        "cyclic_prefix": gen.cyclic_prefix,
        "nof_symbols": gen.nof_symbols,
        "nof_subc": gen.nof_subc,
        "snr_db": args.snr_db,
        "slots": [],
    }

    for i, s in enumerate(slots):
        grid = np.ascontiguousarray(s.grid[0].astype(np.complex64))  # port 0, (symbols, subc)
        grid_file = f"slot_{i:03d}.grid"
        grid.tofile(out / grid_file)

        entry = {
            "array_index": i,
            "sfn": s.sfn,
            "slot": s.slot,
            "absolute_slot": s.absolute_slot,
            "direction": s.direction,
            "nof_symbols": int(grid.shape[0]),
            "nof_subc": int(grid.shape[1]),
            "grid_file": grid_file,
            "transport_blocks": {str(k): v.hex() for k, v in s.transport_blocks.items()},
            "second_transport_blocks": {str(k): v.hex() for k, v in s.second_transport_blocks.items()},
            "undecodable": sorted(s.undecodable),
            "pdcch": _pdcch_ground_truth(fapi_by_key.get((s.sfn, s.slot), [])),
            "pdsch": _pdsch_ground_truth(
                fapi_by_key.get((s.sfn, s.slot), []), int(doc.cell_config["dmrsTypeAPosition"])
            ),
            "ssb": _ssb_ground_truth(
                fapi_by_key.get((s.sfn, s.slot), []), s.mibs, int(doc.cell_config["ssbConfig"]["Lmax"]), gen.scs_khz
            ),
            "fapi_pdus": fapi_by_key.get((s.sfn, s.slot), []),
        }
        manifest["slots"].append(entry)

    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(slots)} slots + IQ to {out}")
    print(f"  IQ: {iq_path.name} ({args.dtype}), sidecar: {sidecar_path.name}")
    print(f"  grid shape per slot: ({gen.nof_symbols}, {gen.nof_subc}), dft_size={n_dft}")


if __name__ == "__main__":
    main()
