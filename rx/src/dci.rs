//! DCI parsing: from recovered payload bits to the PDSCH schedule.
//!
//! Format 1_0 (TS 38.212 §7.3.1.2.1) is the DL fallback — a fixed field set
//! whose only variable width is the frequency-domain resource assignment, which
//! is `ceil(log2(N·(N+1)/2))` bits over the BWP. Everything a receiver needs to
//! find and size the PDSCH (RBs, symbols, modulation, code rate, TBS) comes out
//! of it. RIV/TDRA/MCS/TBS math mirrors the Python receiver (TS 38.214 §5.1).

use crate::pdsch::Codeword;

/// MCS table 1 (64QAM), TS 38.214 Table 5.1.3.1-1: (Qm, R×1024).
const MCS_64QAM: [(u32, u32); 29] = [
    (2, 120), (2, 157), (2, 193), (2, 251), (2, 308), (2, 379), (2, 449), (2, 526),
    (2, 602), (2, 679), (4, 340), (4, 378), (4, 434), (4, 490), (4, 553), (4, 616),
    (4, 658), (6, 438), (6, 466), (6, 517), (6, 567), (6, 616), (6, 666), (6, 719),
    (6, 772), (6, 822), (6, 873), (6, 910), (6, 948),
];

/// MCS table 2 (256QAM), TS 38.214 Table 5.1.3.1-2.
const MCS_256QAM: [(u32, u32); 28] = [
    (2, 120), (2, 193), (2, 308), (2, 449), (2, 602), (4, 378), (4, 434), (4, 490),
    (4, 553), (4, 616), (4, 658), (6, 466), (6, 517), (6, 567), (6, 616), (6, 666),
    (6, 719), (6, 772), (6, 822), (6, 873), (8, 682), (8, 711), (8, 754), (8, 797),
    (8, 841), (8, 885), (8, 916), (8, 948),
];

/// Default TDRA table A (TS 38.214 Table 5.1.2.1.1-2): row → (mapping, S, L) for
/// dmrs-TypeA-Position 2 and 3.
const TDRA_A: [((u8, u32, u32), (u8, u32, u32)); 16] = [
    ((b'A', 2, 12), (b'A', 3, 11)),
    ((b'A', 2, 10), (b'A', 3, 9)),
    ((b'A', 2, 9), (b'A', 3, 8)),
    ((b'A', 2, 7), (b'A', 3, 6)),
    ((b'A', 2, 5), (b'A', 3, 4)),
    ((b'B', 9, 4), (b'B', 10, 4)),
    ((b'B', 4, 4), (b'B', 6, 4)),
    ((b'B', 5, 7), (b'B', 5, 7)),
    ((b'B', 5, 2), (b'B', 5, 2)),
    ((b'B', 9, 2), (b'B', 9, 2)),
    ((b'B', 12, 2), (b'B', 12, 2)),
    ((b'A', 1, 13), (b'A', 1, 13)),
    ((b'A', 1, 6), (b'A', 1, 6)),
    ((b'A', 2, 4), (b'A', 2, 4)),
    ((b'B', 4, 7), (b'B', 4, 7)),
    ((b'B', 8, 4), (b'B', 8, 4)),
];

/// Which fields a format 1_0 payload holds depends on the RNTI that scrambles its
/// CRC (TS 38.212 §7.3.1.2.1). All of them are 28 bits plus the frequency field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dci10Layout {
    /// C-RNTI and TC-RNTI.
    C,
    /// SI-RNTI.
    Si,
    /// P-RNTI.
    P,
}

impl Dci10Layout {
    pub fn for_rnti(rnti: u16) -> Self {
        match rnti {
            0xffff => Dci10Layout::Si,
            0xfffe => Dci10Layout::P,
            _ => Dci10Layout::C,
        }
    }
}

