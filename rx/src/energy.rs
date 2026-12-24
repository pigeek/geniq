//! Signal-presence pre-gate.
//!
//! Before any coherent decode (polar/LDPC), a candidate is gated on cheap
//! signal-presence: the received reference-signal energy at the candidate's REs
//! must exceed a noise-floor-relative threshold. Most brute-force candidates
//! point at empty resources, so this rejects them for a handful of multiply-adds
//! instead of a full decode — and it removes the all-zero-codeword false confirm.
//!
//! It is a *pre-filter, not a validator*: a passing candidate is still checked by
//! its CRC. The threshold trades detection sensitivity for speed; the noise floor
//! is estimated from the low-power tail of the observed REs.

use num_complex::Complex32;

/// The pre-gate configuration.
#[derive(Debug, Clone, Copy)]
pub struct EnergyGate {
    /// Minimum mean-power multiple of the estimated noise floor to accept.
    pub threshold_factor: f32,
}

impl Default for EnergyGate {
    fn default() -> Self {
        EnergyGate { threshold_factor: 3.0 }
    }
}

/// Estimate the noise floor as a low percentile of RE powers (robust to the
/// signal-bearing REs mixed in). `powers` need not be sorted.
pub fn estimate_noise_floor(powers: &[f32]) -> f32 {
    if powers.is_empty() {
        return 0.0;
    }
    let mut v = powers.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    // 10th percentile — below the signal, above pure-zero if any noise exists.
    let idx = (v.len() as f32 * 0.10) as usize;
    v[idx.min(v.len() - 1)].max(f32::MIN_POSITIVE)
}

impl EnergyGate {
    /// Whether the candidate carries signal: mean RE power over `re` exceeds
    /// `threshold_factor × noise_floor`.
    pub fn present(&self, re: &[Complex32], noise_floor: f32) -> bool {
        if re.is_empty() {
            return false;
        }
        let mean_power: f32 = re.iter().map(|z| z.norm_sqr()).sum::<f32>() / re.len() as f32;
        mean_power > self.threshold_factor * noise_floor
    }

    /// Normalised DM-RS correlation magnitude in [0, 1]: |Σ rx·conj(ref)| /
    /// (‖rx‖·‖ref‖). Near 1 when the expected reference signal is present, near 0
    /// on noise or the wrong hypothesis — a stronger presence test than raw power
    /// when a reference is available.
    pub fn dmrs_correlation(received: &[Complex32], reference: &[Complex32]) -> f32 {
        let n = received.len().min(reference.len());
        if n == 0 {
            return 0.0;
        }
        let mut acc = Complex32::new(0.0, 0.0);
        let (mut er, mut ef) = (0.0f32, 0.0f32);
        for i in 0..n {
            acc += received[i] * reference[i].conj();
            er += received[i].norm_sqr();
            ef += reference[i].norm_sqr();
        }
        let denom = (er * ef).sqrt();
        if denom > 0.0 {
            acc.norm() / denom
        } else {
            0.0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(re: f32, im: f32) -> Complex32 {
        Complex32::new(re, im)
    }

    #[test]
    fn present_accepts_signal_rejects_noise() {
        let gate = EnergyGate { threshold_factor: 3.0 };
        // Noise floor ~ small power.
        let noise: Vec<Complex32> = (0..100).map(|i| c(0.01 * (i % 3) as f32, 0.0)).collect();
        let nf = estimate_noise_floor(&noise.iter().map(|z| z.norm_sqr()).collect::<Vec<_>>());
        // A strong candidate (unit-power REs) is present.
        let strong: Vec<Complex32> = (0..10).map(|_| c(0.7, -0.7)).collect();
        assert!(gate.present(&strong, nf));
        // An empty candidate (≈0) is rejected.
        let empty: Vec<Complex32> = (0..10).map(|_| c(0.0, 0.0)).collect();
        assert!(!gate.present(&empty, nf.max(1e-6)));
    }

    #[test]
    fn correlation_high_for_match_low_for_noise() {
        let reference: Vec<Complex32> = (0..24)
            .map(|i| if i % 2 == 0 { c(0.7, 0.7) } else { c(-0.7, 0.7) })
            .collect();
        // Received == reference (flat channel) → correlation ≈ 1.
        let matched = reference.clone();
        assert!(EnergyGate::dmrs_correlation(&matched, &reference) > 0.99);
        // Received == unrelated pattern → low correlation.
        let noise: Vec<Complex32> = (0..24).map(|i| c((i as f32 * 1.3).sin(), (i as f32 * 0.7).cos())).collect();
        assert!(EnergyGate::dmrs_correlation(&noise, &reference) < 0.6);
    }
}
