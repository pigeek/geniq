//! SRS, TS 38.211 §6.4.1.4.

use crate::cell::Cell;
use crate::fields::{Fields, Result};
use crate::grid::{amplitude, Grid, SUBCARRIERS};
use crate::hops::Hop;
use crate::low_papr;
use serde_json::Value;
use std::f64::consts::PI;

/// m_SRS,b for b = 0 to 3 by C_SRS, Table 6.4.1.4.3-1. N_b is m_SRS,b−1 / m_SRS,b.
#[rustfmt::skip]
const BANDWIDTHS: [[usize; 4]; 64] = [
    [4, 4, 4, 4], [8, 4, 4, 4], [12, 4, 4, 4], [16, 4, 4, 4], [16, 8, 4, 4], [20, 4, 4, 4],
    [24, 4, 4, 4], [24, 12, 4, 4], [28, 4, 4, 4], [32, 16, 8, 4], [36, 12, 4, 4], [40, 20, 4, 4],
    [48, 16, 8, 4], [48, 24, 12, 4], [52, 4, 4, 4], [56, 28, 4, 4], [60, 20, 4, 4], [64, 32, 16, 4],
    [72, 24, 12, 4], [72, 36, 12, 4], [76, 4, 4, 4], [80, 40, 20, 4], [88, 44, 4, 4], [96, 32, 16, 4],
    [96, 48, 24, 4], [104, 52, 4, 4], [112, 56, 28, 4], [120, 60, 20, 4], [120, 40, 8, 4], [120, 24, 12, 4],
    [128, 64, 32, 4], [128, 64, 16, 4], [128, 16, 8, 4], [132, 44, 4, 4], [136, 68, 4, 4], [144, 72, 36, 4],
    [144, 48, 24, 12], [144, 48, 16, 4], [144, 16, 8, 4], [152, 76, 4, 4], [160, 80, 40, 4], [160, 80, 20, 4],
    [160, 32, 16, 4], [168, 84, 28, 4], [176, 88, 44, 4], [184, 92, 4, 4], [192, 96, 48, 4], [192, 96, 24, 4],
    [192, 64, 16, 4], [192, 24, 8, 4], [208, 104, 52, 4], [216, 108, 36, 4], [224, 112, 56, 4], [240, 120, 60, 4],
    [240, 80, 20, 4], [240, 48, 16, 8], [240, 24, 12, 4], [256, 128, 64, 4], [256, 128, 32, 4], [256, 16, 8, 4],
    [264, 132, 44, 4], [272, 136, 68, 4], [272, 68, 4, 4], [272, 16, 8, 4],
];

enum Sequence {
    Fixed,
    GroupHopping,
    SequenceHopping,
}

pub struct Srs {
    pub index: usize,
    first_symbol: usize,
    comb: usize,
    comb_offset: usize,
    cyclic_shift: usize,
    sequence: Sequence,
    n_id: usize,
    /// Subcarriers of the comb that every symbol has.
    length: usize,
    positioning: bool,
    ports: usize,
    /// Amplitude of one port.
    amplitude: f64,
    /// One for each symbol.
    hops: Vec<Hop>,
}

/// The lowest `log2(size)` bits of `index`, reversed: neighbours are far apart.
fn spread(index: usize, size: usize) -> usize {
    (0..size.ilog2()).fold(0, |out, bit| out << 1 | index >> bit & 1)
}

/// Where the part of the bandwidth that transmission `n` uses starts, and how many blocks it has.
struct Hopping {
    /// m_SRS,b down to b = B_SRS.
    bandwidths: Vec<usize>,
    b_hop: usize,
    position: usize,
    /// P_F and k_F.
    scaling: usize,
    start_index: usize,
    start_hops: bool,
}

impl Hopping {
    fn blocks(&self, n: usize) -> (usize, usize) {
        let mut start = 0;
        // Transmissions between two changes of the index at hand. Each level turns once the one above has
        // been everywhere.
        let mut stay = 1;
        for (b, &m) in self.bandwidths.iter().enumerate() {
            let parts = if b == 0 { 1 } else { self.bandwidths[b - 1] / m };
            let mut index = 4 * self.position / m;
            if b > self.b_hop {
                let turn = n / stay % parts;
                index += if parts % 2 == 0 { parts / 2 * turn + turn / 2 } else { parts / 2 * turn };
                stay *= parts;
            }
            start += m * (index % parts);
        }
        let size = self.bandwidths[self.bandwidths.len() - 1] / self.scaling;
        let moved = if self.start_hops { spread(n / stay % self.scaling, self.scaling) } else { 0 };
        (start + size * ((self.start_index + moved) % self.scaling), size)
    }
}

