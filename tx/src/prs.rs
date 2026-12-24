//! Downlink positioning reference signals, TS 38.211 §7.4.1.7, from a projection PDU to resource elements.

use crate::cell::Cell;
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, SUBCARRIERS};
use serde_json::Value;

/// k', Table 7.4.1.7.3-1. Rows repeat after as many symbols as the comb is wide.
fn stagger(comb: usize) -> Result<&'static [usize]> {
    Ok(match comb {
        2 => &[0, 1],
        4 => &[0, 2, 1, 3],
        6 => &[0, 3, 1, 4, 2, 5],
        12 => &[0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11],
        _ => return Err(format!("PRS has no comb size {comb}")),
    })
}

/// The largest value a real or imaginary part can take.
pub fn peak(pdu: &Value) -> Result<f64> {
    Ok(amplitude(pdu.number("powerControlOffsetSSDb")?) * std::f64::consts::FRAC_1_SQRT_2)
}

pub fn map(pdu: &Value, cell: &Cell, grid: &mut Grid, slot: usize) -> Result<()> {
    let comb = pdu.unsigned("CombSize")?;
    let stagger = stagger(comb)?;
    let offset = pdu.unsigned("CombOffset")?;
    let first = pdu.unsigned("StartSymbolIndex")?;
    let sent = pdu.bitmap("symbPos")?;
    let n_id = pdu.unsigned("SequenceId")? as u64;
    let gain = amplitude(pdu.number("powerControlOffsetSSDb")?);
    let mark = grid.pen(2, gain);
    let start = cell.first_crb + pdu.unsigned("StartRB")?;
    let blocks = start..start + pdu.unsigned("NrOfRBs")?;
    let per_block = SUBCARRIERS / comb;

    for l in first..first + pdu.unsigned("NrOfSymbols")? {
        if l >= grid.symbols {
            return Err(format!("PRS symbol {l} is past the end of the slot"));
        }
        // An SSB of the cell uses the others (§7.4.1.7.3).
        if sent.get(l) != Some(&1) {
            continue;
        }
        let time = (grid.symbols * slot + l + 1) as u64;
        let low = n_id % 1024;
        let c_init = (n_id / 1024 << 22) + (time * (2 * low + 1) << 10) + low;
        // m counts from Point A, which the positioning frequency layer shares with the carrier.
        let mut gold = Gold::new((c_init & 0x7fff_ffff) as u32);
        gold.skip(2 * blocks.start * per_block);
        let r = gold.qpsk(blocks.len() * per_block);
        let k0 = (offset + stagger[(l - first) % comb]) % comb;
        for (n, values) in blocks.clone().zip(r.chunks_exact(per_block)) {
            let rb = grid.carrier_block(n, "PRS")?;
            for (m, &value) in values.iter().enumerate() {
                grid.put(mark, (0, l, rb * SUBCARRIERS + m * comb + k0), value * gain as f32);
            }
        }
    }
    Ok(())
}
