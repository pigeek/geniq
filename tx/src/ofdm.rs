//! Grid to baseband, TS 38.211 §5.3.1, with the per-symbol phase of §5.4 where asked for.

use crate::grid::Grid;
use crate::time::Timing;
use num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use std::f64::consts::TAU;
use std::sync::Arc;

/// RMS level, below full scale, of a carrier full of unit-power resource elements. It leaves room for
/// OFDM peaks and for boosted channels, and is the backend's `FULL_LOAD_LEVEL_DBFS`.
const FULL_LOAD_LEVEL_DBFS: f64 = -18.0;

pub struct Modulator {
    fft: Arc<dyn Fft<f32>>,
    pub size: usize,
    timing: Timing,
    /// Hz to compensate for, or 0 for none.
    upconversion_hz: f64,
    /// The useful part of the last symbol, and before that its elements.
    bins: Vec<Complex32>,
    scratch: Vec<Complex32>,
}

/// Smallest power of two that holds the carrier, at least 128.
pub fn dft_size(blocks: usize) -> usize {
    (blocks * 12).next_power_of_two().max(128)
}

/// The factor between a resource element and its bin, after an unnormalised inverse DFT.
pub fn scale(size: usize) -> f64 {
    10f64.powf(FULL_LOAD_LEVEL_DBFS / 20.0) / (size as f64).sqrt()
}

/// §5.4: the carrier's phase is taken as zero where the useful part of each symbol starts, here `units` into the
/// subframe.
pub fn mixer_phase(upconversion_hz: f64, units: u64, timing: Timing) -> f64 {
    let seconds = units as f64 / timing.rate() as f64;
    -TAU * (upconversion_hz * seconds).fract()
}

impl Modulator {
    pub fn new(blocks: usize, timing: Timing, upconversion_hz: f64) -> Self {
        let size = dft_size(blocks);
        let fft = FftPlanner::new().plan_fft_inverse(size);
        let scratch = vec![Complex32::default(); fft.get_inplace_scratch_len()];
        Modulator { fft, size, timing, upconversion_hz, bins: vec![Complex32::default(); size], scratch }
    }

    /// Samples in a slot, which depends on where it is in the subframe.
    pub fn samples(&self, slot: usize) -> usize {
        let symbols = self.timing.symbols_per_slot();
        let first = slot % (1 << self.timing.mu) * symbols;
        self.to_samples(self.timing.start(first + symbols) - self.timing.start(first))
    }

    /// Samples from the start of a subframe to its slot `slot`, or to its end.
    pub fn samples_before(&self, slot: usize) -> usize {
        self.to_samples(self.timing.start(slot * self.timing.symbols_per_slot()))
    }

    fn to_samples(&self, units: u64) -> usize {
        units as usize * self.size / 2048
    }

    /// Leaves the useful part of a symbol in `bins`, and returns the samples in its prefix.
    fn symbol(&mut self, grid: &Grid, port: usize, slot: usize, l: usize) -> usize {
        let half = grid.subcarriers() / 2;
        let scale = scale(self.size);
        let in_subframe = slot % (1 << self.timing.mu) * grid.symbols + l;
        let prefix = self.timing.prefix(in_subframe);
        let phase = mixer_phase(self.upconversion_hz, self.timing.start(in_subframe) + prefix, self.timing);
        let factor = Complex32::new((scale * phase.cos()) as f32, (scale * phase.sin()) as f32);

        self.bins.fill(Complex32::default());
        for (k, &value) in grid.symbol(port, l).iter().enumerate() {
            self.bins[(k + self.size - half) % self.size] = value * factor;
        }
        self.fft.process_with_scratch(&mut self.bins, &mut self.scratch);
        self.to_samples(prefix)
    }

    /// One slot of one port. 1.0 is full scale.
    pub fn slot(&mut self, grid: &Grid, port: usize, slot: usize) -> Vec<Complex32> {
        let mut out = Vec::with_capacity(self.samples(slot));
        for l in 0..grid.symbols {
            let prefix = self.symbol(grid, port, slot, l);
            out.extend_from_slice(&self.bins[self.size - prefix..]);
            out.extend_from_slice(&self.bins);
        }
        out
    }

    /// Adds the extended cyclic prefix of symbol `l`, §5.3.1: the symbol goes on backwards for `t_ext` (in T_c) before
    /// it starts. `samples` begin `lead` samples before the slot that the symbol is in.
    pub fn extend(&mut self, grid: &Grid, port: usize, (slot, l): (usize, usize), t_ext: u64, lead: usize, samples: &mut [Complex32]) {
        let prefix = self.symbol(grid, port, slot, l);
        let first = slot % (1 << self.timing.mu) * grid.symbols;
        let start = lead + self.to_samples(self.timing.start(first + l) - self.timing.start(first));
        // Every symbol starts on a sample, and a sample takes a whole number of T_c.
        let count = (t_ext * self.size as u64) << self.timing.mu >> 17;
        for n in (1..=count as usize).take_while(|&n| n <= start) {
            if let Some(sample) = samples.get_mut(start - n) {
                *sample += self.bins[(2 * self.size - prefix % self.size - n % self.size) % self.size];
            }
        }
    }
}