/// The PDSCH schedule a DCI carries.
#[derive(Debug, Clone, PartialEq)]
pub struct PdschSchedule {
    pub rb_start: usize,
    pub rb_size: usize,
    pub start_symbol: usize,
    pub nof_symbols: usize,
    pub mapping_type: char,
    pub qm: u32,
    pub target_code_rate: f64,
    pub mcs: usize,
    pub rv: u8,
    pub ndi: bool,
    pub harq: u8,
    pub vrb_interleaved: bool,
    pub tbs_bits: usize,
    /// Slot symbols carrying DM-RS.
    pub dmrs_symbols: Vec<usize>,
    /// DM-RS ports p (antenna port 1000 + p), one per layer.
    pub dmrs_ports: Vec<usize>,
    pub nof_cdm_groups_without_data: usize,
    /// Highest modulation order of the MCS table, which sizes TBS_LBRM.
    pub max_qm: u32,
}

impl PdschSchedule {
    pub fn codeword(&self) -> Codeword {
        Codeword {
            modulation_order: self.qm as usize,
            tbs_bits: self.tbs_bits,
            target_code_rate: self.target_code_rate,
            rv: self.rv as usize,
        }
    }
}

/// Rows of TS 38.212 Table 7.3.1.2.2-1 (DM-RS type 1, one symbol, one codeword):
/// CDM groups without data and the ports.
const ANTENNA_PORTS_TYPE1: [(usize, &[usize]); 12] = [
    (1, &[0]), (1, &[1]), (1, &[0, 1]), (2, &[0]), (2, &[1]), (2, &[2]), (2, &[3]), (2, &[0, 1]),
    (2, &[2, 3]), (2, &[0, 1, 2]), (2, &[0, 1, 2, 3]), (2, &[0, 2]),
];

/// FD-RA field width for a BWP of `n_rb` resource blocks.
pub fn fd_ra_bits(n_rb: usize) -> usize {
    let combos = (n_rb * (n_rb + 1) / 2) as f64;
    combos.log2().ceil() as usize
}

/// Length of format 1_0 over `n_rb` resource blocks. In shared spectrum below 7.125 GHz it has two bits more at the end, for
/// the channel access or reserved (TS 38.212 §7.3.1.2.1).
pub fn dci_1_0_size(n_rb: usize, shared_spectrum: bool) -> usize {
    28 + fd_ra_bits(n_rb) + if shared_spectrum { 2 } else { 0 }
}

/// Invert a RIV into (start RB, length), TS 38.214 §5.1.2.2.2.
pub fn riv_to_rb(riv: usize, n_bwp: usize) -> (usize, usize) {
    let q = riv / n_bwp;
    let r = riv % n_bwp;
    let (mut start, mut length) = (r, q + 1);
    if start + length > n_bwp {
        length = n_bwp - q + 1;
        start = n_bwp - 1 - r;
    }
    (start, length)
}

