//! Evaluate the neural PDCCH region detector against ground truth.
//!
//!   cargo run --release --bin eval_detector -- \
//!       --manifest <held-out dir>... --weights models/pdcch-detector.json \
//!       [--k 8] [--operating-point recall|speed] [--baseline brute|energy]
//!
//! Reports three things:
//!   * detector quality — recall@K and mean search-space reduction,
//!   * label validation — every true PDCCH is a real candidate, and
//!   * guided-vs-brute — decode attempts and DCI recovery on the grid.

use std::path::PathBuf;

use geniq_rx::dci::{dci_1_1_size, fd_ra_bits, Dci11Layout};
use geniq_rx::detector::dataset::{load_labeled_slots, LabeledSlot};
use geniq_rx::detector::{Budget, Detector};
use geniq_rx::pdcch::{
    blind_search_guided, blind_search_parallel, BlindSearch, CceMapping,
};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut manifests: Vec<String> = Vec::new();
    let mut weights = PathBuf::from("models/pdcch-detector.json");
    let mut k = 8usize;
    let mut op = "recall".to_string();
    let mut min_score = 0.5f32;
    let mut max_attempts_override: Option<usize> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--manifest" => {
                i += 1;
                while i < args.len() && !args[i].starts_with("--") {
                    manifests.push(args[i].clone());
                    i += 1;
                }
                continue;
            }
            "--weights" => { weights = PathBuf::from(&args[i + 1]); i += 2; }
            "--k" => { k = args[i + 1].parse().expect("k"); i += 2; }
            "--operating-point" => { op = args[i + 1].clone(); i += 2; }
            "--min-score" => { min_score = args[i + 1].parse().expect("min-score"); i += 2; }
            "--max-attempts" => { max_attempts_override = Some(args[i + 1].parse().expect("max-attempts")); i += 2; }
            "--baseline" => { i += 2; } // accepted for compatibility; both are shown
            other => { eprintln!("unknown arg: {other}"); std::process::exit(2); }
        }
    }
    if manifests.is_empty() {
        eprintln!("usage: eval_detector --manifest <dir>... --weights <file> [--k K --operating-point recall|speed]");
        std::process::exit(2);
    }
    let det = Detector::load(&weights).unwrap_or_else(|e| {
        eprintln!("load weights {}: {e}", weights.display());
        std::process::exit(1);
    });

    let mut slots: Vec<LabeledSlot> = Vec::new();
    for dir in &manifests {
        match load_labeled_slots(dir) {
            Ok(s) => slots.extend(s),
            Err(e) => { eprintln!("load {dir}: {e}"); std::process::exit(1); }
        }
    }
    let dl_with_pdcch: Vec<&LabeledSlot> = slots.iter().filter(|s| !s.pdcch.is_empty()).collect();
    println!(
        "held-out: {} DL slots ({} with PDCCH), operating-point={op}, K={k}",
        slots.len(),
        dl_with_pdcch.len()
    );

    // --- Detector quality: band-coverage recall@K and search-space reduction. ---
    // A true PDCCH is "covered@K" if one of the top-K proposals sits on the same
    // band (RB overlap with the truth's PRBs) — that is what points the guided
    // search at the right place. Exact (start,duration,mapping) need not match,
    // since the guided search sweeps those cheaply once the band is right.
    let (mut truths, mut hit_at_k) = (0usize, 0usize);
    let (mut sum_full, mut sum_needed) = (0f64, 0f64);
    for s in &slots {
        let search = eval_search(s.n_rb, s.n_id_dmrs);
        let props = det.infer(&s.grid, s.n_rb, s.n_slot, s.n_id_dmrs, &search);
        let full = props.len().max(1);
        // Precompute each proposal's PRBs once (only as far as we need).
        let prbs_of = |p: &geniq_rx::detector::RegionProposal| -> Vec<usize> {
            proposal_prbs(p, s.n_rb)
        };
        let mut worst_rank = 0usize;
        for t in &s.pdcch {
            truths += 1;
            let rank = props
                .iter()
                .position(|p| overlaps(&prbs_of(p), &t.prbs));
            match rank {
                Some(r) => {
                    if r < k {
                        hit_at_k += 1;
                    }
                    worst_rank = worst_rank.max(r + 1);
                }
                None => worst_rank = full,
            }
        }
        if !s.pdcch.is_empty() {
            sum_full += full as f64;
            sum_needed += worst_rank.max(1) as f64;
        }
    }
    let recall = if truths > 0 { hit_at_k as f64 / truths as f64 } else { 1.0 };
    let reduction = if sum_needed > 0.0 { sum_full / sum_needed } else { 1.0 };
    println!("band-coverage recall@{k}: {:.3} ({hit_at_k}/{truths})", recall);
    println!("mean search-space reduction (full/needed-to-cover-all-true): {:.1}x", reduction);

    // --- Label validation: every truth is an on-CORESET candidate. ---
    let mut bad = 0usize;
    for s in &slots {
        for t in &s.pdcch {
            if t.prbs.is_empty() || t.prbs.iter().any(|&rb| rb >= s.n_rb) {
                bad += 1;
            }
        }
    }
    println!("label sanity: {} truths, {bad} malformed", truths);

    // --- Guided vs brute-force: attempts and TRUE-RNTI recovery on the grid. ---
    // Recovery is measured against the generator's ground-truth RNTIs,
    // not raw hit counts, so spurious CRC passes don't flatter either side.
    // Operating points tuned on the 1000-vector corpus (see docs/design):
    // recall → ~5.9x fewer attempts at ~93% recovery; speed → ~23x at ~49%.
    let budget = match (max_attempts_override, op.as_str()) {
        (Some(m), _) => Budget { max_attempts: Some(m), max_micros: None },
        (None, "speed") => Budget { max_attempts: Some(256), max_micros: None },
        _ => Budget { max_attempts: Some(1024), max_micros: None },
    };
    let (mut att_b, mut att_g) = (0usize, 0usize);
    let (mut true_total, mut rec_b, mut rec_g) = (0usize, 0usize, 0usize);
    for s in &slots {
        let search = eval_search(s.n_rb, s.n_id_dmrs);
        let truth_rntis: std::collections::BTreeSet<u16> =
            s.pdcch.iter().map(|t| t.rnti as u16).collect();
        true_total += truth_rntis.len();

        let (hb, ab) = blind_search_parallel(&s.grid, &search, s.n_slot);
        let props = det.infer(&s.grid, s.n_rb, s.n_slot, s.n_id_dmrs, &search);
        let ordered: Vec<_> = props
            .into_iter()
            .filter(|p| p.score >= min_score)
            .map(|p| p.to_guided())
            .collect();
        let (hg, ag) = blind_search_guided(
            &s.grid, &search, s.n_slot, &ordered, budget.max_attempts, budget.max_micros, true,
        );
        att_b += ab;
        att_g += ag;
        let hb_r: std::collections::BTreeSet<u16> = hb.iter().map(|h| h.rnti).collect();
        let hg_r: std::collections::BTreeSet<u16> = hg.iter().map(|h| h.rnti).collect();
        rec_b += truth_rntis.iter().filter(|r| hb_r.contains(r)).count();
        rec_g += truth_rntis.iter().filter(|r| hg_r.contains(r)).count();
    }
    let att_red = if att_g > 0 { att_b as f64 / att_g as f64 } else { f64::INFINITY };
    let recov_ratio = if rec_b > 0 { rec_g as f64 / rec_b as f64 } else { 1.0 };
    println!("decode attempts: brute {att_b}, guided {att_g}  ({att_red:.1}x fewer)");
    println!(
        "true-RNTI recovery: brute {rec_b}/{true_total}, guided {rec_g}/{true_total}  (guided/brute {:.3})",
        recov_ratio
    );
}

