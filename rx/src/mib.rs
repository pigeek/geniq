//! MIB parse + CORESET#0 / SearchSpace#0 resolution, TS 38.213 §13.
//!
//! Two pieces the sensor needs to follow SIB1 from a decoded MIB, both learned:
//!   1. the 24 MIB bits → cell fields (SCS common, pdcch-ConfigSIB1, …), and
//!   2. controlResourceSetZero / searchSpaceZero → the CORESET#0 rectangle
//!      (CRB range + symbols) and the Type0-PDCCH occasion (O, M, first symbol).
//! The §13 tables are ocudu's, ported for FR1 (Tables 13-1…13-6, 13-11).

/// Multiplexing pattern of SSB and CORESET#0 (TS 38.213 §13). Only pattern 1
/// occurs in FR1 with these SCS pairs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MuxPattern {
    Pattern1,
    Pattern2,
    Pattern3,
}

/// A CORESET#0 description: N_RB, N_symbol, RB offset (may be negative), pattern.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Coreset0 {
    pub pattern: MuxPattern,
    pub n_rb: i32,
    pub n_symb: i32,
    pub offset: i32,
}

/// One row of the §13 tables.
const fn c0(n_rb: i32, n_symb: i32, offset: i32) -> Coreset0 {
    Coreset0 { pattern: MuxPattern::Pattern1, n_rb, n_symb, offset }
}

// TS 38.213 Table 13-1: {SSB, PDCCH} = {15, 15} kHz, min BW 5/10 MHz.
const TABLE_13_1: [Coreset0; 15] = [
    c0(24, 2, 0), c0(24, 2, 2), c0(24, 2, 4), c0(24, 3, 0), c0(24, 3, 2), c0(24, 3, 4),
    c0(48, 1, 12), c0(48, 1, 16), c0(48, 2, 12), c0(48, 2, 16), c0(48, 3, 12), c0(48, 3, 16),
    c0(96, 1, 38), c0(96, 2, 38), c0(96, 3, 38),
];
// Table 13-2: {15, 30} kHz, min BW 5/10 MHz.
const TABLE_13_2: [Coreset0; 14] = [
    c0(24, 2, 5), c0(24, 2, 6), c0(24, 2, 7), c0(24, 2, 8), c0(24, 3, 5), c0(24, 3, 6),
    c0(24, 3, 7), c0(24, 3, 8), c0(48, 1, 18), c0(48, 1, 20), c0(48, 2, 18), c0(48, 2, 20),
    c0(48, 3, 18), c0(48, 3, 20),
];
// Table 13-3: {30, 15} kHz, min BW 5/10 MHz.
const TABLE_13_3: [Coreset0; 9] = [
    c0(48, 1, 2), c0(48, 1, 6), c0(48, 2, 2), c0(48, 2, 6), c0(48, 3, 2), c0(48, 3, 6),
    c0(96, 1, 28), c0(96, 2, 28), c0(96, 3, 28),
];
// Table 13-4: {30, 30} kHz, min BW 5/10 MHz.
const TABLE_13_4: [Coreset0; 16] = [
    c0(24, 2, 0), c0(24, 2, 1), c0(24, 2, 2), c0(24, 2, 3), c0(24, 2, 4), c0(24, 3, 0),
    c0(24, 3, 1), c0(24, 3, 2), c0(24, 3, 3), c0(24, 3, 4), c0(48, 1, 12), c0(48, 1, 14),
    c0(48, 1, 16), c0(48, 2, 12), c0(48, 2, 14), c0(48, 2, 16),
];
// Table 13-5: {30, 15} kHz, min BW 40 MHz.
const TABLE_13_5: [Coreset0; 9] = [
    c0(48, 1, 4), c0(48, 2, 4), c0(48, 3, 4), c0(96, 1, 0), c0(96, 1, 56), c0(96, 2, 0),
    c0(96, 2, 56), c0(96, 3, 0), c0(96, 3, 56),
];
// Table 13-6: {30, 30} kHz, min BW 40 MHz.
const TABLE_13_6: [Coreset0; 10] = [
    c0(24, 2, 0), c0(24, 2, 4), c0(24, 3, 0), c0(24, 3, 4), c0(48, 1, 0), c0(48, 1, 28),
    c0(48, 2, 0), c0(48, 2, 28), c0(48, 3, 0), c0(48, 3, 28),
];

// Table 13-1A: {15, 15} kHz in shared spectrum.
const TABLE_13_1A: [Coreset0; 8] = [
    c0(96, 1, 10), c0(96, 1, 12), c0(96, 1, 14), c0(96, 1, 16), c0(96, 2, 10), c0(96, 2, 12), c0(96, 2, 14),
    c0(96, 2, 16),
];
// Table 13-4A: {30, 30} kHz in shared spectrum.
const TABLE_13_4A: [Coreset0; 8] = [
    c0(48, 1, 0), c0(48, 1, 1), c0(48, 1, 2), c0(48, 1, 3), c0(48, 2, 0), c0(48, 2, 1), c0(48, 2, 2), c0(48, 2, 3),
];

