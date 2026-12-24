//! PDCCH: from a resource grid to a decoded DCI, and the RNTI it is scrambled
//! with — recovered from the CRC, never supplied.
//!
//! Geometry (TS 38.211 §7.3.2): a REG is one RB in one symbol; a CCE is six
//! REGs; within each REG subcarriers 1,5,9 carry DM-RS and the other nine carry
//! data. Coded bits are written symbol-major, ascending PRB, ascending
//! subcarrier — the order they are read back here.
//!
//! The decode chain inverts ocudu's transmitter: LS channel estimate from the
//! DM-RS, equalize, QPSK soft-demap, descramble (Gold, c_init=(n_rnti<<16)+n_id),
//! polar rate-dematch + SC decode, deallocate, de-interleave, then CRC24C. The
//! RNTI falls out of the CRC as received ⊕ recomputed over the low 16 bits.

use num_complex::Complex32;
use std::f32::consts::FRAC_1_SQRT_2;

use crate::crc::{crc_bits, CRC24C};
use crate::dci::{parse_dci_1_0, Dci10Layout};
use crate::gold::sequence;
use crate::ofdm::Grid;
use crate::polar::{interleave, PolarCode};

const NRE_PER_RB: usize = 12;
const NOF_REG_PER_CCE: usize = 6;
const DMRS_OFFSETS: [usize; 3] = [1, 5, 9];
/// Data subcarriers within an RB: everything except k%4==1.
const DATA_OFFSETS: [usize; 9] = [0, 2, 3, 4, 6, 7, 8, 10, 11];
const CRC_LEN: usize = 24;

/// The CCE-to-REG mapping of a CORESET (TS 38.211 §7.3.2.2).
#[derive(Debug, Clone)]
pub enum CceMapping {
    NonInterleaved,
    Interleaved { reg_bundle_size: usize, interleaver_size: usize },
    /// CORESET#0: interleaved with L=6, R=2, n_shift = PCI, PRB from REG/N_symb.
    Coreset0,
}

/// A CORESET and its scrambling identities, as a receiver hypothesises them.
#[derive(Debug, Clone)]
pub struct Coreset {
    pub bwp_start_rb: usize,
    pub bwp_size_rb: usize,
    pub start_symbol: usize,
    pub duration: usize,
    pub mapping: CceMapping,
    pub shift_index: usize,
    /// One bit per group of six RBs (TS 38.331 frequencyDomainResources).
    pub freq_resources: Vec<u8>,
    pub n_id_dmrs: u32,
    pub n_id_data: u32,
    pub n_rnti: u32,
}

impl Coreset {
    /// A full-band CORESET over `bwp_size_rb`, the common case for a receiver
    /// that knows only the carrier.
    #[allow(clippy::too_many_arguments)]
    pub fn full_band(
        bwp_start_rb: usize,
        bwp_size_rb: usize,
        start_symbol: usize,
        duration: usize,
        mapping: CceMapping,
        shift_index: usize,
        n_id_dmrs: u32,
        n_id_data: u32,
        n_rnti: u32,
    ) -> Self {
        let freq = vec![1u8; bwp_size_rb / 6];
        Self::with_freq(
            bwp_start_rb, bwp_size_rb, start_symbol, duration, mapping, shift_index, freq, n_id_dmrs,
            n_id_data, n_rnti,
        )
    }

    /// A CORESET with an explicit `frequencyDomainResources` bitmap (one bit per
    /// 6-RB group), so it can be partial-band, not just full-band.
    #[allow(clippy::too_many_arguments)]
    pub fn with_freq(
        bwp_start_rb: usize,
        bwp_size_rb: usize,
        start_symbol: usize,
        duration: usize,
        mapping: CceMapping,
        shift_index: usize,
        freq_resources: Vec<u8>,
        n_id_dmrs: u32,
        n_id_data: u32,
        n_rnti: u32,
    ) -> Self {
        Coreset {
            bwp_start_rb,
            bwp_size_rb,
            start_symbol,
            duration,
            mapping,
            shift_index,
            freq_resources,
            n_id_dmrs,
            n_id_data,
            n_rnti,
        }
    }

    /// Resource block the DM-RS sequence counts from, TS 38.211 §7.4.1.3.2: the
    /// CORESET's own first for CORESET#0, common resource block 0 otherwise.
    fn dmrs_ref_crb(&self) -> usize {
        match self.mapping {
            CceMapping::Coreset0 => self.bwp_start_rb,
            _ => 0,
        }
    }

    fn nof_rb(&self) -> usize {
        match self.mapping {
            CceMapping::Coreset0 => self.bwp_size_rb,
            _ => 6 * self.freq_resources.iter().filter(|&&b| b != 0).count(),
        }
    }

    /// N_CCE, the number of control channel elements.
    pub fn nof_cce(&self) -> usize {
        self.nof_rb() * self.duration / NOF_REG_PER_CCE
    }

    /// The PRBs one candidate (aggregation level, first CCE) occupies, ocudu's
    /// `cce_to_prb_mapping_*`.
    pub fn candidate_prbs(&self, al: usize, cce: usize) -> Vec<usize> {
        match &self.mapping {
            CceMapping::NonInterleaved => {
                let regs = cce_to_reg_non_interleaved(al, cce);
                reg_to_prb_other(self.bwp_start_rb, &self.freq_resources, self.duration, &regs)
            }
            CceMapping::Interleaved { reg_bundle_size, interleaver_size } => {
                let n_rb = self.freq_resources.iter().filter(|&&b| b != 0).count() * 6;
                let regs = cce_to_reg_interleaved(
                    n_rb,
                    self.duration,
                    *reg_bundle_size,
                    *interleaver_size,
                    self.shift_index,
                    al,
                    cce,
                );
                reg_to_prb_other(self.bwp_start_rb, &self.freq_resources, self.duration, &regs)
            }
            CceMapping::Coreset0 => {
                let regs = cce_to_reg_interleaved(
                    self.bwp_size_rb,
                    self.duration,
                    6,
                    2,
                    self.shift_index,
                    al,
                    cce,
                );
                reg_to_prb_coreset0(self.bwp_start_rb, self.duration, &regs)
            }
        }
    }
}

