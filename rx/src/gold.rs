//! The length-31 Gold pseudo-random sequence, TS 38.211 §5.2.1.
//!
//! `c(n) = x1(n+Nc) ⊕ x2(n+Nc)`, Nc = 1600, with
//!   x1(n+31) = x1(n+3) ⊕ x1(n)
//!   x2(n+31) = x2(n+3) ⊕ x2(n+2) ⊕ x2(n+1) ⊕ x2(n)
//! x1 seeded to {1,0,…,0}; x2 seeded from `c_init` (bit i = (c_init>>i)&1).
//!
//! ocudu's generator is a heavily optimised equivalent; this is the textbook
//! form, validated by reproducing ocudu's scrambled PDCCH bits exactly.

const NC: usize = 1600;

/// Generate `len` bits of the sequence `c(n)` for the given `c_init`.
pub fn sequence(c_init: u32, len: usize) -> Vec<u8> {
    let total = NC + len;
    let mut x1 = vec![0u8; total + 31];
    let mut x2 = vec![0u8; total + 31];
    x1[0] = 1;
    for i in 0..31 {
        x2[i] = ((c_init >> i) & 1) as u8;
    }
    for n in 0..total {
        x1[n + 31] = x1[n + 3] ^ x1[n];
        x2[n + 31] = x2[n + 3] ^ x2[n + 2] ^ x2[n + 1] ^ x2[n];
    }
    let mut c = vec![0u8; len];
    for n in 0..len {
        c[n] = x1[n + NC] ^ x2[n + NC];
    }
    c
}

/// XOR-scramble unpacked bits in place with the sequence for `c_init`.
pub fn scramble_bits(bits: &mut [u8], c_init: u32) {
    let c = sequence(c_init, bits.len());
    for (b, ci) in bits.iter_mut().zip(c) {
        *b ^= ci;
    }
}

/// Descramble soft LLRs in place: flip the sign where the sequence bit is 1.
/// This matches scrambling a bit by XOR — a scrambled 1 negates the LLR.
pub fn descramble_llr(llrs: &mut [f32], c_init: u32) {
    let c = sequence(c_init, llrs.len());
    for (l, ci) in llrs.iter_mut().zip(c) {
        if ci == 1 {
            *l = -*l;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scramble_descramble_roundtrip_on_llr() {
        // Scrambling a bit twice restores it; descrambling LLR twice too.
        let mut llr = vec![1.0f32, -2.0, 3.0, -4.0, 5.0];
        let orig = llr.clone();
        descramble_llr(&mut llr, 12345);
        descramble_llr(&mut llr, 12345);
        assert_eq!(llr, orig);
    }

    #[test]
    fn known_length() {
        assert_eq!(sequence(0, 100).len(), 100);
    }
}
