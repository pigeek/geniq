//! Acquire-then-track state machine.
//!
//! The sensor bootstraps a cell from nothing but the capturing radio's framing:
//!
//!   Acquiring{mib:✗ sib1:✗}  --PBCH/MIB-->  Acquiring{mib:✓ sib1:✗}
//!                            --SIB1 CRC-->   Tracking
//!
//! MIB decode fixes the cell context (SCS common, CORESET#0 / SearchSpace#0
//! geometry); a SIB1 CRC pass proves that context is followable and flips the
//! machine into the per-slot track/harvest loop. Everything here is *learned* —
//! ground truth is never consulted.

use crate::mib::{
    coreset0_crb_range, resolve_coreset0, resolve_searchspace0, Coreset0, Mib, MinChannelBw,
    Ss0Occasion,
};
use crate::sensor::SensorState;

/// The cell context learned during acquisition, used by the tracking loop.
#[derive(Debug, Clone)]
pub struct CellContext {
    pub pci: u32,
    pub scs_common_khz: u32,
    pub coreset0: Coreset0,
    pub ss0: Ss0Occasion,
    /// CORESET#0 common-RB range [start, end) at PDCCH SCS.
    pub coreset0_crb: (i32, i32),
    pub dmrs_type_a_position: u32,
    pub shared_spectrum: bool,
}

/// The acquisition/tracking machine.
#[derive(Debug, Clone)]
pub struct Acquire {
    pub state: SensorState,
    pub cell: Option<CellContext>,
}

impl Default for Acquire {
    fn default() -> Self {
        Self { state: SensorState::Acquiring { mib_ok: false, sib1_ok: false }, cell: None }
    }
}

impl Acquire {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_tracking(&self) -> bool {
        self.state == SensorState::Tracking
    }

    /// Feed a decoded MIB plus the SSB geometry the radio framed it with. Builds
    /// the cell context (CORESET#0 / SS0) and advances mib_ok. Returns false if
    /// the CORESET#0 config is unreachable for this SCS/BW (a barred/broken MIB),
    /// or if `k_ssb`, all five bits of it, says that this SSB has none: above 23 in FR1
    /// (TS 38.213 §4.1), as in an SSB that is only for RedCap devices.
    pub fn on_mib(
        &mut self,
        pci: u32,
        mib: &Mib,
        k_ssb: u32,
        ssb_scs_khz: u32,
        min_bw: MinChannelBw,
        ssb_lowest_crb_pdcch_scs: i32,
    ) -> bool {
        if k_ssb > 23 {
            return false;
        }
        let Some(coreset0) =
            resolve_coreset0(ssb_scs_khz, mib.scs_common_khz, min_bw, mib.coreset0_index, k_ssb)
        else {
            return false;
        };
        let Some(ss0) = resolve_searchspace0(mib.searchspace0_index, coreset0.n_symb as usize) else {
            return false;
        };
        let crb = coreset0_crb_range(&coreset0, ssb_lowest_crb_pdcch_scs);
        self.cell = Some(CellContext {
            pci,
            scs_common_khz: mib.scs_common_khz,
            coreset0,
            ss0,
            coreset0_crb: crb,
            dmrs_type_a_position: mib.dmrs_type_a_position,
            shared_spectrum: min_bw == MinChannelBw::SharedSpectrum,
        });
        if let SensorState::Acquiring { sib1_ok, .. } = self.state {
            self.state = SensorState::Acquiring { mib_ok: true, sib1_ok };
        }
        true
    }

    /// A SIB1 CRC pass: the learned CORESET#0 is followable → enter Tracking.
    pub fn on_sib1(&mut self) {
        if let SensorState::Acquiring { mib_ok: true, .. } = self.state {
            self.state = SensorState::Tracking;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mib::parse_mib;

    fn ref_mib() -> Mib {
        let bits: Vec<u8> = "000000010000000000000100".chars().map(|c| (c == '1') as u8).collect();
        parse_mib(&bits).unwrap()
    }

    #[test]
    fn an_ssb_without_sib1_leads_nowhere() {
        let mut a = Acquire::new();
        // Its pdcch-ConfigSIB1 is 0, which would be a CORESET#0 like any other.
        assert!(!a.on_mib(1, &ref_mib(), 31, 30, MinChannelBw::Mhz5Or10, 126));
        assert!(a.cell.is_none() && a.state == SensorState::Acquiring { mib_ok: false, sib1_ok: false });
    }

    #[test]
    fn mib_then_sib1_reaches_tracking() {
        let mut a = Acquire::new();
        assert_eq!(a.state, SensorState::Acquiring { mib_ok: false, sib1_ok: false });
        // SIB1 before MIB does nothing (no context yet).
        a.on_sib1();
        assert!(!a.is_tracking());
        // MIB fixes the cell context; band n78 → min BW 10 MHz, SSB at CRB 126.
        assert!(a.on_mib(1, &ref_mib(), 0, 30, MinChannelBw::Mhz5Or10, 126));
        assert_eq!(a.state, SensorState::Acquiring { mib_ok: true, sib1_ok: false });
        let cell = a.cell.as_ref().unwrap();
        assert_eq!((cell.coreset0.n_rb, cell.coreset0.n_symb), (24, 2));
        assert_eq!(cell.coreset0_crb, (126, 150));
        // SIB1 CRC flips to Tracking.
        a.on_sib1();
        assert!(a.is_tracking());
    }
}
