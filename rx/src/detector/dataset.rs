//! Training/eval samples from the generator's ground-truth manifest.
//!
//! Reuses [`crate::refvec`] (the reader for `dump_reference.py` output): each DL
//! slot's transmitted grid is paired with the exact PDCCH placement the generator
//! scheduled — the labels come from FAPI ground truth, never from a decoder.
//! A slot's occupancy target marks every
//! RB covered by any true PDCCH candidate (`candidate_prbs`); empty DL slots are
//! negatives.

use crate::ofdm::Grid;
use crate::pdcch::CceMapping;
use crate::refvec::RefVectors;

use super::features::{extract_features, FeatureMap};
use super::model::window;

/// One true PDCCH's location, from generator ground truth.
#[derive(Debug, Clone)]
pub struct TruthPdcch {
    pub rnti: u32,
    pub start_symbol: usize,
    pub duration: usize,
    pub mapping: CceMapping,
    pub aggregation_level: usize,
    pub cce_index: usize,
    pub prbs: Vec<usize>,
}

/// One labelled DL slot: its grid plus the per-RB occupancy ground truth.
#[derive(Debug, Clone)]
pub struct LabeledSlot {
    pub n_rb: usize,
    pub n_slot: u32,
    pub n_id_dmrs: u32,
    pub grid: Grid,
    /// Per-RB occupancy ∈ {0,1}: 1 where any true PDCCH candidate sits.
    pub occupancy: Vec<u8>,
    /// The true PDCCH candidates.
    pub pdcch: Vec<TruthPdcch>,
}

impl LabeledSlot {
    pub fn features(&self) -> FeatureMap {
        extract_features(&self.grid, self.n_rb, self.n_slot, self.n_id_dmrs)
    }
    pub fn is_empty_control(&self) -> bool {
        self.pdcch.is_empty()
    }
}

/// True if this slot direction can carry PDCCH (downlink or special).
fn is_downlink(dir: &str) -> bool {
    matches!(dir, "D" | "S" | "d" | "s")
}

/// Load every DL/special slot of a vector set as a [`LabeledSlot`]. Uplink and
/// flexible-empty slots are skipped. Deterministic given the manifest.
pub fn load_labeled_slots(dir: impl AsRef<std::path::Path>) -> Result<Vec<LabeledSlot>, String> {
    let rv = RefVectors::load(dir)?;
    let n_rb = rv.manifest.n_rb;
    let pci = rv.manifest.pci;
    let mut out = Vec::new();
    for slot in &rv.manifest.slots {
        if !is_downlink(&slot.direction) {
            continue;
        }
        let flat = rv.load_grid(slot)?;
        let grid = Grid { nof_symbols: slot.nof_symbols, nof_subc: slot.nof_subc, data: flat };

        let mut occupancy = vec![0u8; n_rb];
        let mut pdcch = Vec::new();
        let mut n_id_dmrs = pci;
        for dci in &slot.pdcch {
            n_id_dmrs = dci.n_id_dmrs; // the identity the transmitter actually used
            for &rb in &dci.candidate_prbs {
                if rb < n_rb {
                    occupancy[rb] = 1;
                }
            }
            pdcch.push(TruthPdcch {
                rnti: dci.rnti,
                start_symbol: dci.coreset.start_symbol_index,
                duration: dci.coreset.duration,
                mapping: dci.coreset.mapping(),
                aggregation_level: dci.aggregation_level,
                cce_index: dci.cce_index,
                prbs: dci.candidate_prbs.clone(),
            });
        }
        out.push(LabeledSlot { n_rb, n_slot: slot.slot, n_id_dmrs, grid, occupancy, pdcch });
    }
    Ok(out)
}

/// Flatten labelled slots into `(window, target)` per-RB training samples.
pub fn training_samples(slots: &[LabeledSlot]) -> Vec<(Vec<f32>, f32)> {
    let mut samples = Vec::new();
    for s in slots {
        let fm = s.features();
        for rb in 0..s.n_rb {
            samples.push((window(&fm, rb), s.occupancy[rb] as f32));
        }
    }
    samples
}

/// Split vector-set directories into train/eval by a stride, so the two never
/// share a source vector (contracts/dataset-manifest.md). `eval_every = 5` holds
/// out every fifth directory.
pub fn split_dirs(dirs: &[String], eval_every: usize) -> (Vec<String>, Vec<String>) {
    let mut train = Vec::new();
    let mut eval = Vec::new();
    let step = eval_every.max(2);
    for (i, d) in dirs.iter().enumerate() {
        if i % step == step - 1 {
            eval.push(d.clone());
        } else {
            train.push(d.clone());
        }
    }
    (train, eval)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_is_disjoint() {
        let dirs: Vec<String> = (0..10).map(|i| format!("v{i}")).collect();
        let (train, eval) = split_dirs(&dirs, 5);
        assert_eq!(eval, vec!["v4", "v9"]);
        for e in &eval {
            assert!(!train.contains(e), "train/eval overlap on {e}");
        }
        assert_eq!(train.len() + eval.len(), dirs.len());
    }
}
