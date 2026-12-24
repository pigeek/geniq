//! PUCCH formats 0 to 4 and their DM-RS, TS 38.211 §6.3.2 and §6.4.1.3, with UCI as TS 38.212 §6.3.1 has it.

use crate::cell::Cell;
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, SUBCARRIERS};
use crate::hops::{has_transform, transform_peak, Hop};
use crate::{low_papr, modulation, uci};
use num_complex::{Complex32, Complex64};
use rustfft::FftPlanner;
use serde_json::Value;
use std::f64::consts::{FRAC_1_SQRT_2, PI};
use std::ops::Range;

/// What a format needs besides what all of them have.
enum Format {
    /// The cyclic shift is the information.
    Zero,
    /// Time-domain orthogonal sequence i.
    One { sequence: usize },
    Two { n_id_dmrs: usize },
    /// Formats 3 and 4. `type_2` has N_ID^0 when the DM-RS is a low-PAPR sequence of type 2.
    Transformed { additional_dmrs: bool, type_2: Option<usize> },
}

pub struct Pucch {
    pub index: usize,
    /// Bits of HARQ-ACK, CSI part 1, CSI part 2 and SR, and of HARQ-ACK of priority 0 next to that of priority 1.
    /// A positive SR on format 0 or 1 is no bit.
    pub control_bits: [usize; 5],
    format: Format,
    hops: Vec<Hop>,
    /// n_IRB of each block when the PUCCH is interlaced, TS 38.211 §4.4.4.6.
    interlaced: Option<Vec<usize>>,
    /// N_SF and n of the code that lets devices share formats 2 to 4: format 4 always has one, the others
    /// only on a single interlace.
    spreading: (usize, usize),
    symbols: Range<usize>,
    rnti: usize,
    n_id: usize,
    hopping_id: usize,
    group_hopping: bool,
    sequence_hopping: bool,
    initial_shift: usize,
    positive_sr: bool,
    qm: usize,
    /// maxCodeRate in hundredths, so that the sizes it decides are exact.
    code_rate: usize,
    amplitude: f64,
}

/// φ_i(m) of format 1's orthogonal sequence, as a share of a turn, Table 6.3.2.4.1-2: the i-th row of a
/// discrete Fourier transform, and for four symbols of a Hadamard matrix.
fn orthogonal(length: usize, i: usize, m: usize) -> f64 {
    let turns = if length == 4 { 2 * ((i & m & 1) ^ (i >> 1 & m >> 1 & 1)) } else { i * m % length };
    turns as f64 / length as f64
}

/// c_init of §6.4.1.3.2.1 for symbol `position` of the frame.
fn pilot_seed(position: usize, n_id: usize) -> usize {
    ((position + 1) * (2 * n_id + 1) << 17) + 2 * n_id
}

/// DM-RS of formats 3 and 4 by symbol of the PUCCH, Table 6.4.1.3.3.2-1.
fn long_dmrs(symbols: usize, hopping: bool, additional: bool) -> &'static [usize] {
    match (symbols, additional) {
        (4, _) if hopping => &[0, 2],
        (4, _) => &[1],
        (5, _) => &[0, 3],
        (6 | 7, _) => &[1, 4],
        (8, _) => &[1, 5],
        (9, _) => &[1, 6],
        (10 | 11, false) => &[2, 7],
        (12, false) => &[2, 8],
        (13, false) => &[2, 9],
        (_, false) => &[3, 10],
        (10, true) => &[1, 3, 6, 8],
        (11, true) => &[1, 3, 6, 9],
        (12, true) => &[1, 4, 7, 10],
        (13, true) => &[1, 4, 7, 11],
        (_, true) => &[1, 5, 8, 12],
    }
}

