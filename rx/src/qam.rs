//! QAM constellations and soft demapping, TS 38.211 §5.1.3.
//!
//! The constellation is built exactly as ocudu's modulator LUT (so bit↔symbol
//! mapping matches the transmitter), then normalised to unit average power. Soft
//! bits are max-log LLRs (bit 0 → positive), which is what the descrambler and
//! LDPC decoder consume.

use num_complex::Complex32;

/// The Gray-mapped QAM constellation for `qm` bits/symbol (2/4/6/8), unit
/// average power. Index `i` is the symbol for input bits `b0..b_{qm-1}` packed
/// MSB-first (`i = b0<<(qm-1) | … | b_{qm-1}`), matching ocudu's modulator.
pub fn constellation(qm: usize) -> Vec<Complex32> {
    let n = 1usize << qm;
    let mut table = vec![Complex32::new(0.0, 0.0); n];
    for (i, cell) in table.iter_mut().enumerate() {
        let mut offset = -1.0f32;
        let (mut re, mut im) = (0.0f32, 0.0f32);
        for j in 0..qm / 2 {
            re += offset;
            im += offset;
            offset *= 2.0;
            re *= if (i >> (2 * j + 1)) & 1 != 0 { 1.0 } else { -1.0 };
            im *= if (i >> (2 * j)) & 1 != 0 { 1.0 } else { -1.0 };
        }
        *cell = Complex32::new(re, im);
    }
    let avg = table.iter().map(|c| c.norm_sqr()).sum::<f32>() / n as f32;
    let scale = (1.0 / avg).sqrt();
    for c in table.iter_mut() {
        *c *= scale;
    }
    table
}

/// Max-log soft demap of one equalised symbol into `qm` LLRs (bit 0 → positive),
/// in transmitted bit order `b0..b_{qm-1}`.
pub fn demap_into(z: Complex32, table: &[Complex32], qm: usize, noise_var: f32, out: &mut Vec<f32>) {
    for k in 0..qm {
        let mut min0 = f32::INFINITY;
        let mut min1 = f32::INFINITY;
        for (i, s) in table.iter().enumerate() {
            let d = (z - s).norm_sqr();
            if (i >> (qm - 1 - k)) & 1 == 0 {
                if d < min0 {
                    min0 = d;
                }
            } else if d < min1 {
                min1 = d;
            }
        }
        // log P(b=0)/P(b=1) ∝ (min_{b=1}|·|² − min_{b=0}|·|²).
        out.push((min1 - min0) / noise_var);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constellations_unit_power() {
        for &qm in &[2usize, 4, 6, 8] {
            let t = constellation(qm);
            assert_eq!(t.len(), 1 << qm);
            let avg = t.iter().map(|c| c.norm_sqr()).sum::<f32>() / t.len() as f32;
            assert!((avg - 1.0).abs() < 1e-5, "qm={qm} avg={avg}");
        }
    }

    #[test]
    fn qpsk_demap_matches_components() {
        // For QPSK, bit 0 tracks +Re and bit 1 tracks +Im.
        let t = constellation(2);
        let mut llr = Vec::new();
        demap_into(Complex32::new(0.7, -0.7), &t, 2, 1.0, &mut llr);
        assert!(llr[0] > 0.0 && llr[1] < 0.0);
    }
}
