//! Blind PDCCH search + real-time characterization.
//!
//! The decoder is given only what a gNB RU inherently knows — carrier
//! numerology/bandwidth, PCI (→ common-search-space scrambling), and frame
//! timing — plus a hypothesis space it sweeps (CORESET duration, aggregation
//! level, every CCE offset, DCI size). It is told nothing about any specific
//! transmission; the RNTI is recovered from the CRC. Ground truth is read back
//! only to confirm every planted C-RNTI was found and to score spurious hits.
//!
//! Several search breadths are timed against the 0.5 ms (FR1 30 kHz) slot
//! budget so the real-time envelope — and where it breaks — is explicit.
//!
//! Usage: cargo run --release --bin validate_blind -- <corpus_dir>

use std::collections::HashSet;
use std::time::Instant;

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::{Grid, OfdmDemod};
use geniq_rx::pdcch::{blind_search, BlindSearch, CceMapping, SearchSpaceHypothesis};
use geniq_rx::refvec::RefVectors;

/// A_p for search-space set p=1 (39829), matching the corpus's ue-Specific SS.
const SS_A_P1: u64 = 39829;

struct Scenario {
    name: &'static str,
    durations: Vec<usize>,
    aggregation_levels: Vec<usize>,
    payload_sizes: Vec<usize>,
}

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_blind <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let pci = m.pci;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    // Pre-demodulate every slot once (the RU's job — timed separately).
    let grids: Vec<(u32, Grid)> = m
        .slots
        .iter()
        .filter(|s| !s.pdcch.is_empty())
        .map(|s| {
            let so = &iq.meta.slots[s.array_index];
            (s.slot, demod.demod_slot(iq.slot_samples(s.array_index), m.mu, so.slot_in_subframe))
        })
        .collect();

    // Ground-truth RNTIs per slot index, for scoring only.
    let mut truth: std::collections::HashMap<u32, HashSet<u32>> = std::collections::HashMap::new();
    for s in &m.slots {
        for d in &s.pdcch {
            truth.entry(s.slot).or_default().insert(d.rnti);
        }
    }

    // The format 1_0 payload size implied by this carrier's BWP (a UE/RU derives
    // it from the bandwidth; here it is 44 bits for 273 RB). Sweeps widen it.
    let base_size = 44usize;

    let scenarios = vec![
        Scenario {
            name: "A: location-blind (known duration=2, known 1_0 size)",
            durations: vec![2],
            aggregation_levels: vec![1, 2, 4, 8, 16],
            payload_sizes: vec![base_size],
        },
        Scenario {
            name: "B: + DCI size sweep (38..=50, 13 sizes)",
            durations: vec![2],
            aggregation_levels: vec![1, 2, 4, 8, 16],
            payload_sizes: (38..=50).collect(),
        },
        Scenario {
            name: "C: + CORESET duration sweep {1,2,3}",
            durations: vec![1, 2, 3],
            aggregation_levels: vec![1, 2, 4, 8, 16],
            payload_sizes: (38..=50).collect(),
        },
    ];

    let budget_us = 1000.0 / 2f64.powi(m.mu as i32); // slot = 1ms / 2^mu

    // Optimistic: the exact SS config the corpus used (cheating — assumes the
    // cell's RRC config is known). Blind: the honest sweep over every A_p and a
    // plausible set of candidate counts, since a passive sensor of an unknown
    // cell knows neither.
    let ss_single = vec![SearchSpaceHypothesis { a: SS_A_P1, nof_candidates: 1 }];
    let ss_sweep: Vec<SearchSpaceHypothesis> = [39827u64, 39829, 39839]
        .into_iter()
        .flat_map(|a| [1usize, 2, 3, 4, 5, 6, 8].into_iter().map(move |nof| SearchSpaceHypothesis { a, nof_candidates: nof }))
        .collect();

    // If the corpus uses a partial-band CORESET, hand its frequencyDomainResources
    // in as the hypothesis (a passive sensor would sweep contiguous blocks); else
    // full-band. This exercises the partial-band decode path.
    let freq_cfg: Vec<Vec<u8>> = m
        .slots
        .iter()
        .flat_map(|s| s.pdcch.iter())
        .find(|d| d.coreset.freq_groups.iter().any(|&b| b == 0))
        .map(|d| vec![d.coreset.freq_groups.clone()])
        .unwrap_or_default();
    if !freq_cfg.is_empty() {
        println!("partial-band CORESET: {} of {} groups active", freq_cfg[0].iter().filter(|&&b| b == 1).count(), freq_cfg[0].len());
    }

    for sc in &scenarios {
        let mk = |ss: Vec<SearchSpaceHypothesis>, legality| BlindSearch {
            bwp_start_rb: 0,
            bwp_size_rb: m.n_rb,
            start_symbols: vec![0, 1, 2],
            durations: sc.durations.clone(),
            mappings: vec![
                CceMapping::NonInterleaved,
                CceMapping::Interleaved { reg_bundle_size: 6, interleaver_size: 2 },
            ],
            freq_configs: freq_cfg.clone(),
            shift_index: pci as usize,
            aggregation_levels: sc.aggregation_levels.clone(),
            payload_sizes: sc.payload_sizes.clone(),
            n_id_dmrs: pci,
            n_id_data: pci,
            n_rnti: 0,
            search_space: ss,
            check_dci_legality: legality,
            shared_spectrum: false,
        };
        let raw = mk(vec![], false);
        let leg = mk(vec![], true);
        let single = mk(ss_single.clone(), false);
        let sweep = mk(ss_sweep.clone(), false);
        let full = mk(ss_sweep.clone(), true); // honest blind stack

        let mut found = 0usize;
        let mut planted = 0usize;
        let (mut sp_raw, mut sp_leg, mut sp_single, mut sp_sweep, mut sp_full) =
            (0usize, 0usize, 0usize, 0usize, 0usize);
        let mut attempts_per_slot = 0usize;
        for (slot_idx, grid) in &grids {
            let (h_raw, attempts) = blind_search(grid, &raw, *slot_idx);
            attempts_per_slot = attempts;
            let want = truth.get(slot_idx).cloned().unwrap_or_default();
            planted += want.len();
            let got: HashSet<u32> = blind_search(grid, &full, *slot_idx).0.iter().map(|h| h.rnti as u32).collect();
            found += want.iter().filter(|r| got.contains(r)).count();
            let sp = |hs: &[geniq_rx::pdcch::DciHit]| hs.iter().filter(|h| !want.contains(&(h.rnti as u32))).count();
            sp_raw += sp(&h_raw);
            sp_leg += sp(&blind_search(grid, &leg, *slot_idx).0);
            sp_single += sp(&blind_search(grid, &single, *slot_idx).0);
            sp_sweep += sp(&blind_search(grid, &sweep, *slot_idx).0);
            sp_full += sp(&blind_search(grid, &full, *slot_idx).0);
        }

        let reps = 20usize;
        let t0 = Instant::now();
        for _ in 0..reps {
            for (slot_idx, grid) in &grids {
                std::hint::black_box(blind_search(grid, &full, *slot_idx));
            }
        }
        let per_slot_us = t0.elapsed().as_secs_f64() * 1e6 / (reps * grids.len()) as f64;

        println!("── Scenario {}", sc.name);
        println!(
            "   candidates/slot = {}  (AL-aligned)   found {}/{} RNTIs",
            attempts_per_slot, found, planted
        );
        println!("   spurious/20slots (CRC-only = {}):", sp_raw);
        println!("     DCI-legality alone ........ {}", sp_leg);
        println!("     location, 1 known cfg ..... {}   (optimistic — assumes RRC config)", sp_single);
        println!("     location, swept 21 cfgs ... {}   (honest blind)", sp_sweep);
        println!("     swept location + legality . {}", sp_full);
        println!(
            "   {:.0} us/slot  ({:.1}× the {:.0} us budget)\n",
            per_slot_us,
            per_slot_us / budget_us,
            budget_us,
        );
    }
}