fn cce_to_reg_non_interleaved(al: usize, cce: usize) -> Vec<u16> {
    let begin = NOF_REG_PER_CCE * cce;
    let end = begin + NOF_REG_PER_CCE * al;
    (begin..end).map(|x| x as u16).collect()
}

fn cce_to_reg_interleaved(
    n_rb_coreset: usize,
    n_symb: usize,
    l: usize,
    r: usize,
    n_shift: usize,
    al: usize,
    cce: usize,
) -> Vec<u16> {
    let n_reg = n_rb_coreset * n_symb;
    let c = n_reg / (l * r);
    let nof_bundle_in_cce = NOF_REG_PER_CCE / l;
    let begin = cce * nof_bundle_in_cce;
    let end = (cce + al) * nof_bundle_in_cce;
    let mut out = Vec::new();
    for bundle in begin..end {
        let rr = bundle % r;
        let cc = bundle / r;
        let dst = (rr * c + cc + n_shift) % (n_reg / l);
        for reg in (dst * l)..((dst + 1) * l) {
            out.push(reg as u16);
        }
    }
    out.sort_unstable();
    out
}

fn reg_to_prb_other(bwp_start: usize, freq_res: &[u8], n_symb: usize, reg_indexes: &[u16]) -> Vec<usize> {
    // Groups of six count from the first multiple of six in the bandwidth part
    // (TS 38.213 §10.1).
    let first_group = bwp_start.next_multiple_of(6);
    let mut result = Vec::new();
    let mut reg_count = 0usize;
    let mut reg_index = 0u32;
    for (g, &bit) in freq_res.iter().enumerate() {
        if bit == 0 {
            continue;
        }
        let begin = g * 6 + first_group;
        for prb in begin..begin + 6 {
            if reg_index == reg_indexes[reg_count] as u32 {
                result.push(prb);
                reg_count += n_symb;
                if reg_count >= reg_indexes.len() {
                    return result;
                }
            }
            reg_index += n_symb as u32;
        }
    }
    result
}

fn reg_to_prb_coreset0(bwp_start: usize, n_symb: usize, reg_indexes: &[u16]) -> Vec<usize> {
    let mut result = Vec::new();
    let mut i = 0;
    while i < reg_indexes.len() {
        result.push(reg_indexes[i] as usize / n_symb + bwp_start);
        i += n_symb;
    }
    result
}

/// Blindly recover the PDCCH DM-RS scrambling identity N_ID (TS 38.211
/// §7.4.1.3.1) when RRC overrides the PCI default. The DM-RS is a known,
/// payload-free QPSK sequence, so — unlike the data scrambling — there is no
/// chicken-and-egg with the RNTI: correlate each candidate N_ID's reference
/// against the received DM-RS REs and take the coherent peak.
///
/// Metric: Σ over RBs of |Σ over the 3 DM-RS REs of y·conj(ref)|, summed across
/// the CORESET symbols. Empty RBs contribute ~0; RBs carrying a PDCCH spike at
/// the true N_ID (in-phase within the RB) and are √3-down at any wrong N_ID.
/// Only RBs whose DM-RS energy clears `energy_floor·(mean energy)` are scored, so
/// the sum is dominated by real control energy.
///
/// Returns `(n_id, confidence)` — confidence is peak/runner-up over a coarse
/// scan; `None` if no clear peak (no PDCCH present, or too weak). The identity is
/// semi-static, so callers run this once at acquisition and cache the result.
pub fn recover_pdcch_dmrs_id(
    grid: &Grid,
    bwp_size_rb: usize,
    symbols: &[usize],
    n_slot: u32,
    id_range: std::ops::Range<u32>,
) -> Option<(u32, f32)> {
    // Gather the received DM-RS REs (subcarriers 1,5,9 per RB) and per-RB energy.
    let n_dm = DMRS_OFFSETS.len();
    let mut rx: Vec<Complex32> = Vec::with_capacity(symbols.len() * bwp_size_rb * n_dm);
    let mut rb_energy = vec![0f32; bwp_size_rb];
    for &sym in symbols {
        for rb in 0..bwp_size_rb {
            for &off in &DMRS_OFFSETS {
                let y = grid.get(sym, rb * NRE_PER_RB + off);
                rb_energy[rb] += y.norm_sqr();
                rx.push(y);
            }
        }
    }
    let mean_e: f32 = rb_energy.iter().sum::<f32>() / bwp_size_rb.max(1) as f32;
    if mean_e <= 0.0 {
        return None;
    }
    // RBs worth scoring: those carrying control energy (≥ 1× the band mean).
    let active: Vec<usize> = (0..bwp_size_rb).filter(|&rb| rb_energy[rb] >= mean_e).collect();
    if active.is_empty() {
        return None;
    }

    let mut best = (0u32, 0f32);
    let mut runner = 0f32;
    for n_id in id_range {
        let mut metric = 0f32;
        for (s, &sym) in symbols.iter().enumerate() {
            let c = sequence(dmrs_c_init(sym, n_slot, n_id), bwp_size_rb * n_dm * 2);
            let base = s * bwp_size_rb * n_dm;
            for &rb in &active {
                let mut acc = Complex32::new(0.0, 0.0);
                for local in 0..n_dm {
                    let m = rb * n_dm + local;
                    let re = FRAC_1_SQRT_2 * (1.0 - 2.0 * c[2 * m] as f32);
                    let im = FRAC_1_SQRT_2 * (1.0 - 2.0 * c[2 * m + 1] as f32);
                    acc += rx[base + m] * Complex32::new(re, -im);
                }
                metric += acc.norm();
            }
        }
        if metric > best.1 {
            runner = best.1;
            best = (n_id, metric);
        } else if metric > runner {
            runner = metric;
        }
    }
    if best.1 <= 0.0 {
        return None;
    }
    let confidence = if runner > 0.0 { best.1 / runner } else { f32::INFINITY };
    Some((best.0, confidence))
}

