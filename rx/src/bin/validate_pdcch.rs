//! Validate the Rust PDCCH decoder against the blind corpus.
//!
//! For each slot: OFDM-demodulate the grid from the time-domain IQ, then at the
//! *true* candidate location run the pure-Rust decode and check it recovers the
//! random C-RNTI and the DCI payload. Ground truth is used only to pick the
//! candidate and to score — never fed into the decoder's math (the RNTI in
//! particular is recovered from the CRC).
//!
//! This exercises the full chain: DM-RS generation, channel estimation, QPSK
//! demap, Gold descrambling, polar rate-dematch + SC decode, CRC24C.
//!
//! Usage: cargo run --release --bin validate_pdcch -- <corpus_dir>

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdcch::decode_candidate;
use geniq_rx::refvec::{DciTruth, RefVectors};

fn expected_payload(truth: &DciTruth) -> Vec<u8> {
    truth.payload_bits.bytes().map(|b| b - b'0').collect()
}

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_pdcch <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap_or_else(|e| {
        eprintln!("load: {e}");
        std::process::exit(1);
    });
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    let mut total = 0usize;
    let mut ok = 0usize;
    let mut mapping_ok = 0usize;

    for slot in &m.slots {
        if slot.pdcch.is_empty() {
            continue;
        }
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);

        for dci in &slot.pdcch {
            total += 1;
            let coreset = dci.coreset();

            // Cross-check the CCE→PRB reimplementation against ocudu's PRBs.
            let mine = coreset.candidate_prbs(dci.aggregation_level, dci.cce_index);
            let prb_match = mine == dci.candidate_prbs;
            if prb_match {
                mapping_ok += 1;
            }

            let hit = decode_candidate(
                &grid,
                &coreset,
                dci.aggregation_level,
                dci.cce_index,
                dci.payload_size_bits,
                slot.slot,
            );

            match hit {
                Some(h) => {
                    let rnti_ok = h.rnti as u32 == dci.rnti;
                    let payload_ok = h.payload == expected_payload(dci);
                    if rnti_ok && payload_ok {
                        ok += 1;
                        println!(
                            "slot {:2} AL{} cce{}: decoded rnti=0x{:04x} payload✓  {}",
                            slot.slot,
                            dci.aggregation_level,
                            dci.cce_index,
                            h.rnti,
                            if prb_match { "" } else { "(PRB MISMATCH)" }
                        );
                    } else {
                        println!(
                            "slot {:2} AL{} cce{}: rnti got=0x{:04x} want=0x{:04x} rnti_ok={} payload_ok={}",
                            slot.slot, dci.aggregation_level, dci.cce_index, h.rnti, dci.rnti, rnti_ok, payload_ok
                        );
                    }
                }
                None => println!(
                    "slot {:2} AL{} cce{}: CRC FAIL (no DCI recovered){}",
                    slot.slot,
                    dci.aggregation_level,
                    dci.cce_index,
                    if prb_match { "" } else { " + PRB MISMATCH" }
                ),
            }
        }
    }

    println!(
        "\nPDCCH decode: {}/{} DCIs recovered (rnti+payload); CCE→PRB mapping {}/{} match ocudu",
        ok, total, mapping_ok, total
    );
    if ok != total {
        std::process::exit(1);
    }
}