/// Slot symbols carrying single-symbol DM-RS, TS 38.211 Table 7.4.1.1.2-3; empty
/// for a duration the table lacks. The duration counts from the start of the slot
/// in mapping type A and from the start of the PDSCH in type B.
pub fn dmrs_symbols(mapping_type: char, start: usize, len: usize, type_a_pos: usize, add_pos: usize) -> Vec<usize> {
    let pick = |rows: [&'static [usize]; 4]| rows[add_pos.min(3)];
    if mapping_type == 'B' {
        let extra = match len {
            2..=4 => &[][..],
            5..=7 => pick([&[], &[4], &[4], &[4]]),
            8 => pick([&[], &[6], &[3, 6], &[3, 6]]),
            9 | 10 => pick([&[], &[7], &[4, 7], &[4, 7]]),
            11 => pick([&[], &[8], &[4, 8], &[3, 6, 9]]),
            12 | 13 => pick([&[], &[9], &[5, 9], &[3, 6, 9]]),
            _ => return vec![],
        };
        return std::iter::once(0).chain(extra.iter().copied()).map(|l| start + l).collect();
    }
    let extra = match start + len {
        3..=7 => &[][..],
        8 | 9 => pick([&[], &[7], &[7], &[7]]),
        10 | 11 => pick([&[], &[9], &[6, 9], &[6, 9]]),
        12 => pick([&[], &[9], &[6, 9], &[5, 8, 11]]),
        13 | 14 => pick([&[], &[11], &[7, 11], &[5, 8, 11]]),
        _ => return vec![],
    };
    std::iter::once(type_a_pos).chain(extra.iter().copied()).collect()
}

/// Transport block size in bits, TS 38.214 §5.1.3.2.
pub fn transport_block_size(
    qm: u32,
    code_rate: f64,
    rb_size: usize,
    nof_symbols: usize,
    dmrs_re_per_prb: usize,
    num_layers: usize,
    x_overhead: usize,
) -> usize {
    let nre_per_prb = (12 * nof_symbols)
        .saturating_sub(dmrs_re_per_prb)
        .saturating_sub(x_overhead)
        .min(156);
    let nre = nre_per_prb * rb_size;
    let n_info = nre as f64 * code_rate * qm as f64 * num_layers as f64;
    tbs_from_ninfo(n_info, code_rate)
}

const TBS_TABLE: [usize; 93] = [
    24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112, 120, 128, 136, 144, 152, 160, 168, 176, 184,
    192, 208, 224, 240, 256, 272, 288, 304, 320, 336, 352, 368, 384, 408, 432, 456, 480, 504, 528,
    552, 576, 608, 640, 672, 704, 736, 768, 808, 848, 888, 928, 984, 1032, 1064, 1128, 1160, 1192,
    1224, 1256, 1288, 1320, 1352, 1416, 1480, 1544, 1608, 1672, 1736, 1800, 1864, 1928, 2024, 2088,
    2152, 2216, 2280, 2408, 2472, 2536, 2600, 2664, 2728, 2792, 2856, 2976, 3104, 3240, 3368, 3496,
    3624, 3752, 3824,
];

/// TBS_LBRM in bits, TS 38.212 §5.4.2.1: the transport block that fills the largest
/// bandwidth part at the highest rate of the MCS table, over `layers` layers.
pub fn tbs_lbrm_bits(bwp_rb: usize, max_qm: u32, layers: usize) -> usize {
    let n_prb = [32, 66, 107, 135, 162, 217].into_iter().find(|&n| bwp_rb <= n).unwrap_or(273);
    let rate = 948.0 / 1024.0;
    tbs_from_ninfo((156 * n_prb) as f64 * rate * max_qm as f64 * layers.min(4) as f64, rate)
}

fn tbs_from_ninfo(n_info: f64, code_rate: f64) -> usize {
    if n_info < 1.0 {
        return 0;
    }
    if n_info <= 3824.0 {
        let n = (((n_info).log2().floor() as i64) - 6).max(3) as u32;
        let step = 1usize << n;
        let n_q = (step * (n_info as usize / step)).max(24);
        return *TBS_TABLE.iter().find(|&&v| v >= n_q).unwrap_or(TBS_TABLE.last().unwrap());
    }
    let n = ((n_info - 24.0).log2().floor() as i64 - 5) as u32;
    let step = 1usize << n;
    let n_q = ((((n_info - 24.0) / step as f64).round() as usize) * step).max(3840);
    if code_rate <= 0.25 {
        let c = ((n_q + 24) as f64 / 3816.0).ceil() as usize;
        return 8 * c * (((n_q + 24) as f64 / (8 * c) as f64).ceil() as usize) - 24;
    }
    if n_q > 8424 {
        let c = ((n_q + 24) as f64 / 8424.0).ceil() as usize;
        return 8 * c * (((n_q + 24) as f64 / (8 * c) as f64).ceil() as usize) - 24;
    }
    8 * (((n_q + 24) as f64 / 8.0).ceil() as usize) - 24
}

/// Reads fields off the front of a payload, most significant bit first.
struct Fields<'a>(&'a [u8]);