/// A Type0-PDCCH monitoring occasion (TS 38.213 Table 13-11, FR1): the slot
/// offset O, the M factor, and the CORESET first symbol(s) in the slot.
#[derive(Debug, Clone, PartialEq)]
pub struct Ss0Occasion {
    pub o: f64,
    pub m: f64,
    pub first_symbols: Vec<usize>,
}

// TS 38.213 Table 13-11 (FR1). A `None` first symbol means "= N_symb_coreset".
const TABLE_13_11: [(f64, f64, &[Option<usize>]); 16] = [
    (0.0, 1.0, &[Some(0)]),
    (0.0, 0.5, &[Some(0), None]),
    (2.0, 1.0, &[Some(0)]),
    (2.0, 0.5, &[Some(0), None]),
    (5.0, 1.0, &[Some(0)]),
    (5.0, 0.5, &[Some(0), None]),
    (7.0, 1.0, &[Some(0)]),
    (7.0, 0.5, &[Some(0), None]),
    (0.0, 2.0, &[Some(0)]),
    (5.0, 2.0, &[Some(0)]),
    (0.0, 1.0, &[Some(1)]),
    (0.0, 1.0, &[Some(2)]),
    (2.0, 1.0, &[Some(1)]),
    (2.0, 1.0, &[Some(2)]),
    (5.0, 1.0, &[Some(1)]),
    (5.0, 1.0, &[Some(2)]),
];

/// What a receiver knows of a band before anything is decoded: the smallest channel
/// bandwidth, which selects the §13 table, or that it is shared spectrum, which has
/// tables of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MinChannelBw {
    Mhz5Or10,
    Mhz40,
    SharedSpectrum,
}

/// Parsed MIB fields (TS 38.331 §6.2.2), from the 24 a_hat bits, MSB first.
#[derive(Debug, Clone, PartialEq)]
pub struct Mib {
    pub sfn_msb: u32,          // 6 MSBs of the SFN
    pub scs_common_khz: u32,   // subCarrierSpacingCommon → 15 or 30 (FR1)
    pub ssb_subcarrier_offset: u32, // ssb-SubcarrierOffset (4 bits)
    pub dmrs_type_a_position: u32,  // 2 or 3
    pub coreset0_index: u32,        // controlResourceSetZero
    pub searchspace0_index: u32,    // searchSpaceZero
    pub cell_barred: bool,
    pub intra_freq_reselection: bool,
    /// N_SSB^QCL, how many SSBs the candidates are places for. Only shared spectrum has it.
    pub position_qcl: Option<u32>,
}

impl Mib {
    /// The same bits as a cell in shared spectrum means them: the common spacing is the SSB's own, k_SSB is even, and
    /// what says that elsewhere says N_SSB^QCL (TS 38.213 Table 4.1-1, TS 38.211 §7.4.3.1).
    pub fn in_shared_spectrum(self, ssb_scs_khz: u32) -> Self {
        let high = if self.scs_common_khz == 30 { 4 } else { 1 };
        Self {
            position_qcl: Some(high << (self.ssb_subcarrier_offset & 1)),
            scs_common_khz: ssb_scs_khz,
            ssb_subcarrier_offset: self.ssb_subcarrier_offset & !1,
            ..self
        }
    }
}

/// Parse the 24 MIB bits (as produced by ocudu's `pbch_mib_pack`, MSB first).
///
/// Layout (bit 0 = BCCH-BCH CHOICE = 0): [1] SFN(6) [7] scsCommon(1)
/// [8] ssb-SubcarrierOffset(4) [12] dmrs-TypeA-Position(1)
/// [13] pdcch-ConfigSIB1(8) [21] barred(1) [22] intraFreqResel(1) [23] spare.
pub fn parse_mib(bits: &[u8]) -> Option<Mib> {
    if bits.len() < 24 {
        return None;
    }
    let take = |start: usize, n: usize| -> u32 {
        (0..n).fold(0u32, |v, i| (v << 1) | (bits[start + i] as u32 & 1))
    };
    let scs_flag = bits[7];
    let pdcch_config_sib1 = take(13, 8);
    Some(Mib {
        sfn_msb: take(1, 6),
        // FR1: flag 1 → 30 kHz, 0 → 15 kHz.
        scs_common_khz: if scs_flag == 1 { 30 } else { 15 },
        ssb_subcarrier_offset: take(8, 4),
        dmrs_type_a_position: if bits[12] == 1 { 3 } else { 2 },
        coreset0_index: pdcch_config_sib1 >> 4,
        searchspace0_index: pdcch_config_sib1 & 0xf,
        // Stored inverted: bit 1 = "not barred".
        cell_barred: bits[21] == 0,
        intra_freq_reselection: bits[22] == 0,
        position_qcl: None,
    })
}

