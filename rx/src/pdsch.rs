//! PDSCH: from a resource grid to a decoded transport block.
//!
//! The DL-SCH receive chain of TS 38.212 §7.2 run backwards. This module owns
//! the geometry and the channel estimate (either DM-RS type, one or two symbols,
//! any port); the coding primitives are in `ldpc.rs`. Descrambling is TS 38.211
//! §7.3.1.1 with c_init = (rnti<<15) + (q<<14) + n_id for codeword q.

use num_complex::Complex32;
use std::f32::consts::FRAC_1_SQRT_2;

use crate::crc::{crc_bits, CRC16, CRC24A, CRC24B};
use crate::gold::sequence;
use crate::ldpc::{decode_codeblock, rate_dematch, segment};
use crate::ofdm::Grid;

const NRE_PER_RB: usize = 12;
/// How virtual resource blocks map to physical ones, TS 38.211 §7.3.1.6.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VrbMapping {
    NonInterleaved,
    /// SI-RNTI in CORESET#0: bundles of two counted from CORESET#0's own start.
    Coreset0,
    /// Bundles of L resource blocks lying on the common resource block grid.
    Interleaved { bundle_size: usize },
}

/// The common resource blocks of a type 1 allocation, in VRB order — the order
/// the codeword is mapped in. The interleaver permutes the whole bandwidth part,
/// so a partial allocation is a slice of that permutation, not one of its own.
pub fn allocated_crbs(
    bwp_start: usize,
    bwp_size: usize,
    rb_start: usize,
    rb_size: usize,
    mapping: VrbMapping,
) -> Vec<usize> {
    let prb = match mapping {
        VrbMapping::NonInterleaved => (0..bwp_size).collect(),
        VrbMapping::Coreset0 => vrb_to_prb_interleaved(0, bwp_size, 2),
        VrbMapping::Interleaved { bundle_size } => {
            vrb_to_prb_interleaved(bwp_start % bundle_size, bwp_size, bundle_size)
        }
    };
    prb.iter().skip(rb_start).take(rb_size).map(|&p| bwp_start + p).collect()
}

/// Interleaved VRB-to-PRB permutation over `n_rb` resource blocks, TS 38.211
/// §7.3.1.6: bundles of `l`, the first one shortened by `offset` blocks, written
/// into two rows and read out by columns. The last bundle maps to itself.
fn vrb_to_prb_interleaved(offset: usize, n_rb: usize, l: usize) -> Vec<usize> {
    let mut bundles: Vec<std::ops::Range<usize>> = Vec::new();
    let mut start = 0;
    while start < n_rb {
        let end = ((start + offset) / l * l + l - offset).min(n_rb);
        bundles.push(start..end);
        start = end;
    }
    let n = bundles.len();
    let cols = n / 2;
    let mut prb = vec![0; n_rb];
    for (j, vrbs) in bundles.iter().enumerate() {
        let (c, r) = (j / 2, j % 2);
        let f = if j + 1 == n || c >= cols { j } else { r * cols + c };
        for (i, v) in vrbs.clone().enumerate() {
            prb[v] = bundles[f].start + i;
        }
    }
    prb
}

/// Resource elements a PDSCH was mapped around (TS 38.214 §5.1.4): an SS/PBCH
/// block, a rate-match pattern, PT-RS.
#[derive(Debug, Clone, Default)]
pub struct Unavailable {
    pub crbs: Vec<usize>,
    /// Bit `s` set for slot symbol `s`.
    pub symbols: u16,
    /// Bit `k` set for subcarrier `k` of each of those resource blocks.
    pub subcarriers: u16,
}

impl Unavailable {
    /// The resource blocks an SS/PBCH block touches, over its four symbols.
    pub fn ssb(subc_origin: usize, start_symbol: usize) -> Self {
        let last = subc_origin + crate::ssb::SSB_SUBC - 1;
        Unavailable {
            crbs: (subc_origin / NRE_PER_RB..=last / NRE_PER_RB).collect(),
            symbols: 0b1111 << start_symbol,
            subcarriers: 0xfff,
        }
    }
}

/// What differs between the two codewords of a PDSCH with more than four layers.
#[derive(Debug, Clone, Copy)]
pub struct Codeword {
    pub modulation_order: usize,
    pub tbs_bits: usize,
    pub target_code_rate: f64,
    pub rv: usize,
}

