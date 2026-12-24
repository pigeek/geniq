//! Neural PDCCH region detector: read a demodulated grid as an image, propose the
//! areas most likely to carry a PDCCH, and hand them — confidence-ranked — to a
//! budgeted, fallback-guarded blind search (`pdcch::blind_search_guided`).
//!
//! Pipeline: [`extract_features`](features::extract_features) → [`Model`] per-RB
//! occupancy heatmap → [`rank_proposals`](proposals::rank_proposals) over the
//! blind-search hypothesis space. The CRC in the decoder remains the sole arbiter
//! of a real DCI; the detector only changes the order and extent of the search.
//!
//! It is a learned upgrade of `pdcch::energy_locations` and is entirely pure Rust
//! (a small MLP, hand-rolled backprop, serde-JSON weights) — no ML runtime and no
//! Python in the real-time loop, matching the crate's decoder ethos.

pub mod dataset;
pub mod features;
pub mod model;
pub mod proposals;

use std::path::Path;

pub use model::Model;
pub use proposals::RegionProposal;

use crate::ofdm::Grid;
use crate::pdcch::BlindSearch;

/// A per-slot compute budget for the guided search.
#[derive(Debug, Clone, Copy)]
pub struct Budget {
    /// Max candidate decodes to attempt (`None` = unlimited).
    pub max_attempts: Option<usize>,
    /// Max wall-clock microseconds (`None` = unlimited).
    pub max_micros: Option<u64>,
}

impl Budget {
    pub fn unlimited() -> Self {
        Budget { max_attempts: None, max_micros: None }
    }
}

/// How the blind search consumes the detector.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMode {
    /// Ignore the detector — the exhaustive sweep (today's behaviour).
    Exhaustive,
    /// Ranked proposals first, then (budget permitting, if `fallback`) the rest.
    Guided,
    /// Only decode proposed candidates — no fallback. For the aggressive
    /// operating point and A/B measurement.
    HardFilter,
}

/// Sensor-facing knobs for the guided path (the speed↔recall operating point).
#[derive(Debug, Clone)]
pub struct GuidedSearchConfig {
    pub mode: SearchMode,
    pub budget: Budget,
    /// Drop proposals scoring below this before decoding.
    pub min_score: f32,
    /// Resume the exhaustive sweep if budget remains after proposals.
    pub fallback: bool,
}

impl Default for GuidedSearchConfig {
    fn default() -> Self {
        GuidedSearchConfig {
            mode: SearchMode::Exhaustive,
            budget: Budget::unlimited(),
            min_score: 0.5,
            fallback: true,
        }
    }
}

/// The loaded detector: a trained [`Model`] plus its inference glue.
#[derive(Debug, Clone)]
pub struct Detector {
    pub model: Model,
}

impl Detector {
    pub fn from_model(model: Model) -> Self {
        Detector { model }
    }

    /// Load JSON weights written by `train_detector` / [`Detector::save`].
    pub fn load(path: &Path) -> std::io::Result<Self> {
        let bytes = std::fs::read(path)?;
        let model: Model = serde_json::from_slice(&bytes)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        Ok(Detector { model })
    }

    /// Serialise the weights as JSON.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec_pretty(&self.model)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        std::fs::write(path, bytes)
    }

    /// Per-RB occupancy heatmap for a slot (exposed for evaluation/debug).
    pub fn heatmap(&self, grid: &Grid, n_rb: usize, n_slot: u32, n_id_dmrs: u32) -> Vec<f32> {
        let fm = features::extract_features(grid, n_rb, n_slot, n_id_dmrs);
        self.model.heatmap(&fm)
    }

    /// Ranked candidate PDCCH locations for a slot, highest score first. Every
    /// proposal is AL-aligned and on its hypothesised CORESET, so the guided
    /// search can hand it straight to `decode_candidate_ctx`. An empty control
    /// region yields no proposals.
    pub fn infer(
        &self,
        grid: &Grid,
        n_rb: usize,
        n_slot: u32,
        n_id_dmrs: u32,
        search: &BlindSearch,
    ) -> Vec<RegionProposal> {
        let heat = self.heatmap(grid, n_rb, n_slot, n_id_dmrs);
        proposals::rank_proposals(&heat, search)
    }
}

#[cfg(test)]
mod tests {
    use super::dataset::{training_samples, LabeledSlot, TruthPdcch};
    use super::*;
    use crate::pdcch::CceMapping;
    use num_complex::Complex32;

    const N_RB: usize = 24;

    /// A synthetic slot with control energy planted in `hot_rbs` (constant power
    /// in symbols 0..3), labelled occupied there.
    fn planted_slot(hot_rbs: &[usize]) -> LabeledSlot {
        let nof_subc = 12 * N_RB;
        let mut data = vec![Complex32::new(0.0, 0.0); 14 * nof_subc];
        let mut occupancy = vec![0u8; N_RB];
        for &rb in hot_rbs {
            occupancy[rb] = 1;
            for sym in 0..3 {
                for k in 0..12 {
                    data[sym * nof_subc + rb * 12 + k] = Complex32::new(1.0, 0.0);
                }
            }
        }
        let grid = Grid { nof_symbols: 14, nof_subc, data };
        let pdcch = if hot_rbs.is_empty() {
            vec![]
        } else {
            vec![TruthPdcch {
                rnti: 0,
                start_symbol: 0,
                duration: 1,
                mapping: CceMapping::NonInterleaved,
                aggregation_level: hot_rbs.len(),
                cce_index: 0,
                prbs: hot_rbs.to_vec(),
            }]
        };
        LabeledSlot { n_rb: N_RB, n_slot: 0, n_id_dmrs: 1, grid, occupancy, pdcch }
    }

    #[test]
    fn trains_then_separates_hot_from_cold() {
        // A learned detector, trained on planted slots, must light the occupied
        // RBs and not the empty ones — the end-to-end features→model path.
        let slots =
            vec![planted_slot(&[10, 11, 12, 13]), planted_slot(&[]), planted_slot(&[4, 5, 6, 7])];
        let samples = training_samples(&slots);
        let mut model = Model::new(1);
        for _ in 0..300 {
            model.train_step(&samples, 0.3);
        }
        let det = Detector::from_model(model);

        let heat = det.heatmap(&planted_slot(&[10, 11, 12, 13]).grid, N_RB, 0, 1);
        assert!(heat[11] > 0.7, "occupied RB should score high, got {}", heat[11]);
        assert!(heat[20] < 0.3, "empty RB should score low, got {}", heat[20]);

        // And the top proposal must land on the hot band.
        let search = eval_search();
        let props = det.infer(&planted_slot(&[10, 11, 12, 13]).grid, N_RB, 0, 1, &search);
        assert!(!props.is_empty());
        let coreset = crate::pdcch::Coreset::with_freq(
            0, N_RB, props[0].start_symbol, props[0].duration, props[0].mapping.clone(), 0,
            vec![1u8; N_RB / 6], 1, 1, 0,
        );
        let prbs = coreset.candidate_prbs(props[0].aggregation_level, props[0].cce_index);
        assert!(prbs.iter().any(|&rb| (10..14).contains(&rb)));
    }

    fn eval_search() -> BlindSearch {
        BlindSearch {
            bwp_start_rb: 0,
            bwp_size_rb: N_RB,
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
        }
    }
}
