//! SSB / PBCH → MIB decode from the demodulated grid.
//!
//! Runs ocudu's PBCH encoder backwards with our own polar/Gold/CRC primitives:
//! §7.3.3.1 descramble → QPSK demap → polar (K=56, E=864) → §5.3.1.1 de-interleave
//! → CRC24C → §7.1.2 payload de-scramble → G[] de-interleave → the 24 MIB bits.
//! Geometry and DMRS per TS 38.211 §7.4.3 / §7.4.1.4.1.

use num_complex::Complex32;
use std::f32::consts::FRAC_1_SQRT_2;

use crate::crc::{crc_bits, CRC24C};
use crate::gold::sequence;
use crate::polar::{interleave, PolarCode};

pub const SSB_SUBC: usize = 240;
pub const SSB_SYMBOLS: usize = 4;
const SYNC_START: usize = 56;
const SYNC_LEN: usize = 127;
const PBCH_E: usize = 864;
const PBCH_A: usize = 32; // payload bits
const PBCH_A_HAT: usize = 24; // MIB bits
const PBCH_K: usize = PBCH_A + 24; // + CRC24C = 56

/// TS 38.212 Table 7.1.1-1: PBCH payload interleaver pattern G(j).
const G: [usize; 32] = [
    16, 23, 18, 17, 8, 30, 10, 6, 24, 7, 0, 5, 3, 2, 1, 4, 9, 11, 12, 13, 14, 15, 19, 20, 21, 22,
    25, 26, 27, 28, 29, 31,
];
const SFN_PAYLOAD_BEGIN: usize = 1;
const SFN_PAYLOAD_LEN: usize = 6;
// PBCH_SFN_2ND_LSB_G = G[SFN_PAYLOAD_LEN+2]; PBCH_SFN_3RD_LSB_G = G[SFN_PAYLOAD_LEN+1].

/// PBCH-bearing subcarriers per symbol of the block (symbol index within block).
fn pbch_symbol_bands() -> Vec<(usize, Vec<usize>)> {
    let mut side = Vec::new();
    side.extend(0..(SYNC_START - 8));
    side.extend((SYNC_START + SYNC_LEN + 9)..SSB_SUBC);
    vec![
        (1, (0..SSB_SUBC).collect()),
        (2, side),
        (3, (0..SSB_SUBC).collect()),
    ]
}

fn data_positions(pci: u32) -> Vec<(usize, usize)> {
    let off = (pci % 4) as usize;
    let mut out = Vec::new();
    for (sym, subs) in pbch_symbol_bands() {
        for k in subs {
            if k % 4 != off {
                out.push((sym, k));
            }
        }
    }
    out
}

fn dmrs_positions(pci: u32) -> Vec<(usize, usize)> {
    let off = (pci % 4) as usize;
    let mut out = Vec::new();
    for (sym, subs) in pbch_symbol_bands() {
        for k in subs {
            if k % 4 == off {
                out.push((sym, k));
            }
        }
    }
    out
}

/// PBCH DM-RS c_init, TS 38.211 §7.4.1.4.1. Only with four candidates does the half frame go into it; with more, it is
/// the three lowest bits of the candidate's index.
fn dmrs_c_init(pci: u32, ssb_idx: u32, hrf: bool, l_max: u32) -> u32 {
    let i_ssb = if l_max == 4 { (ssb_idx & 0b11) + 4 * hrf as u32 } else { ssb_idx & 0b111 } as u64;
    let pci = pci as u64;
    ((((i_ssb + 1) * ((pci / 4) + 1)) << 11) + ((i_ssb + 1) << 6) + (pci % 4)) as u32 & 0x7fff_ffff
}

/// The PBCH DM-RS reference at `dmrs_positions` order (amplitude 1/√2).
fn dmrs_reference(pci: u32, ssb_idx: u32, hrf: bool, l_max: u32, count: usize) -> Vec<Complex32> {
    let c = sequence(dmrs_c_init(pci, ssb_idx, hrf, l_max), count * 2);
    (0..count)
        .map(|m| {
            Complex32::new(
                FRAC_1_SQRT_2 * (1.0 - 2.0 * c[2 * m] as f32),
                FRAC_1_SQRT_2 * (1.0 - 2.0 * c[2 * m + 1] as f32),
            )
        })
        .collect()
}

/// How many of the last three payload bits are of the candidate's index, TS 38.212 §7.1.1: only where three do not say it.
fn index_bits(l_max: u32) -> usize {
    match l_max {
        10 => 1,
        20 => 2,
        64 => 3,
        _ => 0,
    }
}

/// A decoded MIB.
#[derive(Debug, Clone)]
pub struct MibDecode {
    pub crc_ok: bool,
    /// The 24 MIB bits (a_hat), MSB first.
    pub mib_bits: Vec<u8>,
    pub ssb_index: u32,
    /// The bits layer 1 adds to the MIB (TS 38.212 §7.1.1): four of the SFN, the half frame, and three that are of the
    /// candidate's index or k_SSB.
    pub timing_bits: Vec<u8>,
}