/// Where a DM-RS port sits and which sign each of its REs has, TS 38.211 Tables
/// 7.4.1.1.2-1 and -2.
struct DmrsPort {
    /// Subcarriers within a resource block, in the order the sequence fills them.
    subcarriers: Vec<usize>,
    /// w_f(1) and w_t(1); both are 1 at index 0.
    wf: f32,
    wt: f32,
}

impl DmrsPort {
    fn new(dmrs_type: usize, port: usize) -> Option<Self> {
        let groups = if dmrs_type == 1 { 2 } else { 3 };
        if port >= 4 * groups {
            return None;
        }
        let group = port / 2 % groups;
        let subcarriers = match dmrs_type {
            1 => (0..6).map(|j| 2 * j + group).collect(),
            _ => [0, 1, 6, 7].iter().map(|k| k + 2 * group).collect(),
        };
        let sign = |negative: bool| if negative { -1.0 } else { 1.0 };
        Some(DmrsPort { subcarriers, wf: sign(port % 2 == 1), wt: sign(port >= 2 * groups) })
    }
}

/// A PDSCH as a receiver knows it after parsing the DCI + cell config.
#[derive(Debug, Clone)]
pub struct PdschCfg {
    pub rnti: u32,
    /// dataScramblingIdentityPDSCH (nIdPdsch), or PCI.
    pub n_id: u32,
    /// Common resource blocks in VRB order, from [`allocated_crbs`].
    pub crbs: Vec<usize>,
    pub start_symbol: usize,
    pub nof_symbols: usize,
    /// DM-RS configuration type, 1 or 2.
    pub dmrs_type: usize,
    /// Absolute slot symbols carrying DM-RS, ascending.
    pub dmrs_symbols: Vec<usize>,
    /// Those symbols come in pairs, which ports from 4 (type 1) or 6 (type 2) need.
    pub double_symbol: bool,
    /// DM-RS ports p (antenna port 1000 + p), one per layer.
    pub dmrs_ports: Vec<usize>,
    pub nof_cdm_groups_without_data: usize,
    /// Resource block the DM-RS sequence counts from: CORESET#0's first for
    /// SIB1, common resource block 0 otherwise (TS 38.211 §7.4.1.1.2).
    pub dmrs_ref_crb: usize,
    /// DM-RS sequence scrambling id (dlDmrsScramblingId) and n_scid.
    pub dmrs_scrambling_id: u32,
    pub n_scid: u32,
    pub codeword: Codeword,
    /// Present with more than four layers.
    pub second_codeword: Option<Codeword>,
    /// TBS_LBRM, TS 38.212 §5.4.2.1. `None` leaves the circular buffer unlimited.
    pub tbs_lbrm_bits: Option<usize>,
    pub unavailable: Vec<Unavailable>,
}

impl PdschCfg {
    /// The data REs `(symbol, index into crbs, subcarrier in the grid)` in
    /// mapping order, TS 38.211 §7.3.1.5: subcarriers across the virtual resource
    /// blocks first, then symbols.
    pub(crate) fn data_res(&self) -> Vec<(usize, usize, usize)> {
        let mut out = Vec::with_capacity(self.crbs.len() * NRE_PER_RB * self.nof_symbols);
        for sym in self.start_symbol..self.start_symbol + self.nof_symbols {
            // Type 1 CDM group g takes subcarriers of parity g, type 2 the pairs
            // at 2g and 6 + 2g.
            let dmrs: u16 = match (self.dmrs_type, self.nof_cdm_groups_without_data) {
                _ if !self.dmrs_symbols.contains(&sym) => 0,
                (1, 1) => 0x555,
                (2, 1) => 0x0c3,
                (2, 2) => 0x3cf,
                _ => 0xfff,
            };
            for (i, &crb) in self.crbs.iter().enumerate() {
                let taken = self
                    .unavailable
                    .iter()
                    .filter(|u| u.symbols >> sym & 1 == 1 && u.crbs.contains(&crb))
                    .fold(dmrs, |mask, u| mask | u.subcarriers);
                for k in (0..NRE_PER_RB).filter(|k| taken >> k & 1 == 0) {
                    out.push((sym, i, crb * NRE_PER_RB + k));
                }
            }
        }
        out
    }