/// Coded UCI of two parts in the order it is sent, TS 38.212 §6.3.1.6. `distances` has for each symbol with
/// UCI how far the nearest DM-RS is, which is what the sets of Table 6.3.1.6-1 come from: part 1 fills the
/// nearest symbols first and shares the last ones it needs with part 2, evenly.
fn interleave(one: &[u8], two: &[u8], distances: &[usize], per_symbol: usize, qm: usize) -> Vec<u8> {
    let mut left = one.len() / qm;
    let mut share = vec![0; distances.len()];
    // Symbols three and more away are one set.
    for distance in 1..=3 {
        let members: Vec<usize> = (0..distances.len()).filter(|&s| distances[s].min(3) == distance).collect();
        let taken = left.min(members.len() * per_symbol);
        for (nth, &symbol) in members.iter().enumerate() {
            share[symbol] = taken / members.len() + usize::from(nth < taken % members.len());
        }
        left -= taken;
    }
    let (mut one, mut two) = (one.iter(), two.iter());
    let of_symbol = |count: usize| {
        let mut bits: Vec<u8> = one.by_ref().take(count * qm).copied().collect();
        bits.extend(two.by_ref().take((per_symbol - count) * qm));
        bits
    };
    share.into_iter().flat_map(of_symbol).collect()
}

impl Pucch {
    pub fn parse(pdu: &Value, cell: &Cell) -> Result<Self> {
        let flag = |name: &str| Ok::<_, String>(pdu.get_field(name)?.as_bool() == Some(true));
        let number = pdu.unsigned("FormatType")?;
        let (first, count) = (pdu.unsigned("StartSymbolIndex")?, pdu.unsigned("NrOfSymbols")?);
        let lengths = if matches!(number, 0 | 2) { 1..=2 } else { 4..=14 };
        if number > 4 || !lengths.contains(&count) {
            return Err(format!("there is no PUCCH format {number} of {count} symbols"));
        }
        let (start, size) = (pdu.unsigned("prbStart")?, pdu.unsigned("prbSize")?);
        let bitmap = pdu.optional("rbBitmap").map(|_| pdu.bitmap("rbBitmap")).transpose()?;
        let sizes = match (&bitmap, number) {
            (None, _) => 1..=16,
            (Some(_), 0 | 1) => 10..=11,
            (Some(_), 2 | 3) => 10..=22,
            _ => return Err(format!("PUCCH format {number} is not interlaced")),
        };
        if !sizes.contains(&size) || (number >= 3 && !has_transform(size)) {
            return Err(format!("PUCCH format {number} does not have {size} resource blocks"));
        }
        let hopping = flag("freqHopFlag")?;
        if hopping && bitmap.is_some() {
            return Err("an interlaced PUCCH does not hop".into());
        }
        let second = if hopping { pdu.unsigned("secondHopPRB")? } else { start };
        if hopping && count == 1 {
            return Err("a PUCCH of one symbol has no second hop".into());
        }
        if start.max(second) + size > pdu.unsigned("BWPSize")? {
            return Err("the PUCCH reaches outside its bandwidth part".into());
        }
        let origin = cell.first_crb + pdu.unsigned("BWPStart")?;
        let (blocks, interlaced) = match &bitmap {
            None => ((origin + start..origin + start + size).collect(), None),
            Some(bitmap) => {
                let chosen: Vec<usize> = (0..bitmap.len()).filter(|&rb| bitmap[rb] == 1).collect();
                if bitmap.len() != pdu.unsigned("BWPSize")? || chosen.len() != size {
                    return Err(format!("the bitmap has {} of {} blocks, not {size}", chosen.len(), bitmap.len()));
                }
                let interlaces = match pdu.unsigned("SubcarrierSpacing")? {
                    15 => 10,
                    30 => 5,
                    other => return Err(format!("there are no interlaces at {other} kHz")),
                };
                (chosen.iter().map(|rb| origin + rb).collect(), Some(chosen.iter().map(|rb| rb / interlaces).collect()))
            }
        };
        let hops = Hop::split(first..first + count, blocks, hopping.then_some(origin + second));

        let format = match number {
            0 => Format::Zero,
            1 => Format::One { sequence: pdu.unsigned("TimeDomainOccIdx")? },
            2 => Format::Two { n_id_dmrs: pdu.unsigned("DmrsScramblingId")? },
            _ => {
                // dmrs-UplinkTransformPrecodingPUCCH makes the DM-RS a low-PAPR sequence of type 2.
                let type_2 = if flag("lowPaprDmrs")? { Some(pdu.unsigned("DmrsScramblingId")?) } else { None };
                Format::Transformed { additional_dmrs: flag("AddDmrsFlag")?, type_2 }
            }
        };
        let spreading = (pdu.unsigned("PreDftOccLen")?.max(1), pdu.unsigned("PreDftOccIdx")?);
        let codes: &[usize] = match (number, &interlaced) {
            (4, _) => &[2, 4],
            (2 | 3, Some(_)) => &[1, 2, 4],
            _ => &[1],
        };
        if !codes.contains(&spreading.0) || spreading.1 >= spreading.0 {
            return Err(format!("format {number} has no orthogonal sequence {} of length {} here", spreading.1, spreading.0));
        }

        let scheduling_request = pdu.unsigned("SrBitLen")?;
        let field = |name: &str| if number <= 1 { Ok(0) } else { pdu.unsigned(name) };
        let control_bits = [
            pdu.unsigned("BitLenHarq")?,
            field("BitLenCsiPart1")?,
            field("BitLenCsiPart2")?,
            field("SrBitLen")?,
            if pdu.optional("BitLenLowPriorityHarq").is_some() { field("BitLenLowPriorityHarq")? } else { 0 },
        ];
        let total: usize = control_bits.iter().sum();
        let fits = match number {
            0 | 1 => total <= 2 && total + scheduling_request > 0,
            2 => (3..=1706).contains(&total) && scheduling_request <= 4 && control_bits[2] == 0,
            _ => (3..=1706).contains(&total) && scheduling_request <= 4,
        };
        // HARQ-ACK of two priorities comes without CSI, TS 38.212 §6.3.1.1.4.
        let mixed = control_bits[4] > 0 && (control_bits[0] == 0 || control_bits[1] + control_bits[2] > 0);
        if !fits || mixed {
            return Err(format!(
                "PUCCH format {number} does not carry HARQ-ACK, CSI part 1, CSI part 2, SR and HARQ-ACK of priority 0 of {control_bits:?} bits"
            ));
        }
        let (group_hopping, sequence_hopping) = (flag("groupHopFlag")?, flag("sequenceHopFlag")?);
        if group_hopping && sequence_hopping {
            return Err("it hops either between groups or between sequences".into());
        }
        Ok(Pucch {
            index: pdu.unsigned("pduIndex")?,
            control_bits,
            format,
            hops,
            interlaced,
            spreading,
            symbols: first..first + count,
            rnti: pdu.unsigned("RNTI")?,
            n_id: pdu.unsigned("dataScramblingId")?,
            hopping_id: pdu.unsigned("hoppingId")?,
            group_hopping,
            sequence_hopping,
            initial_shift: pdu.unsigned("InitialCyclicShift")?,
            positive_sr: number <= 1 && scheduling_request > 0,
            qm: if flag("pi2Bpsk")? { 1 } else { 2 },
            code_rate: (pdu.number("maxCodeRate")? * 100.0).round() as usize,
            amplitude: amplitude(pdu.number("powerControlOffsetSSDb")?),
        })
    }