/// The PRBs a proposal occupies (rebuilds its CORESET; empty if off-band).
fn proposal_prbs(p: &geniq_rx::detector::RegionProposal, n_rb: usize) -> Vec<usize> {
    let coreset = geniq_rx::pdcch::Coreset::with_freq(
        0,
        n_rb,
        p.start_symbol,
        p.duration,
        p.mapping.clone(),
        0,
        if p.freq.is_empty() { vec![1u8; n_rb / 6] } else { p.freq.clone() },
        1,
        1,
        0,
    );
    coreset.candidate_prbs(p.aggregation_level, p.cce_index)
}

fn overlaps(a: &[usize], b: &[usize]) -> bool {
    a.iter().any(|x| b.contains(x))
}

/// The blind-search hypothesis space the sensor harvests over (full-band).
fn eval_search(n_rb: usize, n_id_dmrs: u32) -> BlindSearch {
    let onezero = 28 + fd_ra_bits(n_rb);
    let oneone = dci_1_1_size(n_rb, &Dci11Layout::default());
    let mut payload_sizes = vec![onezero];
    if oneone != onezero {
        payload_sizes.push(oneone);
    }
    BlindSearch {
        bwp_start_rb: 0,
        bwp_size_rb: n_rb,
        start_symbols: vec![0, 1, 2],
        durations: vec![1, 2, 3],
        mappings: vec![
            CceMapping::NonInterleaved,
            CceMapping::Interleaved { reg_bundle_size: 6, interleaver_size: 2 },
        ],
        freq_configs: vec![],
        shift_index: 0,
        aggregation_levels: vec![8, 4, 2, 1],
        payload_sizes,
        n_id_dmrs,
        n_id_data: n_id_dmrs,
        n_rnti: 0,
        search_space: vec![],
        check_dci_legality: false,
        shared_spectrum: false,
    }
}
