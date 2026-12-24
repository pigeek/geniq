//! Reading the ground-truth vectors produced by `rx/tools/dump_reference.py`.
//!
//! A vector set is a directory holding the IQ capture, its sidecar, one
//! `slot_NNN.grid` per generated slot (the transmitted grid, complex64,
//! symbol-major), and a `manifest.json` tying them together with the ground
//! truth every decoder stage is checked against: the RNTIs, the DCI/PDSCH PDUs,
//! and the transport blocks actually encoded.

use crate::pdcch::{CceMapping, Coreset};
use crate::pdsch::{Codeword, PdschCfg, Unavailable};
use num_complex::Complex32;
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

/// Resolved CORESET geometry (ground truth, for scoring only).
#[derive(Debug, Clone, Deserialize)]
pub struct CoresetTruth {
    #[serde(rename = "bwpStartRb")]
    pub bwp_start_rb: usize,
    #[serde(rename = "bwpSizeRb")]
    pub bwp_size_rb: usize,
    #[serde(rename = "startSymbolIndex")]
    pub start_symbol_index: usize,
    pub duration: usize,
    #[serde(rename = "cceRegMapping")]
    pub cce_reg_mapping: String,
    #[serde(rename = "regBundleSize")]
    pub reg_bundle_size: usize,
    #[serde(rename = "interleaverSize")]
    pub interleaver_size: usize,
    #[serde(rename = "shiftIndex")]
    pub shift_index: usize,
    /// frequencyDomainResources bitmap (one bit per 6-RB group); empty → full.
    #[serde(rename = "freqGroups", default)]
    pub freq_groups: Vec<u8>,
}

/// One DCI's ground truth — what a blind PDCCH decode must recover unaided.
#[derive(Debug, Clone, Deserialize)]
pub struct DciTruth {
    pub rnti: u32,
    #[serde(rename = "aggregationLevel")]
    pub aggregation_level: usize,
    #[serde(rename = "cceIndex")]
    pub cce_index: usize,
    #[serde(rename = "dciFormat")]
    pub dci_format: String,
    #[serde(rename = "payloadSizeBits")]
    pub payload_size_bits: usize,
    /// Payload bits as a "0110…" string, MSB first, CRC excluded.
    #[serde(rename = "payloadBits")]
    pub payload_bits: String,
    #[serde(rename = "nIdData")]
    pub n_id_data: u32,
    #[serde(rename = "nRnti")]
    pub n_rnti: u32,
    #[serde(rename = "nIdDmrs")]
    pub n_id_dmrs: u32,
    #[serde(rename = "candidatePrbs")]
    pub candidate_prbs: Vec<usize>,
    pub coreset: CoresetTruth,
}

impl CoresetTruth {
    pub fn mapping(&self) -> CceMapping {
        match self.cce_reg_mapping.as_str() {
            "nonInterleaved" => CceMapping::NonInterleaved,
            "coreset0" => CceMapping::Coreset0,
            _ => CceMapping::Interleaved {
                reg_bundle_size: self.reg_bundle_size,
                interleaver_size: self.interleaver_size,
            },
        }
    }
}

impl DciTruth {
    pub fn coreset(&self) -> Coreset {
        let c = &self.coreset;
        Coreset::with_freq(
            c.bwp_start_rb,
            c.bwp_size_rb,
            c.start_symbol_index,
            c.duration,
            c.mapping(),
            c.shift_index,
            c.freq_groups.clone(),
            self.n_id_dmrs,
            self.n_id_data,
            self.n_rnti,
        )
    }
}

/// REs a PDSCH was mapped around, as the generator applied them.
#[derive(Debug, Clone, Deserialize)]
pub struct UnavailableTruth {
    pub crbs: Vec<usize>,
    pub symbols: Vec<usize>,
    pub subcarriers: Vec<usize>,
}

/// What the second codeword of a PDSCH has of its own.
#[derive(Debug, Clone, Deserialize)]
pub struct SecondCodewordTruth {
    #[serde(rename = "qamModOrder")]
    pub qam_mod_order: usize,
    #[serde(rename = "targetCodeRate")]
    pub target_code_rate: f64,
    #[serde(rename = "tbsBits")]
    pub tbs_bits: usize,
    pub rv: usize,
}