    /// The channel each layer sees, flat within a resource block: element
    /// `[i * layers + layer]` is for resource block `crbs[i]`. Ports of one CDM
    /// group share their REs, and averaging over whole code words of w_f and w_t
    /// leaves only the wanted one. `None` for a DM-RS that cannot exist, which a
    /// schedule from a spurious DCI may well describe.
    pub(crate) fn channel(&self, grid: &Grid, n_slot: u32) -> Option<Vec<Complex32>> {
        let ports: Vec<DmrsPort> =
            self.dmrs_ports.iter().map(|&p| DmrsPort::new(self.dmrs_type, p)).collect::<Option<_>>()?;
        let pairs = !self.double_symbol || self.dmrs_symbols.chunks(2).all(|s| s.len() == 2 && s[1] == s[0] + 1);
        if ports.is_empty()
            || self.dmrs_symbols.is_empty()
            || !pairs
            || (!self.double_symbol && ports.iter().any(|p| p.wt < 0.0))
            || self.crbs.iter().any(|&crb| (crb + 1) * NRE_PER_RB > grid.nof_subc)
        {
            return None;
        }
        let mut chan = vec![Complex32::new(0.0, 0.0); self.crbs.len() * ports.len()];
        for (l, &sym) in self.dmrs_symbols.iter().enumerate() {
            for (i, reference) in self.dmrs_sequence(sym, n_slot)?.iter().enumerate() {
                for (layer, port) in ports.iter().enumerate() {
                    let wt = if self.double_symbol && l % 2 == 1 { port.wt } else { 1.0 };
                    for (j, (&k, &r)) in port.subcarriers.iter().zip(reference).enumerate() {
                        let w = if j % 2 == 1 { port.wf * wt } else { wt };
                        chan[i * ports.len() + layer] += w * grid.get(sym, self.crbs[i] * NRE_PER_RB + k) / r;
                    }
                }
            }
        }
        let pilots = (self.dmrs_symbols.len() * ports[0].subcarriers.len()) as f32;
        chan.iter_mut().for_each(|h| *h /= pilots);
        Some(chan)
    }

    /// The DM-RS sequence r(m) of a symbol, for the REs of a CDM group: `[i][j]`
    /// is element `j` in resource block `crbs[i]`, six per block for type 1 and
    /// four for type 2. `None` if the allocation starts below the reference block.
    fn dmrs_sequence(&self, sym: usize, n_slot: u32) -> Option<Vec<Vec<Complex32>>> {
        let per_rb = if self.dmrs_type == 1 { 6 } else { 4 };
        let last = *self.crbs.iter().max()?;
        if *self.crbs.iter().min()? < self.dmrs_ref_crb {
            return None;
        }
        let c = sequence(
            dmrs_c_init(sym, n_slot, self.dmrs_scrambling_id, self.n_scid),
            (last + 1 - self.dmrs_ref_crb) * per_rb * 2,
        );
        let bpsk = |bit: u8| FRAC_1_SQRT_2 * (1.0 - 2.0 * bit as f32);
        Some(
            self.crbs
                .iter()
                .map(|&crb| {
                    let first = (crb - self.dmrs_ref_crb) * per_rb;
                    (first..first + per_rb).map(|m| Complex32::new(bpsk(c[2 * m]), bpsk(c[2 * m + 1]))).collect()
                })
                .collect(),
        )
    }
}

/// Decode a one-layer PDSCH out of a slot's grid. Returns the transport block
/// bytes when the CRC checks out.
pub fn decode_pdsch(grid: &Grid, cfg: &PdschCfg, n_slot: u32, max_iter: usize) -> Option<Vec<u8>> {
    if cfg.dmrs_ports.len() != 1 {
        return None;
    }
    let chan = cfg.channel(grid, n_slot)?;
    let syms = cfg
        .data_res()
        .into_iter()
        .map(|(sym, i, k)| {
            let h = chan[i];
            if h.norm() > 0.0 { grid.get(sym, k) / h } else { Complex32::new(0.0, 0.0) }
        })
        .collect();

    codeword_to_tb(syms, cfg, 0, 1, max_iter)
}