    pub fn hops(&self) -> &[Hop] {
        &self.hops
    }

    /// The largest value a real or imaginary part can take, or hardly ever exceeds after a transform.
    pub fn peak(&self) -> f64 {
        self.amplitude * match self.format {
            Format::Zero | Format::One { .. } => 1.0,
            Format::Two { .. } => FRAC_1_SQRT_2,
            Format::Transformed { .. } => {
                // A code leaves only every N_SF-th subcarrier, with the power of all of them.
                let (spreading, _) = self.spreading;
                let peak = transform_peak(self.hops[0].subcarriers() / spreading, FRAC_1_SQRT_2);
                (peak * (spreading as f64).sqrt()).max(1.0)
            }
        }
    }

    fn hop_of(&self, symbol: usize) -> usize {
        usize::from(symbol >= self.hops[0].symbols.end)
    }

    /// u and v of one symbol's low-PAPR sequence, §6.3.2.2.1.
    fn group_and_number(&self, slot: usize, symbol: usize, length: usize) -> (usize, usize) {
        let position = 2 * slot + self.hop_of(symbol);
        let group = if self.group_hopping { low_papr::group_hop(self.hopping_id / 30, position) } else { 0 };
        let u = (group + self.hopping_id) % 30;
        let v = if self.sequence_hopping && length >= 72 {
            low_papr::sequence_hop(32 * (self.hopping_id / 30) + self.hopping_id % 30, position)
        } else {
            0
        };
        (u, v)
    }

