//! SIB1 decode, the acquire stage's proof the cell is followable.
//!
//! SIB1 is a scheduled PDCCH(SI-RNTI, DCI 1_0) + PDSCH at CORESET#0. This runs
//! the same blind chain as UE harvest, but *targeted* at the fixed SI-RNTI over
//! the CORESET#0 the MIB resolved: descramble the candidate, recover the CRC and
//! require it to descramble by SI-RNTI, then parse the DCI. Recovering the
//! SI-RNTI PDCCH at the resolved CORESET#0 is what flips the acquire machine
//! into Tracking; the SI PDSCH payload is attempted as a bonus.

use crate::acquire::CellContext;
use crate::dci::{dci_1_0_size, parse_dci_1_0, tbs_lbrm_bits, Dci10Layout};
use crate::ofdm::Grid;
use crate::pdcch::{decode_candidate, CceMapping, Coreset};
use crate::pdsch::{allocated_crbs, decode_pdsch, PdschCfg, Unavailable, VrbMapping};

/// SI-RNTI, TS 38.321 — the fixed identity SIB1 is addressed to.
pub const SI_RNTI: u16 = 0xFFFF;

/// Everything a receiver needs to follow SIB1, resolved from MIB + cell framing.
#[derive(Debug, Clone)]
pub struct Sib1Params {
    pub coreset_start_rb: usize,
    pub coreset_size_rb: usize,
    pub coreset_start_symbol: usize,
    pub coreset_duration: usize,
    pub shift_index: usize,
    /// PDCCH DM-RS / data scrambling ids for the CORESET (PCI, 0 for SI).
    pub n_id_dmrs: u32,
    pub n_id_data: u32,
    /// Type0-PDCCH candidate (aggregation level, first CCE) pairs to try.
    pub candidates: Vec<(usize, usize)>,
    /// PDSCH data and DM-RS scrambling ids; both the PCI for SIB1.
    pub pdsch_n_id: u32,
    pub pdsch_dmrs_scrambling_id: u32,
    pub dmrs_type_a_position: u32,
    /// The DCI is two bits longer there.
    pub shared_spectrum: bool,
}

/// SIB1 in this slot, if there is one, of a cell whose MIB is known. Two beams can share
/// a slot, and then the second one's PDCCH starts later (TS 38.213 Table 13-11).
pub fn find_sib1(grid: &Grid, cell: &CellContext, n_slot: u32) -> (Option<Sib1>, usize) {
    let mut tried = 0;
    for &start_symbol in &cell.ss0.first_symbols {
        let params = Sib1Params {
            coreset_start_rb: cell.coreset0_crb.0.max(0) as usize,
            coreset_size_rb: cell.coreset0.n_rb.max(0) as usize,
            coreset_start_symbol: start_symbol,
            coreset_duration: cell.coreset0.n_symb.max(1) as usize,
            shift_index: cell.pci as usize,
            n_id_dmrs: cell.pci,
            n_id_data: cell.pci,
            // Type0-PDCCH common candidates to try (SIB1 uses a low aggregation level).
            candidates: vec![(4, 0), (8, 0), (4, 4), (2, 0), (1, 0)],
            pdsch_n_id: cell.pci,
            pdsch_dmrs_scrambling_id: cell.pci,
            dmrs_type_a_position: cell.dmrs_type_a_position,
            shared_spectrum: cell.shared_spectrum,
        };
        tried += params.candidates.len();
        if let Some(sib1) = decode_sib1(grid, &params, n_slot) {
            return (Some(sib1), tried);
        }
    }
    (None, tried)
}

/// A recovered SIB1 grant. `transport_block` is present only when the SI PDSCH
/// also decoded.
#[derive(Debug, Clone)]
pub struct Sib1 {
    pub aggregation_level: usize,
    pub cce_index: usize,
    pub transport_block: Option<Vec<u8>>,
}

/// Try to find SIB1 in this slot's grid: recover the **SI-RNTI PDCCH** (DCI 1_0)
/// at the MIB-resolved CORESET#0, then decode its PDSCH. Recovering the PDCCH is
/// what proves the cell is followable and flips the acquire machine to Tracking;
/// the SI PDSCH transport block is decoded on top (CORESET#0 being a real 24-RB
/// initial BWP, the grant and its interleaving are counted within it).
pub fn decode_sib1(grid: &Grid, p: &Sib1Params, n_slot: u32) -> Option<Sib1> {
    let n_rb = p.coreset_size_rb; // DCI 1_0 FD-RA is over CORESET#0 for SI
    let coreset = Coreset::full_band(
        p.coreset_start_rb,
        p.coreset_size_rb,
        p.coreset_start_symbol,
        p.coreset_duration,
        CceMapping::Coreset0,
        p.shift_index,
        p.n_id_dmrs,
        p.n_id_data,
        0, // n_RNTI = 0 for a common search space
    );
    let payload_bits = dci_1_0_size(n_rb, p.shared_spectrum);
    let mut found = None;

    for &(al, cce) in &p.candidates {
        let Some(hit) = decode_candidate(grid, &coreset, al, cce, payload_bits, n_slot) else {
            continue;
        };
        if hit.rnti != SI_RNTI {
            continue;
        }
        let Some(sched) = parse_dci_1_0(&hit.payload, n_rb, Dci10Layout::Si, p.dmrs_type_a_position) else {
            continue;
        };
        // The SI-RNTI PDCCH is recovered: cell context confirmed. The rest of the
        // grant follows from it with nothing left to guess.
        let mapping = if sched.vrb_interleaved { VrbMapping::Coreset0 } else { VrbMapping::NonInterleaved };
        let cfg = PdschCfg {
            rnti: SI_RNTI as u32,
            n_id: p.pdsch_n_id,
            crbs: allocated_crbs(p.coreset_start_rb, n_rb, sched.rb_start, sched.rb_size, mapping),
            start_symbol: sched.start_symbol,
            nof_symbols: sched.nof_symbols,
            codeword: sched.codeword(),
            dmrs_type: 1,
            dmrs_symbols: sched.dmrs_symbols,
            double_symbol: false,
            dmrs_ports: sched.dmrs_ports,
            nof_cdm_groups_without_data: sched.nof_cdm_groups_without_data,
            dmrs_ref_crb: p.coreset_start_rb,
            dmrs_scrambling_id: p.pdsch_dmrs_scrambling_id,
            n_scid: 0,
            second_codeword: None,
            tbs_lbrm_bits: Some(tbs_lbrm_bits(n_rb, 6, 4)),
            // Its own PDCCH may lie in SIB1's resource elements, but no SS/PBCH block (TS 38.214 §5.1.4).
            unavailable: vec![Unavailable {
                crbs: coreset.candidate_prbs(al, cce),
                symbols: ((1 << p.coreset_duration) - 1) << p.coreset_start_symbol,
                subcarriers: 0xfff,
            }],
        };
        let transport_block = decode_pdsch(grid, &cfg, n_slot, 30);
        let read = transport_block.is_some();
        let sib1 = Sib1 { aggregation_level: al, cce_index: cce, transport_block };
        if read {
            return Some(sib1);
        }
        // Part of a PDCCH can pass for one of a lower level, and then too few blocks were left out.
        found.get_or_insert(sib1);
    }
    found
}
