//! What is common to every slot: numerology, the carrier, and the MIB.

use crate::coreset0_tables::*;
use crate::fields::{Fields, Result};
use serde_json::Value;

/// TS 38.104 Table 5.1-1.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum FrequencyRange {
    Fr1,
    Fr2_1,
    Fr2_2,
}

impl FrequencyRange {
    fn of(centre_mhz: f64) -> Self {
        match centre_mhz {
            f if f < 24250.0 => Self::Fr1,
            f if f < 52600.0 => Self::Fr2_1,
            _ => Self::Fr2_2,
        }
    }
}

/// Bands for which TS 38.213 §13 takes the tables for a minimum channel bandwidth of 40 MHz: n79 and
/// n104 (TS 38.104 Table 5.4.2.3-1). The document gives a frequency, not a band.
const MIN_40_MHZ_BANDS: [(f64, f64); 2] = [(4400.0, 5000.0), (6425.0, 7125.0)];

pub struct Ssb {
    pub l_max: usize,
    spacing_khz: usize,
    pub k_ssb: usize,
    /// N_SSB^QCL, which only shared spectrum in FR1 has.
    pub position_qcl: Option<usize>,
    pdcch_config_sib1: u8,
}

pub struct Cell {
    pub mu: usize,
    pub scs_khz: usize,
    pub extended_cp: bool,
    /// Resource blocks of the carrier, and its first common resource block.
    pub blocks: usize,
    pub first_crb: usize,
    /// Centre of the carrier, and of the uplink's where that is another one (FDD).
    pub centre_mhz: f64,
    pub uplink_centre_mhz: f64,
    pub range: FrequencyRange,
    pub type_a_position: usize,
    pub ssb: Option<Ssb>,
    pub warnings: Vec<String>,
}

impl Cell {
    /// From the document: `fapi.cellConfig`, and `waveform.si` for the one field the contract leaves there.
    pub fn parse(document: &Value) -> Result<Self> {
        let config = document.get_field("fapi")?.get_field("cellConfig")?;
        let mu = config.unsigned("mu")?;
        if mu > 6 {
            return Err(format!("numerology {mu} does not exist"));
        }
        let centre_mhz = config.number("carrierCentreFrequencyMHz")?;
        let mut cell = Cell {
            mu,
            scs_khz: 15 << mu,
            extended_cp: config.text("CyclicPrefix")? == "extended",
            blocks: config.unsigned("carrierBandwidthRb")?,
            first_crb: config.unsigned("offsetToCarrier")?,
            centre_mhz,
            uplink_centre_mhz: match config.optional("uplinkCarrierCentreFrequencyMHz") {
                Some(_) => config.number("uplinkCarrierCentreFrequencyMHz")?,
                None => centre_mhz,
            },
            range: FrequencyRange::of(centre_mhz),
            type_a_position: config.unsigned("dmrsTypeAPosition")?,
            ssb: None,
            warnings: Vec::new(),
        };
        if cell.blocks == 0 || cell.blocks > 275 {
            return Err(format!("a carrier of {} resource blocks", cell.blocks));
        }
        if let Some(ssb) = config.optional("ssbConfig").filter(|s| s.get("enabled") == Some(&Value::Bool(true))) {
            let k_ssb = ssb.unsigned("SsbSubcarrierOffset")?;
            let spacing_khz = ssb.unsigned("ssbSubcarrierSpacing")?;
            let position_qcl = ssb.optional("ssbPositionQcl").map(|_| ssb.unsigned("ssbPositionQcl")).transpose()?;
            let possible = |qcl| match cell.range {
                FrequencyRange::Fr1 => [1, 2, 4, 8].contains(&qcl) && k_ssb % 2 == 0,
                FrequencyRange::Fr2_1 => false,
                FrequencyRange::Fr2_2 => [32, 64].contains(&qcl),
            };
            if position_qcl.is_some_and(|qcl| !possible(qcl)) {
                return Err("in shared spectrum ssb-PositionQCL is 1, 2, 4 or 8 and k_SSB even, or it is 32 or 64 above 52.6 GHz (TS 38.213 §4.1)".into());
            }
            let sib1 = document.pointer("/waveform/si/sib1");
            let pdcch_config_sib1 = match cell.pdcch_config_sib1(sib1, spacing_khz, k_ssb, position_qcl.is_some()) {
                Ok(value) => value,
                Err(reason) => {
                    cell.warnings.push(format!("{reason} The MIB carries pdcch-ConfigSIB1 = 0, so no receiver finds SIB1."));
                    0
                }
            };
            cell.ssb = Some(Ssb { l_max: ssb.unsigned("Lmax")?, spacing_khz, k_ssb, position_qcl, pdcch_config_sib1 });
        }
        Ok(cell)
    }

    pub fn symbols_per_slot(&self) -> usize {
        if self.extended_cp { 12 } else { 14 }
    }