    /// The low-PAPR sequence of one symbol, with the shift of §6.3.2.2.2.
    ///
    /// It runs over the whole PUCCH, except that formats 0 and 1 repeat it on every block of an interlace,
    /// each with a further shift m_int.
    fn sequence(&self, slot: usize, symbols_per_slot: usize, symbol: usize, shift: usize) -> Result<Vec<Complex32>> {
        let mut c = Gold::new(self.hopping_id as u32);
        c.skip(8 * (symbols_per_slot * slot + symbol));
        let n_cs = c.bits(8).iter().rev().fold(0, |value, &bit| value << 1 | bit as usize);
        let of = |length: usize, m_int: usize| {
            let (u, v) = self.group_and_number(slot, symbol, length);
            low_papr::sequence(u, v, 2.0 * PI * ((shift + n_cs + m_int) % SUBCARRIERS) as f64 / SUBCARRIERS as f64, length)
        };
        match (&self.format, &self.interlaced) {
            (Format::Zero | Format::One { .. }, Some(n_irb)) => {
                let blocks: Result<Vec<_>> = n_irb.iter().map(|n| of(SUBCARRIERS, 5 * n)).collect();
                Ok(blocks?.concat())
            }
            _ => of(self.hops[0].subcarriers(), 0),
        }
    }

    /// m_cs of format 0, TS 38.213 §9.2.3 to §9.2.5: neighbours in a Gray code are as far apart as they can be.
    fn information_shift(&self, ack: &[u8]) -> usize {
        match *ack {
            [] => 0,
            [one] => 6 * one as usize + if self.positive_sr { 3 } else { 0 },
            _ => 3 * [0, 1, 3, 2][usize::from(ack[0] << 1 | ack[1])] + usize::from(self.positive_sr),
        }
    }

    /// The UCI of formats 2 to 4, coded and scrambled, for symbols with `distances` to their nearest DM-RS.
    fn coded_bits(&self, distances: &[usize], per_symbol: usize, content: &[Vec<u8>; 5]) -> Result<Vec<u8>> {
        let [ack, csi_1, csi_2, sr, low] = content;
        let total = distances.len() * per_symbol * self.qm;
        let first = [ack.as_slice(), sr, csi_1].concat(); // TS 38.212 §6.3.1.1.3
        // CSI part 2 has three bits or more (§6.3.1.1.3). HARQ-ACK of priority 0 is not padded.
        let mut second = [low.as_slice(), csi_2].concat();
        if !csi_2.is_empty() {
            second.resize(second.len().max(3), 0);
        }
        let mut bits = if second.is_empty() {
            uci::encode(&first, total, self.qm)?
        } else {
            // Tables 6.3.1.4.1-1 and 6.3.1.4.3-1, where a second code block's CRC is not counted.
            let with_crc = first.len() + match first.len() { ..=11 => 0, 12..=19 => 6, _ => 11 };
            let size = self.qm * (100 * with_crc).div_ceil(self.code_rate.max(1) * self.qm);
            if size >= total {
                return Err(format!("the second part of the control information gets none of the {total} coded bits"));
            }
            let parts = [uci::encode(&first, size, self.qm)?, uci::encode(&second, total - size, self.qm)?];
            match self.format {
                Format::Two { .. } => parts.concat(), // §6.3.1.6
                _ => interleave(&parts[0], &parts[1], distances, per_symbol, self.qm),
            }
        };
        uci::scramble(&mut bits, self.rnti, self.n_id);
        Ok(bits)
    }