/// PDSCH schedule ground truth (scoring only).
#[derive(Debug, Clone, Deserialize)]
pub struct PdschTruth {
    #[serde(rename = "pduIndex")]
    pub pdu_index: u32,
    pub rnti: u32,
    #[serde(rename = "rbStart")]
    pub rb_start: usize,
    #[serde(rename = "rbSize")]
    pub rb_size: usize,
    #[serde(rename = "startSymbol")]
    pub start_symbol: usize,
    #[serde(rename = "nofSymbols")]
    pub nof_symbols: usize,
    pub modulation: String,
    #[serde(rename = "qamModOrder")]
    pub qam_mod_order: u32,
    #[serde(rename = "targetCodeRate")]
    pub target_code_rate: f64,
    #[serde(rename = "mcsIndex")]
    pub mcs_index: usize,
    #[serde(rename = "mcsTable")]
    pub mcs_table: String,
    #[serde(rename = "tbsBits")]
    pub tbs_bits: usize,
    pub rv: u8,
    #[serde(rename = "secondCodeword")]
    pub second_codeword: Option<SecondCodewordTruth>,
    #[serde(rename = "nIdPdsch")]
    pub n_id_pdsch: u32,
    #[serde(rename = "mappingType")]
    pub mapping_type: String,
    #[serde(rename = "dmrsConfigType")]
    pub dmrs_config_type: u32,
    #[serde(rename = "numDmrsCdmGrpsNoData")]
    pub num_dmrs_cdm_grps_no_data: usize,
    #[serde(rename = "dmrsSymbols")]
    pub dmrs_symbols: Vec<usize>,
    /// 1 or 2 symbols per DM-RS position.
    #[serde(rename = "numFrontLoadDmrsSymbols")]
    pub num_front_load_dmrs_symbols: usize,
    #[serde(rename = "dmrsPorts")]
    pub dmrs_ports: Vec<usize>,
    #[serde(rename = "dmrsRefCrb")]
    pub dmrs_ref_crb: usize,
    /// Common resource blocks in VRB order.
    pub crbs: Vec<usize>,
    #[serde(rename = "tbsLbrmBits")]
    pub tbs_lbrm_bits: usize,
    pub unavailable: Vec<UnavailableTruth>,
    #[serde(rename = "dmrsTypeAPosition")]
    pub dmrs_type_a_position: u32,
    #[serde(rename = "dmrsScramblingId")]
    pub dmrs_scrambling_id: u32,
    pub scid: u32,
}

impl PdschTruth {
    /// The transmitted PDSCH, for validators that start from a known schedule.
    pub fn cfg(&self) -> PdschCfg {
        let mask = |bits: &[usize]| bits.iter().fold(0u16, |m, &b| m | 1 << b);
        PdschCfg {
            rnti: self.rnti,
            n_id: self.n_id_pdsch,
            crbs: self.crbs.clone(),
            start_symbol: self.start_symbol,
            nof_symbols: self.nof_symbols,
            dmrs_type: self.dmrs_config_type as usize,
            dmrs_symbols: self.dmrs_symbols.clone(),
            double_symbol: self.num_front_load_dmrs_symbols == 2,
            dmrs_ports: self.dmrs_ports.clone(),
            nof_cdm_groups_without_data: self.num_dmrs_cdm_grps_no_data,
            dmrs_ref_crb: self.dmrs_ref_crb,
            dmrs_scrambling_id: self.dmrs_scrambling_id,
            n_scid: self.scid,
            codeword: Codeword {
                modulation_order: self.qam_mod_order as usize,
                tbs_bits: self.tbs_bits,
                target_code_rate: self.target_code_rate,
                rv: self.rv as usize,
            },
            second_codeword: self.second_codeword.as_ref().map(|c| Codeword {
                modulation_order: c.qam_mod_order,
                tbs_bits: c.tbs_bits,
                target_code_rate: c.target_code_rate,
                rv: c.rv,
            }),
            tbs_lbrm_bits: Some(self.tbs_lbrm_bits),
            unavailable: self
                .unavailable
                .iter()
                .map(|u| Unavailable {
                    crbs: u.crbs.clone(),
                    symbols: mask(&u.symbols),
                    subcarriers: mask(&u.subcarriers),
                })
                .collect(),
        }
    }
}

fn one_usize() -> usize {
    1
}

