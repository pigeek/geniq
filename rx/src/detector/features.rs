//! Grid → a compact, band-normalised control-region feature map.
//!
//! The detector treats the CORESET symbols as a small image. Rather than feed it
//! the raw complex grid (which would force it to relearn DM-RS correlation and
//! equalisation), we hand it two physically meaningful per-RB channels, already
//! the discriminative signal `energy_locations`/`recover_pdcch_dmrs_id` use:
//!
//!   * **power** — mean |y|² over the 12 REs of the RB, and
//!   * **DM-RS matched-filter energy** — |Σ over the 3 DM-RS REs of y·conj(ref)|,
//!     using the cell's known DM-RS identity. A real PDCCH RB spikes here; an
//!     empty RB (or one carrying unrelated energy) does not.
//!
//! Each channel is aggregated over the control symbols into a mean and a max, and
//! both channels are normalised by their band mean so the features are invariant
//! to absolute receive power (which helps the model generalise across gains and
//! bandwidths). The result is `FEATURES_PER_RB` values per RB — the input the
//! sliding-window model consumes.

use num_complex::Complex32;

use crate::gold::sequence;
use crate::ofdm::Grid;
use crate::pdcch::dmrs_c_init;

/// DM-RS subcarriers within an RB (TS 38.211 §7.3.2): k % 4 == 1.
const DMRS_OFFSETS: [usize; 3] = [1, 5, 9];
const NRE_PER_RB: usize = 12;

/// Per-RB feature count: {power, dmrs-energy} × {mean, max} over control symbols.
pub const FEATURES_PER_RB: usize = 4;

/// The maximum number of leading OFDM symbols treated as the control region. A
/// CORESET is 1–3 symbols; we look at up to 3 and let aggregation cope when the
/// real duration is shorter (the extra symbols just carry data/noise, which the
/// band normalisation and the learned weights discount).
pub const MAX_CONTROL_SYMBOLS: usize = 3;

/// A per-RB feature map for one slot: `n_rb` rows of `FEATURES_PER_RB` values.
#[derive(Debug, Clone)]
pub struct FeatureMap {
    pub n_rb: usize,
    /// Row-major: `data[rb * FEATURES_PER_RB + f]`.
    pub data: Vec<f32>,
}

impl FeatureMap {
    #[inline]
    pub fn rb(&self, rb: usize) -> &[f32] {
        &self.data[rb * FEATURES_PER_RB..(rb + 1) * FEATURES_PER_RB]
    }
}

/// Build the feature map for a slot. `n_id_dmrs` is the recovered cell PDCCH
/// DM-RS identity (PCI default unless RRC overrode it); `n_slot` the slot in the
/// frame. Reads only the first `MAX_CONTROL_SYMBOLS` symbols.
pub fn extract_features(grid: &Grid, n_rb: usize, n_slot: u32, n_id_dmrs: u32) -> FeatureMap {
    let n_ctrl = MAX_CONTROL_SYMBOLS.min(grid.nof_symbols);

    // Per (symbol, RB) power and DM-RS matched-filter energy.
    let mut power = vec![0f32; n_ctrl * n_rb];
    let mut dmrs = vec![0f32; n_ctrl * n_rb];
    for sym in 0..n_ctrl {
        // The known DM-RS reference for this symbol across the band.
        let c = sequence(dmrs_c_init(sym, n_slot, n_id_dmrs), n_rb * DMRS_OFFSETS.len() * 2);
        for rb in 0..n_rb {
            let mut p = 0f32;
            for k in 0..NRE_PER_RB {
                p += grid.get(sym, rb * NRE_PER_RB + k).norm_sqr();
            }
            power[sym * n_rb + rb] = p / NRE_PER_RB as f32;

            let mut acc = Complex32::new(0.0, 0.0);
            for (local, &off) in DMRS_OFFSETS.iter().enumerate() {
                let m = rb * DMRS_OFFSETS.len() + local;
                // QPSK reference: (1-2c[2m]) + j(1-2c[2m+1]), unit-scaled — only
                // the coherent magnitude matters, so the 1/√2 cancels in the ratio.
                let re = 1.0 - 2.0 * c[2 * m] as f32;
                let im = 1.0 - 2.0 * c[2 * m + 1] as f32;
                acc += grid.get(sym, rb * NRE_PER_RB + off) * Complex32::new(re, -im);
            }
            dmrs[sym * n_rb + rb] = acc.norm();
        }
    }

    // Band means for normalisation (guard against all-zero input).
    let p_mean = mean(&power).max(f32::MIN_POSITIVE);
    let d_mean = mean(&dmrs).max(f32::MIN_POSITIVE);
    let all_zero = mean(&power) <= 0.0;

    let mut data = vec![0f32; n_rb * FEATURES_PER_RB];
    for rb in 0..n_rb {
        let (mut p_sum, mut p_max, mut d_sum, mut d_max) = (0f32, 0f32, 0f32, 0f32);
        for sym in 0..n_ctrl {
            let p = power[sym * n_rb + rb] / p_mean;
            let d = dmrs[sym * n_rb + rb] / d_mean;
            p_sum += p;
            d_sum += d;
            p_max = p_max.max(p);
            d_max = d_max.max(d);
        }
        let inv = 1.0 / n_ctrl as f32;
        let base = rb * FEATURES_PER_RB;
        if !all_zero {
            data[base] = p_sum * inv;
            data[base + 1] = p_max;
            data[base + 2] = d_sum * inv;
            data[base + 3] = d_max;
        }
        // all-zero grid → all-zero features (empty control region → no proposals).
    }
    FeatureMap { n_rb, data }
}

fn mean(v: &[f32]) -> f32 {
    if v.is_empty() {
        0.0
    } else {
        v.iter().sum::<f32>() / v.len() as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zero_grid(n_rb: usize) -> Grid {
        Grid { nof_symbols: 14, nof_subc: 12 * n_rb, data: vec![Complex32::new(0.0, 0.0); 14 * 12 * n_rb] }
    }

    #[test]
    fn shape_matches_bandwidth() {
        for &n_rb in &[6usize, 24, 106, 273] {
            let f = extract_features(&zero_grid(n_rb), n_rb, 0, 1);
            assert_eq!(f.n_rb, n_rb);
            assert_eq!(f.data.len(), n_rb * FEATURES_PER_RB);
        }
    }

    #[test]
    fn all_zero_grid_gives_all_zero_features() {
        let f = extract_features(&zero_grid(24), 24, 0, 1);
        assert!(f.data.iter().all(|&x| x == 0.0), "empty control region must yield zero features");
    }

    #[test]
    fn deterministic() {
        // A non-trivial grid: put unit energy in one RB's DM-RS REs.
        let n_rb = 24;
        let mut g = zero_grid(n_rb);
        for sym in 0..3 {
            for &off in &DMRS_OFFSETS {
                g.data[sym * g.nof_subc + 5 * NRE_PER_RB + off] = Complex32::new(1.0, 0.0);
            }
        }
        let a = extract_features(&g, n_rb, 0, 1);
        let b = extract_features(&g, n_rb, 0, 1);
        assert_eq!(a.data, b.data);
        // The energised RB must stand out in at least one feature.
        let hot = a.rb(5);
        assert!(hot.iter().cloned().fold(0f32, f32::max) > 1.0);
    }
}
