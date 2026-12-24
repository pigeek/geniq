//! PDSCH: TS 38.211 §7.3.1 and §7.4.1.1 to §7.4.1.2, from a projection PDU to resource elements.

use crate::dmrs::{ConfigType, Identity, Port, Timing};
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, FULL_BLOCK, SUBCARRIERS};
use crate::ldpc::{encode_transport_block, RateMatch};
use crate::modulation;
use crate::pn23::Pn23;
use num_complex::Complex32;
use serde_json::Value;

/// PDSCH-to-DM-RS EPRE by CDM groups without data, TS 38.214 Table 4.1-1, as a boost of the DM-RS.
pub const DMRS_BOOST_DB: [f64; 3] = [0.0, 3.0, 4.77];

struct Codeword {
    qm: usize,
    /// Transport block size in bits.
    tbs: usize,
    code_rate: f64,
    rv: usize,
    layers: usize,
}

struct Ptrs {
    time_density: usize,
    frequency_density: usize,
    /// Index of the DM-RS port it goes with, and k_ref^RE.
    port: usize,
    k_ref: usize,
    amplitude: f64,
}

/// Resource elements the PDSCH is mapped around, in common resource blocks.
struct Pattern {
    blocks: std::iter::StepBy<std::ops::Range<usize>>,
    mask: u16,
    symbols: Vec<u8>,
}

pub struct Pdsch {
    pub index: usize,
    rnti: usize,
    n_id: usize,
    codewords: Vec<Codeword>,
    tbs_lbrm: usize,
    /// Where in PN23 the coded bits start, of a PDSCH that sends those and no transport block.
    test_bits: Option<usize>,
    /// Common resource blocks in the order data fills them.
    blocks: Vec<usize>,
    config: ConfigType,
    dmrs: Timing,
    ports: Vec<usize>,
    groups_without_data: usize,
    identity: Identity,
    /// The common resource block DM-RS subcarrier 0 is in.
    reference_block: usize,
    amplitude: f64,
    dmrs_amplitude: f64,
    ptrs: Option<Ptrs>,
    patterns: Vec<Pattern>,
}

/// Layers of each codeword, Table 7.3.1.3-1.
fn layers_per_codeword(layers: usize, codewords: usize) -> Result<Vec<usize>> {
    match (layers, codewords) {
        (1..=4, 1) => Ok(vec![layers]),
        (5..=8, 2) => Ok(vec![layers / 2, layers.div_ceil(2)]),
        _ => Err(format!("{layers} layers cannot carry {codewords} codeword(s)")),
    }
}

/// Virtual resource blocks to common resource blocks, §7.3.1.6, in ascending order of virtual block.
fn map_blocks(pdu: &Value, first_crb: usize) -> Result<Vec<usize>> {
    let bwp_start = first_crb + pdu.unsigned("BWPStart")?;
    let bwp_size = pdu.unsigned("BWPSize")?;
    let coreset_start = bwp_start + pdu.unsigned("coresetStartPoint")?;

    let virtual_blocks: Vec<usize> = if pdu.unsigned("resourceAlloc")? == 0 {
        // RBGs sit on the common grid, so the first may be short (TS 38.214 §5.1.2.2.1).
        let (bitmap, p) = (pdu.bitmap("rbBitmap")?, pdu.unsigned("rbgSize")?.max(1));
        (0..bwp_size).filter(|vrb| bitmap.get((bwp_start % p + vrb) / p) == Some(&1)).collect()
    } else {
        let start = pdu.unsigned("rbStart")?;
        (start..start + pdu.unsigned("rbSize")?).collect()
    };

    // The interleaver's first block, its size, the bundle size, and how far into a bundle it starts.
    let (start, size, bundle, offset) = match pdu.text("pdschTransType")? {
        "nonInterleavedOther" => return Ok(virtual_blocks.iter().map(|n| bwp_start + n).collect()),
        "nonInterleavedCommon" => return Ok(virtual_blocks.iter().map(|n| coreset_start + n).collect()),
        "interleavedOther" => {
            let bundle = pdu.unsigned("VRBtoPRBBundleSize")?.max(1);
            (bwp_start, bwp_size, bundle, bwp_start % bundle)
        }
        "interleavedCommon" => (coreset_start, pdu.unsigned("initialDlBwpSize")?, 2, coreset_start % 2),
        "interleavedCoreset0" => (coreset_start, pdu.unsigned("initialDlBwpSize")?, 2, 0),
        other => return Err(format!("unknown transmission type {other}")),
    };
    let bundles = (size + offset).div_ceil(bundle);
    let columns = bundles / 2;
    let physical = |j: usize| if j + 1 == bundles { j } else { j % 2 * columns + j / 2 };
    virtual_blocks
        .iter()
        .map(|&n| {
            if n >= size {
                return Err(format!("virtual resource block {n} is past the {size} the interleaver covers"));
            }
            let position = n + offset;
            // Bundle 0 starts `offset` blocks in, and it maps to itself, so the shift cancels.
            Ok(start + physical(position / bundle) * bundle + position % bundle - offset)
        })
        .collect()
}