impl Fields<'_> {
    fn take(&mut self, width: usize) -> usize {
        let (head, tail) = self.0.split_at(width);
        self.0 = tail;
        head.iter().fold(0, |v, &b| (v << 1) | (b as usize & 1))
    }
}

/// The time and frequency allocation, once its fields are known to be legal — the
/// cheap filter that drops a spurious CRC pass before any PDSCH decode.
fn allocation(riv: usize, tdra: usize, n_rb: usize, type_a_pos: u32) -> Option<((usize, usize), (char, usize, usize))> {
    if riv >= n_rb * (n_rb + 1) / 2 {
        return None;
    }
    let (rb_start, rb_size) = riv_to_rb(riv, n_rb);
    if rb_size == 0 || rb_start + rb_size > n_rb {
        return None;
    }
    let row = TDRA_A.get(tdra)?;
    let (mapping, s, l) = if type_a_pos == 3 { row.1 } else { row.0 };
    Some(((rb_start, rb_size), (mapping as char, s as usize, l as usize)))
}

/// Parse a DCI format 1_0 payload (A bits, MSB first) whose frequency field spans
/// `n_rb` resource blocks. `dmrs_type_a_pos` comes from the MIB.
///
/// Everything else about the PDSCH is fixed for this format (TS 38.214 §5.1.6.2):
/// one layer on port 1000, additional DM-RS up to pos2, two CDM groups without data
/// unless the PDSCH is two symbols long, and the 64QAM MCS table.
pub fn parse_dci_1_0(payload: &[u8], n_rb: usize, layout: Dci10Layout, dmrs_type_a_pos: u32) -> Option<PdschSchedule> {
    let fd = fd_ra_bits(n_rb);
    if payload.len() < dci_1_0_size(n_rb, false) {
        return None;
    }
    let mut f = Fields(payload);
    match layout {
        // The format identifier is 1 for a downlink grant.
        Dci10Layout::C if f.take(1) != 1 => return None,
        // 01 and 11 schedule a paging message; 10 is a short message alone.
        Dci10Layout::P if { let kind = f.take(2); f.take(8); kind & 1 == 0 } => return None,
        _ => {}
    }
    let riv = f.take(fd);
    let tdra = f.take(4);
    let vrb_interleaved = f.take(1) == 1;
    let mcs = f.take(5);
    let (mut ndi, mut rv, mut harq, mut scaling) = (false, 0, 0, 1.0);
    match layout {
        Dci10Layout::C => {
            ndi = f.take(1) == 1;
            rv = f.take(2);
            harq = f.take(4);
        }
        Dci10Layout::Si => rv = f.take(2),
        // TB scaling, TS 38.214 Table 5.1.3.2-2.
        Dci10Layout::P => scaling = *[1.0, 0.5, 0.25].get(f.take(2))?,
    }

    let ((rb_start, rb_size), (mapping_type, start_symbol, nof_symbols)) =
        allocation(riv, tdra, n_rb, dmrs_type_a_pos)?;
    let (qm, r1024) = *MCS_64QAM.get(mcs)?;
    if layout != Dci10Layout::C && qm > 2 {
        return None; // broadcast is QPSK only, TS 38.214 §5.1.3.1
    }
    let target_code_rate = r1024 as f64 / 1024.0;
    let dmrs_symbols = dmrs_symbols(mapping_type, start_symbol, nof_symbols, dmrs_type_a_pos as usize, 2);
    let nof_cdm_groups_without_data = if nof_symbols == 2 { 1 } else { 2 };
    let dmrs_re = 6 * nof_cdm_groups_without_data * dmrs_symbols.len();
    let nre = (12 * nof_symbols).checked_sub(dmrs_re)?.min(156) * rb_size;
    let tbs_bits = tbs_from_ninfo(scaling * nre as f64 * target_code_rate * qm as f64, target_code_rate);

    Some(PdschSchedule {
        rb_start,
        rb_size,
        start_symbol,
        nof_symbols,
        mapping_type,
        qm,
        target_code_rate,
        mcs,
        rv: rv as u8,
        ndi,
        harq: harq as u8,
        vrb_interleaved,
        tbs_bits,
        dmrs_symbols,
        dmrs_ports: vec![0],
        nof_cdm_groups_without_data,
        max_qm: 6,
    })
}

