//! The learned detector: a small per-RB sliding-window MLP (pure Rust).
//!
//! Formulated as a learned upgrade of `energy_locations`: the model
//! predicts, for each RB, the probability that the RB carries PDCCH control
//! energy. Its input is a window of `2·HALF_WINDOW+1` RBs of the feature map
//! (`features.rs`) flattened — so the model is convolutional along the RB axis and
//! bandwidth-agnostic. The proposal layer (`proposals.rs`) turns this per-RB
//! heatmap into ranked `(AL, CCE)` candidates by pooling it over each candidate's
//! PRBs, which is where aggregation level falls out — no separate AL head needed.
//!
//! Architecture: `Linear(D→H) → ReLU → Linear(H→1) → sigmoid`, trained with SGD
//! on binary cross-entropy against the generator's ground-truth occupancy. Tiny
//! (~500 params), CPU, deterministic for a fixed seed. Weights serialise as JSON
//! (the crate already depends on serde/serde_json) — the model is small enough
//! that a binary format buys nothing.

use serde::{Deserialize, Serialize};

use super::features::{FeatureMap, FEATURES_PER_RB};

/// RBs of context on each side of the target RB. Window width = 2·HALF+1.
pub const HALF_WINDOW: usize = 3;
/// Hidden units.
pub const HIDDEN: usize = 16;
/// Flattened input dimension.
pub const INPUT_DIM: usize = FEATURES_PER_RB * (2 * HALF_WINDOW + 1);

/// The trained (or freshly initialised) network weights.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Model {
    pub input_dim: usize,
    pub hidden: usize,
    /// `hidden × input_dim`, row-major.
    pub w1: Vec<f32>,
    pub b1: Vec<f32>,
    /// `hidden`, the output layer weights (single occupancy logit).
    pub w2: Vec<f32>,
    pub b2: f32,
}

impl Model {
    /// Deterministic small random init (Xavier-ish) from a fixed seed.
    pub fn new(seed: u64) -> Self {
        let mut rng = SplitMix64::new(seed);
        let scale1 = (1.0 / INPUT_DIM as f32).sqrt();
        let scale2 = (1.0 / HIDDEN as f32).sqrt();
        let w1 = (0..HIDDEN * INPUT_DIM).map(|_| rng.normal() * scale1).collect();
        let w2 = (0..HIDDEN).map(|_| rng.normal() * scale2).collect();
        Model { input_dim: INPUT_DIM, hidden: HIDDEN, w1, b1: vec![0.0; HIDDEN], w2, b2: 0.0 }
    }

    /// Occupancy probability for a single flattened window (`INPUT_DIM` values).
    pub fn predict(&self, x: &[f32]) -> f32 {
        sigmoid(self.logit(x))
    }

    fn logit(&self, x: &[f32]) -> f32 {
        let mut acc = self.b2;
        for h in 0..self.hidden {
            let mut z = self.b1[h];
            let row = &self.w1[h * self.input_dim..(h + 1) * self.input_dim];
            for (wi, xi) in row.iter().zip(x) {
                z += wi * xi;
            }
            acc += self.w2[h] * relu(z);
        }
        acc
    }

    /// Per-RB occupancy heatmap over a whole feature map (edges zero-padded).
    pub fn heatmap(&self, fm: &FeatureMap) -> Vec<f32> {
        (0..fm.n_rb).map(|rb| self.predict(&window(fm, rb))).collect()
    }

    /// One SGD step over a batch of `(window, target)` samples; returns mean BCE.
    /// Gradients are computed in closed form for the 2-layer net.
    pub fn train_step(&mut self, batch: &[(Vec<f32>, f32)], lr: f32) -> f32 {
        let d = self.input_dim;
        let h = self.hidden;
        let mut gw1 = vec![0f32; h * d];
        let mut gb1 = vec![0f32; h];
        let mut gw2 = vec![0f32; h];
        let mut gb2 = 0f32;
        let mut loss = 0f32;

        for (x, y) in batch {
            // Forward, caching pre-activations.
            let mut a = vec![0f32; h]; // post-ReLU
            let mut zpos = vec![false; h]; // ReLU gate
            let mut out = self.b2;
            for hi in 0..h {
                let mut z = self.b1[hi];
                let row = &self.w1[hi * d..(hi + 1) * d];
                for (wi, xi) in row.iter().zip(x) {
                    z += wi * xi;
                }
                let ai = relu(z);
                zpos[hi] = z > 0.0;
                a[hi] = ai;
                out += self.w2[hi] * ai;
            }
            let p = sigmoid(out);
            loss += bce(p, *y);

            // dL/dout for BCE+sigmoid = p - y.
            let dout = p - *y;
            gb2 += dout;
            for hi in 0..h {
                gw2[hi] += dout * a[hi];
                let da = dout * self.w2[hi];
                let dz = if zpos[hi] { da } else { 0.0 };
                gb1[hi] += dz;
                let row = &mut gw1[hi * d..(hi + 1) * d];
                for (g, xi) in row.iter_mut().zip(x) {
                    *g += dz * xi;
                }
            }
        }

        let n = batch.len().max(1) as f32;
        let step = lr / n;
        for (w, g) in self.w1.iter_mut().zip(&gw1) {
            *w -= step * g;
        }
        for (b, g) in self.b1.iter_mut().zip(&gb1) {
            *b -= step * g;
        }
        for (w, g) in self.w2.iter_mut().zip(&gw2) {
            *w -= step * g;
        }
        self.b2 -= step * gb2;
        loss / n
    }
}

