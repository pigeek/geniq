//! From the MIB to SIB1: decode the first SS/PBCH block, look up where its CORESET#0
//! and search space are, and read SIB1 in every slot that has one. The receiver is given
//! what a radio knows (PCI, band, where the block is), never the MIB or the grant.
//!
//! Usage: cargo run --release --bin validate_sib1 -- <corpus_dir>

use num_complex::Complex32;
use geniq_rx::acquire::Acquire;
use geniq_rx::iq::read_iq;
use geniq_rx::mib::{parse_mib, MinChannelBw};
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::refvec::RefVectors;
use geniq_rx::sib::{find_sib1, SI_RNTI};
use geniq_rx::ssb::{decode_pbch, SSB_SUBC, SSB_SYMBOLS};

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_sib1 <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);
    let grid_of = |index: usize| demod.demod_slot(iq.slot_samples(index), m.mu, iq.meta.slots[index].slot_in_subframe);

    let (slot, ssb) = m.slots.iter().find_map(|slot| Some((slot, slot.ssb.first()?))).expect("no SS/PBCH block");
    let grid = grid_of(slot.array_index);
    let mut block = [[Complex32::new(0.0, 0.0); SSB_SUBC]; SSB_SYMBOLS];
    for (s, row) in block.iter_mut().enumerate() {
        for (k, cell) in row.iter_mut().enumerate() {
            *cell = grid.get(ssb.start_symbol + s, ssb.subc_origin + k);
        }
    }
    let hrf = slot.slot >= (10 * (1 << m.mu)) / 2;
    let decoded = decode_pbch(&block, ssb.pci, ssb.ssb_block_index, hrf, ssb.l_max).expect("the PBCH did not decode");
    let mut mib = parse_mib(&decoded.mib_bits).unwrap();
    // Only shared spectrum has 10 or 20 places for a block.
    let shared = matches!(ssb.l_max, 10 | 20);
    if shared {
        mib = mib.in_shared_spectrum(m.scs_khz);
        println!("ssb-PositionQCL {}", mib.position_qcl.unwrap());
    }
    let k_ssb = mib.ssb_subcarrier_offset + 16 * decoded.k_ssb_msb(ssb.l_max);
    assert_eq!(k_ssb, ssb.k_ssb, "k_SSB");
    let band = if shared { MinChannelBw::SharedSpectrum } else { MinChannelBw::Mhz5Or10 };
    let mut acquire = Acquire::new();
    assert!(acquire.on_mib(m.pci, &mib, k_ssb, m.scs_khz, band, (ssb.subc_origin / 12) as i32), "the MIB points to no CORESET#0");
    let cell = acquire.cell.as_ref().unwrap();

    let (mut read, mut sent) = (0, 0);
    for slot in &m.slots {
        let Some(pdsch) = slot.pdsch.iter().find(|p| p.rnti == SI_RNTI as u32) else { continue };
        sent += 1;
        let (sib1, _) = find_sib1(&grid_of(slot.array_index), cell, slot.slot);
        let block = sib1.and_then(|sib1| sib1.transport_block);
        let right = block == Some(slot.transport_block(pdsch));
        let bytes: String = block.iter().flatten().map(|byte| format!("{byte:02x}")).collect();
        println!("slot {:2}: SIB1 {} {bytes}", slot.slot, if right { "✓" } else { "not read" });
        read += usize::from(right);
    }
    println!("\nMIB → SIB1: {read}/{sent} read");
    if read != sent || sent == 0 {
        std::process::exit(1);
    }
}