/// Resolve controlResourceSetZero → CORESET#0 for FR1, TS 38.213 Tables 13-1…6.
/// `k_ssb` is the SSB subcarrier offset; a non-zero value nudges a negative RB
/// offset down by one (per ocudu / TS 38.213).
pub fn resolve_coreset0(
    ssb_scs_khz: u32,
    pdcch_scs_khz: u32,
    min_bw: MinChannelBw,
    index: u32,
    k_ssb: u32,
) -> Option<Coreset0> {
    use MinChannelBw::*;
    let table: &[Coreset0] = match (ssb_scs_khz, pdcch_scs_khz, min_bw) {
        (15, 15, Mhz5Or10) => &TABLE_13_1,
        (15, 30, Mhz5Or10) => &TABLE_13_2,
        (30, 15, Mhz5Or10) => &TABLE_13_3,
        (30, 30, Mhz5Or10) => &TABLE_13_4,
        (30, 15, Mhz40) => &TABLE_13_5,
        (30, 30, Mhz40) => &TABLE_13_6,
        (15, 15, SharedSpectrum) => &TABLE_13_1A,
        (30, 30, SharedSpectrum) => &TABLE_13_4A,
        _ => return None,
    };
    let mut d = *table.get(index as usize)?;
    if d.offset < 0 && k_ssb != 0 {
        d.offset -= 1;
    }
    Some(d)
}

/// Resolve searchSpaceZero → the FR1 Type0-PDCCH occasion, TS 38.213 Table 13-11.
pub fn resolve_searchspace0(index: u32, n_symb_coreset: usize) -> Option<Ss0Occasion> {
    let (o, m, syms) = TABLE_13_11.get(index as usize)?;
    Some(Ss0Occasion {
        o: *o,
        m: *m,
        first_symbols: syms.iter().map(|s| s.unwrap_or(n_symb_coreset)).collect(),
    })
}

/// The CORESET#0 CRB range (mux pattern 1) given the SSB's lowest RB in the
/// *common* grid at PDCCH SCS. Pattern 1 places CORESET#0 at
/// `N_SSB_lowest_CRB - offset`, spanning `n_rb` RBs. (TS 38.213 §13.)
pub fn coreset0_crb_range(desc: &Coreset0, ssb_lowest_crb_pdcch_scs: i32) -> (i32, i32) {
    let start = ssb_lowest_crb_pdcch_scs - desc.offset;
    (start, start + desc.n_rb)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_reference_mib() {
        // The bits validate_ssb recovered from full-band-64qam-ssb-si.
        let bits: Vec<u8> = "000000010000000000000100"
            .chars()
            .map(|c| (c == '1') as u8)
            .collect();
        let mib = parse_mib(&bits).unwrap();
        assert_eq!(mib.scs_common_khz, 30);
        assert_eq!(mib.ssb_subcarrier_offset, 0);
        assert_eq!(mib.coreset0_index, 0);
        assert_eq!(mib.searchspace0_index, 0);
        assert!(!mib.cell_barred);
        assert_eq!(mib.dmrs_type_a_position, 2);
    }

    #[test]
    fn shared_spectrum_says_how_many_ssbs_there_are() {
        // TS 38.213 Table 4.1-1.
        let read = |scs_flag: u8, lowest: u8| {
            let mut bits = [0u8; 24];
            (bits[7], bits[8], bits[11]) = (scs_flag, 1, lowest);
            let mib = parse_mib(&bits).unwrap().in_shared_spectrum(15);
            (mib.position_qcl.unwrap(), mib.scs_common_khz, mib.ssb_subcarrier_offset)
        };
        assert_eq!([read(0, 0), read(0, 1), read(1, 0), read(1, 1)], [(1, 15, 8), (2, 15, 8), (4, 15, 8), (8, 15, 8)]);
    }

    #[test]
    fn resolves_coreset0_index0_for_fr1_30_30() {
        // Band n78 @ 100 MHz: {30,30}, min BW 10 MHz → Table 13-4[0] = {24,2,0}.
        let d = resolve_coreset0(30, 30, MinChannelBw::Mhz5Or10, 0, 0).unwrap();
        assert_eq!((d.n_rb, d.n_symb, d.offset), (24, 2, 0));
        assert_eq!(d.pattern, MuxPattern::Pattern1);
        // offset 0 → CORESET#0 aligns with the SSB's lowest RB (126 here).
        assert_eq!(coreset0_crb_range(&d, 126), (126, 150));
    }

    #[test]
    fn resolves_searchspace0_index0() {
        let occ = resolve_searchspace0(0, 2).unwrap();
        assert_eq!((occ.o, occ.m), (0.0, 1.0));
        assert_eq!(occ.first_symbols, vec![0]);
        // index 1: two occasions, second at first symbol = N_symb_coreset.
        let occ = resolve_searchspace0(1, 2).unwrap();
        assert_eq!(occ.first_symbols, vec![0, 2]);
    }
}
