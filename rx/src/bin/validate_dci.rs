//! Validate DCI 1_0 parsing end to end: OFDM-demodulate, blind-decode the PDCCH
//! at the true candidate, parse the recovered payload, and check the extracted
//! PDSCH schedule (RBs, symbols, modulation, code rate, TBS) against ground
//! truth. This is the bridge from PDCCH to PDSCH.
//!
//! Usage: cargo run --release --bin validate_dci -- <corpus_dir>

use geniq_rx::dci::{parse_dci_1_0, parse_dci_1_1, Dci10Layout, Dci11Layout};
use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdcch::decode_candidate;
use geniq_rx::refvec::RefVectors;
use geniq_rx::sib::SI_RNTI;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_dci <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    let mut ok = 0usize;
    let mut total = 0usize;

    for slot in &m.slots {
        if slot.pdcch.is_empty() || slot.pdsch.is_empty() {
            continue;
        }
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);

        for dci in &slot.pdcch {
        let Some(pdsch) = slot.pdsch.iter().find(|p| p.rnti == dci.rnti) else { continue };
        total += 1;

        let coreset = dci.coreset();

        let hit = decode_candidate(
            &grid,
            &coreset,
            dci.aggregation_level,
            dci.cce_index,
            dci.payload_size_bits,
            slot.slot,
        );
        let Some(hit) = hit else {
            println!("slot {:2}: PDCCH decode failed", slot.slot);
            continue;
        };

        // Parse per the ground-truth DCI format. The frequency field spans CORESET#0
        // for SIB1 and the carrier-wide BWP for the rest.
        let n_rb = if hit.rnti == SI_RNTI { coreset.bwp_size_rb } else { m.n_rb };
        // dmrs-AdditionalPosition is RRC's, so it comes from the truth for 1_1.
        let add_pos = pdsch.dmrs_symbols.len() - 1;
        let mcs256 = pdsch.mcs_table == "256QAM";
        let sched = if dci.dci_format == "1_1" {
            parse_dci_1_1(&hit.payload, n_rb, &Dci11Layout::default(), pdsch.dmrs_type_a_position, add_pos, mcs256)
        } else {
            parse_dci_1_0(&hit.payload, n_rb, Dci10Layout::for_rnti(hit.rnti), pdsch.dmrs_type_a_position)
        };
        let Some(s) = sched else {
            println!("slot {:2}: DCI parse failed", slot.slot);
            continue;
        };

        let checks = [
            ("rbStart", s.rb_start == pdsch.rb_start),
            ("rbSize", s.rb_size == pdsch.rb_size),
            ("startSym", s.start_symbol == pdsch.start_symbol),
            ("nofSym", s.nof_symbols == pdsch.nof_symbols),
            ("qm", s.qm == pdsch.qam_mod_order),
            ("mcs", s.mcs == pdsch.mcs_index),
            ("rv", s.rv == pdsch.rv),
            ("tbs", s.tbs_bits == pdsch.tbs_bits),
            ("dmrs", s.dmrs_symbols == pdsch.dmrs_symbols),
            ("ports", s.dmrs_ports == pdsch.dmrs_ports),
            ("cdm", s.nof_cdm_groups_without_data == pdsch.num_dmrs_cdm_grps_no_data),
        ];
        let bad: Vec<&str> = checks.iter().filter(|(_, v)| !v).map(|(n, _)| *n).collect();
        if bad.is_empty() {
            ok += 1;
            println!(
                "slot {:2}: RB {}+{} sym {}+{} {} R={:.3} TBS={} ✓",
                slot.slot, s.rb_start, s.rb_size, s.start_symbol, s.nof_symbols,
                modname(s.qm), s.target_code_rate, s.tbs_bits
            );
        } else {
            println!(
                "slot {:2}: MISMATCH {:?}  got RB {}+{} sym {}+{} qm{} tbs{} | want RB {}+{} sym {}+{} qm{} tbs{}",
                slot.slot, bad, s.rb_start, s.rb_size, s.start_symbol, s.nof_symbols, s.qm, s.tbs_bits,
                pdsch.rb_start, pdsch.rb_size, pdsch.start_symbol, pdsch.nof_symbols, pdsch.qam_mod_order, pdsch.tbs_bits
            );
        }
    }
    }

    println!("\nDCI parse: {}/{} schedules recovered", ok, total);
    if ok != total {
        std::process::exit(1);
    }
}

fn modname(qm: u32) -> &'static str {
    match qm {
        2 => "QPSK",
        4 => "16QAM",
        6 => "64QAM",
        8 => "256QAM",
        _ => "?",
    }
}
