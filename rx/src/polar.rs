//! 5G NR polar coding, TS 38.212 §5.3.1 / §5.4.1, matching ocudu.
//!
//! Downlink only (nMax = 9, K ∈ [36,164], so nPC = 0 — no parity-check bits).
//! The transmitter path (interleave → allocate → transform → rate match) is
//! implemented so the Rust decoder can be validated against ocudu's transmitted
//! bits; the receiver path (rate dematch → SC decode → deallocate → deinter-
//! leave) is the actual decoder. Tables come from `polar_tables.rs`, generated
//! from ocudu so the reliability/interleaver sequences are identical.

use crate::polar_tables::{blk_interleaver, mother_code, INTERLEAVER_PATTERN};

const K_MAX_IL: usize = 164;
/// A "known 0" LLR for shortened bits.
const LLR_INFINITY: f32 = 1.0e6;

/// Reused decode scratch, sized to N, to keep the hot loop allocation-free.
#[derive(Debug)]
struct Scratch {
    llr_n: Vec<f32>,
    y: Vec<f32>,
    u: Vec<u8>,
    x: Vec<u8>,
    sc: Vec<f32>,
}

/// A constructed polar code for a given (K, E).
#[derive(Debug)]
pub struct PolarCode {
    pub n: u32,
    pub big_n: usize,
    pub k: usize,
    pub e: usize,
    /// Information-bit positions in the length-N input, ascending.
    pub info_set: Vec<usize>,
    /// Per-position frozen flag, length N.
    pub frozen: Vec<bool>,
    scratch: std::cell::RefCell<Scratch>,
}

impl PolarCode {
    /// Construct for downlink (nMax = 9). `k` includes the 24 CRC bits.
    pub fn new_downlink(k: usize, e: usize) -> Self {
        assert!((36..=164).contains(&k), "DCI K out of range: {k}");
        let (n, big_n) = code_size(k, e);
        let info_set = build_info_set(n, big_n, k, e);
        let mut frozen = vec![true; big_n];
        for &p in &info_set {
            frozen[p] = false;
        }
        PolarCode {
            n,
            big_n,
            k,
            e,
            info_set,
            frozen,
            scratch: std::cell::RefCell::new(Scratch {
                llr_n: vec![0.0; big_n],
                y: vec![0.0; big_n],
                u: vec![0; big_n],
                x: vec![0; big_n],
                sc: vec![0.0; big_n],
            }),
        }
    }

    /// Full receive path: rate-dematch E LLRs and SC-decode to the K information
    /// bits `c_prime` (still interleaved). Allocation-free but for the K-length
    /// result; reuses internal scratch across calls.
    pub fn decode(&self, llr_e: &[f32]) -> Vec<u8> {
        assert_eq!(llr_e.len(), self.e);
        let mut s = self.scratch.borrow_mut();
        let Scratch { llr_n, y, u, x, sc } = &mut *s;
        let n = self.big_n;
        let e = self.e;
        let k = self.k;
        // Rate-dematch: reconstruct the sub-block-interleaved LLRs `y`, then
        // de-interleave into `llr_n` (natural order).
        y[..n].fill(0.0);
        if e >= n {
            for kk in 0..e {
                y[kk % n] += llr_e[kk];
            }
        } else if 16 * k <= 7 * e {
            y[(n - e)..n].copy_from_slice(&llr_e[..e]);
        } else {
            y[..e].copy_from_slice(&llr_e[..e]);
            y[e..n].fill(LLR_INFINITY);
        }
        let blk = blk_interleaver(self.n);
        for j in 0..n {
            llr_n[blk[j] as usize] = y[j];
        }
        // SC decode.
        sc_rec(llr_n, &self.frozen, u, x, sc);
        self.info_set.iter().map(|&p| u[p]).collect()
    }

