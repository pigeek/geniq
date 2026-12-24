//! The SS/PBCH block: TS 38.211 §7.3.3, §7.4.1.4, §7.4.2, §7.4.3 and TS 38.212 §7.1.

use crate::cell::{Cell, FrequencyRange};
use crate::crc::CRC24C;
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, BLANK, SUBCARRIERS};
use crate::modulation::modulate;
use crate::time::Timing;
use crate::{ofdm, polar};
use num_complex::{Complex32, Complex64};
use rustfft::FftPlanner;
use serde_json::Value;
use std::f64::consts::TAU;

pub const BLOCK_SUBCARRIERS: usize = 240;
pub const BLOCK_SYMBOLS: usize = 4;
/// Symbols of a slot with the normal prefix.
const SLOT_SYMBOLS: usize = 14;
/// First subcarrier of PSS and SSS, and their length.
const SYNC_START: usize = 56;
const SYNC_LENGTH: usize = 127;
/// E, the coded length of PBCH.
const PBCH_BITS: usize = 864;
/// G(j), Table 7.1.1-1.
const PAYLOAD_INTERLEAVER: [usize; 32] = [
    16, 23, 18, 17, 8, 30, 10, 6, 24, 7, 0, 5, 3, 2, 1, 4, 9, 11, 12, 13, 14, 15, 19, 20, 21, 22, 25, 26, 27, 28, 29, 31,
];

/// Everything the block's content depends on.
pub struct Content {
    pub cell_id: usize,
    pub sfn: usize,
    /// The second half of the frame.
    pub half_frame: usize,
    pub index: usize,
    pub l_max: usize,
    /// As PBCH says it, which is not always where the block is.
    pub k_ssb: usize,
    /// The 24 bits of BCCH-BCH-Message, TS 38.331 §6.2.2.
    pub mib: [u8; 24],
    pub beta_pss_db: f64,
}

/// An m-sequence x(i + 7) = x(i + tap) + x(i), from its first seven values.
fn m_sequence(tap: usize, start: [u8; 7]) -> [f32; SYNC_LENGTH] {
    let mut x = [0u8; SYNC_LENGTH];
    x[..7].copy_from_slice(&start);
    for i in 0..SYNC_LENGTH - 7 {
        x[i + 7] = x[i + tap] ^ x[i];
    }
    x.map(|bit| 1.0 - 2.0 * bit as f32)
}

/// d_PSS(n), §7.4.2.2.1.
fn pss(cell_id: usize) -> Vec<f32> {
    let x = m_sequence(4, [0, 1, 1, 0, 1, 1, 1]);
    (0..SYNC_LENGTH).map(|n| x[(n + 43 * (cell_id % 3)) % SYNC_LENGTH]).collect()
}

/// d_SSS(n), §7.4.2.3.1.
fn sss(cell_id: usize) -> Vec<f32> {
    let (n1, n2) = (cell_id / 3, cell_id % 3);
    let (x0, x1) = (m_sequence(4, [1, 0, 0, 0, 0, 0, 0]), m_sequence(1, [1, 0, 0, 0, 0, 0, 0]));
    let (m0, m1) = (15 * (n1 / 112) + 5 * n2, n1 % 112);
    (0..SYNC_LENGTH).map(|n| x0[(n + m0) % SYNC_LENGTH] * x1[(n + m1) % SYNC_LENGTH]).collect()
}

/// ā to a′: the MIB and the timing bits, interleaved and scrambled (§7.1.1, §7.1.2).
fn payload(content: &Content) -> Vec<u8> {
    let bit = |value: usize, position: usize| (value >> position & 1) as u8;
    let mut a = content.mib.to_vec();
    a.extend((0..4).rev().map(|i| bit(content.sfn, i)));
    a.push(content.half_frame as u8);
    // How many of the last bits are of the candidate index. The highest of k_SSB comes first where there is room.
    let index_bits = match content.l_max {
        64 => 3,
        20 => 2,
        10 => 1,
        _ => 0,
    };
    a.extend(match index_bits {
        3 => [bit(content.index, 5), bit(content.index, 4), bit(content.index, 3)],
        2 => [bit(content.k_ssb, 4), bit(content.index, 4), bit(content.index, 3)],
        1 => [bit(content.k_ssb, 4), 0, bit(content.index, 3)],
        _ => [bit(content.k_ssb, 4), 0, 0],
    });

    let is_sfn = |i: usize| (1..=6).contains(&i) || (24..28).contains(&i);
    let mut interleaved = vec![0u8; 32];
    let mut fixed = [false; 32];
    let (mut j_sfn, mut j_index, mut j_other) = (0, 11, 14);
    for (i, &value) in a.iter().enumerate() {
        let j = match i {
            i if is_sfn(i) => (j_sfn, j_sfn += 1).0,
            28 => 10,
            29.. => (j_index, j_index += 1).0,
            _ => (j_other, j_other += 1).0,
        };
        interleaved[PAYLOAD_INTERLEAVER[j]] = value;
        // Half frame, block index, and the third and second least significant SFN bits stay readable.
        fixed[PAYLOAD_INTERLEAVER[j]] = matches!(i, 25 | 26 | 28) || i >= 32 - index_bits;
    }

    let length = 32 - 3 - index_bits;
    let mut gold = Gold::new(content.cell_id as u32);
    gold.skip((content.sfn >> 1 & 3) * length);
    let mut sequence = gold.bits(length).into_iter();
    for (value, _) in interleaved.iter_mut().zip(fixed).filter(|(_, fixed)| !fixed) {
        *value ^= sequence.next().unwrap_or(0);
    }
    interleaved
}