impl MibDecode {
    /// The highest bit of k_SSB, which the MIB has no room for. FR2 needs no fifth bit.
    pub fn k_ssb_msb(&self, l_max: u32) -> u32 {
        if l_max == 64 { 0 } else { self.timing_bits[5] as u32 }
    }
}

/// Decode the PBCH of one SS/PBCH block `block[symbol][subcarrier]` (4×240, at
/// the block's own subcarrier origin). `ssb_idx` is the candidate's index, and `l_max` the
/// number of candidates in a half frame. Returns the MIB when the CRC checks out.
pub fn decode_pbch(
    block: &[[Complex32; SSB_SUBC]; SSB_SYMBOLS],
    pci: u32,
    ssb_idx: u32,
    hrf: bool,
    l_max: u32,
) -> Option<MibDecode> {
    let dmrs_pos = dmrs_positions(pci);
    let data_pos = data_positions(pci);
    let reference = dmrs_reference(pci, ssb_idx, hrf, l_max, dmrs_pos.len());

    // LS channel estimate (flat block → global mean of the DM-RS ratios).
    let mut h = Complex32::new(0.0, 0.0);
    for (i, &(s, k)) in dmrs_pos.iter().enumerate() {
        h += block[s][k] / reference[i];
    }
    h /= dmrs_pos.len() as f32;
    if h.norm() == 0.0 {
        return None;
    }
    let inv = Complex32::new(1.0, 0.0) / h;

    // Equalize + QPSK soft-demap the 432 data REs → 864 LLRs.
    let mut llrs = vec![0f32; PBCH_E];
    for (i, &(s, k)) in data_pos.iter().enumerate() {
        let z = block[s][k] * inv;
        llrs[2 * i] = z.re;
        llrs[2 * i + 1] = z.im;
    }

    // §7.3.3.1 descramble: Gold(c_init=PCI), offset by the three lowest bits of the index, or two of four candidates.
    let off = (ssb_idx as usize & if l_max == 4 { 0x3 } else { 0x7 }) * PBCH_E;
    let seq = sequence(pci, off + PBCH_E);
    for (i, l) in llrs.iter_mut().enumerate() {
        if seq[off + i] == 1 {
            *l = -*l;
        }
    }

    // Polar receive (K=56, E=864 → repetition), then §5.3.1.1 de-interleave.
    let code = PolarCode::new_downlink(PBCH_K, PBCH_E);
    let c_prime = code.decode(&llrs);
    let b = interleave(&c_prime, false); // [a_prime(32) | CRC24C(24)]

    // CRC24C over a_prime.
    let (a_prime, rx_crc) = b.split_at(PBCH_A);
    if crc_bits(a_prime, CRC24C) != bits_to_u32(rx_crc) {
        return None;
    }

    // §7.1.2 payload de-scramble → a. v from the two unscrambled SFN LSBs.
    let sfn_2nd = G[SFN_PAYLOAD_LEN + 2];
    let sfn_3rd = G[SFN_PAYLOAD_LEN + 1];
    let v = 2 * a_prime[sfn_3rd] as usize + a_prime[sfn_2nd] as usize;
    // Nor is what there is of the candidate's index scrambled.
    let of_index = &G[14 - index_bits(l_max)..14];
    let m = PBCH_A - 3 - of_index.len();
    let pseq = sequence(pci, m * v + PBCH_A);
    let mut a = vec![0u8; PBCH_A];
    let mut j = 0usize;
    for (i, item) in a.iter_mut().enumerate() {
        let skipped = i == G[10] || i == sfn_2nd || i == sfn_3rd || of_index.contains(&i);
        let s_i = if skipped {
            0
        } else {
            let s = pseq[m * v + j];
            j += 1;
            s
        };
        *item = a_prime[i] ^ s_i;
    }

    // G[] de-interleave → the 24 MIB bits (payload[0..24]).
    let mut mib = vec![0u8; PBCH_A_HAT];
    let (mut j_sfn, mut j_other) = (0usize, 14usize);
    for (i, bit) in mib.iter_mut().enumerate() {
        let gj = if (SFN_PAYLOAD_BEGIN..SFN_PAYLOAD_BEGIN + SFN_PAYLOAD_LEN).contains(&i) {
            let g = G[j_sfn];
            j_sfn += 1;
            g
        } else {
            let g = G[j_other];
            j_other += 1;
            g
        };
        *bit = a[gj];
    }

    let timing_bits: Vec<u8> = G[SFN_PAYLOAD_LEN..14].iter().map(|&place| a[place]).collect();
    // A block that says it is another one is not this one: only the lowest bits of the index are in the scrambling.
    let said = timing_bits[8 - index_bits(l_max)..].iter().fold(0, |v, &bit| v << 1 | bit as u32);
    if index_bits(l_max) > 0 && said != ssb_idx >> 3 {
        return None;
    }

    Some(MibDecode { crc_ok: true, mib_bits: mib, ssb_index: ssb_idx, timing_bits })
}

fn bits_to_u32(bits: &[u8]) -> u32 {
    bits.iter().fold(0u32, |v, &b| (v << 1) | (b as u32 & 1))
}