impl Pdsch {
    pub fn parse(pdu: &Value, cell: &crate::cell::Cell) -> Result<Self> {
        let layers = pdu.unsigned("nrOfLayers")?;
        let second = pdu.optional("secondCodeword");
        let split = layers_per_codeword(layers, 1 + usize::from(second.is_some()))?;
        let codewords = std::iter::once(pdu).chain(second).zip(split);
        let codewords: Vec<Codeword> = codewords
            .map(|(cw, layers)| {
                Ok(Codeword {
                    qm: modulation::order(cw.text("modulation")?)?,
                    tbs: cw.unsigned("TBSize")?,
                    code_rate: cw.number("targetCodeRate")?,
                    rv: cw.unsigned("rvIndex")? % 4,
                    layers,
                })
            })
            .collect::<Result<_>>()?;

        let config = ConfigType::new(pdu.unsigned("dmrsConfigType")?)?;
        let port_mask = pdu.unsigned("dmrsPorts")?;
        let ports: Vec<usize> = (0..12).filter(|p| port_mask >> p & 1 == 1).collect();
        if ports.len() != layers {
            return Err(format!("{layers} layer(s) but {} DM-RS port(s)", ports.len()));
        }
        let identity = Identity {
            n_id: [pdu.unsigned("dlDmrsScramblingId")?, pdu.unsigned("dlDmrsScramblingId1")?],
            n_scid: pdu.unsigned("SCID")?.min(1),
            low_papr: pdu.get_field("lowPaprDmrs")?.as_bool() == Some(true),
        };
        let groups_without_data = pdu.unsigned("numDmrsCdmGrpsNoData")?;
        if !(1..=config.cdm_groups()).contains(&groups_without_data) {
            return Err(format!("{groups_without_data} CDM groups without data"));
        }
        let start = pdu.unsigned("StartSymbolIndex")?;
        // The layers share the power.
        let data_db = pdu.number("powerControlOffsetSSDb")? - 10.0 * (layers as f64).log10();

        let ptrs = pdu.optional("ptrs").map(|ptrs| -> Result<Ptrs> {
            let (port, offset) = (ptrs.unsigned("PTRSPortIndex")?, ptrs.unsigned("PTRSReOffset")?);
            Ok(Ptrs {
                time_density: ptrs.unsigned("PTRSTimeDensity")?.max(1),
                frequency_density: ptrs.unsigned("PTRSFreqDensity")?.max(1),
                port,
                k_ref: config.ptrs_subcarrier(port, offset)?,
                amplitude: amplitude(data_db + ptrs.number("PTRSEpreRatioDb")?),
            })
        });

        let patterns = pdu.list("rateMatchPatterns")?.iter().map(|p| {
            let start = cell.first_crb + p.unsigned("rbStart")?;
            let bits = p.bitmap("reMask")?;
            Ok(Pattern {
                blocks: (start..start + p.unsigned("rbSize")?).step_by(p.unsigned("rbStep")?.max(1)),
                mask: bits.iter().enumerate().fold(0, |mask, (k, &bit)| mask | (bit as u16) << k),
                symbols: p.bitmap("symbPos")?,
            })
        });

        Ok(Pdsch {
            index: pdu.unsigned("pduIndex")?,
            rnti: pdu.unsigned("RNTI")?,
            n_id: pdu.unsigned("nIdPdsch")?,
            codewords,
            tbs_lbrm: pdu.unsigned("tbsLbrm")?,
            test_bits: pdu.optional("pn23Start").map(|_| pdu.unsigned("pn23Start")).transpose()?,
            blocks: map_blocks(pdu, cell.first_crb)?,
            config,
            dmrs: Timing {
                allocation: start..start + pdu.unsigned("NrOfSymbols")?,
                marked: pdu.bitmap("dlDmrsSymbPos")?,
                double_symbol: pdu.unsigned("numFrontLoadDmrsSymbols")? == 2,
            },
            ports,
            groups_without_data,
            identity,
            reference_block: match pdu.unsigned("refPoint")? {
                0 => 0,
                _ => cell.first_crb + pdu.unsigned("BWPStart")? + pdu.unsigned("coresetStartPoint")?,
            },
            amplitude: amplitude(data_db),
            dmrs_amplitude: amplitude(data_db + DMRS_BOOST_DB[groups_without_data - 1]),
            ptrs: ptrs.transpose()?,
            patterns: patterns.collect::<Result<_>>()?,
        })
    }

