//! Bits to complex symbols, TS 38.211 §5.1.

use num_complex::Complex32;

/// Q_m by the name the projection uses.
pub fn order(name: &str) -> Result<usize, String> {
    match name {
        "pi/2-BPSK" => Ok(1),
        "QPSK" => Ok(2),
        "16QAM" => Ok(4),
        "64QAM" => Ok(6),
        "256QAM" => Ok(8),
        "1024QAM" => Ok(10),
        _ => Err(format!("unknown modulation {name}")),
    }
}

/// The normalisation 1/√2, 1/√10, 1/√42, 1/√170, 1/√682.
pub fn normalisation(qm: usize) -> f64 {
    let per_axis = (1u32 << (qm / 2)) as f64;
    (1.5 / (per_axis * per_axis - 1.0)).sqrt()
}

/// The largest value either axis takes.
pub fn peak(qm: usize) -> f64 {
    if qm == 1 {
        return std::f64::consts::FRAC_1_SQRT_2;
    }
    ((1u32 << (qm / 2)) - 1) as f64 * normalisation(qm)
}

/// One axis: the amplitude for the Q_m/2 bits that select it, first bit most significant.
///
/// All of §5.1.3 to §5.1.7 nest the same way: the first bit is the sign, and each further bit
/// folds the axis, (1 − 2b₀)[2^{n−1} − (1 − 2b₁)[2^{n−2} − …]].
fn axis(qm: usize, amplitude: f64) -> Vec<f32> {
    let n = qm / 2;
    let scale = (normalisation(qm) * amplitude) as f32;
    (0..1usize << n)
        .map(|index| {
            let sign = |i: usize| if index >> (n - 1 - i) & 1 == 0 { 1i32 } else { -1 };
            let level = (1..n).rev().fold(1, |inner, i| (1 << (n - i)) - sign(i) * inner);
            (sign(0) * level) as f32 * scale
        })
        .collect()
}

/// Modulate `bits`, scaling every symbol by `amplitude`.
pub fn modulate(bits: &[u8], qm: usize, amplitude: f64) -> Vec<Complex32> {
    if qm == 1 {
        return half_pi_bpsk(bits, amplitude);
    }
    let table = axis(qm, amplitude);
    bits.chunks_exact(qm)
        .map(|b| {
            // Even bits select the real axis, odd bits the imaginary one.
            let (mut re, mut im) = (0usize, 0usize);
            for pair in b.chunks_exact(2) {
                re = re << 1 | pair[0] as usize;
                im = im << 1 | pair[1] as usize;
            }
            Complex32::new(table[re], table[im])
        })
        .collect()
}

/// §5.1.1: BPSK on the diagonal, every second symbol turned by 90 degrees.
fn half_pi_bpsk(bits: &[u8], amplitude: f64) -> Vec<Complex32> {
    let level = (amplitude * std::f64::consts::FRAC_1_SQRT_2) as f32;
    let symbol = |(i, &bit): (usize, &u8)| {
        let re = if bit == 0 { level } else { -level };
        if i % 2 == 0 { Complex32::new(re, re) } else { Complex32::new(-re, re) }
    };
    bits.iter().enumerate().map(symbol).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constellations_follow_the_clause() {
        // §5.1.5, 64QAM: {(1 − 2b₀)[4 − (1 − 2b₂)[2 − (1 − 2b₄)]]} / √42 on the real axis.
        for index in 0..64usize {
            let b: Vec<u8> = (0..6).map(|i| (index >> (5 - i) & 1) as u8).collect();
            let s = |i: usize| 1.0 - 2.0 * b[i] as f64;
            let expected_re = s(0) * (4.0 - s(2) * (2.0 - s(4))) / 42f64.sqrt();
            let expected_im = s(1) * (4.0 - s(3) * (2.0 - s(5))) / 42f64.sqrt();
            let got = modulate(&b, 6, 1.0)[0];
            assert!((got.re as f64 - expected_re).abs() < 1e-6 && (got.im as f64 - expected_im).abs() < 1e-6);
        }
    }

    #[test]
    fn half_pi_bpsk_turns_every_second_symbol() {
        // d(i) = e^{jπ(i mod 2)/2} / √2 · [(1 − 2b) + j(1 − 2b)]
        let got = modulate(&[0, 0, 1, 1], 1, 2f64.sqrt());
        let expected = [(1.0, 1.0), (-1.0, 1.0), (-1.0, -1.0), (1.0, -1.0)];
        for (value, (re, im)) in got.iter().zip(expected) {
            assert!((value - Complex32::new(re, im)).norm() < 1e-6, "{value}");
        }
    }

    #[test]
    fn every_order_has_unit_power_and_distinct_points() {
        for qm in [2, 4, 6, 8, 10] {
            let bits: Vec<u8> = (0..1usize << qm).flat_map(|v| (0..qm).map(move |i| (v >> (qm - 1 - i) & 1) as u8)).collect();
            let points = modulate(&bits, qm, 1.0);
            let power: f64 = points.iter().map(|p| p.norm_sqr() as f64).sum::<f64>() / points.len() as f64;
            assert!((power - 1.0).abs() < 1e-6, "Qm {qm}: {power}");
            let mut keys: Vec<(u32, u32)> = points.iter().map(|p| (p.re.to_bits(), p.im.to_bits())).collect();
            keys.sort_unstable();
            keys.dedup();
            assert_eq!(keys.len(), 1 << qm);
            assert!((points.iter().map(|p| p.re).fold(0.0, f32::max) as f64 - peak(qm)).abs() < 1e-6);
        }
    }
}
