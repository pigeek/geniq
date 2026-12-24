//! Validate resolving the PDCCH *data* scrambling n_RNTI (TS 38.211 §7.3.2.3).
//!
//! For a UE-specific search space with pdcch-DMRS-ScramblingID configured, the
//! PDCCH data is scrambled by c_init = (n_RNTI·2¹⁶ + n_ID) with n_RNTI = C-RNTI —
//! the very value being recovered. `recover_data_rnti` brute-forces n_RNTI at a
//! location, sharing the channel estimate and keeping only the self-consistent
//! hypothesis (CRC-parity RNTI == n_RNTI used to descramble).
//!
//! The decoder is given the CORESET geometry and n_ID (which for a real cell it
//! recovers via `recover_pdcch_dmrs_id`) but NOT the C-RNTI. Ground truth is read
//! back only to score. Usage: cargo run --release --bin validate_datarnti -- <dir>

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdcch::{recover_data_rnti, PdcchCtx};
use geniq_rx::refvec::RefVectors;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_datarnti <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    let mut ok = 0usize;
    let mut total = 0usize;
    let t = std::time::Instant::now();

    for slot in &m.slots {
        let Some(dci) = slot.pdcch.first() else { continue };
        total += 1;
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);

        // Cell context a real sensor would hold: CORESET geometry + n_ID (from
        // the DM-RS-id recovery). n_RNTI is set to 0 in the CORESET — it is what
        // recover_data_rnti solves for.
        let mut coreset = dci.coreset();
        coreset.n_rnti = 0;
        let symbols: Vec<usize> =
            (coreset.start_symbol..coreset.start_symbol + coreset.duration).collect();
        let ctx = PdcchCtx::new(
            slot.slot,
            dci.n_id_dmrs,
            dci.n_id_data,
            0,
            &symbols,
            coreset.bwp_start_rb + coreset.bwp_size_rb,
            dci.aggregation_level * 108,
        );

        match recover_data_rnti(
            &grid,
            &ctx,
            &coreset,
            dci.aggregation_level,
            dci.cce_index,
            dci.payload_size_bits,
            0..65536,
        ) {
            Some(hit) if hit.rnti as u32 == dci.rnti => {
                ok += 1;
                println!("slot {:2}: recovered C-RNTI 0x{:04x} (n_ID {}) ✓", slot.slot, hit.rnti, dci.n_id_data);
            }
            Some(hit) => println!("slot {:2}: MISMATCH got 0x{:04x} want 0x{:04x}", slot.slot, hit.rnti, dci.rnti),
            None => println!("slot {:2}: no self-consistent n_RNTI found", slot.slot),
        }
    }

    let per = t.elapsed().as_secs_f64() * 1e3 / total.max(1) as f64;
    println!("\ndata-scrambling n_RNTI resolved: {ok}/{total}  ({per:.0} ms/location, 16-bit brute force)");
    if ok != total {
        std::process::exit(1);
    }
}