/// Configuration-dependent field widths of a DL DCI format 1_1
/// (TS 38.212 §7.3.1.2.2). The defaults are what geniq's documents assume: one BWP,
/// one codeword, DM-RS type 1 with maxLength 1, TCI present, allocation type 1, and
/// neither a VRB interleaver nor dynamic PRB bundling configured.
#[derive(Debug, Clone, Copy)]
pub struct Dci11Layout {
    pub carrier_bits: usize,
    pub bwp_bits: usize,
    pub tdra_bits: usize,
    /// 1 when a VRB-to-PRB interleaver is configured.
    pub vrb_bits: usize,
    pub prb_bundling_bits: usize,
    pub rm_bits: usize,
    pub zp_bits: usize,
    pub two_codewords: bool,
    pub dai_bits: usize,
    pub ap_bits: usize,
    pub tci_bits: usize,
    pub srs_bits: usize,
    pub dmrs_init_bits: usize,
}

impl Default for Dci11Layout {
    fn default() -> Self {
        Dci11Layout {
            carrier_bits: 0,
            bwp_bits: 0,
            tdra_bits: 4,
            vrb_bits: 0,
            prb_bundling_bits: 0,
            rm_bits: 0,
            zp_bits: 0,
            two_codewords: false,
            dai_bits: 2,
            ap_bits: 4,
            tci_bits: 3,
            srs_bits: 2,
            dmrs_init_bits: 1,
        }
    }
}

/// Total payload size (A bits, CRC excluded) of a DL DCI 1_1 over `n_rb`.
pub fn dci_1_1_size(n_rb: usize, l: &Dci11Layout) -> usize {
    let fd = fd_ra_bits(n_rb);
    let cw1 = if l.two_codewords { 8 } else { 0 };
    1 + l.carrier_bits + l.bwp_bits + fd + l.tdra_bits + l.vrb_bits + l.prb_bundling_bits + l.rm_bits + l.zp_bits
        + 5 + 1 + 2 + cw1 // MCS/NDI/RV (+CW1)
        + 4 + l.dai_bits + 2 + 3 + 3 // HARQ, DAI, TPC, PUCCH-RI, PDSCH-to-HARQ
        + l.ap_bits + l.tci_bits + l.srs_bits + l.dmrs_init_bits
}

/// Every schedule a format 1_1 payload could mean under a common configuration:
/// dmrs-AdditionalPosition and the MCS table are RRC's, so a blind receiver tries
/// them, likeliest first, and lets the transport block CRC decide.
pub fn parse_dci_1_1_blind(payload: &[u8], n_rb: usize, layout: &Dci11Layout, dmrs_type_a_pos: u32) -> Vec<PdschSchedule> {
    let mut out: Vec<PdschSchedule> = Vec::new();
    for mcs_256 in [false, true] {
        for add_pos in [1, 0, 2, 3] {
            if let Some(sched) = parse_dci_1_1(payload, n_rb, layout, dmrs_type_a_pos, add_pos, mcs_256) {
                if !out.contains(&sched) {
                    out.push(sched);
                }
            }
        }
    }
    out
}

