//! The test sequence of ITU-T O.150 §5.6, which the test models of TS 38.141-1 §4.9.2.3 send in place of coded bits.

const LENGTH: usize = 23;
/// A new bit depends on the ones 18 and 23 places back, so 18 can be made together.
const STEP: usize = 18;

/// The generator, positioned at bit n: bit `i` of the register is o(n + i), and what is sent is its inverse.
pub struct Pn23 {
    register: u32,
}

impl Pn23 {
    /// From bit `start` of the sequence that begins with a register full of ones.
    pub fn at(start: usize) -> Self {
        let mut sequence = Pn23 { register: (1 << LENGTH) - 1 };
        let start = start % ((1 << LENGTH) - 1);
        for _ in 0..start / STEP {
            sequence.next(STEP);
        }
        sequence.next(start % STEP);
        sequence
    }

    /// The next `n` bits (at most 18) of the register's output, first bit in the least significant position.
    fn next(&mut self, n: usize) -> u32 {
        let mask = (1u32 << n) - 1;
        let out = self.register & mask;
        // o(n + 23) = o(n) + o(n + 5)
        let new = (self.register ^ self.register >> 5) & mask;
        self.register = self.register >> n | new << (LENGTH - n);
        out
    }

    /// The next `count` bits, one per byte.
    pub fn bits(&mut self, count: usize) -> Vec<u8> {
        let mut out = vec![0; count];
        for chunk in out.chunks_mut(STEP) {
            let o = self.next(chunk.len());
            chunk.iter_mut().enumerate().for_each(|(i, bit)| *bit = (o >> i & 1) as u8 ^ 1);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_the_shift_register_of_the_recommendation() {
        // Stages 1 to 23, all ones. The last one is the output, and stages 18 and 23 feed the first.
        let mut stages = [1u8; LENGTH];
        let expected: Vec<u8> = (0..1000)
            .map(|_| {
                let (out, fed) = (stages[22], stages[17] ^ stages[22]);
                stages.rotate_right(1);
                stages[0] = fed;
                out ^ 1
            })
            .collect();
        assert_eq!(expected[..23], [0; 23]);
        assert_eq!(Pn23::at(0).bits(1000), expected);
        for start in [1, 17, 18, 19, 500, (1 << LENGTH) - 1 + 7] {
            let n = start % ((1 << LENGTH) - 1);
            assert_eq!(Pn23::at(start).bits(300), expected[n..n + 300], "from bit {start}");
        }
    }

    #[test]
    fn has_the_longest_period() {
        let period = (1 << LENGTH) - 1;
        let bits = Pn23::at(0).bits(period);
        // The register passes through every state but all zeros, so ones are one ahead in it and zeros on air.
        assert_eq!(bits.iter().filter(|bit| **bit == 0).count(), 1 << 22);
        assert_eq!(Pn23::at(period).bits(100), bits[..100]);
    }
}
