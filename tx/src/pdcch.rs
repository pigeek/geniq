//! PDCCH: TS 38.212 §7.3.2 to §7.3.4 and TS 38.211 §7.3.2, §7.4.1.3.

use crate::cell::Cell;
use crate::crc::CRC24C;
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, SUBCARRIERS};
use crate::modulation::modulate;
use crate::pn23::Pn23;
use crate::polar;
use num_complex::Complex32;
use serde_json::Value;

const REGS_PER_CCE: usize = 6;
/// Subcarriers of a REG that carry DM-RS, 4k' + 1.
const DMRS_SUBCARRIERS: [usize; 3] = [1, 5, 9];
const DATA_BITS_PER_CCE: usize = REGS_PER_CCE * (SUBCARRIERS - DMRS_SUBCARRIERS.len()) * 2;

struct Coreset {
    /// Common resource blocks, lowest first.
    blocks: Vec<usize>,
    first_symbol: usize,
    duration: usize,
    /// REG bundle size L, interleaver rows R and n_shift; None when not interleaved.
    interleaver: Option<(usize, usize, usize)>,
    n_id_dmrs: usize,
    reference_block: usize,
    /// DM-RS fills whole contiguous pieces of the CORESET (`allContiguousRBs`).
    wide_dmrs: bool,
}

impl Coreset {
    fn parse(pdu: &Value, cell: &Cell) -> Result<Self> {
        let bwp_start = cell.first_crb + pdu.unsigned("BWPStart")?;
        let is_coreset0 = pdu.text("CoreSetType")? == "coreset0";
        // Groups of six start at the first multiple of six inside the bandwidth part (TS 38.213 §10.1);
        // CORESET#0's start wherever the MIB put it.
        let first = if is_coreset0 { bwp_start } else { bwp_start.div_ceil(6) * 6 };
        let groups = pdu.bitmap("FreqDomainResource")?;
        let used = groups.iter().enumerate().filter(|(_, &bit)| bit == 1);
        let blocks: Vec<usize> = used.flat_map(|(g, _)| first + 6 * g..first + 6 * g + 6).collect();
        let interleaver = match pdu.text("CceRegMappingType")? {
            "interleaved" => {
                let (l, r) = (pdu.unsigned("RegBundleSize")?, pdu.unsigned("InterleaverSize")?);
                Some((l.max(1), r.max(1), pdu.unsigned("ShiftIndex")?))
            }
            _ => None,
        };
        let reference_block = if is_coreset0 { blocks.first().copied().unwrap_or(0) } else { 0 };
        let coreset = Coreset {
            blocks,
            first_symbol: pdu.unsigned("StartSymbolIndex")?,
            duration: pdu.unsigned("DurationSymbols")?,
            interleaver,
            n_id_dmrs: pdu.unsigned("dmrsScramblingId")?,
            reference_block,
            wide_dmrs: pdu.text("precoderGranularity")? == "allContiguousRBs",
        };
        if let Some((l, r, _)) = interleaver {
            if coreset.regs() % (l * r) != 0 {
                return Err(format!("a CORESET of {} REGs cannot be interleaved with L = {l}, R = {r}", coreset.regs()));
            }
        }
        Ok(coreset)
    }

    fn regs(&self) -> usize {
        self.blocks.len() * self.duration
    }

    /// REGs of one CCE, §7.3.2.2. REGs are numbered by time first, then by frequency.
    fn cce(&self, index: usize) -> impl Iterator<Item = usize> + '_ {
        let bundle = self.interleaver.map_or(REGS_PER_CCE, |(l, _, _)| l);
        let per_cce = REGS_PER_CCE / bundle;
        (index * per_cce..(index + 1) * per_cce).flat_map(move |x| {
            let mapped = match self.interleaver {
                None => x,
                Some((l, r, shift)) => {
                    let count = self.regs() / l;
                    (x % r * (count / r) + x / r + shift) % count
                }
            };
            mapped * bundle..(mapped + 1) * bundle
        })
    }

    /// Every REG of the contiguous pieces of the CORESET that hold one of `regs`.
    fn pieces_with(&self, regs: &[usize]) -> Vec<usize> {
        let mut pieces: Vec<Vec<usize>> = Vec::new();
        for (block, crb) in self.blocks.iter().enumerate() {
            match pieces.last_mut() {
                Some(piece) if self.blocks[piece[piece.len() - 1]] + 1 == *crb => piece.push(block),
                _ => pieces.push(vec![block]),
            }
        }
        let used = |block: &usize| regs.iter().any(|reg| reg / self.duration == *block);
        let whole = pieces.into_iter().filter(|piece| piece.iter().any(used)).flatten();
        whole.flat_map(|block| block * self.duration..(block + 1) * self.duration).collect()
    }
}

