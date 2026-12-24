//! Length-31 Gold sequence, TS 38.211 §5.2.1.

use num_complex::Complex32;
use std::f32::consts::FRAC_1_SQRT_2;

/// The generator, positioned at c(n) for the next bit to read.
///
/// Bit `i` of each register is x(n + i). Both recursions reach at most three positions ahead, so
/// 28 new bits depend only on bits already in the register and are produced together.
pub struct Gold {
    x1: u32,
    x2: u32,
}

const STEP: usize = 28;

impl Gold {
    pub fn new(c_init: u32) -> Self {
        let mut gold = Gold { x1: 1, x2: c_init & 0x7fff_ffff };
        gold.skip(1600); // N_C
        gold
    }

    /// The next `n` bits (at most 28), first bit in the least significant position.
    fn next(&mut self, n: usize) -> u32 {
        let mask = (1u32 << n) - 1;
        let out = (self.x1 ^ self.x2) & mask;
        let f1 = (self.x1 ^ self.x1 >> 3) & mask;
        let f2 = (self.x2 ^ self.x2 >> 1 ^ self.x2 >> 2 ^ self.x2 >> 3) & mask;
        self.x1 = self.x1 >> n | f1 << (31 - n);
        self.x2 = self.x2 >> n | f2 << (31 - n);
        out
    }

    pub fn skip(&mut self, n: usize) {
        for _ in 0..n / STEP {
            self.next(STEP);
        }
        self.next(n % STEP);
    }

    /// b̃(i) = b(i) + c(i) mod 2.
    pub fn scramble(&mut self, bits: &mut [u8]) {
        for chunk in bits.chunks_mut(STEP) {
            let c = self.next(chunk.len());
            for (i, bit) in chunk.iter_mut().enumerate() {
                *bit ^= (c >> i & 1) as u8;
            }
        }
    }

    pub fn bits(&mut self, n: usize) -> Vec<u8> {
        let mut out = vec![0; n];
        self.scramble(&mut out);
        out
    }

    /// r(m) = ((1 − 2c(2m)) + j(1 − 2c(2m + 1))) / √2, the sequence of every DM-RS built from c(n).
    pub fn qpsk(&mut self, n: usize) -> Vec<Complex32> {
        let sign = |bit: u8| if bit == 0 { FRAC_1_SQRT_2 } else { -FRAC_1_SQRT_2 };
        self.bits(2 * n).chunks(2).map(|c| Complex32::new(sign(c[0]), sign(c[1]))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The recursion of the clause, one bit at a time.
    fn by_definition(c_init: u32, n: usize) -> Vec<u8> {
        let total = 1600 + n + 31;
        let (mut x1, mut x2) = (vec![0u8; total], vec![0u8; total]);
        x1[0] = 1;
        for i in 0..31 {
            x2[i] = (c_init >> i & 1) as u8;
        }
        for i in 0..total - 31 {
            x1[i + 31] = x1[i + 3] ^ x1[i];
            x2[i + 31] = x2[i + 3] ^ x2[i + 2] ^ x2[i + 1] ^ x2[i];
        }
        (0..n).map(|i| x1[i + 1600] ^ x2[i + 1600]).collect()
    }

    #[test]
    fn matches_the_recursion() {
        for c_init in [0, 1, 0x1234_5678, 0x7fff_ffff] {
            assert_eq!(Gold::new(c_init).bits(1000), by_definition(c_init, 1000), "c_init {c_init}");
        }
    }

    #[test]
    fn skipping_and_reading_agree() {
        let all = Gold::new(77).bits(500);
        for start in [0, 1, 27, 28, 29, 300] {
            let mut gold = Gold::new(77);
            gold.skip(start);
            assert_eq!(gold.bits(100), all[start..start + 100]);
        }
    }
}