/// The flattened feature window centred on `rb` (zero-padded at the band edges).
pub fn window(fm: &FeatureMap, rb: usize) -> Vec<f32> {
    let mut x = vec![0f32; INPUT_DIM];
    let mut i = 0;
    for off in -(HALF_WINDOW as isize)..=(HALF_WINDOW as isize) {
        let r = rb as isize + off;
        if r >= 0 && (r as usize) < fm.n_rb {
            x[i..i + FEATURES_PER_RB].copy_from_slice(fm.rb(r as usize));
        }
        i += FEATURES_PER_RB;
    }
    x
}

#[inline]
fn relu(z: f32) -> f32 {
    z.max(0.0)
}

#[inline]
fn sigmoid(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp())
}

#[inline]
fn bce(p: f32, y: f32) -> f32 {
    let e = 1e-7;
    -(y * (p + e).ln() + (1.0 - y) * (1.0 - p + e).ln())
}

/// A tiny deterministic PRNG (SplitMix64) — reproducible weight init without a
/// dependency, and no use of the forbidden `Math.random`/wall-clock entropy.
struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        SplitMix64 { state: seed }
    }
    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in [0,1).
    fn uniform(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 / (1u64 << 24) as f32
    }
    /// Approx standard normal via Box–Muller.
    fn normal(&mut self) -> f32 {
        let u1 = self.uniform().max(1e-7);
        let u2 = self.uniform();
        (-2.0 * u1.ln()).sqrt() * (std::f32::consts::TAU * u2).cos()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_is_deterministic() {
        let a = Model::new(42);
        let b = Model::new(42);
        assert_eq!(a.w1, b.w1);
        assert_eq!(a.w2, b.w2);
        assert!(Model::new(1).w1 != Model::new(2).w1);
    }

    #[test]
    fn analytic_gradient_matches_numeric() {
        // Verify the closed-form gradient against a finite-difference estimate on
        // a single sample — the backprop's correctness gate.
        let mut m = Model::new(7);
        let x: Vec<f32> = (0..INPUT_DIM).map(|i| ((i as f32) * 0.1).sin()).collect();
        let y = 1.0f32;
        let eps = 1e-3;
        // Numeric dL/dw2[0].
        let base = m.clone();
        let l = |mm: &Model| bce(mm.predict(&x), y);
        let mut mp = base.clone();
        mp.w2[0] += eps;
        let mut mm = base.clone();
        mm.w2[0] -= eps;
        let numeric = (l(&mp) - l(&mm)) / (2.0 * eps);
        // Analytic via one train_step with lr chosen so the update = gradient.
        let before = m.w2[0];
        m.train_step(&[(x.clone(), y)], 1.0); // step = grad (batch size 1)
        let analytic = before - m.w2[0];
        assert!((numeric - analytic).abs() < 1e-2, "num {numeric} vs ana {analytic}");
    }

    #[test]
    fn learns_a_trivial_pattern() {
        // Feature 2 (dmrs-mean) high ⇒ occupied. The model should fit it.
        let mut m = Model::new(3);
        let mk = |hot: bool| {
            let mut x = vec![0f32; INPUT_DIM];
            // centre RB is index HALF_WINDOW; its features start there.
            let c = HALF_WINDOW * FEATURES_PER_RB;
            x[c + 2] = if hot { 5.0 } else { 0.2 };
            x
        };
        let batch = vec![(mk(true), 1.0), (mk(false), 0.0)];
        for _ in 0..500 {
            m.train_step(&batch, 0.5);
        }
        assert!(m.predict(&mk(true)) > 0.8);
        assert!(m.predict(&mk(false)) < 0.2);
    }
}