/// Parse a DL DCI format 1_1 payload (A bits, MSB first) over a BWP of `n_rb`.
/// `dmrs_add_pos` and the MCS table are RRC configuration, so a blind receiver has
/// to hypothesise them; the layers and ports are in the DCI itself. The second
/// codeword, if the layout has one, is not returned.
pub fn parse_dci_1_1(
    payload: &[u8],
    n_rb: usize,
    layout: &Dci11Layout,
    dmrs_type_a_pos: u32,
    dmrs_add_pos: usize,
    mcs_256: bool,
) -> Option<PdschSchedule> {
    if payload.len() < dci_1_1_size(n_rb, layout) {
        return None;
    }
    let mut f = Fields(payload);
    if f.take(1) != 1 {
        return None; // the format identifier is 1 for a downlink grant
    }
    f.take(layout.carrier_bits + layout.bwp_bits);
    let riv = f.take(fd_ra_bits(n_rb));
    let tdra = f.take(layout.tdra_bits);
    let vrb_interleaved = f.take(layout.vrb_bits) == 1;
    f.take(layout.prb_bundling_bits + layout.rm_bits + layout.zp_bits);
    let mcs = f.take(5);
    let ndi = f.take(1) == 1;
    let rv = f.take(2);
    f.take(if layout.two_codewords { 8 } else { 0 });
    let harq = f.take(4);
    f.take(layout.dai_bits + 2 + 3 + 3); // DAI, TPC, PUCCH resource, HARQ timing
    let (nof_cdm_groups_without_data, ports) = *ANTENNA_PORTS_TYPE1.get(f.take(layout.ap_bits))?;

    let ((rb_start, rb_size), (mapping_type, start_symbol, nof_symbols)) =
        allocation(riv, tdra, n_rb, dmrs_type_a_pos)?;
    let table = if mcs_256 { &MCS_256QAM[..] } else { &MCS_64QAM[..] };
    let (qm, r1024) = *table.get(mcs)?;
    let target_code_rate = r1024 as f64 / 1024.0;
    let dmrs_symbols = dmrs_symbols(mapping_type, start_symbol, nof_symbols, dmrs_type_a_pos as usize, dmrs_add_pos);
    let dmrs_re = 6 * nof_cdm_groups_without_data * dmrs_symbols.len();
    let tbs_bits = transport_block_size(qm, target_code_rate, rb_size, nof_symbols, dmrs_re, ports.len(), 0);

    Some(PdschSchedule {
        rb_start,
        rb_size,
        start_symbol,
        nof_symbols,
        mapping_type,
        qm,
        target_code_rate,
        mcs,
        rv: rv as u8,
        ndi,
        harq: harq as u8,
        vrb_interleaved,
        tbs_bits,
        dmrs_symbols,
        dmrs_ports: ports.to_vec(),
        nof_cdm_groups_without_data,
        max_qm: if mcs_256 { 8 } else { 6 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dci_1_1_size_corpus() {
        // 273 RB, single BWP, 1 CW, DM-RS type1/maxLen1, TCI present → 53 bits.
        assert_eq!(dci_1_1_size(273, &Dci11Layout::default()), 53);
    }

    #[test]
    fn riv_roundtrip() {
        let n = 273;
        for &(s, l) in &[(0usize, 24usize), (10, 5), (186, 3)] {
            // forward RIV (direct branch), then invert.
            let riv = if l - 1 <= n / 2 { n * (l - 1) + s } else { n * (n - l + 1) + (n - 1 - s) };
            assert_eq!(riv_to_rb(riv, n), (s, l));
        }
    }

    #[test]
    fn fd_ra_width_273() {
        assert_eq!(fd_ra_bits(273), 16);
    }

    fn push(bits: &mut Vec<u8>, v: usize, w: usize) {
        bits.extend((0..w).rev().map(|k| (v >> k & 1) as u8));
    }

    #[test]
    fn parse_dci_1_1_roundtrip() {
        // Hand-encode a known DCI 1_1 (identifier=1, RIV for RB 5+24, TDRA 0,
        // MCS 20, RV 2, ports 1000-1003) at the corpus layout and parse it back.
        let n = 273;
        let layout = Dci11Layout::default();
        let mut bits: Vec<u8> = Vec::new();
        push(&mut bits, 1, 1); // identifier
        push(&mut bits, n * 23 + 5, fd_ra_bits(n)); // RB 5+24
        push(&mut bits, 0, layout.tdra_bits); // TDRA 0
        push(&mut bits, 20, 5); // MCS 20 → 64QAM
        push(&mut bits, 1, 1); // NDI
        push(&mut bits, 2, 2); // RV 2
        push(&mut bits, 9, 4); // HARQ process
        push(&mut bits, 0, layout.dai_bits + 8);
        push(&mut bits, 10, layout.ap_bits); // two CDM groups, ports 0-3
        bits.resize(dci_1_1_size(n, &layout), 0);

        let sched = parse_dci_1_1(&bits, n, &layout, 2, 1, false).unwrap();
        assert_eq!((sched.rb_start, sched.rb_size), (5, 24));
        assert_eq!((sched.mcs, sched.qm, sched.rv, sched.harq), (20, 6, 2, 9));
        assert_eq!(sched.dmrs_ports, [0, 1, 2, 3]);
        assert_eq!(sched.nof_cdm_groups_without_data, 2);
        assert_eq!(sched.dmrs_symbols, [2, 11]);
        // Four layers carry four times one layer's information, before quantisation.
        assert_eq!(sched.tbs_bits, transport_block_size(6, 567.0 / 1024.0, 24, 12, 24, 4, 0));
        // A wrong identifier (0 = DCI 0_1) must be rejected.
        bits[0] = 0;
        assert!(parse_dci_1_1(&bits, n, &layout, 2, 1, false).is_none());
    }

    #[test]
    fn si_rnti_has_its_own_1_0_layout() {
        // No identifier in front, and RV straight after the MCS.
        let mut bits: Vec<u8> = Vec::new();
        push(&mut bits, 24, fd_ra_bits(24)); // RIV of RB 0+2
        push(&mut bits, 0, 4);
        push(&mut bits, 1, 1); // interleaved
        push(&mut bits, 5, 5);
        push(&mut bits, 3, 2); // RV 3
        bits.resize(28 + fd_ra_bits(24), 0);
        let sched = parse_dci_1_0(&bits, 24, Dci10Layout::Si, 2).unwrap();
        assert_eq!((sched.rb_start, sched.rb_size, sched.mcs, sched.rv), (0, 2, 5, 3));
        assert!(sched.vrb_interleaved);
        assert_eq!(sched.dmrs_symbols, [2, 7, 11], "pos2 is implied, TS 38.214 §5.1.6.2");
        assert_eq!(sched.nof_cdm_groups_without_data, 2);
        assert!(parse_dci_1_0(&bits, 24, Dci10Layout::C, 2).is_none());
    }

    #[test]
    fn a_two_symbol_fallback_pdsch_keeps_one_cdm_group() {
        let mut bits: Vec<u8> = Vec::new();
        push(&mut bits, 1, 1);
        push(&mut bits, 24 * 9, fd_ra_bits(24)); // RB 0+10
        push(&mut bits, 8, 4); // type B, symbols 5-6
        bits.resize(28 + fd_ra_bits(24), 0);
        let sched = parse_dci_1_0(&bits, 24, Dci10Layout::C, 2).unwrap();
        assert_eq!((sched.mapping_type, sched.start_symbol, sched.nof_symbols), ('B', 5, 2));
        assert_eq!((sched.nof_cdm_groups_without_data, sched.dmrs_symbols), (1, vec![5]));
    }

    #[test]
    fn lbrm_follows_the_bandwidth_and_layers() {
        // The values the editor writes for 273 and 52 blocks, four layers, 64QAM.
        assert_eq!(tbs_lbrm_bits(273, 6, 4), 950984);
        assert_eq!(tbs_lbrm_bits(52, 6, 4), 229576);
    }
}
