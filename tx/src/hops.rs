//! Where an uplink channel is: symbols on resource blocks, which change when it hops within the slot.

use crate::grid::SUBCARRIERS;
use std::ops::Range;

/// Symbols that are on the same resource blocks.
pub struct Hop {
    pub symbols: Range<usize>,
    /// Common resource blocks, ascending.
    pub blocks: Vec<usize>,
}

impl Hop {
    /// One hop, or two of ⌊N/2⌋ and N − ⌊N/2⌋ symbols with the second from common resource block `second`
    /// on: TS 38.214 §6.3.1 for PUSCH, TS 38.211 §6.3.2.1 for PUCCH.
    pub fn split(symbols: Range<usize>, blocks: Vec<usize>, second: Option<usize>) -> Vec<Hop> {
        let Some(second) = second else { return vec![Hop { symbols, blocks }] };
        let middle = symbols.start + symbols.len() / 2;
        let moved = (second..second + blocks.len()).collect();
        vec![Hop { symbols: symbols.start..middle, blocks }, Hop { symbols: middle..symbols.end, blocks: moved }]
    }

    pub fn subcarriers(&self) -> usize {
        self.blocks.len() * SUBCARRIERS
    }
}

/// Whether two channels ever use the same symbol and resource block.
pub fn meet(one: &[Hop], other: &[Hop]) -> bool {
    let pair = |a: &Hop, b: &Hop| {
        a.symbols.start.max(b.symbols.start) < a.symbols.end.min(b.symbols.end) && a.blocks.iter().any(|crb| b.blocks.contains(crb))
    };
    one.iter().any(|a| other.iter().any(|b| pair(a, b)))
}

/// Whether a transform of this many blocks exists: 2^a · 3^b · 5^c, TS 38.211 §6.3.1.4 and §6.3.2.6.3.
pub fn has_transform(mut blocks: usize) -> bool {
    for factor in [2, 3, 5] {
        while blocks > 0 && blocks % factor == 0 {
            blocks /= factor;
        }
    }
    blocks == 1
}

/// The largest real or imaginary part after a transform of `subcarriers` values that stay within `largest`,
/// times √2. Beyond a few subcarriers that is close to Gaussian, and the bound is then so many standard
/// deviations that one part in 10⁷ exceeds it. The fronthaul gain leaves room for this much.
pub fn transform_peak(subcarriers: usize, largest: f64) -> f64 {
    const DEVIATIONS: f64 = 5.5;
    ((subcarriers as f64).sqrt() * largest * std::f64::consts::SQRT_2).min(DEVIATIONS * std::f64::consts::FRAC_1_SQRT_2)
}