    pub fn layers(&self) -> usize {
        self.ports.len()
    }

    /// Transport block sizes in bits, one per codeword. A PDSCH with test bits has none.
    pub fn block_sizes(&self) -> Vec<usize> {
        let blocks = if self.test_bits.is_some() { &[] } else { &self.codewords[..] };
        blocks.iter().map(|cw| cw.tbs).collect()
    }

    /// The largest value a real or imaginary part can take.
    pub fn peak(&self) -> f64 {
        let data = self.codewords.iter().map(|cw| modulation::peak(cw.qm) * self.amplitude).fold(0.0, f64::max);
        let pilots = self.dmrs_amplitude.max(self.ptrs.as_ref().map_or(0.0, |p| p.amplitude));
        data.max(pilots * std::f64::consts::FRAC_1_SQRT_2)
    }

    /// Write the PDSCH and its reference signals. Returns what the user should know about it.
    pub fn map(&self, grid: &mut Grid, slot: usize, payloads: &[Vec<u8>]) -> Result<Vec<String>> {
        let mut warnings = Vec::new();
        let (dmrs, allocation) = (&self.dmrs, self.dmrs.allocation.clone());
        if allocation.end > grid.symbols {
            return Err(format!("symbol {} is past the end of the slot", allocation.end - 1));
        }
        let blocks: Vec<usize> =
            self.blocks.iter().map(|&crb| grid.carrier_block(crb, "PDSCH")).collect::<Result<_>>()?;

        // Subcarriers of each carrier block that are available, by symbol.
        let mut free = vec![vec![FULL_BLOCK; grid.blocks]; grid.symbols];
        for pattern in &self.patterns {
            let covered = pattern.blocks.clone().filter_map(|crb| crb.checked_sub(grid.first_crb));
            for rb in covered.filter(|&rb| rb < grid.blocks) {
                for (symbol, _) in pattern.symbols.iter().enumerate().filter(|(_, &bit)| bit == 1) {
                    free[symbol][rb] &= !pattern.mask;
                }
            }
        }

        let first_symbol = grid.symbols * slot + 1;
        let last = self.blocks.iter().max().map_or(0, |crb| crb + 1);
        let ports: Vec<Port> =
            self.ports.iter().map(|&p| self.config.port(p, dmrs.double_symbol)).collect::<Result<_>>()?;

        // PT-RS first: it is left out where an element is taken, and data then avoids where it is.
        if let Some(ptrs) = &self.ptrs {
            let layer = self.ports.iter().position(|&p| p == ptrs.port);
            let layer = layer.ok_or(format!("PT-RS goes with DM-RS port {}, which is not used", 1000 + ptrs.port))?;
            let first_dmrs = dmrs.first_in(allocation.clone()).ok_or("PT-RS without DM-RS")?;
            let port = ports[layer];
            let sequences = self.identity.sequences(self.config, first_symbol + first_dmrs, last - self.reference_block);
            let sequence = sequences.of(port);
            let reference = (0..self.config.per_block())
                .find(|&i| self.config.position(port, i).0 == ptrs.k_ref)
                .ok_or("PT-RS subcarrier without DM-RS")?;
            // Blocks are numbered from the lowest scheduled one up, whatever order data takes.
            let mut ascending: Vec<(usize, usize)> = self.blocks.iter().copied().zip(blocks.iter().copied()).collect();
            ascending.sort_unstable();
            let k = ptrs.frequency_density;
            let first = self.rnti % if ascending.len() % k == 0 { k } else { ascending.len() % k };
            let mark = grid.pen(2, ptrs.amplitude);
            for symbol in dmrs.ptrs_symbols(ptrs.time_density) {
                for &(crb, rb) in ascending.iter().skip(first).step_by(k) {
                    if free[symbol][rb] >> ptrs.k_ref & 1 == 1 {
                        free[symbol][rb] &= !(1 << ptrs.k_ref);
                        let r = sequence[(crb - self.reference_block) * self.config.per_block() + reference];
                        grid.put(mark, (layer, symbol, rb * SUBCARRIERS + ptrs.k_ref), r * ptrs.amplitude as f32);
                    }
                }
            }
        }

        let occupied = (0..self.groups_without_data).fold(0, |mask, g| mask | self.config.group_mask(g));
        let own = ports.iter().fold(0, |mask, port| mask | self.config.group_mask(port.cdm_group));
        let mut covered = Vec::new();
        let mark = grid.pen(2, self.dmrs_amplitude);
        for symbol in allocation.clone().filter(|&s| dmrs.is_dmrs(s)) {
            let sequences = self.identity.sequences(self.config, first_symbol + symbol, last - self.reference_block);
            let time = |port: Port| if dmrs.is_second(symbol) { port.time_sign } else { 1.0 };
            for (&crb, &rb) in self.blocks.iter().zip(&blocks) {
                if free[symbol][rb] & own != own && covered.last() != Some(&symbol) {
                    covered.push(symbol);
                }
                for (layer, &port) in ports.iter().enumerate() {
                    let sequence = sequences.of(port);
                    for i in 0..self.config.per_block() {
                        let (k, k_prime) = self.config.position(port, i);
                        let sign = time(port) * if k_prime == 1 { port.frequency_sign } else { 1.0 };
                        let r = sequence[(crb - self.reference_block) * self.config.per_block() + i];
                        grid.put(mark, (layer, symbol, rb * SUBCARRIERS + k), r * (sign * self.dmrs_amplitude as f32));
                    }
                }
                free[symbol][rb] &= !occupied;
            }
        }
        if !covered.is_empty() {
            warnings.push(format!(
                "PDSCH {} has its DM-RS overwritten on symbol(s) {covered:?}. No receiver can decode this transport block.",
                self.index
            ));
        }

        // Where data goes: by subcarrier over the virtual blocks, then by symbol (§7.3.1.5).
        let mut elements: Vec<(usize, usize)> = Vec::new();
        for symbol in allocation {
            for &rb in &blocks {
                let mask = free[symbol][rb];
                elements.extend((0..SUBCARRIERS).filter(|k| mask >> k & 1 == 1).map(|k| (symbol, rb * SUBCARRIERS + k)));
            }
        }

        let mut first_layer = 0;
        let mut test_bits = self.test_bits.map(Pn23::at);
        for (q, cw) in self.codewords.iter().enumerate() {
            let g = elements.len() * cw.layers * cw.qm;
            let rm = RateMatch {
                g,
                qm: cw.qm,
                layers: cw.layers,
                rv: cw.rv,
                tbs_lbrm: Some(self.tbs_lbrm),
                taken: 0,
            };
            let mut bits = match &mut test_bits {
                Some(sequence) => sequence.bits(g),
                None => encode_transport_block(&payloads[q], cw.code_rate, &rm)?,
            };
            // §7.3.1.1
            let c_init = (self.rnti << 15) + (q << 14) + self.n_id;
            Gold::new(c_init as u32 & 0x7fff_ffff).scramble(&mut bits);
            let symbols: Vec<Complex32> = modulation::modulate(&bits, cw.qm, self.amplitude);
            let mark = grid.pen(cw.qm, self.amplitude);
            for (&(symbol, k), group) in elements.iter().zip(symbols.chunks_exact(cw.layers)) {
                for (layer, &value) in group.iter().enumerate() {
                    grid.put(mark, (first_layer + layer, symbol, k), value);
                }
            }
            first_layer += cw.layers;
        }
        Ok(warnings)
    }
}