    /// Encode `message` (K bits, already CRC-attached and interleaved is NOT
    /// done here) — this takes the *interleaved* K bits `c_prime`, allocates,
    /// transforms and rate matches to E bits. Used for encoder validation.
    pub fn encode_from_cprime(&self, c_prime: &[u8]) -> Vec<u8> {
        assert_eq!(c_prime.len(), self.k);
        // Allocate into the length-N input at the information positions.
        let mut u = vec![0u8; self.big_n];
        for (i, &pos) in self.info_set.iter().enumerate() {
            u[pos] = c_prime[i];
        }
        // Polar transform (natural order).
        let d = polar_transform(&u);
        // Rate match: sub-block interleave then bit selection.
        self.rate_match(&d)
    }

    fn rate_match(&self, d: &[u8]) -> Vec<u8> {
        let blk = blk_interleaver(self.n);
        let n = self.big_n;
        let e = self.e;
        let k = self.k;
        let mut y = vec![0u8; n];
        for j in 0..n {
            y[j] = d[blk[j] as usize];
        }
        if e >= n {
            let mut out = vec![0u8; e];
            for kk in 0..e {
                out[kk] = y[kk % n];
            }
            out
        } else if 16 * k <= 7 * e {
            // Puncturing: drop the first N-E.
            y[(n - e)..n].to_vec()
        } else {
            // Shortening: drop the last N-E.
            y[0..e].to_vec()
        }
    }

}

/// TS 38.212 §5.3.1 codeword-size determination (ocudu `set_code_params`,
/// nMax = 9, nPC = 0).
fn code_size(k: usize, e: usize) -> (u32, usize) {
    // e_ceil = smallest e with 2^e >= E.
    let mut e_exp = 1u32;
    while (1usize << e_exp) < e {
        e_exp += 1;
    }
    let n1 = if 8 * e <= 9 * (1usize << (e_exp - 1)) && 16 * k < 9 * e {
        e_exp - 1
    } else {
        e_exp
    };
    // k_ceil = smallest k with 2^k >= K.
    let mut k_exp = 0u32;
    while (1usize << k_exp) < k {
        k_exp += 1;
    }
    let n2 = k_exp + 3;
    let mut n = n1.min(n2).min(9);
    if n < 5 {
        n = 5;
    }
    (n, 1usize << n)
}

/// Build the information-bit index set (K most reliable positions, minus those
/// frozen by puncturing/shortening), ascending — ocudu `polar_code_impl::set`.
fn build_info_set(n: u32, big_n: usize, k: usize, e: usize) -> Vec<usize> {
    let mother = mother_code(n);
    let mut k_set: Vec<usize> = if big_n > e {
        let blk = blk_interleaver(n);
        let tmp_f_size = big_n - e;
        let n_th = 3 * big_n / 4;
        let (t, f_set): (usize, Vec<u16>) = if 16 * k <= 7 * e {
            // Puncturing.
            let t = if e >= n_th {
                n_th - (e >> 1) - 1
            } else {
                9 * big_n / 16 - (e >> 2)
            };
            (t, blk[0..tmp_f_size].to_vec())
        } else {
            // Shortening.
            (0, blk[e..e + tmp_f_size].to_vec())
        };
        // setdiff_stable: keep x from mother where NOT (x <= T or x in F_set).
        let f_lookup: std::collections::HashSet<u16> = f_set.into_iter().collect();
        let kept: Vec<usize> = mother
            .iter()
            .filter(|&&x| !((x as usize) <= t || f_lookup.contains(&x)))
            .map(|&x| x as usize)
            .collect();
        // Take the last K (most reliable).
        kept[kept.len() - k..].to_vec()
    } else {
        // No puncturing/shortening: the K most reliable.
        mother[mother.len() - k..].iter().map(|&x| x as usize).collect()
    };
    k_set.sort_unstable();
    k_set
}

/// The polar transform x = u·G_N in natural order (kernel [[1,1],[0,1]]),
/// exactly ocudu's recursive `stage_function`.
pub fn polar_transform(u: &[u8]) -> Vec<u8> {
    let n = u.len();
    let mut x = u.to_vec();
    let mut stage = 1usize;
    while stage < n {
        let m = stage << 1;
        let mut base = 0;
        while base < n {
            for i in 0..stage {
                x[base + i] ^= x[base + i + stage];
            }
            base += m;
        }
        stage = m;
    }
    x
}