/// PDCCH DM-RS c_init for a symbol, TS 38.211 §7.4.1.3.1.
pub fn dmrs_c_init(symbol: usize, n_slot: u32, n_id: u32) -> u32 {
    let sym = symbol as u64;
    let n_slot = n_slot as u64;
    let n_id = n_id as u64;
    (((14 * n_slot + sym + 1) * (2 * n_id + 1) * (1u64 << 17) + 2 * n_id) % (1u64 << 31)) as u32
}

/// A decoded DCI: what a blind PDCCH decode recovers at one candidate location.
#[derive(Debug, Clone)]
pub struct DciHit {
    pub rnti: u16,
    pub aggregation_level: usize,
    pub cce_index: usize,
    /// The DCI payload bits (A bits, MSB first), CRC stripped.
    pub payload: Vec<u8>,
}

/// Per-slot precomputed state shared across every candidate decode: the DM-RS
/// reference and the descrambling sequence (both constant across candidates for
/// a fixed cell), and a cache of polar codes by (K, E). Building this once and
/// reusing it is what makes a full brute-force sweep affordable.
pub struct PdcchCtx {
    /// DM-RS reference per symbol, `3 * (blocks past the reference point) + local`.
    dmrs_by_symbol: std::collections::HashMap<usize, Vec<Complex32>>,
    /// Descrambling Gold sequence for the cell (length = max E needed).
    descramble: Vec<u8>,
    polar_cache: std::cell::RefCell<std::collections::HashMap<(usize, usize), PolarCode>>,
}

impl PdcchCtx {
    /// Precompute for a slot: `symbols` are the OFDM symbols any candidate might
    /// use, `n_rb` the carrier width, `max_e` the largest coded length.
    pub fn new(
        n_slot: u32,
        n_id_dmrs: u32,
        n_id_data: u32,
        n_rnti: u32,
        symbols: &[usize],
        n_rb: usize,
        max_e: usize,
    ) -> Self {
        let mut dmrs_by_symbol = std::collections::HashMap::new();
        for &sym in symbols {
            let c_init = dmrs_c_init(sym, n_slot, n_id_dmrs);
            let c = sequence(c_init, n_rb * DMRS_OFFSETS.len() * 2);
            let mut refs = Vec::with_capacity(n_rb * DMRS_OFFSETS.len());
            for m in 0..n_rb * DMRS_OFFSETS.len() {
                let re = FRAC_1_SQRT_2 * (1.0 - 2.0 * c[2 * m] as f32);
                let im = FRAC_1_SQRT_2 * (1.0 - 2.0 * c[2 * m + 1] as f32);
                refs.push(Complex32::new(re, im));
            }
            dmrs_by_symbol.insert(sym, refs);
        }
        let c_init = ((n_rnti << 16) + n_id_data) % (1 << 31);
        let descramble = sequence(c_init, max_e);
        PdcchCtx {
            dmrs_by_symbol,
            descramble,
            polar_cache: std::cell::RefCell::new(std::collections::HashMap::new()),
        }
    }

    fn with_polar<R>(&self, k: usize, e: usize, f: impl FnOnce(&PolarCode) -> R) -> R {
        let mut cache = self.polar_cache.borrow_mut();
        let code = cache
            .entry((k, e))
            .or_insert_with(|| PolarCode::new_downlink(k, e));
        f(code)
    }
}

/// Channel-estimate and equalize one candidate location into its pre-descramble
/// LLRs. This part is independent of the data-scrambling n_RNTI, so a brute-force
/// over n_RNTI computes it once. `None` if the location is off the CORESET.
fn candidate_llrs(grid: &Grid, ctx: &PdcchCtx, coreset: &Coreset, al: usize, cce: usize) -> Option<Vec<f32>> {
    if cce + al > coreset.nof_cce() {
        return None;
    }
    let prbs = coreset.candidate_prbs(al, cce);
    if prbs.len() != al * NOF_REG_PER_CCE / coreset.duration {
        return None;
    }
    let e = al * 108;
    let ref_crb = coreset.dmrs_ref_crb();
    let mut llrs = vec![0f32; e];
    let mut i = 0usize;
    for sym in coreset.start_symbol..coreset.start_symbol + coreset.duration {
        let refs = &ctx.dmrs_by_symbol[&sym];
        for &prb in &prbs {
            // Channel = mean of the three DM-RS estimates in this RB.
            let mut h = Complex32::new(0.0, 0.0);
            for (local, &k) in DMRS_OFFSETS.iter().enumerate() {
                h += grid.get(sym, prb * NRE_PER_RB + k) / refs[(prb - ref_crb) * DMRS_OFFSETS.len() + local];
            }
            h /= DMRS_OFFSETS.len() as f32;
            let inv = if h.norm() > 0.0 { Complex32::new(1.0, 0.0) / h } else { Complex32::new(0.0, 0.0) };
            for &k in &DATA_OFFSETS {
                let z = grid.get(sym, prb * NRE_PER_RB + k) * inv;
                llrs[2 * i] = z.re;
                llrs[2 * i + 1] = z.im;
                i += 1;
            }
        }
    }
    Some(llrs)
}

/// Polar-decode already-descrambled LLRs and recover the RNTI from the CRC24C
/// parity. `Some` only when the eight unmasked CRC bits agree (the 2⁻⁸ gate).
fn finish_dci(llrs: &[f32], ctx: &PdcchCtx, payload_bits: usize, al: usize, cce: usize) -> Option<DciHit> {
    let e = llrs.len();
    let k = payload_bits + CRC_LEN;
    if !(36..=164).contains(&k) {
        return None;
    }
    let c_prime = ctx.with_polar(k, e, |code| code.decode(llrs));
    let c = interleave(&c_prime, false); // [payload | CRC]
    let (payload, crc) = c.split_at(payload_bits);
    let mut crc_input = vec![1u8; CRC_LEN];
    crc_input.extend_from_slice(payload);
    let checksum = crc_bits(&crc_input, CRC24C);
    let xor = checksum ^ bits_to_u32(crc);
    if xor >> 16 != 0 {
        return None; // the eight unmasked CRC bits disagree
    }
    Some(DciHit { rnti: (xor & 0xffff) as u16, aggregation_level: al, cce_index: cce, payload: payload.to_vec() })
}