    /// Every symbol of the PUCCH, over its blocks. `content` is in the order of `control_bits`.
    fn lines(&self, slot: usize, symbols_per_slot: usize, content: &[Vec<u8>; 5]) -> Result<Vec<Vec<Complex32>>> {
        let subcarriers = self.hops[0].subcarriers();
        let sequence = |symbol: usize, shift: usize| self.sequence(slot, symbols_per_slot, symbol, shift);
        let first = self.symbols.start;
        match self.format {
            Format::Zero => {
                let shift = self.initial_shift + self.information_shift(&content[0]);
                self.symbols.clone().map(|symbol| sequence(symbol, shift)).collect()
            }

            // DM-RS on every other symbol from the first, data on the rest, each spread within its hop.
            Format::One { sequence: i } => {
                // One bit is sent as BPSK, whose points are those of π/2-BPSK at even positions. A positive
                // SR alone is a 0.
                let ack = if content[0].is_empty() { &[0][..] } else { &content[0] };
                let d = modulation::modulate(ack, ack.len(), 1.0)[0];
                let mut out = Vec::with_capacity(self.symbols.len());
                for hop in &self.hops {
                    let is_dmrs = |symbol: &usize| (symbol - first) % 2 == 0;
                    let pilots = hop.symbols.clone().filter(is_dmrs).count();
                    let lengths = [hop.symbols.len() - pilots, pilots];
                    if i >= lengths[0].min(lengths[1]) {
                        return Err(format!("{} symbols have no orthogonal sequence {i}", self.symbols.len()));
                    }
                    let mut seen = [0; 2];
                    for symbol in hop.symbols.clone() {
                        let kind = usize::from(is_dmrs(&symbol));
                        let w = Complex64::cis(2.0 * PI * orthogonal(lengths[kind], i, seen[kind]));
                        seen[kind] += 1;
                        let w = Complex32::new(w.re as f32, w.im as f32) * if kind == 1 { Complex32::new(1.0, 0.0) } else { d };
                        out.push(sequence(symbol, self.initial_shift)?.into_iter().map(|r| r * w).collect());
                    }
                }
                Ok(out)
            }

            // DM-RS on every third subcarrier from the second, QPSK on the others.
            Format::Two { n_id_dmrs } => {
                let (spreading, n_0) = self.spreading;
                let distances = vec![1; self.symbols.len()];
                let bits = self.coded_bits(&distances, subcarriers * 2 / 3 / spreading, content)?;
                let mut data = modulation::modulate(&bits, 2, 1.0).into_iter();
                let line = |symbol: usize| {
                    let c_init = pilot_seed(symbols_per_slot * slot + symbol, n_id_dmrs);
                    let blocks = &self.hops[self.hop_of(symbol)].blocks;
                    let r = Gold::new((c_init & 0x7fff_ffff) as u32).qpsk(blocks.last().map_or(0, |crb| crb + 1) * SUBCARRIERS / 3);
                    let mut line = Vec::with_capacity(subcarriers);
                    for (block, crb) in blocks.iter().enumerate() {
                        // w_n(i), Tables 6.3.2.5A-1 and -2, with another n on each block of an interlace.
                        let n = (n_0 + self.interlaced.as_ref().map_or(0, |n_irb| n_irb[block])) % spreading;
                        let w = |i: usize| if (n & i % spreading & 1) ^ (n >> 1 & (i % spreading) >> 1 & 1) == 1 { -1.0 } else { 1.0 };
                        let (mut value, mut i) = (Complex32::default(), 0);
                        for k in 0..SUBCARRIERS {
                            if k % 3 == 1 {
                                // The sequence and its code count from common resource block 0.
                                let m = crb * SUBCARRIERS / 3 + k / 3;
                                line.push(r[m / spreading] * w(m));
                                continue;
                            }
                            if i % spreading == 0 {
                                value = data.next().unwrap_or_default();
                            }
                            line.push(value * w(i));
                            i += 1;
                        }
                    }
                    line
                };
                Ok(self.symbols.clone().map(line).collect())
            }

            Format::Transformed { additional_dmrs, type_2 } => {
                let (spreading, n) = self.spreading;
                let dmrs = long_dmrs(self.symbols.len(), self.hops.len() == 2, additional_dmrs);
                let nearest = |l: usize| dmrs.iter().map(|d| d.abs_diff(l)).min().unwrap_or(0);
                let distances: Vec<usize> = (0..self.symbols.len()).map(nearest).filter(|&d| d > 0).collect();
                let per_symbol = subcarriers / spreading;
                let bits = self.coded_bits(&distances, per_symbol, content)?;
                let data = modulation::modulate(&bits, self.qm, 1.0 / (subcarriers as f64).sqrt());
                let mut data = data.chunks_exact(per_symbol);
                let transform = FftPlanner::new().plan_fft_forward(subcarriers);
                // w_n(m) = e^{−j2πnm/N_SF}, Tables 6.3.2.6.3-1 and -2, by quarter turns.
                let quarters = [Complex32::new(1.0, 0.0), Complex32::new(0.0, -1.0), Complex32::new(-1.0, 0.0), Complex32::new(0.0, 1.0)];
                let w = |m: usize| quarters[4 / spreading * n * m % 4];
                // The DM-RS shift that is as orthogonal, Table 6.4.1.3.3.1-1.
                let shift = [0, 6, 3, 9][n];
                let line = |l: usize| {
                    if dmrs.contains(&l) {
                        if let Some(n_id) = type_2 {
                            let (u, _) = self.group_and_number(slot, first + l, subcarriers);
                            return low_papr::type_2(u, pilot_seed(symbols_per_slot * slot + first + l, n_id), subcarriers);
                        }
                        return sequence(first + l, shift);
                    }
                    let block = data.next().unwrap_or_default();
                    let mut line: Vec<Complex32> = (0..spreading).flat_map(|m| block.iter().map(move |&d| d * w(m))).collect();
                    transform.process(&mut line);
                    Ok(line)
                };
                (0..self.symbols.len()).map(line).collect()
            }
        }
    }

