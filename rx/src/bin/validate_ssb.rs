//! Validate the blind PBCH → MIB decode end to end: OFDM-demodulate each slot
//! that carries an SS/PBCH block, lift the 4×240 block out of the grid, decode
//! the PBCH with our own polar/Gold/CRC, and check the recovered 24 MIB bits
//! against the transmitted ground truth. The decoder is given only what a
//! capturing radio knows (PCI, block index, block geometry) — never the MIB.
//!
//! Usage: cargo run --release --bin validate_ssb -- <corpus_dir>

use num_complex::Complex32;
use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::refvec::RefVectors;
use geniq_rx::ssb::{decode_pbch, SSB_SUBC, SSB_SYMBOLS};

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_ssb <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    let mut ok = 0usize;
    let mut total = 0usize;

    for slot in &m.slots {
        if slot.ssb.is_empty() {
            continue;
        }
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);

        for ssb in &slot.ssb {
            total += 1;
            // Lift the block (4 symbols × 240 subcarriers) out of the grid.
            let mut block = [[Complex32::new(0.0, 0.0); SSB_SUBC]; SSB_SYMBOLS];
            for (s, row) in block.iter_mut().enumerate() {
                for (k, cell) in row.iter_mut().enumerate() {
                    *cell = grid.get(ssb.start_symbol + s, ssb.subc_origin + k);
                }
            }
            // hrf follows the slot half; the transmitter set it the same way.
            let hrf = slot.slot >= (10 * (1 << m.mu)) / 2;
            let Some(dec) = decode_pbch(&block, ssb.pci, ssb.ssb_block_index, hrf, ssb.l_max) else {
                println!("slot {:2} block {}: PBCH CRC failed", slot.slot, ssb.ssb_block_index);
                continue;
            };
            let got: String = dec.mib_bits.iter().map(|&b| (b'0' + b) as char).collect();
            if got == ssb.mib_bits {
                ok += 1;
                println!("slot {:2} block {}: MIB {} ✓", slot.slot, ssb.ssb_block_index, got);
            } else {
                println!(
                    "slot {:2} block {}: MISMATCH got {} want {}",
                    slot.slot, ssb.ssb_block_index, got, ssb.mib_bits
                );
            }
        }
    }

    println!("\nPBCH → MIB: {}/{} blocks recovered", ok, total);
    if ok != total {
        std::process::exit(1);
    }
}
