//! Low-PAPR sequences, TS 38.211 §5.2.2 and §5.2.3: the reference signals of a transform-precoded PUSCH,
//! PUCCH and SRS. Those of type 2 go with π/2-BPSK.

use crate::gold::Gold;
use crate::low_papr_tables::{PHI_12, PHI_18, PHI_24, PHI_6, TYPE_2_B_12, TYPE_2_B_18, TYPE_2_B_24, TYPE_2_PHI_6};
use crate::modulation;
use num_complex::{Complex32, Complex64};
use rustfft::FftPlanner;
use std::f64::consts::PI;

/// r̄_{u,v}(n) for n = 0 … `length` − 1, §5.2.2.1 and §5.2.2.2.
pub fn base_sequence(u: usize, v: usize, length: usize) -> Result<Vec<Complex64>, String> {
    if u >= 30 || v > usize::from(length >= 72) {
        return Err(format!("there is no low-PAPR sequence of {length} with u = {u} and v = {v}"));
    }
    let short = |phi: &[i8]| phi.iter().map(|&p| Complex64::cis(p as f64 * PI / 4.0)).collect();
    // Exponents are reduced while they are still whole numbers.
    let turn = |numerator: usize, denominator: usize| Complex64::cis(-PI * (numerator % (2 * denominator)) as f64 / denominator as f64);
    Ok(match length {
        6 => short(&PHI_6[u]),
        12 => short(&PHI_12[u]),
        18 => short(&PHI_18[u]),
        24 => short(&PHI_24[u]),
        30 => (0..30).map(|n| turn((u + 1) * (n + 1) * (n + 2), 31)).collect(),
        36.. => {
            let prime = |n: &usize| (2..).take_while(|d| d * d <= *n).all(|d| n % d != 0);
            let size = (2..length).rev().find(prime).unwrap_or(2); // N_ZC
            // q̄ = N_ZC (u + 1) / 31 and q = ⌊q̄ + 1/2⌋ + v (−1)^⌊2q̄⌋.
            let twice = 2 * size * (u + 1);
            let nearest = (twice + 31) / 62;
            let q = if twice / 31 % 2 == 0 { nearest + v } else { nearest - v };
            (0..length).map(|n| n % size).map(|m| turn(q * m * (m + 1), size)).collect()
        }
        _ => return Err(format!("there is no low-PAPR sequence of length {length}")),
    })
}

/// r_{u,v}(n) = e^{jαn} r̄_{u,v}(n).
pub fn sequence(u: usize, v: usize, alpha: f64, length: usize) -> Result<Vec<Complex32>, String> {
    let shifted = |(n, r): (usize, Complex64)| {
        let r = r * Complex64::cis(alpha * n as f64);
        Complex32::new(r.re as f32, r.im as f32)
    };
    Ok(base_sequence(u, v, length)?.into_iter().enumerate().map(shifted).collect())
}

/// r̄_{u,0}(n) of type 2, §5.2.3: the transform of a π/2-BPSK sequence. `u` picks it below 30 elements, and
/// `c_init` from there on.
pub fn type_2(u: usize, c_init: usize, length: usize) -> Result<Vec<Complex32>, String> {
    let bits = |b: &[u8]| modulation::modulate(b, 1, 1.0);
    let mut line: Vec<Complex32> = match length {
        6 => TYPE_2_PHI_6[u].iter().map(|&p| Complex32::cis(p as f32 * std::f32::consts::PI / 8.0)).collect(),
        12 => bits(&TYPE_2_B_12[u]),
        18 => bits(&TYPE_2_B_18[u]),
        24 => bits(&TYPE_2_B_24[u]),
        30.. => bits(&Gold::new((c_init & 0x7fff_ffff) as u32).bits(length)),
        _ => return Err(format!("there is no low-PAPR sequence of type 2 with length {length}")),
    };
    FftPlanner::new().plan_fft_forward(length).process(&mut line);
    let scale = 1.0 / (length as f32).sqrt();
    line.iter_mut().for_each(|r| *r *= scale);
    Ok(line)
}

/// f_gh = Σ 2^m c(8 · `position` + m) mod 30, group hopping as every user of these sequences has it.
pub fn group_hop(c_init: usize, position: usize) -> usize {
    let mut gold = Gold::new(c_init as u32);
    gold.skip(8 * position);
    gold.bits(8).iter().rev().fold(0, |value, &bit| value << 1 | bit as usize) % 30
}

/// v by sequence hopping: c(`position`).
pub fn sequence_hop(c_init: usize, position: usize) -> usize {
    let mut gold = Gold::new(c_init as u32);
    gold.skip(position);
    gold.bits(1)[0] as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The short ones were picked for how little neighbours have in common, which a wrong digit would spoil.
    #[test]
    fn short_sequences_of_type_2_have_little_autocorrelation() {
        for (length, most) in [(12, 1.0 / 3.0), (18, 1.0 / 9.0), (24, 1.0 / 6.0)] {
            for u in 0..30 {
                let r = type_2(u, 0, length).unwrap();
                assert!((r.iter().map(|r| r.norm_sqr()).sum::<f32>() - length as f32).abs() < 1e-4);
                // The transform of |r|² is the autocorrelation.
                for lag in 1..=3 {
                    let turn = |k: usize| Complex32::cis(2.0 * std::f32::consts::PI * (k * lag % length) as f32 / length as f32);
                    let sum: Complex32 = r.iter().enumerate().map(|(k, r)| turn(k) * r.norm_sqr()).sum();
                    assert!(sum.norm() / length as f32 <= most + 1e-5, "length {length}, u = {u}, lag {lag}: {}", sum.norm());
                }
            }
        }
    }

    /// What the sequences are for: every value on the unit circle and, for the long ones, no correlation
    /// between a sequence and its cyclic shifts over the prime length.
    #[test]
    fn sequences_have_constant_amplitude_and_no_autocorrelation() {
        for length in [6, 12, 18, 24, 30, 36, 72, 600] {
            for (u, v) in (0..30).flat_map(|u| (0..=usize::from(length >= 72)).map(move |v| (u, v))) {
                assert!(base_sequence(u, v, length).unwrap().iter().all(|r| (r.norm() - 1.0).abs() < 1e-12));
            }
        }
        let r = base_sequence(7, 1, 72).unwrap();
        for shift in 1..71 {
            let sum: Complex64 = (0..71).map(|n| r[n] * r[(n + shift) % 71].conj()).sum();
            assert!(sum.norm() < 1e-9, "shift {shift}: {sum}");
        }
    }

    #[test]
    fn what_does_not_exist_is_refused() {
        assert!(base_sequence(30, 0, 36).is_err());
        assert!(base_sequence(0, 1, 60).is_err());
        assert!(base_sequence(0, 0, 20).is_err());
    }
}