/// §5.3.1.1 interleaving of the K CRC-attached bits. `tx`: c → c'. `!tx`: c' → c.
pub fn interleave(input: &[u8], tx: bool) -> Vec<u8> {
    let k = input.len();
    let mut out = vec![0u8; k];
    let mut idx = 0usize;
    for &p in INTERLEAVER_PATTERN.iter() {
        let p = p as usize;
        if p >= K_MAX_IL - k {
            let pi_k = p - (K_MAX_IL - k);
            if tx {
                out[idx] = input[pi_k];
            } else {
                out[pi_k] = input[idx];
            }
            idx += 1;
        }
    }
    out
}

/// Allocation-free successive-cancellation decode of the natural-order
/// transform. `l` is read-only LLRs of length m; `u` receives the decoded input
/// bits, `x` the re-encoded partial sums; `scratch` (≥ m) holds child LLRs.
fn sc_rec(l: &[f32], frozen: &[bool], u: &mut [u8], x: &mut [u8], scratch: &mut [f32]) {
    let m = l.len();
    if m == 1 {
        let b = if !frozen[0] && l[0] < 0.0 { 1 } else { 0 };
        u[0] = b;
        x[0] = b;
        return;
    }
    let half = m / 2;
    let (sc_now, sc_rest) = scratch.split_at_mut(half);
    let (u_lo, u_hi) = u.split_at_mut(half);
    let (x_lo, x_hi) = x.split_at_mut(half);

    // f step: a-branch LLRs.
    for i in 0..half {
        sc_now[i] = boxplus(l[i], l[half + i]);
    }
    sc_rec(sc_now, &frozen[0..half], u_lo, x_lo, sc_rest);

    // g step: b-branch LLRs, using the a-branch partial sums (now in x_lo).
    for i in 0..half {
        let s = if x_lo[i] == 1 { -1.0 } else { 1.0 };
        sc_now[i] = l[half + i] + s * l[i];
    }
    sc_rec(sc_now, &frozen[half..m], u_hi, x_hi, sc_rest);

    // Re-encode: x_lo = a ⊕ b, x_hi = b (already in place).
    for i in 0..half {
        x_lo[i] ^= x_hi[i];
    }
}

#[inline]
fn boxplus(a: f32, b: f32) -> f32 {
    let sign = a.signum() * b.signum();
    sign * a.abs().min(b.abs())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Encode → (perfect channel) → decode recovers the K information bits, for
    // a spread of (K, E) that exercises puncturing, shortening and repetition.
    fn roundtrip(k: usize, e: usize) {
        let code = PolarCode::new_downlink(k, e);
        // Deterministic pseudo-random message.
        let mut c_prime = vec![0u8; k];
        let mut s = 0x2545F491u32;
        for b in c_prime.iter_mut() {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            *b = ((s >> 24) & 1) as u8;
        }
        let f = code.encode_from_cprime(&c_prime);
        assert_eq!(f.len(), e);
        // Map bits to clean LLRs: bit 0 → +, bit 1 → −.
        let llr: Vec<f32> = f.iter().map(|&b| if b == 1 { -4.0 } else { 4.0 }).collect();
        let decoded = code.decode(&llr);
        assert_eq!(decoded, c_prime, "K={k} E={e}");
    }

    #[test]
    fn roundtrip_repetition() {
        roundtrip(40, 600); // E > N
    }

    #[test]
    fn roundtrip_shortening() {
        roundtrip(140, 200); // 16K > 7E
    }

    #[test]
    fn roundtrip_puncturing() {
        roundtrip(40, 200); // 16K <= 7E
    }

    #[test]
    fn roundtrip_various() {
        for &(k, e) in &[(41, 108), (57, 216), (40, 432), (100, 864), (164, 1728)] {
            roundtrip(k, e);
        }
    }
}
