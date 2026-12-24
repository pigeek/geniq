//! End-to-end blind decode: the whole point. From time-domain IQ and only a
//! gNB RU's own cell parameters (PCI, carrier), recover every PDSCH transport
//! block with no prior knowledge of any transmission — the RNTI comes from the
//! PDCCH CRC, the schedule from the parsed DCI, and the PDSCH's own 24/16-bit
//! CRC confirms the detection (and rejects spurious PDCCH hits).
//!
//! Ground truth is read back only to score. Usage:
//!   cargo run --release --bin validate_e2e -- <corpus_dir>

use std::collections::HashSet;

use geniq_rx::dci::{dci_1_1_size, parse_dci_1_0, parse_dci_1_1_blind, tbs_lbrm_bits, Dci10Layout, Dci11Layout};
use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdcch::{blind_search, BlindSearch, CceMapping, SearchSpaceHypothesis};
use geniq_rx::pdsch::{allocated_crbs, decode_pdsch, PdschCfg, VrbMapping};
use geniq_rx::refvec::RefVectors;


fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_e2e <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let pci = m.pci;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    let layout = Dci11Layout::default();
    let oneone = dci_1_1_size(m.n_rb, &layout);

    // Cell-only knowledge: full-band CORESET hypothesis, PCI-derived scrambling.
    let search = BlindSearch {
        bwp_start_rb: 0,
        bwp_size_rb: m.n_rb,
        start_symbols: vec![0],
        durations: vec![2],
        // Sweep the CCE-to-REG mapping — a blind sensor does not know whether the
        // CORESET is non-interleaved or interleaved (CORESET#0).
        mappings: vec![
            CceMapping::NonInterleaved,
            CceMapping::Interleaved { reg_bundle_size: 6, interleaver_size: 2 },
        ],
        freq_configs: vec![],
        shift_index: pci as usize,
        aggregation_levels: vec![1, 2, 4, 8, 16],
        payload_sizes: vec![44, oneone], // formats 1_0 and 1_1 for this BWP
        n_id_dmrs: pci,
        n_id_data: pci,
        n_rnti: 0,
        // Honest blind sweep: every A_p and a plausible candidate-count set,
        // since the cell's search-space config is unknown.
        search_space: [39827u64, 39829, 39839]
            .into_iter()
            .flat_map(|a| (1..=8).map(move |nof| SearchSpaceHypothesis { a, nof_candidates: nof }))
            .collect(),
        check_dci_legality: true,
        shared_spectrum: false,
    };

    let mut planted = 0usize;
    let mut recovered = 0usize;
    let mut confirmed_dcis = 0usize;
    let mut rejected_by_pdsch = 0usize;

    for slot in &m.slots {
        if slot.pdsch.is_empty() {
            continue;
        }
        planted += slot.pdsch.len();
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);

        // Ground-truth TB (for scoring only).
        let want = slot.transport_block(&slot.pdsch[0]);

        let (hits, _) = blind_search(&grid, &search, slot.slot);
        let mut slot_tbs: HashSet<Vec<u8>> = HashSet::new();

        for hit in &hits {
            // Format 1_1 leaves choices to RRC, so it yields several candidates.
            let schedules = if hit.payload.len() == oneone {
                parse_dci_1_1_blind(&hit.payload, m.n_rb, &layout, 2)
            } else {
                parse_dci_1_0(&hit.payload, m.n_rb, Dci10Layout::for_rnti(hit.rnti), 2).into_iter().collect()
            };
            if schedules.is_empty() {
                continue;
            }
            let tb = schedules.into_iter().find_map(|sched| {
                let mapping = if sched.vrb_interleaved {
                    VrbMapping::Interleaved { bundle_size: 2 }
                } else {
                    VrbMapping::NonInterleaved
                };
                let cfg = PdschCfg {
                    rnti: hit.rnti as u32,
                    n_id: pci,
                    crbs: allocated_crbs(0, m.n_rb, sched.rb_start, sched.rb_size, mapping),
                    start_symbol: sched.start_symbol,
                    nof_symbols: sched.nof_symbols,
                    codeword: sched.codeword(),
                    dmrs_type: 1,
                    dmrs_symbols: sched.dmrs_symbols,
                    double_symbol: false,
                    dmrs_ports: sched.dmrs_ports,
                    nof_cdm_groups_without_data: sched.nof_cdm_groups_without_data,
                    dmrs_ref_crb: 0,
                    dmrs_scrambling_id: pci,
                    n_scid: 0,
                    second_codeword: None,
                    tbs_lbrm_bits: Some(tbs_lbrm_bits(m.n_rb, sched.max_qm, 4)),
                    unavailable: vec![],
                };
                decode_pdsch(&grid, &cfg, slot.slot, 30)
            });
            match tb {
                Some(tb) => {
                    confirmed_dcis += 1;
                    slot_tbs.insert(tb);
                }
                None => rejected_by_pdsch += 1,
            }
        }

        if slot_tbs.contains(&want) {
            recovered += 1;
            println!("slot {:2}: recovered TB ({} bytes) — fully blind ✓", slot.slot, want.len());
        } else {
            println!("slot {:2}: TB not recovered ({} PDCCH hits)", slot.slot, hits.len());
        }
    }

    println!(
        "\nEnd-to-end blind: {}/{} transport blocks recovered from IQ + PCI alone",
        recovered, planted
    );
    println!(
        "  PDSCH-CRC confirmed {} DCI(s); rejected {} spurious PDCCH hit(s)",
        confirmed_dcis, rejected_by_pdsch
    );
    if recovered != planted {
        std::process::exit(1);
    }
}
