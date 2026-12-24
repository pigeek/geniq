//! Per-RB occupancy heatmap → ranked candidate PDCCH locations.
//!
//! For every CORESET hypothesis in the [`BlindSearch`] space (freq config × start
//! symbol × duration × mapping) and every AL-aligned candidate `(AL, CCE)`, the
//! score is the mean heatmap value over the candidate's PRBs (`candidate_prbs`).
//! Aggregation level falls out of this pooling — a real AL-a PDCCH lights all its
//! RBs, so it scores high at its true AL and lower at a mismatched one. Proposals
//! come back sorted by score, descending: exactly the order the guided search
//! should try them in.

use crate::pdcch::{BlindSearch, CceMapping, Coreset};

/// A candidate PDCCH location the detector proposes, with its confidence. Shape-
/// compatible with an `energy_locations` entry, enriched with the CORESET
/// hypothesis and a score. See `data-model.md`.
#[derive(Debug, Clone)]
pub struct RegionProposal {
    pub start_symbol: usize,
    pub duration: usize,
    pub mapping: CceMapping,
    /// The CORESET frequency bitmap this candidate was scored under (one bit per
    /// 6-RB group). Carried so the guided search rebuilds the same CORESET.
    pub freq: Vec<u8>,
    pub aggregation_level: usize,
    pub cce_index: usize,
    pub score: f32,
}

impl RegionProposal {
    /// Project to the detector-free candidate the guided search consumes.
    pub fn to_guided(&self) -> crate::pdcch::GuidedCandidate {
        crate::pdcch::GuidedCandidate {
            start_symbol: self.start_symbol,
            duration: self.duration,
            mapping: self.mapping.clone(),
            freq: self.freq.clone(),
            aggregation_level: self.aggregation_level,
            cce_index: self.cce_index,
        }
    }
}

/// Rank every candidate in the hypothesis space by pooled heatmap score.
pub fn rank_proposals(heatmap: &[f32], search: &BlindSearch) -> Vec<RegionProposal> {
    let mut out = Vec::new();
    for freq in freq_configs(search) {
        for &start in &search.start_symbols {
            for &duration in &search.durations {
                for mapping in &search.mappings {
                    let coreset = Coreset::with_freq(
                        search.bwp_start_rb,
                        search.bwp_size_rb,
                        start,
                        duration,
                        mapping.clone(),
                        search.shift_index,
                        freq.clone(),
                        search.n_id_dmrs,
                        search.n_id_data,
                        search.n_rnti,
                    );
                    let nof_cce = coreset.nof_cce();
                    if nof_cce == 0 {
                        continue;
                    }
                    for &al in &search.aggregation_levels {
                        if al == 0 || al > nof_cce || al * 6 % duration != 0 {
                            continue;
                        }
                        let mut cce = 0;
                        while cce + al <= nof_cce {
                            let prbs = coreset.candidate_prbs(al, cce);
                            let score = pool(heatmap, &prbs);
                            out.push(RegionProposal {
                                start_symbol: start,
                                duration,
                                mapping: mapping.clone(),
                                freq: freq.clone(),
                                aggregation_level: al,
                                cce_index: cce,
                                score,
                            });
                            cce += al;
                        }
                    }
                }
            }
        }
    }
    // Descending by score; deterministic tie-break by (AL desc, cce asc) so a
    // larger, equally-scored candidate is preferred and ordering is stable.
    out.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.aggregation_level.cmp(&a.aggregation_level))
            .then(a.cce_index.cmp(&b.cce_index))
    });
    out
}

/// Mean heatmap over a candidate's PRBs (0 if it lands off the band).
fn pool(heatmap: &[f32], prbs: &[usize]) -> f32 {
    let mut acc = 0f32;
    let mut n = 0u32;
    for &rb in prbs {
        if rb < heatmap.len() {
            acc += heatmap[rb];
            n += 1;
        }
    }
    if n == 0 {
        0.0
    } else {
        acc / n as f32
    }
}

/// The CORESET frequency bitmaps to sweep — mirrors `pdcch::freq_configs`.
fn freq_configs(search: &BlindSearch) -> Vec<Vec<u8>> {
    if search.freq_configs.is_empty() {
        vec![vec![1u8; search.bwp_size_rb / 6]]
    } else {
        search.freq_configs.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hot_region_ranks_first() {
        // A heatmap hot only over RBs 12..18 must make the AL-aligned candidate
        // covering that band the top proposal, with a higher score than others.
        let n_rb = 24;
        let mut heat = vec![0.02f32; n_rb];
        for h in heat.iter_mut().take(18).skip(12) {
            *h = 0.95;
        }
        let search = BlindSearch {
            bwp_start_rb: 0,
            bwp_size_rb: n_rb,
            start_symbols: vec![0],
            durations: vec![1],
            mappings: vec![CceMapping::NonInterleaved],
            freq_configs: vec![],
            shift_index: 0,
            aggregation_levels: vec![1, 2, 4],
            payload_sizes: vec![40],
            n_id_dmrs: 1,
            n_id_data: 1,
            n_rnti: 0,
            search_space: vec![],
            check_dci_legality: false,
            shared_spectrum: false,
        };
        let props = rank_proposals(&heat, &search);
        assert!(!props.is_empty());
        // Sorted descending.
        for w in props.windows(2) {
            assert!(w[0].score >= w[1].score);
        }
        // The top proposal's PRBs must overlap the hot band.
        let top = &props[0];
        let coreset = Coreset::with_freq(
            0, n_rb, top.start_symbol, top.duration, top.mapping.clone(), 0,
            vec![1u8; n_rb / 6], 1, 1, 0,
        );
        let prbs = coreset.candidate_prbs(top.aggregation_level, top.cce_index);
        assert!(prbs.iter().any(|&rb| (12..18).contains(&rb)), "top proposal must sit in the hot band");
        assert!(top.score > 0.5);
    }
}
