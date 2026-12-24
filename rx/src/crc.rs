//! CRC calculators, TS 38.212 §5.1, bit-serial to match ocudu exactly.
//!
//! The polynomial value includes the top bit (bit `order`), as in
//! `crc_calculator_generic_impl`. Input is one bit per byte, MSB first.

/// gCRC24A: D24+D23+D18+D17+D14+D11+D10+D7+D6+D5+D4+D3+D+1.
pub const CRC24A: (u32, u32) = (0x1_86_4C_FB, 24);
/// gCRC24B: D24+D23+D6+D5+D+1.
pub const CRC24B: (u32, u32) = (0x1_80_00_63, 24);
/// gCRC24C: D24+D23+D21+D20+D17+D15+D13+D12+D8+D4+D2+D+1 — PDCCH/DCI.
pub const CRC24C: (u32, u32) = (0x1_B2_B1_17, 24);
/// gCRC16: D16+D12+D5+1.
pub const CRC16: (u32, u32) = (0x1_10_21, 16);
/// gCRC11: D11+D10+D9+D5+1.
pub const CRC11: (u32, u32) = (0xE21, 11);
/// gCRC6: D6+D5+1.
pub const CRC6: (u32, u32) = (0x61, 6);

/// Compute a CRC over unpacked bits (one bit per element, MSB first).
///
/// `poly` is `(polynomial_with_top_bit, order)`. Returns the `order`-bit
/// remainder as an integer (MSB-first numeric).
pub fn crc_bits(bits: &[u8], poly: (u32, u32)) -> u32 {
    let (polynom, order) = poly;
    let highbit: u64 = 1u64 << order;
    let mut remainder: u64 = 0;
    for &bit in bits {
        remainder = (remainder << 1) | (bit as u64 & 1);
        if remainder & highbit != 0 {
            remainder ^= polynom as u64;
        }
    }
    for _ in 0..order {
        remainder <<= 1;
        if remainder & highbit != 0 {
            remainder ^= polynom as u64;
        }
    }
    (remainder & (highbit - 1)) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_of_zeros_is_zero() {
        assert_eq!(crc_bits(&[0u8; 40], CRC24C), 0);
        assert_eq!(crc_bits(&[0u8; 40], CRC24A), 0);
    }

    #[test]
    fn crc_detects_a_flip() {
        let mut a = vec![0u8; 40];
        a[3] = 1;
        assert_ne!(crc_bits(&a, CRC24C), 0);
    }
}
