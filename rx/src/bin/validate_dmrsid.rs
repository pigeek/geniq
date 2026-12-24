//! Validate blind PDCCH DM-RS scrambling-ID recovery (TS 38.211 §7.4.1.3.1).
//!
//! The UE PDCCH DM-RS identity may be RRC-configured away from the PCI. This
//! runs `recover_pdcch_dmrs_id` — a pure DM-RS correlation, no prior RNTI — over
//! the first few DL slots and checks it lands on the id the corpus actually used
//! (ground truth, for scoring only). Because the DM-RS is a payload-free known
//! sequence, the true id makes a coherent correlation peak.
//!
//! Usage: cargo run --release --bin validate_dmrsid -- <corpus_dir>

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdcch::recover_pdcch_dmrs_id;
use geniq_rx::refvec::RefVectors;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_dmrsid <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    // Ground truth (scoring only): the UE PDCCH DM-RS id the corpus used.
    let want = m
        .slots
        .iter()
        .flat_map(|s| s.pdcch.iter())
        .find(|d| d.rnti != 0xffff)
        .map(|d| d.n_id_dmrs)
        .expect("no UE PDCCH in corpus");

    // Recover from the first DL slot that carries a UE PDCCH (CORESET symbols
    // 0..2 — the corpus places the UE CORESET there). Sweep the full 16-bit range.
    let t = std::time::Instant::now();
    let mut got = None;
    let mut used_slot = 0;
    for slot in &m.slots {
        if !slot.pdcch.iter().any(|d| d.rnti != 0xffff) {
            continue;
        }
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);
        if let Some((n_id, conf)) = recover_pdcch_dmrs_id(&grid, m.n_rb, &[0, 1], slot.slot, 0..65536) {
            got = Some((n_id, conf));
            used_slot = slot.slot;
            break;
        }
    }
    let elapsed = t.elapsed().as_secs_f64() * 1e3;

    match got {
        Some((n_id, conf)) => {
            println!("PCI = {}, ground-truth UE DM-RS id = {}", m.pci, want);
            println!("recovered id = {n_id} (confidence peak/runner {conf:.2}) from slot {used_slot} in {elapsed:.0} ms");
            if n_id == want {
                println!("\nPASS — blind DM-RS id recovery correct");
            } else {
                println!("\nFAIL — recovered {n_id}, wanted {want}");
                std::process::exit(1);
            }
        }
        None => {
            println!("FAIL — no DM-RS id peak found");
            std::process::exit(1);
        }
    }
}
