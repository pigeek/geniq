//! CSI-RS, TS 38.211 §7.4.1.5, from a projection PDU to resource elements.

use crate::cell::Cell;
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, SUBCARRIERS};
use serde_json::Value;

/// Table 7.4.1.5.3-1, one row. CDM groups are numbered over `offsets` first, then over `times`.
struct Row {
    ports: usize,
    /// CDM group size in subcarriers and symbols.
    cdm: (usize, usize),
    /// Bits of the frequency allocation, and subcarriers from one to the next.
    bits: usize,
    step: usize,
    /// Which k_i, and how far from it.
    offsets: &'static [(usize, usize)],
    /// Whether from l_1 rather than l_0, and how far from it.
    times: &'static [(bool, usize)],
}

const K1: &[(usize, usize)] = &[(0, 0)];
const K2: &[(usize, usize)] = &[(0, 0), (1, 0)];
const K3: &[(usize, usize)] = &[(0, 0), (1, 0), (2, 0)];
const K4: &[(usize, usize)] = &[(0, 0), (1, 0), (2, 0), (3, 0)];
const K6: &[(usize, usize)] = &[(0, 0), (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)];
const ONCE: &[(bool, usize)] = &[(false, 0)];
const TWICE: &[(bool, usize)] = &[(false, 0), (false, 1)];
const BOTH: &[(bool, usize)] = &[(false, 0), (true, 0)];
const BOTH_TWICE: &[(bool, usize)] = &[(false, 0), (false, 1), (true, 0), (true, 1)];

fn row(number: usize) -> Result<Row> {
    let of = |ports, cdm, offsets, times| Row { ports, cdm, bits: 6, step: 2, offsets, times };
    Ok(match number {
        // One port on three subcarriers, so its "groups" are all port 3000.
        1 => Row { bits: 4, step: 1, ..of(1, (1, 1), &[(0, 0), (0, 4), (0, 8)], ONCE) },
        2 => Row { bits: 12, step: 1, ..of(1, (1, 1), K1, ONCE) },
        3 => of(2, (2, 1), K1, ONCE),
        4 => Row { bits: 3, step: 4, ..of(4, (2, 1), &[(0, 0), (0, 2)], ONCE) },
        5 => of(4, (2, 1), K1, TWICE),
        6 => of(8, (2, 1), K4, ONCE),
        7 => of(8, (2, 1), K2, TWICE),
        8 => of(8, (2, 2), K2, ONCE),
        9 => of(12, (2, 1), K6, ONCE),
        10 => of(12, (2, 2), K3, ONCE),
        11 => of(16, (2, 1), K4, TWICE),
        12 => of(16, (2, 2), K4, ONCE),
        13 => of(24, (2, 1), K3, BOTH_TWICE),
        14 => of(24, (2, 2), K3, BOTH),
        15 => of(24, (2, 4), K3, ONCE),
        16 => of(32, (2, 1), K4, BOTH_TWICE),
        17 => of(32, (2, 2), K4, BOTH),
        18 => of(32, (2, 4), K4, ONCE),
        _ => return Err(format!("CSI-RS has no table row {number}")),
    })
}

/// Zero-power CSI-RS only keeps PDSCH away, which the PDSCH's own patterns already say.
fn is_silent(pdu: &Value) -> Result<bool> {
    match pdu.text("CSIType")? {
        "ZP" => Ok(true),
        "NZP" | "TRS" => Ok(false),
        other => Err(format!("unknown CSI-RS type {other}")),
    }
}

/// Transmit ports this resource needs: antenna port 3000 + p is on transmit port p.
pub fn ports(pdu: &Value) -> Result<usize> {
    Ok(if is_silent(pdu)? { 0 } else { row(pdu.unsigned("Row")?)?.ports })
}

