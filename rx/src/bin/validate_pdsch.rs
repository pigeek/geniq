//! Validate PDSCH decode: OFDM-demodulate, then at the true schedule run the
//! pure-Rust DL-SCH receiver (DM-RS channel est, descramble, QPSK demap, LDPC
//! rate-dematch + min-sum decode, CRC) and check the transport block byte-for-
//! byte against ground truth. This closes the chain to the payload.
//!
//! Usage: cargo run --release --bin validate_pdsch -- <corpus_dir>

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdsch::decode_pdsch;
use geniq_rx::refvec::RefVectors;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_pdsch <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);
    let max_iter: usize = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(30);

    let mut ok = 0usize;
    let mut total = 0usize;

    for slot in &m.slots {
        if slot.pdsch.is_empty() {
            continue;
        }
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);
        for p in &slot.pdsch {
        if slot.undecodable.contains(&(p.pdu_index as i64)) {
            continue;
        }
        total += 1;
        let cfg = p.cfg();
        let want = slot.transport_block(p);

        match decode_pdsch(&grid, &cfg, slot.slot, max_iter) {
            Some(tb) if tb == want => {
                ok += 1;
                println!("slot {:2}: TB {} bytes ✓  (rnti 0x{:04x})", slot.slot, tb.len(), p.rnti);
            }
            Some(tb) => {
                let diff = tb.iter().zip(&want).filter(|(a, b)| a != b).count();
                println!(
                    "slot {:2}: CRC ok but {} / {} bytes differ from ground truth",
                    slot.slot, diff, want.len()
                );
            }
            None => println!("slot {:2}: decode/CRC FAILED", slot.slot),
        }
    }
    }

    println!("\nPDSCH decode: {}/{} transport blocks recovered", ok, total);
    if ok != total {
        std::process::exit(1);
    }
}