/// The codeword receive tail shared by SISO and MIMO: normalise the equalised
/// symbols (in *codeword* order — MIMO undoes the layer mapping first), soft-
/// demap, descramble (TS 38.211 §7.3.1.1), then the LDPC receive. `q` is the
/// codeword and `nof_layers` how many layers it has, which enters the
/// rate-matching split (E_r = N_L·Q_m·⌈G/(N_L·Q_m·C)⌉, TS 38.212
/// §5.4.2.1).
pub(crate) fn codeword_to_tb(
    mut syms: Vec<Complex32>,
    cfg: &PdschCfg,
    q: u32,
    nof_layers: usize,
    max_iter: usize,
) -> Option<Vec<u8>> {
    let own = if q == 0 { cfg.codeword } else { cfg.second_codeword? };
    // Normalise to unit average power so the equalised symbols match the unit
    // constellation (blind AGC — no need to know the data-to-DM-RS power ratio),
    // then max-log soft-demap for the modulation order (QPSK/16/64/256-QAM).
    let power: f32 = syms.iter().map(|z| z.norm_sqr()).sum::<f32>() / syms.len().max(1) as f32;
    if power > 0.0 {
        let scale = 1.0 / power.sqrt();
        for z in syms.iter_mut() {
            *z *= scale;
        }
    }
    let qm = own.modulation_order;
    let table = crate::qam::constellation(qm);
    let mut llrs: Vec<f32> = Vec::with_capacity(syms.len() * qm);
    for z in &syms {
        crate::qam::demap_into(*z, &table, qm, 0.5, &mut llrs);
    }

    // Descramble (TS 38.211 §7.3.1.1), then LDPC receive.
    let c_init = ((cfg.rnti << 15) + (q << 14) + cfg.n_id) % (1 << 31);
    let seq = sequence(c_init, llrs.len());
    for (l, &c) in llrs.iter_mut().zip(seq.iter()) {
        if c == 1 {
            *l = -*l;
        }
    }

    // A blind decoder is fed bogus schedules from spurious PDCCH hits, so every
    // downstream size must be validated before use — never trust the DCI.
    if own.tbs_bits == 0 || llrs.is_empty() {
        return None;
    }
    let seg = segment(own.tbs_bits, own.target_code_rate);
    let g = llrs.len();
    let g_sym = g / (nof_layers * qm);
    let c = seg.nof_cb;
    if c == 0 {
        return None;
    }
    let n_cb = match cfg.tbs_lbrm_bits {
        // N_ref = floor(TBS_LBRM / (C * 2/3)), TS 38.212 §5.4.2.1.
        Some(lbrm) => seg.n.min(3 * lbrm / (2 * c)),
        None => seg.n,
    };
    // Per-code-block rate-matched length, TS 38.212 §5.4.2.1: the first
    // `nof_short` blocks are floor, the rest ceil.
    let nof_short = c - g_sym % c;

    // Decode each code block, check its CRC24B (C>1), and concatenate the info.
    let mut info_all: Vec<u8> = Vec::with_capacity(seg.b);
    let mut pos = 0usize;
    for r in 0..c {
        let rm_sym = if r < nof_short { g_sym / c } else { g_sym.div_ceil(c) };
        let e_r = rm_sym * nof_layers * qm;
        if pos + e_r > g {
            return None; // inconsistent split
        }
        let cw = rate_dematch(&llrs[pos..pos + e_r], &seg, own.rv, qm, n_cb);
        pos += e_r;
        let msg = decode_codeblock(&cw, &seg, max_iter);
        let info = &msg[0..seg.k_prime];
        if c > 1 {
            // Per-CB CRC24B over the info bits (excluding the CB CRC).
            let cb_len = seg.k_prime - seg.cb_crc_bits;
            let payload = &info[0..cb_len];
            if crc_bits(payload, CRC24B) != bits_to_u32(&info[cb_len..seg.k_prime]) {
                return None;
            }
            info_all.extend_from_slice(payload);
        } else {
            info_all.extend_from_slice(info);
        }
    }

    // info_all is B bits = transport block + TB CRC (24A when A>3824, else 16).
    if own.tbs_bits + (if seg.tb_crc_bits == 24 { 24 } else { 16 }) > info_all.len() {
        return None;
    }
    let tb = &info_all[0..own.tbs_bits];
    let rx_crc = &info_all[own.tbs_bits..own.tbs_bits + seg.tb_crc_bits];
    let crc_poly = if seg.tb_crc_bits == 24 { CRC24A } else { CRC16 };
    if crc_bits(tb, crc_poly) != bits_to_u32(rx_crc) {
        return None;
    }
    // The all-zero codeword is always CRC-valid, so a spurious DCI pointing at
    // empty resources "confirms" with an all-zero transport block. Reject it —
    // a real PDSCH payload is essentially never all zeros. (A DM-RS energy /
    // SNR presence check is the general form of this guard.)
    if tb.iter().all(|&b| b == 0) {
        return None;
    }
    Some(pack_bits(tb))
}

fn bits_to_u32(bits: &[u8]) -> u32 {
    let mut v = 0u32;
    for &b in bits {
        v = (v << 1) | (b as u32 & 1);
    }
    v
}