/// The block on its own 240 × 4 grid, with the SSS at unit amplitude.
pub fn block(content: &Content) -> Vec<Vec<Complex32>> {
    let mut out = vec![vec![Complex32::default(); BLOCK_SUBCARRIERS]; BLOCK_SYMBOLS];
    let beta = amplitude(content.beta_pss_db) as f32;
    for (n, (p, s)) in pss(content.cell_id).into_iter().zip(sss(content.cell_id)).enumerate() {
        out[0][SYNC_START + n] = Complex32::new(p * beta, 0.0);
        out[2][SYNC_START + n] = Complex32::new(s, 0.0);
    }

    let mut bits = payload(content);
    CRC24C.attach(&mut bits);
    let mut coded = polar::encode_downlink(&bits, PBCH_BITS);
    // TS 38.211 §7.3.3.1: the two or three lowest bits of the block index pick the segment.
    let low = content.index % if content.l_max == 4 { 4 } else { 8 };
    let mut gold = Gold::new(content.cell_id as u32);
    gold.skip(low * PBCH_BITS);
    gold.scramble(&mut coded);
    let mut data = modulate(&coded, 2, 1.0).into_iter();

    // §7.4.1.4.1
    let i_ssb = if content.l_max == 4 { low + 4 * content.half_frame } else { low };
    let c_init = ((i_ssb + 1) * (content.cell_id / 4 + 1) << 11) + (i_ssb + 1 << 6) + content.cell_id % 4;
    let mut pilots = Gold::new(c_init as u32).qpsk(PBCH_BITS / 6).into_iter();
    for (l, line) in out.iter_mut().enumerate().skip(1) {
        for (k, element) in line.iter_mut().enumerate().filter(|(k, _)| l != 2 || !(48..192).contains(k)) {
            let next = if k % 4 == content.cell_id % 4 { pilots.next() } else { data.next() };
            *element = next.unwrap_or_default();
        }
    }
    out
}

/// One block of the document, and where it is. Its spacing need not be the carrier's, nor need its subcarriers be
/// among the carrier's.
pub struct Block {
    content: Content,
    spacing_khz: usize,
    pub mu: usize,
    /// Counted from the start of the subframe, in its own numerology.
    first_symbol: usize,
    /// From Point A to its lowest subcarrier, and to the carrier's centre.
    lowest_khz: usize,
    centre_khz: usize,
    /// Not the one devices find the cell by.
    is_own: bool,
}