/// The coded bits of one DCI.
fn encode(payload: &[u8], rnti: usize, level: usize) -> Vec<u8> {
    // §7.3.2: the CRC is computed with 24 ones in front, and its last 16 bits are masked by the RNTI.
    let mut padded = vec![1u8; CRC24C.len()];
    padded.extend_from_slice(payload);
    let mut parity = CRC24C.parity(&padded);
    parity[8..].iter_mut().enumerate().for_each(|(i, bit)| *bit ^= (rnti >> (15 - i) & 1) as u8);

    polar::encode_downlink(&[payload, &parity].concat(), DATA_BITS_PER_CCE * level)
}

/// Every DCI of one PDCCH PDU.
pub fn map(pdu: &Value, cell: &Cell, grid: &mut Grid, slot: usize) -> Result<()> {
    let coreset = Coreset::parse(pdu, cell)?;
    if coreset.first_symbol + coreset.duration > grid.symbols {
        return Err("the CORESET runs past the end of the slot".into());
    }
    let last = coreset.blocks.last().map_or(0, |crb| crb + 1 - coreset.reference_block);
    // §7.4.1.3.1
    let sequences: Vec<Vec<Complex32>> = (coreset.first_symbol..coreset.first_symbol + coreset.duration)
        .map(|l| {
            let time = (grid.symbols * slot + l + 1) as u64;
            let n_id = coreset.n_id_dmrs as u64;
            Gold::new((((time * (2 * n_id + 1)) << 17) + 2 * n_id) as u32 & 0x7fff_ffff).qpsk(3 * last)
        })
        .collect();

    // Power of the DM-RS in each REG that has any.
    let mut pilots: Vec<Option<f64>> = vec![None; coreset.regs()];
    let mut sent = Vec::new();
    for dci in pdu.list("dci")? {
        let (first_cce, level) = (dci.unsigned("CceIndex")?, dci.unsigned("AggregationLevel")?);
        if (first_cce + level) * REGS_PER_CCE > coreset.regs() {
            return Err(format!("CCEs {first_cce} to {} are past the CORESET's end", first_cce + level - 1));
        }
        let mut bits = if dci.optional("pn23Start").is_some() {
            Pn23::at(dci.unsigned("pn23Start")?).bits(DATA_BITS_PER_CCE * level)
        } else {
            let payload = dci.bitmap("Payload")?;
            if !(12..=140).contains(&payload.len()) {
                return Err(format!("a DCI of {} bits", payload.len()));
            }
            encode(&payload, dci.unsigned("RNTI")?, level)
        };
        // §7.3.2.3
        let (n_id, n_rnti) = (dci.unsigned("ScramblingId")? as u64, dci.unsigned("ScramblingRNTI")? as u64);
        Gold::new(((n_rnti << 16) + n_id) as u32 & 0x7fff_ffff).scramble(&mut bits);
        let gain = amplitude(dci.number("powerControlOffsetSSDb")?);
        let mut data = modulate(&bits, 2, gain).into_iter();
        let mark = grid.pen(2, gain);

        // §7.3.2.5: over all REGs of the PDCCH, by subcarrier and then by symbol.
        let mut regs: Vec<usize> = (first_cce..first_cce + level).flat_map(|cce| coreset.cce(cce)).collect();
        regs.sort_unstable_by_key(|reg| (reg % coreset.duration, reg / coreset.duration));
        for &reg in &regs {
            if pilots[reg].replace(gain).is_some() {
                return Err(format!("two PDCCHs of one CORESET share REG {reg}"));
            }
            let rb = grid.carrier_block(coreset.blocks[reg / coreset.duration], "PDCCH")?;
            let symbol = coreset.first_symbol + reg % coreset.duration;
            for k in (0..SUBCARRIERS).filter(|k| !DMRS_SUBCARRIERS.contains(k)) {
                grid.put(mark, (0, symbol, rb * SUBCARRIERS + k), data.next().unwrap_or_default());
            }
        }
        sent.push((regs, gain));
    }
    if coreset.wide_dmrs {
        for (regs, gain) in &sent {
            coreset.pieces_with(regs).into_iter().for_each(|reg| _ = pilots[reg].get_or_insert(*gain));
        }
    }

    // §7.4.1.3.2
    for (reg, gain) in pilots.into_iter().enumerate().filter_map(|(reg, gain)| Some((reg, gain?))) {
        let (l, crb) = (reg % coreset.duration, coreset.blocks[reg / coreset.duration]);
        let rb = grid.carrier_block(crb, "PDCCH")?;
        let mark = grid.pen(2, gain);
        for (n, k) in DMRS_SUBCARRIERS.into_iter().enumerate() {
            let pilot = sequences[l][3 * (crb - coreset.reference_block) + n];
            grid.put(mark, (0, coreset.first_symbol + l, rb * SUBCARRIERS + k), pilot * gain as f32);
        }
    }
    Ok(())
}