/// Decode one candidate using precomputed slot context. `Some` only when the
/// CRC checks out; the RNTI is then recovered from it.
pub fn decode_candidate_ctx(
    grid: &Grid,
    ctx: &PdcchCtx,
    coreset: &Coreset,
    al: usize,
    cce: usize,
    payload_bits: usize,
) -> Option<DciHit> {
    let mut llrs = candidate_llrs(grid, ctx, coreset, al, cce)?;
    // Descramble with the cached cell sequence (TS 38.211 §7.3.2.3).
    for (l, &c) in llrs.iter_mut().zip(ctx.descramble.iter()) {
        if c == 1 {
            *l = -*l;
        }
    }
    finish_dci(&llrs, ctx, payload_bits, al, cce)
}

/// AL-aligned candidate locations of a CORESET whose DM-RS carries clear energy,
/// most-energetic first — where a PDCCH likely sits. Used to bound the expensive
/// n_RNTI brute force to real control energy. `floor` is the multiple of the
/// per-RE band mean a location's mean DM-RS energy must clear.
pub fn energy_locations(
    grid: &Grid,
    coreset: &Coreset,
    als: &[usize],
    floor: f32,
    max: usize,
) -> Vec<(usize, usize)> {
    let symbols: Vec<usize> = (coreset.start_symbol..coreset.start_symbol + coreset.duration).collect();
    let nof_cce = coreset.nof_cce();
    if nof_cce == 0 {
        return Vec::new();
    }
    // Mean DM-RS energy of each single CCE.
    let mut cce_energy = vec![0f32; nof_cce];
    for (cce, e) in cce_energy.iter_mut().enumerate() {
        let prbs = coreset.candidate_prbs(1, cce);
        let (mut acc, mut n) = (0.0f32, 0u32);
        for &sym in &symbols {
            for &prb in &prbs {
                for &k in &DMRS_OFFSETS {
                    acc += grid.get(sym, prb * NRE_PER_RB + k).norm_sqr();
                    n += 1;
                }
            }
        }
        *e = acc / n.max(1) as f32;
    }
    let band_mean = cce_energy.iter().sum::<f32>() / nof_cce as f32;
    let hot: Vec<bool> = cce_energy.iter().map(|&e| e >= floor * band_mean).collect();

    // Greedily claim each PDCCH's true (AL, CCE): the largest aggregation level
    // whose every (AL-aligned, unclaimed) CCE is hot. A real AL-a PDCCH fills all
    // a CCEs uniformly; a larger hypothesis would include empty (cold) CCEs.
    let mut claimed = vec![false; nof_cce];
    let mut out = Vec::new();
    let mut als_desc: Vec<usize> = als.to_vec();
    als_desc.sort_unstable_by(|a, b| b.cmp(a));
    for &al in &als_desc {
        if al == 0 || al > nof_cce {
            continue;
        }
        let mut cce = 0;
        while cce + al <= nof_cce {
            if (cce..cce + al).all(|c| hot[c] && !claimed[c]) {
                out.push((al, cce));
                for c in cce..cce + al {
                    claimed[c] = true;
                }
                if out.len() >= max {
                    return out;
                }
            }
            cce += al;
        }
    }
    out
}

/// Resolve the PDCCH **data** scrambling for a UE-specific search space, where
/// c_init = (n_RNTI·2¹⁶ + n_ID) mod 2³¹ with n_RNTI = C-RNTI (TS 38.211 §7.3.2.3)
/// — the value being recovered. Unlike a common search space (n_RNTI = 0), the
/// descramble itself depends on the RNTI, a chicken-and-egg.
///
/// Resolved by brute-force at one candidate location: the expensive channel
/// estimate is shared across all hypotheses, and only the *self-consistent* one
/// survives — the RNTI the CRC parity yields must equal the n_RNTI used to
/// descramble. A wrong n_RNTI corrupts the LLRs, so the polar decode fails the
/// 8-bit gate (or, on the 2⁻⁸ chance it passes, yields a different RNTI). `n_ID`
/// (= `coreset.n_id_data`, the recovered DM-RS scrambling id for a UE CORESET) is
/// known. This is a deep-acquisition step, run once per UE and then cached.
pub fn recover_data_rnti(
    grid: &Grid,
    ctx: &PdcchCtx,
    coreset: &Coreset,
    al: usize,
    cce: usize,
    payload_bits: usize,
    rnti_range: std::ops::Range<u32>,
) -> Option<DciHit> {
    let llrs0 = candidate_llrs(grid, ctx, coreset, al, cce)?;
    let e = llrs0.len();
    let mut llrs = vec![0f32; e];
    for n_rnti in rnti_range {
        let c_init = ((n_rnti << 16) + coreset.n_id_data) % (1 << 31);
        let seq = sequence(c_init, e);
        for (l, (&l0, &c)) in llrs.iter_mut().zip(llrs0.iter().zip(seq.iter())) {
            *l = if c == 1 { -l0 } else { l0 };
        }
        if let Some(hit) = finish_dci(&llrs, ctx, payload_bits, al, cce) {
            if hit.rnti as u32 == n_rnti {
                return Some(hit);
            }
        }
    }
    None
}

/// Try to read a DCI out of one candidate location (standalone: builds a
/// one-shot context). Returns `Some` only when the CRC checks out.
pub fn decode_candidate(
    grid: &Grid,
    coreset: &Coreset,
    al: usize,
    cce: usize,
    payload_bits: usize,
    n_slot: u32,
) -> Option<DciHit> {
    let symbols: Vec<usize> = (coreset.start_symbol..coreset.start_symbol + coreset.duration).collect();
    let n_rb = coreset.bwp_start_rb + coreset.bwp_size_rb;
    let ctx = PdcchCtx::new(
        n_slot,
        coreset.n_id_dmrs,
        coreset.n_id_data,
        coreset.n_rnti,
        &symbols,
        n_rb,
        al * 108,
    );
    decode_candidate_ctx(grid, ctx_ref(&ctx), coreset, al, cce, payload_bits)
}