/// PDSCH DM-RS c_init, TS 38.211 §7.4.1.1.1.
pub(crate) fn dmrs_c_init(symbol: usize, n_slot: u32, n_id: u32, n_scid: u32) -> u32 {
    let sym = symbol as u64;
    let n_slot = n_slot as u64;
    let n_id = n_id as u64;
    let n_scid = n_scid as u64;
    (((14 * n_slot + sym + 1) * (2 * n_id + 1) * (1u64 << 17) + (2 * n_id + n_scid)) % (1u64 << 31)) as u32
}

fn pack_bits(bits: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; bits.len().div_ceil(8)];
    for (i, &b) in bits.iter().enumerate() {
        if b != 0 {
            out[i / 8] |= 0x80 >> (i % 8);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_permutation(prb: &[usize]) -> bool {
        let mut sorted = prb.to_vec();
        sorted.sort();
        sorted == (0..prb.len()).collect::<Vec<_>>()
    }

    #[test]
    fn sib1_interleaving_does_not_depend_on_where_coreset0_starts() {
        // Twelve bundles of two in two rows: 0, 6, 1, 7, 2, 8, ... (§7.3.1.6).
        let from = |start: usize| -> Vec<usize> {
            allocated_crbs(start, 24, 0, 24, VrbMapping::Coreset0).iter().map(|c| c - start).collect()
        };
        let want = [0, 1, 12, 13, 2, 3, 14, 15, 4, 5, 16, 17, 6, 7, 18, 19, 8, 9, 20, 21, 10, 11, 22, 23];
        assert_eq!(from(16), want);
        assert_eq!(from(17), want);
    }

    #[test]
    fn other_bundles_sit_on_the_common_grid() {
        // From block 3 with bundles of four: one block, then 12 whole bundles, then 2.
        let prb: Vec<usize> = allocated_crbs(3, 51, 0, 51, VrbMapping::Interleaved { bundle_size: 4 })
            .iter()
            .map(|c| c - 3)
            .collect();
        assert!(is_permutation(&prb));
        // 14 bundles, 7 columns: VRB bundle 1 goes to bundle 7, whose first block is 1 + 6*4.
        assert_eq!(&prb[..5], &[0, 25, 26, 27, 28]);
        assert_eq!(&prb[49..], &[49, 50]);
        for (offset, size, l) in [(0, 273, 2), (1, 24, 2), (1, 25, 2), (2, 52, 4), (3, 5, 4), (0, 1, 2)] {
            assert!(is_permutation(&vrb_to_prb_interleaved(offset, size, l)), "{offset} {size} {l}");
        }
    }

    #[test]
    fn a_partial_allocation_is_a_slice_of_the_whole_permutation() {
        let all = allocated_crbs(0, 24, 0, 24, VrbMapping::Coreset0);
        assert_eq!(allocated_crbs(0, 24, 4, 6, VrbMapping::Coreset0), all[4..10]);
    }

    fn cfg() -> PdschCfg {
        PdschCfg {
            rnti: 1, n_id: 0, crbs: vec![4, 2], start_symbol: 2, nof_symbols: 2, dmrs_type: 1, dmrs_symbols: vec![2],
            double_symbol: false, dmrs_ports: vec![0], nof_cdm_groups_without_data: 1, dmrs_ref_crb: 0,
            dmrs_scrambling_id: 0, n_scid: 0, tbs_lbrm_bits: None, unavailable: vec![], second_codeword: None,
            codeword: Codeword { modulation_order: 2, tbs_bits: 24, target_code_rate: 0.3, rv: 0 },
        }
    }

    #[test]
    fn data_follows_vrb_order_and_skips_what_is_taken() {
        let mut c = cfg();
        c.unavailable = vec![Unavailable { crbs: vec![2], symbols: 1 << 3, subcarriers: 0b11 }];
        let res = c.data_res();
        // Symbol 2: the odd comb of block 4, then of block 2. Symbol 3: all of 4, ten of 2.
        assert_eq!(res.len(), 6 + 6 + 12 + 10);
        assert_eq!(res[0], (2, 0, 4 * 12 + 1));
        assert_eq!(res[6], (2, 1, 2 * 12 + 1));
        assert_eq!(res[24], (3, 1, 2 * 12 + 2));

        c.nof_cdm_groups_without_data = 2;
        assert_eq!(c.data_res().len(), 12 + 10, "two CDM groups leave no data on the DM-RS symbol");
    }

    #[test]
    fn a_type_2_group_takes_two_pairs_of_subcarriers() {
        // Table 7.4.1.1.2-2: group g has subcarriers 2g, 2g + 1, 2g + 6 and 2g + 7.
        let free = |groups| {
            let c = PdschCfg { dmrs_type: 2, nof_cdm_groups_without_data: groups, crbs: vec![0], ..cfg() };
            c.data_res().iter().filter(|re| re.0 == 2).map(|re| re.2).collect::<Vec<_>>()
        };
        assert_eq!(free(1), [2, 3, 4, 5, 8, 9, 10, 11]);
        assert_eq!(free(2), [4, 5, 10, 11]);
        assert!(free(3).is_empty());
    }

    #[test]
    fn the_estimator_tells_every_port_of_a_double_symbol_dmrs_apart() {
        for (dmrs_type, nof_ports) in [(1, 8), (2, 12)] {
            let c = PdschCfg {
                dmrs_type,
                dmrs_symbols: vec![2, 3, 10, 11],
                double_symbol: true,
                dmrs_ports: (0..nof_ports).collect(),
                ..cfg()
            };
            // All ports at once, each with its own gain, straight from the clause:
            // a = w_f(k') w_t(l') r(2n + k') at 4n + 2k' + delta or 6n + k' + delta.
            let gain = |port: usize| Complex32::new(1.0 + port as f32, 0.5 - port as f32);
            let mut grid = Grid { nof_symbols: 14, nof_subc: 60, data: vec![Complex32::new(0.0, 0.0); 14 * 60] };
            for (l, &sym) in c.dmrs_symbols.iter().enumerate() {
                let r = c.dmrs_sequence(sym, 7).unwrap();
                for port in 0..nof_ports {
                    let (groups, comb, step) = if dmrs_type == 1 { (2, 4, 2) } else { (3, 6, 1) };
                    let delta = port / 2 % groups * if dmrs_type == 1 { 1 } else { 2 };
                    for (i, crb) in c.crbs.iter().enumerate() {
                        for n in 0..12 / comb {
                            for k1 in 0..2 {
                                let wf = if port % 2 == 1 && k1 == 1 { -1.0 } else { 1.0 };
                                let wt = if port >= 2 * groups && l % 2 == 1 { -1.0 } else { 1.0 };
                                let k = 12 * crb + comb * n + step * k1 + delta;
                                grid.data[sym * 60 + k] += gain(port) * r[i][2 * n + k1] * wf * wt;
                            }
                        }
                    }
                }
            }
            for h in c.channel(&grid, 7).unwrap().chunks(nof_ports) {
                for (port, h) in h.iter().enumerate() {
                    assert!((h - gain(port)).norm() < 1e-4, "type {dmrs_type} port {port}: {h}");
                }
            }
        }
    }

    #[test]
    fn ports_the_dmrs_cannot_have_are_refused() {
        let grid = Grid { nof_symbols: 14, nof_subc: 60, data: vec![Complex32::new(1.0, 0.0); 14 * 60] };
        let on = |c: PdschCfg| c.channel(&grid, 0).is_some();
        assert!(on(cfg()));
        assert!(!on(PdschCfg { dmrs_ports: vec![4], ..cfg() }), "needs a second symbol");
        assert!(!on(PdschCfg { dmrs_ports: vec![8], double_symbol: true, dmrs_symbols: vec![2, 3], ..cfg() }));
        assert!(!on(PdschCfg { double_symbol: true, ..cfg() }), "half a pair");
    }

    #[test]
    fn the_dmrs_sequence_counts_from_the_reference_block() {
        let point_a = cfg().dmrs_sequence(2, 0).unwrap();
        let coreset0 = PdschCfg { dmrs_ref_crb: 2, ..cfg() }.dmrs_sequence(2, 0).unwrap();
        assert_eq!(coreset0[0], point_a[1], "block 4 counted from 2 is block 2 counted from 0");
        assert!(PdschCfg { dmrs_ref_crb: 3, ..cfg() }.dmrs_sequence(2, 0).is_none());
    }

    #[test]
    fn an_offset_ssb_takes_the_block_it_spills_into() {
        assert_eq!(Unavailable::ssb(24, 4).crbs, (2..22).collect::<Vec<_>>());
        assert_eq!(Unavailable::ssb(30, 4).crbs, (2..23).collect::<Vec<_>>());
    }
}
