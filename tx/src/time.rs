//! Symbol timing, TS 38.211 §5.3.1. Everything is counted in units of κ·T_c = 1 / 30.72 MHz, further
//! divided by 2^µ, in which every symbol and cyclic prefix is a whole number.

/// Units in one second at µ = 0.
const RATE: u64 = 30_720_000;
/// The useful part of a symbol, and its normal and extended cyclic prefix.
const USEFUL: u64 = 2048;
const NORMAL_CP: u64 = 144;
const EXTENDED_CP: u64 = 512;
/// How much longer the first prefix of each half subframe is, before scaling by 2^µ.
const LONG_CP_EXTRA: u64 = 16;

#[derive(Clone, Copy)]
pub struct Timing {
    pub mu: usize,
    pub extended_cp: bool,
}

impl Timing {
    pub fn symbols_per_slot(self) -> usize {
        if self.extended_cp { 12 } else { 14 }
    }

    /// Cyclic prefix of symbol `l` of the subframe.
    pub fn prefix(self, l: usize) -> u64 {
        if self.extended_cp {
            EXTENDED_CP
        } else if l % (7 << self.mu) == 0 {
            NORMAL_CP + (LONG_CP_EXTRA << self.mu)
        } else {
            NORMAL_CP
        }
    }

    /// Where symbol `l` of the subframe starts, prefix included.
    pub fn start(self, l: usize) -> u64 {
        if self.extended_cp {
            return l as u64 * (USEFUL + EXTENDED_CP);
        }
        let long_before = l.div_ceil(7 << self.mu) as u64;
        l as u64 * (USEFUL + NORMAL_CP) + long_before * (LONG_CP_EXTRA << self.mu)
    }

    /// Units per second.
    pub fn rate(self) -> u64 {
        RATE << self.mu
    }

    /// Nanoseconds from the start of the frame to symbol `l` of slot `slot`, rounded down.
    pub fn nanoseconds(self, slot: usize, l: usize) -> u64 {
        let (subframe, in_subframe) = (slot >> self.mu, slot % (1 << self.mu));
        let units = self.start(in_subframe * self.symbols_per_slot() + l);
        subframe as u64 * 1_000_000 + units * 1_000_000_000 / self.rate()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_subframe_is_a_millisecond() {
        for mu in 0..=6 {
            for extended_cp in [false, true] {
                let timing = Timing { mu, extended_cp };
                let symbols = timing.symbols_per_slot() << mu;
                assert_eq!(timing.start(symbols), timing.rate() / 1000);
                for l in 0..symbols {
                    assert_eq!(timing.start(l) + timing.prefix(l) + USEFUL, timing.start(l + 1), "µ {mu} symbol {l}");
                }
            }
        }
    }
}