    /// controlResourceSetZero and searchSpaceZero, by looking the authored values up in TS 38.213 §13.
    fn pdcch_config_sib1(&self, sib1: Option<&Value>, ssb_khz: usize, k_ssb: usize, shared: bool) -> Result<u8> {
        let missing = "The document has no SIB1 configuration.";
        let sib1 = sib1.filter(|sib1| sib1.get("enabled") == Some(&Value::Bool(true))).ok_or(missing)?;
        let (coreset0, space0) = (sib1.optional("coreset0").ok_or(missing)?, sib1.optional("searchSpace0").ok_or(missing)?);

        let wide = MIN_40_MHZ_BANDS.iter().any(|&(low, high)| (low..=high).contains(&self.centre_mhz));
        let table = match (ssb_khz, self.scs_khz, wide) {
            (120 | 480 | 960, common, _) if self.range == FrequencyRange::Fr2_2 && common == ssb_khz => TABLE_13_10A,
            _ if self.range == FrequencyRange::Fr2_2 => &[],
            (15, 15, _) if shared => TABLE_13_1A,
            (30, 30, _) if shared => TABLE_13_4A,
            _ if shared => &[],
            (15, 15, _) => TABLE_13_1,
            (15, 30, _) => TABLE_13_2,
            (30, 15, false) => TABLE_13_3,
            (30, 30, false) => TABLE_13_4,
            (30, 15, true) => TABLE_13_5,
            (30, 30, true) => TABLE_13_6,
            (120, 60, _) => TABLE_13_7,
            (120, 120, _) => TABLE_13_8,
            (240, 60, _) => TABLE_13_9,
            (240, 120, _) => TABLE_13_10,
            _ => &[],
        };
        if table.is_empty() {
            return Err(format!("No CORESET#0 exists for an SSB at {ssb_khz} kHz and PDCCH at {} kHz.", self.scs_khz));
        }
        let (n_rb, n_symb) = (coreset0.unsigned("nRb")?, coreset0.unsigned("nSymb")?);
        let (pattern, offset) = (coreset0.unsigned("muxPattern")?, coreset0.number("rbOffset")?);
        let set = table.iter().position(|&(table_pattern, rb, symb, table_offset)| {
            let table_offset = table_offset - i16::from(table_offset < 0 && k_ssb != 0);
            (table_pattern as usize, rb as usize, symb as usize, table_offset as f64) == (pattern, n_rb, n_symb, offset)
        });
        let set = set.ok_or_else(|| {
            format!("No controlResourceSetZero gives a CORESET#0 of {n_rb} blocks x {n_symb} symbols at offset {offset}.")
        })?;
        // Patterns 2 and 3 have a single entry each (Tables 13-13 to 13-15A).
        let space = if table[set].0 != 1 {
            0
        } else {
            let (o, m) = (space0.number("O")?, space0.number("M")?);
            let (sets, first) = (space0.unsigned("nSlots")?, space0.unsigned("firstSymbol")?);
            let fr2 = fr2_search_spaces(match self.scs_khz {
                480 => 1.25,
                960 => 0.625,
                _ => 2.5,
            });
            let table = if self.range == FrequencyRange::Fr1 { TABLE_13_11 } else { &fr2 };
            let found = table.iter().position(|&(row_o, row_m, row_first)| {
                let row_first = if row_first == N_SYMB { n_symb } else { row_first as usize };
                (row_o, row_m, row_first) == (o, m, first) && sets == if row_m == 0.5 { 2 } else { 1 }
            });
            found.ok_or_else(|| {
                format!("No searchSpaceZero gives O = {o}, M = {m}, {sets} search space set(s) per slot, first symbol {first}.")
            })?
        };
        Ok((set << 4 | space) as u8)
    }

    /// BCCH-BCH-Message, TS 38.331 §6.2.2: 24 bits, first bit first. Without SIB1, `k_ssb` says so and
    /// pdcch-ConfigSIB1 is 0 (TS 38.213 §13).
    pub fn mib(&self, sfn: usize, k_ssb: usize, points_to_sib1: bool) -> Result<[u8; 24]> {
        let ssb = self.ssb.as_ref().ok_or("no SSB is configured")?;
        // subCarrierSpacingCommon is scs15or60 or scs30or120, and always the latter in FR2-2 without shared spectrum.
        let mut wide = matches!(self.scs_khz, 30 | 120) || self.range == FrequencyRange::Fr2_2;
        let mut offset = k_ssb & 0xf;
        // In shared spectrum it says N_SSB^QCL (TS 38.213 Table 4.1-2), in FR1 with the lowest bit of the offset (Table
        // 4.1-1). That bit is only free below 24, where k_SSB is a place (TS 38.211 §7.4.3.1).
        match ssb.position_qcl {
            Some(qcl) if self.range == FrequencyRange::Fr2_2 => wide = qcl == 64,
            Some(qcl) => {
                wide = qcl >= 4;
                if k_ssb < 24 {
                    offset = offset & !1 | usize::from(matches!(qcl, 2 | 8));
                }
            }
            None => {}
        }
        let fields = [
            (0, 1), // the choice of `mib`
            (sfn >> 4 & 0x3f, 6),
            (usize::from(wide), 1),
            (offset, 4),
            (usize::from(self.type_a_position == 3), 1),
            (if points_to_sib1 { ssb.pdcch_config_sib1 as usize } else { 0 }, 8),
            (1, 1), // cellBarred: notBarred
            (0, 1), // intraFreqReselection: allowed
            (0, 1), // spare
        ];
        let mut bits = [0u8; 24];
        let packed = fields.iter().flat_map(|&(value, length)| (0..length).rev().map(move |i| (value >> i & 1) as u8));
        bits.iter_mut().zip(packed).for_each(|(slot, bit)| *slot = bit);
        Ok(bits)
    }

    pub fn ssb_spacing_khz(&self) -> Option<usize> {
        self.ssb.as_ref().map(|ssb| ssb.spacing_khz)
    }
}