#[derive(Debug, Clone, Deserialize)]
pub struct SsbTruth {
    pub pci: u32,
    #[serde(rename = "ssbBlockIndex")]
    pub ssb_block_index: u32,
    #[serde(rename = "startSymbol")]
    pub start_symbol: usize,
    #[serde(rename = "subcOrigin")]
    pub subc_origin: usize,
    #[serde(rename = "kSsb", default)]
    pub k_ssb: u32,
    /// L_max, the number of block positions in a half frame (TS 38.213 §4.1).
    #[serde(rename = "lMax")]
    pub l_max: u32,
    /// The 24 transmitted MIB bits (a_hat) as a "0"/"1" string.
    #[serde(rename = "mibBits")]
    pub mib_bits: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RefSlot {
    pub array_index: usize,
    pub sfn: u32,
    pub slot: u32,
    pub absolute_slot: u32,
    pub direction: String,
    pub nof_symbols: usize,
    pub nof_subc: usize,
    pub grid_file: String,
    /// Transport blocks actually encoded, keyed by PDSCH pduIndex (hex string).
    #[serde(default)]
    pub transport_blocks: std::collections::BTreeMap<String, String>,
    /// The same for codeword 1, where a PDSCH has one.
    #[serde(default)]
    pub second_transport_blocks: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub undecodable: Vec<i64>,
    /// Per-DCI ground truth for this slot.
    #[serde(default)]
    pub pdcch: Vec<DciTruth>,
    /// Per-PDSCH ground truth for this slot.
    #[serde(default)]
    pub pdsch: Vec<PdschTruth>,
    /// Per-SSB ground truth (block geometry + transmitted MIB bits).
    #[serde(default)]
    pub ssb: Vec<SsbTruth>,
    /// The slot's FAPI DL PDUs (PDCCH/PDSCH/SSB/...), raw. Ground truth for the
    /// blind decoder — it must recover what these describe without reading them.
    #[serde(default)]
    pub fapi_pdus: Vec<serde_json::Value>,
}

fn unhex(hex: &str) -> Vec<u8> {
    (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap()).collect()
}

impl RefSlot {
    /// The transport block a PDSCH carried in its first codeword.
    pub fn transport_block(&self, pdsch: &PdschTruth) -> Vec<u8> {
        unhex(&self.transport_blocks[&pdsch.pdu_index.to_string()])
    }

    /// The transport block of every codeword.
    pub fn codewords(&self, pdsch: &PdschTruth) -> Vec<Vec<u8>> {
        let second = self.second_transport_blocks.get(&pdsch.pdu_index.to_string());
        std::iter::once(self.transport_block(pdsch)).chain(second.map(|hex| unhex(hex))).collect()
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub source_doc: String,
    pub iq_file: String,
    pub sidecar: String,
    pub n_rb: usize,
    pub mu: u32,
    #[serde(default)]
    pub pci: u32,
    pub scs_khz: u32,
    pub dft_size: usize,
    #[serde(default = "one_usize")]
    pub nof_rx: usize,
    pub cyclic_prefix: String,
    pub nof_symbols: usize,
    pub nof_subc: usize,
    pub slots: Vec<RefSlot>,
}

/// A loaded vector set: the manifest plus the directory it lives in.
pub struct RefVectors {
    pub dir: PathBuf,
    pub manifest: Manifest,
}

impl RefVectors {
    pub fn load(dir: impl AsRef<Path>) -> Result<Self, String> {
        let dir = dir.as_ref().to_path_buf();
        let text = fs::read_to_string(dir.join("manifest.json"))
            .map_err(|e| format!("cannot read manifest.json in {}: {e}", dir.display()))?;
        let manifest: Manifest =
            serde_json::from_str(&text).map_err(|e| format!("bad manifest.json: {e}"))?;
        Ok(Self { dir, manifest })
    }

    /// Absolute path to the IQ capture file.
    pub fn iq_path(&self) -> PathBuf {
        self.dir.join(&self.manifest.iq_file)
    }

    /// Load one slot's reference (transmitted) grid as a flat symbol-major
    /// buffer of `nof_symbols * nof_subc` complex samples.
    pub fn load_grid(&self, slot: &RefSlot) -> Result<Vec<Complex32>, String> {
        let bytes = fs::read(self.dir.join(&slot.grid_file))
            .map_err(|e| format!("cannot read {}: {e}", slot.grid_file))?;
        if bytes.len() != slot.nof_symbols * slot.nof_subc * 8 {
            return Err(format!(
                "{}: expected {} bytes, got {}",
                slot.grid_file,
                slot.nof_symbols * slot.nof_subc * 8,
                bytes.len()
            ));
        }
        let mut out = Vec::with_capacity(bytes.len() / 8);
        for chunk in bytes.chunks_exact(8) {
            let re = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let im = f32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            out.push(Complex32::new(re, im));
        }
        Ok(out)
    }
}