fn ctx_ref(ctx: &PdcchCtx) -> &PdcchCtx {
    ctx
}

fn bits_to_u32(bits: &[u8]) -> u32 {
    let mut v = 0u32;
    for &b in bits {
        v = (v << 1) | (b as u32 & 1);
    }
    v
}

/// What a blind decoder is allowed to know (a gNB RU's own cell parameters) and
/// the hypothesis space it sweeps. Nothing here is per-transmission ground
/// truth: the RNTI is recovered from the CRC, and locations are enumerated.
#[derive(Debug, Clone)]
pub struct BlindSearch {
    pub bwp_start_rb: usize,
    pub bwp_size_rb: usize,
    /// CORESET start symbols to try — a UE-specific CORESET need not start at
    /// symbol 0 (TS 38.211 §7.3.2.2).
    pub start_symbols: Vec<usize>,
    /// CORESET durations to try (symbols).
    pub durations: Vec<usize>,
    /// CCE-to-REG mappings to try — a blind decoder does not know whether the
    /// CORESET is non-interleaved or interleaved (e.g. CORESET#0), so it sweeps.
    pub mappings: Vec<CceMapping>,
    /// CORESET `frequencyDomainResources` bitmaps to try (one bit per 6-RB
    /// group). A full-band CORESET is `[1; bwp_size/6]`; a partial-band one sets
    /// only the active groups. An empty list means "full band".
    pub freq_configs: Vec<Vec<u8>>,
    /// n_shift for the interleaved mappings (PCI for CORESET#0).
    pub shift_index: usize,
    /// Aggregation levels to try.
    pub aggregation_levels: Vec<usize>,
    /// DCI payload sizes (A, CRC excluded) to try.
    pub payload_sizes: Vec<usize>,
    /// Scrambling identities the RU knows for its cell (PCI-derived).
    pub n_id_dmrs: u32,
    pub n_id_data: u32,
    pub n_rnti: u32,
    /// Hypothesised UE-specific search spaces for the RNTI↔location cross-check
    /// (TS 38.213 §10.1). A recovered RNTI is kept if it hashes to the found CCE
    /// under ANY hypothesis. Empty disables the check (keep every CRC pass). A
    /// blind decoder that does not know the cell's config must sweep all
    /// (A_p, M); the more it sweeps, the weaker the filter.
    pub search_space: Vec<SearchSpaceHypothesis>,
    /// Reject a CRC-passing candidate whose DCI content is not a legal format
    /// 1_0 (bad format identifier, RIV out of range or off the BWP, reserved
    /// MCS/TDRA). Applied only to candidates of the 1_0 size for the BWP. Cuts
    /// false alarms and avoids wasted PDSCH decodes.
    pub check_dci_legality: bool,
    /// Format 1_0 is two bits longer there.
    pub shared_spectrum: bool,
}

/// The search-space parameters a blind decoder hypothesises in order to cross-
/// check that a recovered RNTI actually hashes to the location it was found at.
#[derive(Debug, Clone)]
pub struct SearchSpaceHypothesis {
    /// A_p — the coefficient for the search-space set (39827/39829/39839).
    pub a: u64,
    /// Number of monitored candidates per aggregation level.
    pub nof_candidates: usize,
}

const SS_D: u64 = 65537;

/// Y_{p,n} for a UE-specific search space, TS 38.213 §10.1.
fn ss_y(rnti: u32, slot: u32, a: u64) -> u64 {
    let mut y = (rnti as u64) % SS_D; // Y_{p,-1} = n_RNTI
    for _ in 0..=slot {
        y = (a * y) % SS_D;
    }
    y
}

/// Whether `cce` is one of the candidate first-CCEs this RNTI hashes to at
/// aggregation level `al`, under the hypothesised search space.
fn hashes_to_location(
    rnti: u32,
    slot: u32,
    al: usize,
    cce: usize,
    n_cce: usize,
    hyp: &SearchSpaceHypothesis,
) -> bool {
    if cce % al != 0 {
        return false;
    }
    let q = n_cce / al;
    if q == 0 {
        return false;
    }
    let y = ss_y(rnti, slot, hyp.a);
    let m = hyp.nof_candidates.max(1);
    (0..m).any(|i| {
        let pos = (y + (i * n_cce / (al * m)) as u64) % q as u64;
        al * pos as usize == cce
    })
}

/// Brute-force every candidate location and DCI size, keeping CRC-passing hits.
/// Returns the hits and the number of candidate decodes attempted (the cost).
///
/// This is the real-time hot loop: one polar decode per (duration, AL, CCE,
/// size). The CRC is the only discriminator — a wrong location or size yields
/// random bits and fails, so survivors are real DCIs with recovered RNTIs.
pub fn blind_search(grid: &Grid, search: &BlindSearch, n_slot: u32) -> (Vec<DciHit>, usize) {
    let mut hits = Vec::new();
    let mut attempts = 0usize;
    for freq in freq_configs(search) {
        for &start in &search.start_symbols {
            for &duration in &search.durations {
                for mapping in &search.mappings {
                    let (h, a) = search_one(grid, search, n_slot, &freq, start, duration, mapping);
                    hits.extend(h);
                    attempts += a;
                }
            }
        }
    }
    (hits, attempts)
}

/// The CORESET frequency bitmaps to sweep — the configured ones, or full-band
/// when none are given.
fn freq_configs(search: &BlindSearch) -> Vec<Vec<u8>> {
    if search.freq_configs.is_empty() {
        vec![vec![1u8; search.bwp_size_rb / 6]]
    } else {
        search.freq_configs.clone()
    }
}