/// Amplitude of one port. The ports of a CDM group share a resource element, and its power.
fn port_amplitude(pdu: &Value) -> Result<f64> {
    let (in_frequency, in_time) = row(pdu.unsigned("Row")?)?.cdm;
    Ok(amplitude(pdu.number("powerControlOffsetSSDb")?) / ((in_frequency * in_time) as f64).sqrt())
}

/// The largest value a real or imaginary part can take.
pub fn peak(pdu: &Value) -> Result<f64> {
    Ok(if is_silent(pdu)? { 0.0 } else { port_amplitude(pdu)? * std::f64::consts::FRAC_1_SQRT_2 })
}

pub fn map(pdu: &Value, cell: &Cell, grid: &mut Grid, slot: usize) -> Result<()> {
    if is_silent(pdu)? {
        return Ok(());
    }
    let row = row(pdu.unsigned("Row")?)?;
    let bitmap = pdu.bitmap("FreqDomain")?;
    let k: Vec<usize> = (0..bitmap.len()).filter(|&bit| bitmap[bit] == 1).map(|bit| row.step * bit).collect();
    let wanted = row.offsets.iter().map(|(i, _)| i + 1).max().unwrap_or(0);
    if bitmap.len() != row.bits || k.len() != wanted {
        return Err(format!("the frequency allocation needs {wanted} of {} bits set", row.bits));
    }

    // Blocks the resource is in, ρ in twelfths of a block, and α = ρ, or 2ρ for more than one port.
    let start = cell.first_crb + pdu.unsigned("StartRB")?;
    let blocks = start..start + pdu.unsigned("NrOfRBs")?;
    let (twelfths, parity) = match pdu.text("FreqDensity")? {
        "three" => (36, None),
        "one" => (12, None),
        "dot5-even" => (6, Some(0)),
        "dot5-odd" => (6, Some(1)),
        other => return Err(format!("unknown CSI-RS density {other}")),
    };
    let alpha = twelfths * if row.ports == 1 { 1 } else { 2 };
    let n_id = pdu.unsigned("ScrambId")? as u64;
    let gain = port_amplitude(pdu)?;
    let mark = grid.pen(2, gain);
    let starts = [pdu.unsigned("SymbL0")?, pdu.unsigned("SymbL1")?];

    let (in_frequency, in_time) = row.cdm;
    let size = in_frequency * in_time;
    let mut group = 0;
    for &(from_l1, l_offset) in row.times {
        for &(i, k_offset) in row.offsets {
            let k_bar = k[i] + k_offset;
            if k_bar + in_frequency > SUBCARRIERS {
                return Err(format!("CSI-RS subcarrier {k_bar} leaves its resource block"));
            }
            for l_prime in 0..in_time {
                let l = starts[usize::from(from_l1)] + l_offset + l_prime;
                if l >= grid.symbols {
                    return Err(format!("CSI-RS symbol {l} is past the end of the slot"));
                }
                let time = (grid.symbols * slot + l + 1) as u64;
                let c_init = (time * (2 * n_id + 1) << 10) + n_id;
                // The sequence starts at common resource block 0.
                let r = Gold::new((c_init & 0x7fff_ffff) as u32).qpsk(blocks.end * alpha / 12 + SUBCARRIERS);
                for n in blocks.clone().filter(|n| parity.is_none_or(|p| n % 2 == p)) {
                    let rb = grid.carrier_block(n, "CSI-RS")?;
                    for k_prime in 0..in_frequency {
                        let value = r[n * alpha / 12 + k_prime + k_bar * twelfths / 144] * gain as f32;
                        for s in 0..size {
                            // The weights are Walsh sequences: s mod 2 over frequency, the rest over time.
                            let flips = (s & 1 & k_prime).count_ones() + (s >> 1 & l_prime).count_ones();
                            let port = if row.ports == 1 { 0 } else { group * size + s };
                            let signed = if flips % 2 == 1 { -value } else { value };
                            grid.put(mark, (port, l, rb * SUBCARRIERS + k_bar + k_prime), signed);
                        }
                    }
                }
            }
            group += 1;
        }
    }
    Ok(())
}