impl Block {
    pub fn parse(pdu: &Value, cell: &Cell, (sfn, slot): (usize, usize)) -> Result<Self> {
        let ssb = cell.ssb.as_ref().ok_or("an SSB, but `ssbConfig` is absent")?;
        let spacing_khz = pdu.unsigned("ssbSubcarrierSpacing")?;
        let mu = (0..=6).find(|mu| 15 << mu == spacing_khz).ok_or_else(|| format!("no SSB has {spacing_khz} kHz"))?;
        let k_ssb = pdu.unsigned("SsbSubcarrierOffset")?;
        // The one devices find the cell by has a MIB that was made for what the cell says. The others are RedCap
        // devices' own, and their MIB says that there is no SIB1 (TS 38.213 §13).
        let said = pdu.optional("MibSubcarrierOffset").map(|_| pdu.unsigned("MibSubcarrierOffset")).transpose()?;
        if Some(spacing_khz) != cell.ssb_spacing_khz() || (said.is_none() && k_ssb != ssb.k_ssb) {
            return Err("its spacing or k_SSB is not what `ssbConfig` says".into());
        }
        let nothing = if cell.range == FrequencyRange::Fr1 { 31 } else { 15 };
        if said.is_some_and(|said| said != nothing) {
            return Err(format!("`MibSubcarrierOffset` can only be {nothing} here"));
        }
        let content = Content {
            cell_id: pdu.unsigned("PhysCellId")?,
            sfn,
            half_frame: usize::from(slot >= 5 << cell.mu),
            index: pdu.unsigned("SsbBlockIndex")?,
            l_max: ssb.l_max,
            k_ssb: said.unwrap_or(k_ssb),
            mib: cell.mib(sfn, said.unwrap_or(k_ssb), said.is_none())?,
            beta_pss_db: pdu.number("BetaPssDb")?,
        };

        // §7.4.3.1: offsetToPointA counts 15 kHz blocks in FR1 and 60 kHz blocks in FR2, and k_SSB 15 kHz
        // subcarriers in FR1, common ones in FR2-1, and the block's own in FR2-2.
        let (grid_unit, offset_unit) = match cell.range {
            FrequencyRange::Fr1 => (15, 15),
            FrequencyRange::Fr2_1 => (60, cell.scs_khz),
            FrequencyRange::Fr2_2 => (60, spacing_khz),
        };
        let lowest_khz = pdu.unsigned("ssbOffsetPointA")? * SUBCARRIERS * grid_unit + k_ssb * offset_unit;
        let block_khz = SUBCARRIERS * cell.scs_khz;
        if lowest_khz < cell.first_crb * block_khz {
            return Err("the SSB starts below the carrier".into());
        }
        if lowest_khz + BLOCK_SUBCARRIERS * spacing_khz > (cell.first_crb + cell.blocks) * block_khz {
            return Err("the SSB ends above the carrier".into());
        }

        // The contract counts symbols of the carrier's spacing, with the normal prefix that every SSB has.
        let symbol = (SLOT_SYMBOLS * (slot % (1 << cell.mu))) as f64 + pdu.number("StartSymbolIndex")?;
        let first_symbol = symbol * spacing_khz as f64 / cell.scs_khz as f64;
        if first_symbol < 0.0 || first_symbol.fract() != 0.0 {
            return Err(format!("the SSB starts at symbol {first_symbol} of its own"));
        }
        let first_symbol = first_symbol as usize;
        if first_symbol + BLOCK_SYMBOLS > SLOT_SYMBOLS << mu {
            return Err("the SSB runs past the end of the subframe".into());
        }
        let centre_khz = (2 * cell.first_crb + cell.blocks) * SUBCARRIERS / 2 * cell.scs_khz;
        Ok(Block { content, spacing_khz, mu, first_symbol, lowest_khz, centre_khz, is_own: said.is_some() })
    }

    /// Tells the SSBs of a cell apart, which are at different frequencies. The one devices find it by comes first.
    pub fn place(&self) -> (bool, usize) {
        (self.is_own, self.lowest_khz)
    }

    /// Whether its elements are the carrier's too.
    pub fn is_on_the_carriers_grid(&self, cell: &Cell) -> bool {
        self.spacing_khz == cell.scs_khz && !cell.extended_cp && self.lowest_khz % cell.scs_khz == 0
    }

    /// Its elements at unit amplitude of the SSS.
    pub fn elements(&self) -> Vec<Vec<Complex32>> {
        block(&self.content)
    }

    /// From the carrier's centre to its lowest subcarrier.
    pub fn offset_khz(&self) -> i64 {
        self.lowest_khz as i64 - self.centre_khz as i64
    }

    /// Onto the grid of the carrier's slot it starts in, on every port.
    pub fn map(&self, grid: &mut Grid) -> Result<()> {
        let first_symbol = self.first_symbol % SLOT_SYMBOLS;
        if first_symbol + BLOCK_SYMBOLS > grid.symbols {
            return Err("the SSB runs past the end of the slot".into());
        }
        let first = self.lowest_khz / self.spacing_khz - grid.first_crb * SUBCARRIERS;
        for (l, line) in self.elements().iter().enumerate() {
            self.put(grid, l, line, first_symbol + l, first);
        }
        Ok(())
    }

    /// Grids of its own 20 resource blocks, one for each slot of its numerology it is in, with that slot's number
    /// in the subframe and the block's first symbol there. Case E has blocks that are in two.
    pub fn own_grids(&self, ports: usize) -> Vec<(usize, usize, Grid)> {
        let elements = self.elements();
        let symbols: Vec<usize> = (self.first_symbol..self.first_symbol + BLOCK_SYMBOLS).collect();
        let in_slot = |part: &[usize]| {
            let slot = part[0] / SLOT_SYMBOLS;
            let mut grid = Grid::new(ports, SLOT_SYMBOLS, BLOCK_SUBCARRIERS / SUBCARRIERS, 0);
            for &symbol in part {
                let l = symbol - self.first_symbol;
                self.put(&mut grid, l, &elements[l], symbol % SLOT_SYMBOLS, 0);
            }
            (slot, part[0] % SLOT_SYMBOLS, grid)
        };
        symbols.chunk_by(|a, b| a / SLOT_SYMBOLS == b / SLOT_SYMBOLS).map(in_slot).collect()
    }