/// Parallel `blind_search`: the independent `(duration, mapping)` CORESET
/// hypotheses are swept concurrently across rayon's pool (each builds its own
/// per-CORESET context, so nothing is shared mutably). Same result as the
/// sequential sweep — just faster on a multi-core host, which is what keeps the
/// per-slot decode inside its budget.
pub fn blind_search_parallel(grid: &Grid, search: &BlindSearch, n_slot: u32) -> (Vec<DciHit>, usize) {
    use rayon::prelude::*;
    let freqs = freq_configs(search);
    let work: Vec<(&Vec<u8>, usize, usize, &CceMapping)> = freqs
        .iter()
        .flat_map(|f| {
            search.start_symbols.iter().flat_map(move |&s| {
                search
                    .durations
                    .iter()
                    .flat_map(move |&d| search.mappings.iter().map(move |m| (f, s, d, m)))
            })
        })
        .collect();
    let parts: Vec<(Vec<DciHit>, usize)> = work
        .par_iter()
        .map(|(f, s, d, m)| search_one(grid, search, n_slot, f, *s, *d, m))
        .collect();
    let mut hits = Vec::new();
    let mut attempts = 0usize;
    for (h, a) in parts {
        hits.extend(h);
        attempts += a;
    }
    (hits, attempts)
}

/// A detector-free candidate location for the guided search: a CORESET
/// hypothesis plus one AL-aligned first CCE. This is what the neural detector's
/// ranked proposals project to (via `RegionProposal::to_guided`), keeping
/// `pdcch` independent of the `detector` module (no dependency cycle).
#[derive(Debug, Clone)]
pub struct GuidedCandidate {
    pub start_symbol: usize,
    pub duration: usize,
    pub mapping: CceMapping,
    /// CORESET frequency bitmap (one bit per 6-RB group); empty = full band.
    pub freq: Vec<u8>,
    pub aggregation_level: usize,
    pub cce_index: usize,
}

/// A dedup/ordering key for one concrete decode attempt.
type CandKey = (usize, usize, u64, u64, usize, usize, usize);

fn mapping_key(m: &CceMapping) -> u64 {
    match m {
        CceMapping::NonInterleaved => 0,
        CceMapping::Interleaved { reg_bundle_size, interleaver_size } => {
            1 + ((*reg_bundle_size as u64) << 8) + ((*interleaver_size as u64) << 16)
        }
        CceMapping::Coreset0 => 2,
    }
}

fn freq_key(freq: &[u8]) -> u64 {
    let mut h = 1469598103934665603u64; // FNV-1a
    for &b in freq {
        h ^= b as u64;
        h = h.wrapping_mul(1099511628211);
    }
    h
}

