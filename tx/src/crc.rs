//! Cyclic redundancy checks, TS 38.212 §5.1. Bits are held one per byte.

/// A generator polynomial without its leading term, and its length.
#[derive(Clone, Copy)]
pub struct Crc {
    poly: u32,
    len: u32,
}

pub const CRC24A: Crc = Crc { poly: 0x86_4C_FB, len: 24 };
pub const CRC24B: Crc = Crc { poly: 0x80_00_63, len: 24 };
pub const CRC24C: Crc = Crc { poly: 0xB2_B1_17, len: 24 };
pub const CRC16: Crc = Crc { poly: 0x1021, len: 16 };
pub const CRC11: Crc = Crc { poly: 0x621, len: 11 };
pub const CRC6: Crc = Crc { poly: 0x21, len: 6 };

impl Crc {
    pub fn len(self) -> usize {
        self.len as usize
    }

    fn table(self) -> [u32; 256] {
        // The register is kept left-aligned in 32 bits so that every length shares one loop.
        let poly = self.poly << (32 - self.len);
        let mut table = [0u32; 256];
        for (i, entry) in table.iter_mut().enumerate() {
            let mut reg = (i as u32) << 24;
            for _ in 0..8 {
                reg = if reg >> 31 == 1 { reg << 1 ^ poly } else { reg << 1 };
            }
            *entry = reg;
        }
        table
    }

    /// The parity bits p_0 … p_{L−1}, first bit first.
    pub fn parity(self, bits: &[u8]) -> Vec<u8> {
        let table = self.table();
        let poly = self.poly << (32 - self.len);
        let mut reg = 0u32;
        let bytes = bits.chunks_exact(8);
        let tail = bytes.remainder();
        for byte in bytes {
            let value = byte.iter().fold(0u32, |acc, &b| acc << 1 | b as u32);
            reg = reg << 8 ^ table[(reg >> 24 ^ value) as usize];
        }
        for &bit in tail {
            let feedback = reg >> 31 ^ bit as u32;
            reg = if feedback == 1 { reg << 1 ^ poly } else { reg << 1 };
        }
        (0..self.len).map(|i| (reg >> (31 - i) & 1) as u8).collect()
    }

    pub fn attach(self, bits: &mut Vec<u8>) {
        let parity = self.parity(bits);
        bits.extend(parity);
    }
}

/// Bytes to bits, most significant first.
pub fn bits_of(bytes: &[u8]) -> Vec<u8> {
    bytes.iter().flat_map(|b| (0..8).rev().map(move |i| b >> i & 1)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Published check values: the CRC of the ASCII digits 1 to 9.
    #[test]
    fn check_values() {
        let message = bits_of(b"123456789");
        for (crc, expected) in
            [(CRC24A, 0xCDE703), (CRC24B, 0x23EF52), (CRC24C, 0xF48279), (CRC16, 0x31C3), (CRC11, 0x5CA), (CRC6, 0x15)]
        {
            let parity = crc.parity(&message).iter().fold(0u32, |acc, &b| acc << 1 | b as u32);
            assert_eq!(parity, expected);
        }
    }

    #[test]
    fn a_word_with_its_crc_leaves_no_remainder() {
        for len in [1, 7, 8, 13, 100] {
            let mut word: Vec<u8> = (0..len).map(|i| (i * 7 % 3 == 0) as u8).collect();
            CRC24A.attach(&mut word);
            assert!(CRC24A.parity(&word).iter().all(|&b| b == 0));
        }
    }
}