    /// Symbol `l` of the block, on every port of a grid.
    fn put(&self, grid: &mut Grid, l: usize, line: &[Complex32], symbol: usize, first: usize) {
        let (pss, sss, pbch) = (grid.pen(1, amplitude(self.content.beta_pss_db)), grid.pen(1, 1.0), grid.pen(2, 1.0));
        for port in 0..grid.ports {
            for (k, &value) in line.iter().enumerate() {
                // The block owns all of its 20 × 4 blocks; the unused edges next to PSS and SSS are empty.
                let mark = match (l, (SYNC_START..SYNC_START + SYNC_LENGTH).contains(&k)) {
                    _ if value == Complex32::default() => BLANK,
                    (0, true) => pss,
                    (2, true) => sss,
                    _ => pbch,
                };
                grid.put(mark, (port, symbol, first + k), value);
            }
        }
    }
}

/// Turns blocks into samples of the carrier's sample rate, by TS 38.211 §5.3.1 in their own numerology.
pub struct Sampler {
    planner: FftPlanner<f32>,
    /// Size of the carrier's own transform, and its spacing.
    size: usize,
    carrier_khz: usize,
    /// Hz of the mixer whose phase is compensated, or 0.
    upconversion_hz: f64,
}

impl Sampler {
    pub fn new(size: usize, carrier_khz: usize, upconversion_hz: f64) -> Self {
        Sampler { planner: FftPlanner::new(), size, carrier_khz, upconversion_hz }
    }

    /// Adds a block to `samples`, the first of which is the `begin`-th of the block's subframe.
    pub fn add(&mut self, block: &Block, begin: i64, samples: &mut [Complex32]) {
        let size = self.size * self.carrier_khz / block.spacing_khz;
        let timing = Timing { mu: block.mu, extended_cp: false };
        let to_samples = |units: u64| units as i64 * size as i64 / 2048;
        let first_after = to_samples(timing.start(block.first_symbol + BLOCK_SYMBOLS));
        if first_after <= begin || to_samples(timing.start(block.first_symbol)) >= begin + samples.len() as i64 {
            return;
        }
        // Its subcarriers may lie between the bins of its own transform.
        let (bin, rest) = (block.offset_khz().div_euclid(block.spacing_khz as i64), block.offset_khz().rem_euclid(block.spacing_khz as i64));
        let between = rest as f64 / block.spacing_khz as f64;
        let fft = self.planner.plan_fft_inverse(size);
        // The level of an element is its power in watts whatever its width (TS 38.214 §4.1), so the scale is that of
        // the carrier's own.
        let scale = ofdm::scale(self.size);
        for (l, line) in block.elements().iter().enumerate() {
            let symbol = block.first_symbol + l;
            let useful = timing.start(symbol) + timing.prefix(symbol);
            let turn = ofdm::mixer_phase(self.upconversion_hz, useful, timing);
            let factor = Complex64::from_polar(scale, turn);
            let mut bins = vec![Complex32::default(); size];
            for (k, &value) in line.iter().enumerate() {
                let value = Complex64::new(value.re as f64, value.im as f64) * factor;
                bins[(bin + k as i64).rem_euclid(size as i64) as usize] = Complex32::new(value.re as f32, value.im as f32);
            }
            fft.process(&mut bins);
            for n in -to_samples(timing.prefix(symbol))..size as i64 {
                let at = to_samples(useful) + n - begin;
                let Some(sample) = usize::try_from(at).ok().and_then(|at| samples.get_mut(at)) else { continue };
                let turn = Complex64::from_polar(1.0, TAU * between * n as f64 / size as f64);
                *sample += bins[n.rem_euclid(size as i64) as usize] * Complex32::new(turn.re as f32, turn.im as f32);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(first_symbol: usize, mu: usize) -> Block {
        let content = Content { cell_id: 1, sfn: 0, half_frame: 0, index: 1, l_max: 64, k_ssb: 0, mib: [0; 24], beta_pss_db: 0.0 };
        Block { content, spacing_khz: 15 << mu, mu, first_symbol, lowest_khz: 0, centre_khz: 0, is_own: false }
    }

    #[test]
    fn a_block_of_case_e_can_be_in_two_slots() {
        let parts = |first| at(first, 4).own_grids(1).iter().map(|(slot, symbol, _)| (*slot, *symbol)).collect::<Vec<_>>();
        assert_eq!(parts(8), [(0, 8)]);
        assert_eq!(parts(12), [(0, 12), (1, 0)]);
        assert_eq!(parts(40), [(2, 12), (3, 0)]);
        let whole = at(12, 4).elements();
        let grids = at(12, 4).own_grids(1);
        for (l, line) in whole.iter().enumerate() {
            let (_, _, grid) = &grids[l / 2];
            assert_eq!(grid.symbol(0, [12, 13, 0, 1][l]), line);
        }
    }
}