/// Guided, budgeted blind search with a brute-force fallback.
///
/// Decodes the detector's `ordered` proposals **first** (highest score first, as
/// the caller sorted them), then — if `fallback` and the budget still permits —
/// sweeps every remaining candidate exactly as `blind_search` would. Every hit
/// passes the identical CRC / `plausible_rnti` / RNTI↔location / DCI-legality
/// gates as the exhaustive sweep, so a guided hit is indistinguishable from a
/// brute-force one.
///
/// **Superset guarantee**: with an unlimited budget and `fallback = true`, every
/// candidate is decoded exactly once, so the hit set equals `blind_search`'s —
/// the detector can only reorder, never remove. A tight budget skips the
/// fallback and yields the speedup. Returns `(hits, attempts)` like the others.
pub fn blind_search_guided(
    grid: &Grid,
    search: &BlindSearch,
    n_slot: u32,
    ordered: &[GuidedCandidate],
    max_attempts: Option<usize>,
    max_micros: Option<u64>,
    fallback: bool,
) -> (Vec<DciHit>, usize) {
    let start_time = std::time::Instant::now();
    let max_al = search.aggregation_levels.iter().copied().max().unwrap_or(16);
    let onezero_size = crate::dci::dci_1_0_size(search.bwp_size_rb, search.shared_spectrum);
    let n_rb_ctx = search.bwp_start_rb + search.bwp_size_rb;

    let mut hits = Vec::new();
    let mut attempts = 0usize;
    let mut tried: std::collections::HashSet<CandKey> = std::collections::HashSet::new();
    // One PdcchCtx per (start_symbol, duration) — independent of freq/mapping.
    let mut ctx_cache: std::collections::HashMap<(usize, usize), PdcchCtx> = Default::default();

    let over_budget = |attempts: usize| -> bool {
        if let Some(m) = max_attempts {
            if attempts >= m {
                return true;
            }
        }
        if let Some(us) = max_micros {
            if start_time.elapsed().as_micros() as u64 >= us {
                return true;
            }
        }
        false
    };

    // --- Priority pass: the detector's proposals, in order. ---
    for cand in ordered {
        let freq = if cand.freq.is_empty() {
            vec![1u8; search.bwp_size_rb / 6]
        } else {
            cand.freq.clone()
        };
        let coreset = Coreset::with_freq(
            search.bwp_start_rb,
            search.bwp_size_rb,
            cand.start_symbol,
            cand.duration,
            cand.mapping.clone(),
            search.shift_index,
            freq.clone(),
            search.n_id_dmrs,
            search.n_id_data,
            search.n_rnti,
        );
        let nof_cce = coreset.nof_cce();
        let al = cand.aggregation_level;
        if al == 0 || al > nof_cce || al * NOF_REG_PER_CCE % cand.duration != 0 {
            continue;
        }
        if cand.cce_index % al != 0 || cand.cce_index + al > nof_cce {
            continue;
        }
        let ctx = ctx_cache.entry((cand.start_symbol, cand.duration)).or_insert_with(|| {
            let symbols: Vec<usize> =
                (cand.start_symbol..cand.start_symbol + cand.duration).collect();
            PdcchCtx::new(
                n_slot, search.n_id_dmrs, search.n_id_data, search.n_rnti, &symbols, n_rb_ctx,
                max_al * 108,
            )
        });
        for &size in &search.payload_sizes {
            if !(36..=164).contains(&(size + CRC_LEN)) {
                continue;
            }
            let key: CandKey = (
                cand.start_symbol,
                cand.duration,
                mapping_key(&cand.mapping),
                freq_key(&freq),
                al,
                cand.cce_index,
                size,
            );
            if !tried.insert(key) {
                continue;
            }
            if over_budget(attempts) {
                return (hits, attempts);
            }
            attempts += 1;
            if let Some(h) =
                gated_decode(grid, ctx, &coreset, search, n_slot, al, cand.cce_index, size, onezero_size)
            {
                hits.push(h);
            }
        }
    }

    // --- Fallback pass: complete the exhaustive sweep, budget permitting. ---
    if fallback && !over_budget(attempts) {
        for freq in freq_configs(search) {
            for &start in &search.start_symbols {
                for &duration in &search.durations {
                    for mapping in &search.mappings {
                        let coreset = Coreset::with_freq(
                            search.bwp_start_rb,
                            search.bwp_size_rb,
                            start,
                            duration,
                            mapping.clone(),
                            search.shift_index,
                            freq.clone(),
                            search.n_id_dmrs,
                            search.n_id_data,
                            search.n_rnti,
                        );
                        let nof_cce = coreset.nof_cce();
                        let ctx = ctx_cache.entry((start, duration)).or_insert_with(|| {
                            let symbols: Vec<usize> = (start..start + duration).collect();
                            PdcchCtx::new(
                                n_slot, search.n_id_dmrs, search.n_id_data, search.n_rnti,
                                &symbols, n_rb_ctx, max_al * 108,
                            )
                        });
                        for &al in &search.aggregation_levels {
                            if al * NOF_REG_PER_CCE % duration != 0 || al > nof_cce {
                                continue;
                            }
                            for cce in (0..=(nof_cce - al)).step_by(al) {
                                for &size in &search.payload_sizes {
                                    if !(36..=164).contains(&(size + CRC_LEN)) {
                                        continue;
                                    }
                                    let key: CandKey = (
                                        start, duration, mapping_key(mapping), freq_key(&freq), al,
                                        cce, size,
                                    );
                                    if !tried.insert(key) {
                                        continue;
                                    }
                                    if over_budget(attempts) {
                                        return (hits, attempts);
                                    }
                                    attempts += 1;
                                    if let Some(h) = gated_decode(
                                        grid, ctx, &coreset, search, n_slot, al, cce, size,
                                        onezero_size,
                                    ) {
                                        hits.push(h);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    (hits, attempts)
}

/// Decode one candidate and apply the same post-CRC gates as `search_one`.
#[allow(clippy::too_many_arguments)]
fn gated_decode(
    grid: &Grid,
    ctx: &PdcchCtx,
    coreset: &Coreset,
    search: &BlindSearch,
    n_slot: u32,
    al: usize,
    cce: usize,
    size: usize,
    onezero_size: usize,
) -> Option<DciHit> {
    let h = decode_candidate_ctx(grid, ctx, coreset, al, cce, size)?;
    if !plausible_rnti(h.rnti) {
        return None;
    }
    let nof_cce = coreset.nof_cce();
    if !search.search_space.is_empty()
        && !search
            .search_space
            .iter()
            .any(|hyp| hashes_to_location(h.rnti as u32, n_slot, al, cce, nof_cce, hyp))
    {
        return None;
    }
    if search.check_dci_legality && size == onezero_size && !is_legal_1_0(&h, search.bwp_size_rb) {
        return None;
    }
    Some(h)
}

/// One CORESET hypothesis (`start_symbol`, `duration`, `mapping`): sweep every
/// AL / CCE / size.
#[allow(clippy::too_many_arguments)]
fn search_one(
    grid: &Grid,
    search: &BlindSearch,
    n_slot: u32,
    freq: &[u8],
    start_symbol: usize,
    duration: usize,
    mapping: &CceMapping,
) -> (Vec<DciHit>, usize) {
    let mut hits = Vec::new();
    let mut attempts = 0usize;
    let max_al = search.aggregation_levels.iter().copied().max().unwrap_or(16);
    let onezero_size = crate::dci::dci_1_0_size(search.bwp_size_rb, search.shared_spectrum);
    {
        {
        let coreset = Coreset::with_freq(
            search.bwp_start_rb,
            search.bwp_size_rb,
            start_symbol,
            duration,
            mapping.clone(),
            search.shift_index,
            freq.to_vec(),
            search.n_id_dmrs,
            search.n_id_data,
            search.n_rnti,
        );
        let nof_cce = coreset.nof_cce();
        // Precompute DM-RS/descramble once for every candidate in this CORESET.
        let symbols: Vec<usize> =
            (start_symbol..start_symbol + duration).collect();
        let ctx = PdcchCtx::new(
            n_slot,
            search.n_id_dmrs,
            search.n_id_data,
            search.n_rnti,
            &symbols,
            search.bwp_start_rb + search.bwp_size_rb,
            max_al * 108,
        );
        for &al in &search.aggregation_levels {
            if al * NOF_REG_PER_CCE % duration != 0 || al > nof_cce {
                continue;
            }
            // A real candidate's first CCE is a multiple of AL (TS 38.213 §10.1),
            // so only AL-aligned offsets are scanned — fewer candidates and no
            // false alarms from misaligned reads.
            for cce in (0..=(nof_cce - al)).step_by(al) {
                for &size in &search.payload_sizes {
                    if !(36..=164).contains(&(size + CRC_LEN)) {
                        continue;
                    }
                    attempts += 1;
                    if let Some(h) = decode_candidate_ctx(grid, &ctx, &coreset, al, cce, size) {
                        if !plausible_rnti(h.rnti) {
                            continue;
                        }
                        // RNTI↔location cross-check: the recovered RNTI must hash
                        // to the CCE it was found at under some hypothesised
                        // search-space config (TS 38.213 §10.1). Rejects spurious
                        // CRC passes whose random RNTI lands elsewhere.
                        if !search.search_space.is_empty()
                            && !search
                                .search_space
                                .iter()
                                .any(|hyp| hashes_to_location(h.rnti as u32, n_slot, al, cce, nof_cce, hyp))
                        {
                            continue;
                        }
                        // DCI content legality: for a 1_0-sized candidate, the
                        // payload must parse as a legal DL fallback DCI. Drops
                        // nonsensical CRC passes before any PDSCH decode.
                        if search.check_dci_legality
                            && size == onezero_size
                            && !is_legal_1_0(&h, search.bwp_size_rb)
                        {
                            continue;
                        }
                        hits.push(h);
                    }
                }
            }
        }
      }
    }
    (hits, attempts)
}

/// Whether a 1_0-sized payload reads as a legal grant in its RNTI's own layout.
fn is_legal_1_0(hit: &DciHit, n_rb: usize) -> bool {
    parse_dci_1_0(&hit.payload, n_rb, Dci10Layout::for_rnti(hit.rnti), 2).is_some()
}

/// A recovered RNTI worth keeping: a C-RNTI (0x0001..=0xFFEF) or a known special
/// RNTI. Uniform-random false alarms mostly land here too, so this only trims
/// the reserved band — real pruning needs PDSCH-CRC confirmation.
fn plausible_rnti(rnti: u16) -> bool {
    (0x0001..=0xffef).contains(&rnti) || matches!(rnti, 0xfffe | 0xffff)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zero_grid(n_rb: usize) -> Grid {
        Grid {
            nof_symbols: 14,
            nof_subc: 12 * n_rb,
            data: vec![num_complex::Complex32::new(0.0, 0.0); 14 * 12 * n_rb],
        }
    }

    fn test_search(n_rb: usize) -> BlindSearch {
        BlindSearch {
            bwp_start_rb: 0,
            bwp_size_rb: n_rb,
            start_symbols: vec![0],
            durations: vec![1, 2],
            mappings: vec![CceMapping::NonInterleaved],
            freq_configs: vec![],
            shift_index: 0,
            aggregation_levels: vec![1, 2, 4],
            payload_sizes: vec![40],
            n_id_dmrs: 1,
            n_id_data: 1,
            n_rnti: 0,
            search_space: vec![],
            check_dci_legality: false,
            shared_spectrum: false,
        }
    }

    fn hit_set(hits: &[DciHit]) -> std::collections::BTreeSet<(u16, usize, usize)> {
        hits.iter().map(|h| (h.rnti, h.aggregation_level, h.cce_index)).collect()
    }

    #[test]
    fn guided_unlimited_fallback_equals_brute_force() {
        // The superset guarantee: unlimited budget + fallback decodes
        // every candidate exactly once, so both the attempt count and the hit set
        // match the exhaustive sweep — the detector can only reorder.
        let grid = zero_grid(24);
        let search = test_search(24);
        let (hb, ab) = blind_search(&grid, &search, 0);

        // No proposals: the fallback alone must reproduce the full sweep.
        let (hg, ag) = blind_search_guided(&grid, &search, 0, &[], None, None, true);
        assert_eq!(ag, ab, "fallback must enumerate the identical candidate space");
        assert_eq!(hit_set(&hg), hit_set(&hb));

        // With some proposals up front: still every candidate once, same totals.
        let props = vec![
            GuidedCandidate { start_symbol: 0, duration: 2, mapping: CceMapping::NonInterleaved, freq: vec![], aggregation_level: 4, cce_index: 0 },
            GuidedCandidate { start_symbol: 0, duration: 1, mapping: CceMapping::NonInterleaved, freq: vec![], aggregation_level: 1, cce_index: 2 },
        ];
        let (hg2, ag2) = blind_search_guided(&grid, &search, 0, &props, None, None, true);
        assert_eq!(ag2, ab, "proposals + fallback must still cover the space once");
        assert_eq!(hit_set(&hg2), hit_set(&hb));
    }

    #[test]
    fn hard_filter_only_tries_proposals() {
        // fallback = false ⇒ only the proposed candidates are decoded (bounded).
        let grid = zero_grid(24);
        let search = test_search(24);
        let props = vec![GuidedCandidate {
            start_symbol: 0,
            duration: 2,
            mapping: CceMapping::NonInterleaved,
            freq: vec![],
            aggregation_level: 4,
            cce_index: 0,
        }];
        let (_h, a) = blind_search_guided(&grid, &search, 0, &props, None, None, false);
        // one candidate × one payload size = one attempt.
        assert_eq!(a, 1);
        // empty proposals + no fallback ⇒ nothing tried.
        let (_h0, a0) = blind_search_guided(&grid, &search, 0, &[], None, None, false);
        assert_eq!(a0, 0);
    }

    #[test]
    fn attempt_budget_stops_the_sweep() {
        let grid = zero_grid(24);
        let search = test_search(24);
        let (_h, a) = blind_search_guided(&grid, &search, 0, &[], Some(3), None, true);
        assert!(a <= 3, "attempt budget must cap the sweep, got {a}");
    }

    #[test]
    fn coreset_groups_start_on_a_multiple_of_six() {
        let of = |mapping| Coreset::full_band(16, 24, 0, 1, mapping, 0, 0, 0, 0).candidate_prbs(1, 0);
        assert_eq!(of(CceMapping::NonInterleaved), (18..24).collect::<Vec<_>>());
        // CORESET#0 stays where the MIB puts it.
        assert_eq!(of(CceMapping::Coreset0), (16..22).collect::<Vec<_>>());
    }

    #[test]
    fn partial_band_coreset_places_regs_in_active_groups_only() {
        // A CORESET over 45 groups but with only groups 8..20 active (RB 48..120),
        // non-interleaved, duration 2. Every candidate PRB must fall in that band.
        let mut freq = vec![0u8; 45];
        for g in 8..20 {
            freq[g] = 1;
        }
        let coreset = Coreset::with_freq(
            0, 273, 0, 2, CceMapping::NonInterleaved, 0, freq, 1, 1, 0,
        );
        // 12 active groups × 2 symbols / (REGs per CCE) → a smaller N_CCE than full band.
        assert_eq!(coreset.nof_cce(), 12 * 6 * 2 / NOF_REG_PER_CCE);
        for cce in 0..coreset.nof_cce() {
            for prb in coreset.candidate_prbs(1, cce) {
                assert!((48..120).contains(&prb), "PRB {prb} outside the active band");
            }
        }
    }
}