    /// Add the PUCCH to what the grid holds: devices add up on the air.
    pub fn map(&self, grid: &mut Grid, slot: usize, content: &[Vec<u8>; 5]) -> Result<()> {
        if self.symbols.end > grid.symbols {
            return Err(format!("symbol {} is past the end of the slot", self.symbols.end - 1));
        }
        for (symbol, line) in self.symbols.clone().zip(self.lines(slot, grid.symbols, content)?) {
            for (&crb, values) in self.hops[self.hop_of(symbol)].blocks.iter().zip(line.chunks_exact(SUBCARRIERS)) {
                let rb = grid.carrier_block(crb, "PUCCH")?;
                let out = &mut grid.symbol_mut(0, symbol)[rb * SUBCARRIERS..][..SUBCARRIERS];
                out.iter_mut().zip(values).for_each(|(out, &value)| *out += value * self.amplitude as f32);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Devices on one resource block are told apart by these: any two of a length are orthogonal.
    #[test]
    fn time_domain_sequences_are_orthogonal() {
        for length in 1..=7 {
            for (i, j) in (0..length).flat_map(|i| (0..length).map(move |j| (i, j))) {
                let product = |m| Complex64::cis(2.0 * PI * (orthogonal(length, i, m) - orthogonal(length, j, m)));
                let sum: Complex64 = (0..length).map(product).sum();
                assert!((sum.norm() - if i == j { length as f64 } else { 0.0 }).abs() < 1e-9, "{length} {i} {j}");
            }
        }
    }

    /// TS 38.212 §6.3.1.6 for 14 symbols with two DM-RS: part 1 fills symbols 2, 4, 9 and 11 and then
    /// takes from 1, 5, 8 and 12, the first of them one more than the others.
    #[test]
    fn part_one_is_next_to_the_dmrs() {
        let symbols: Vec<usize> = (0..14).filter(|l| ![3, 10].contains(l)).collect();
        let distances: Vec<usize> = symbols.iter().map(|l| l.abs_diff(3).min(l.abs_diff(10))).collect();
        let sent = interleave(&[1; 2 * (4 * 12 + 9)], &[0; 2 * (8 * 12 - 9)], &distances, 12, 2);
        let share = |l: usize| sent.chunks(24).nth(symbols.iter().position(|&s| s == l).unwrap()).unwrap().iter().sum::<u8>() / 2;
        assert_eq!([2, 4, 9, 11].map(share), [12; 4]);
        assert_eq!([1, 5, 8, 12].map(share), [3, 2, 2, 2]);
        assert_eq!([0, 6, 7, 13].map(share), [0; 4]);
    }
}