impl Srs {
    /// `time` is the frame and the slot in it.
    pub fn parse(pdu: &Value, cell: &Cell, time: (usize, usize)) -> Result<Self> {
        let flag = |name: &str| Ok::<_, String>(pdu.get_field(name)?.as_bool() == Some(true));
        let positioning = flag("forPositioning")?;
        let (ports, count, repetition) = (pdu.unsigned("numAntPorts")?, pdu.unsigned("numSymbols")?, pdu.unsigned("numRepetitions")?);
        let (comb, comb_offset, cyclic_shift) = (pdu.unsigned("combSize")?, pdu.unsigned("combOffset")?, pdu.unsigned("cyclicShift")?);
        if ![2, 4, 8].contains(&comb) || comb_offset >= comb || cyclic_shift >= shifts(comb) {
            return Err(format!("there is no comb of {comb} with offset {comb_offset} and cyclic shift {cyclic_shift}"));
        }
        let counts: &[usize] = match (positioning, comb) {
            (false, _) => &[1, 2, 4, 8, 10, 12, 14],
            (true, 2) => &[1, 2, 4],
            (true, 4) => &[2, 4, 8, 12],
            (true, _) => &[4, 8, 12],
        };
        let fits = counts.contains(&count) && if positioning { ports == 1 } else { [1, 2, 4].contains(&ports) };
        if !fits || repetition == 0 || count % repetition != 0 {
            return Err(format!("there is no SRS of {count} symbols, {repetition} at a time, on {ports} ports with a comb of {comb}"));
        }
        let (scaling, start_index) = (pdu.unsigned("freqScalingFactor")?, pdu.unsigned("startRBIndex")?);
        let (row, b_srs) = (pdu.unsigned("configIndex")?, pdu.unsigned("bandwidthIndex")?);
        let bandwidths = BANDWIDTHS.get(row).and_then(|m| m.get(..=b_srs)).ok_or_else(|| format!("there is no SRS bandwidth {row} with index {b_srs}"))?;
        let subcarriers = bandwidths[b_srs] * SUBCARRIERS;
        if ![1, 2, 4].contains(&scaling) || start_index >= scaling || subcarriers % (6 * comb * scaling) != 0 {
            return Err(format!("{} blocks cannot be sounded in {scaling} parts from part {start_index}", bandwidths[b_srs]));
        }
        let n_id = pdu.unsigned("sequenceId")?;
        if n_id > if positioning { 65535 } else { 1023 } {
            return Err(format!("there is no sequence identity {n_id}"));
        }

        let before = if pdu.text("resourceType")? == "aperiodic" {
            0
        } else {
            let slot = (10 << cell.mu) * (time.0 % 1024) + time.1;
            let (period, offset) = (pdu.unsigned("Tsrs")?, pdu.unsigned("Toffset")?);
            if period == 0 || slot < offset || (slot - offset) % period != 0 {
                return Err(format!("the slot is not one of every {period} from {offset}"));
            }
            (slot - offset) / period * (count / repetition)
        };
        let hopping = Hopping {
            bandwidths: bandwidths.to_vec(),
            b_hop: pdu.unsigned("frequencyHopping")?,
            position: pdu.unsigned("frequencyPosition")?,
            scaling,
            start_index,
            start_hops: flag("startRBHopping")?,
        };
        let part = cell.first_crb + pdu.unsigned("BWPStart")?;
        let shift = pdu.unsigned("frequencyShift")?;
        // The shift counts from common resource block 0 where that gets it into the bandwidth part.
        let origin = if part <= shift { shift } else { part + shift };
        let first_symbol = pdu.unsigned("timeStartPosition")?;
        let hop = |l: usize| {
            let (start, size) = hopping.blocks(before + l / repetition);
            Hop { symbols: first_symbol + l..first_symbol + l + 1, blocks: (origin + start..origin + start + size).collect() }
        };
        Ok(Srs {
            index: pdu.unsigned("pduIndex")?,
            first_symbol,
            comb,
            comb_offset,
            cyclic_shift,
            sequence: match pdu.text("groupOrSequenceHopping")? {
                "neither" => Sequence::Fixed,
                "groupHopping" => Sequence::GroupHopping,
                "sequenceHopping" => Sequence::SequenceHopping,
                other => return Err(format!("there is no {other}")),
            },
            n_id,
            length: subcarriers / (comb * scaling),
            positioning,
            ports,
            amplitude: amplitude(pdu.number("powerControlOffsetSSDb")?) / (ports as f64).sqrt(),
            hops: (0..count).map(hop).collect(),
        })
    }

    pub fn hops(&self) -> &[Hop] {
        &self.hops
    }

    /// The largest value a real or imaginary part can take.
    pub fn peak(&self) -> f64 {
        self.amplitude
    }

    /// n_SRS^cs,i and the comb offset of antenna port 1000 + `port`.
    fn port(&self, port: usize) -> (usize, usize) {
        let most = shifts(self.comb);
        // Four ports share two combs when six shifts are too few for them, and when the shift asks for it.
        let two_combs = self.ports == 4 && (most == 6 || self.cyclic_shift >= most / 2);
        let apart = if self.ports == 4 && most == 6 { most / 2 * (port / 2) } else { most / self.ports * port };
        let offset = self.comb_offset + if two_combs { port % 2 * self.comb / 2 } else { 0 };
        ((self.cyclic_shift + apart) % most, offset)
    }

    /// Add the SRS to what the grid holds: devices add up on the air.
    pub fn map(&self, grid: &mut Grid, slot: usize) -> Result<()> {
        if self.first_symbol + self.hops.len() > grid.symbols {
            return Err(format!("symbol {} is past the end of the slot", self.first_symbol + self.hops.len() - 1));
        }
        for (l, hop) in self.hops.iter().enumerate() {
            let position = grid.symbols * slot + self.first_symbol + l;
            let (group, v) = match self.sequence {
                Sequence::GroupHopping => (low_papr::group_hop(self.n_id, position), 0),
                Sequence::SequenceHopping if self.length >= 72 => (0, low_papr::sequence_hop(self.n_id, position)),
                _ => (0, 0),
            };
            let u = (group + self.n_id) % 30;
            let start = SUBCARRIERS * grid.carrier_block(hop.blocks[0], "SRS")?;
            grid.carrier_block(hop.blocks[hop.blocks.len() - 1], "SRS")?;
            for port in 0..self.ports {
                let (shift, offset) = self.port(port);
                let offset = (offset + if self.positioning { spread(l % self.comb, self.comb) } else { 0 }) % self.comb;
                let values = low_papr::sequence(u, v, 2.0 * PI * shift as f64 / shifts(self.comb) as f64, self.length)?;
                let elements = grid.symbol_mut(port, self.first_symbol + l)[start + offset..].iter_mut().step_by(self.comb);
                elements.zip(values).for_each(|(out, value)| *out += value * self.amplitude as f32);
            }
        }
        Ok(())
    }
}

/// n_SRS^cs,max, Table 6.4.1.4.2-1.
fn shifts(comb: usize) -> usize {
    [8, 12, 6][comb.ilog2() as usize - 1]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What hopping is for: one round visits every part of the bandwidth it covers exactly once, whatever
    /// the row of the table, and so do the parts of partial sounding.
    #[test]
    fn one_round_covers_the_bandwidth_once() {
        for (row, m) in BANDWIDTHS.iter().enumerate() {
            for (b_hop, b_srs) in (0..4).flat_map(|b| (0..=b).map(move |hop| (hop, b))) {
                for (scaling, position) in [(1, 0), (2, 9), (4, 41)] {
                    let hopping = Hopping { bandwidths: m[..=b_srs].to_vec(), b_hop, position, scaling, start_index: scaling - 1, start_hops: true };
                    let round = scaling * m[b_hop] / m[b_srs];
                    let mut seen: Vec<usize> = (0..round).flat_map(|n| { let (start, size) = hopping.blocks(n); start..start + size }).collect();
                    seen.sort_unstable();
                    let expected: Vec<usize> = (seen[0]..seen[0] + m[b_hop]).collect();
                    assert_eq!(seen, expected, "C_SRS {row}, B_SRS {b_srs}, b_hop {b_hop}, P_F {scaling}");
                    assert_eq!(hopping.blocks(round), hopping.blocks(0));
                }
            }
        }
    }

    /// Table 6.4.1.4.3-2.
    #[test]
    fn positioning_visits_the_comb_offsets_far_apart() {
        assert_eq!([0, 1].map(|l| spread(l, 2)), [0, 1]);
        assert_eq!([0, 1, 2, 3].map(|l| spread(l, 4)), [0, 2, 1, 3]);
        assert_eq!([0, 1, 2, 3, 4, 5, 6, 7].map(|l| spread(l, 8)), [0, 4, 2, 6, 1, 5, 3, 7]);
    }
}
