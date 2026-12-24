//! OFDM demodulation: time-domain samples → frequency-domain resource grid.
//!
//! This is the "radio's job" (the gNB RU): for each OFDM symbol, drop the
//! cyclic prefix, take the DFT, and place the used subcarriers around DC. It is
//! the front end of the decoder — everything downstream works on the grid.
//!
//! It must invert ocudu's OFDM modulator exactly. ocudu's DFT pair is
//! unnormalised, so a round trip gains a factor of N_DFT; feeding back `1/N_DFT`
//! (after `read_iq` has undone the sidecar's `modulatorScale`) recovers the
//! transmitted grid to the int16 quantisation of ocudu's modulator output, about
//! -80 dB (see `demodulator_scale` in `iq.py`). The reference-dump harness
//! checks exactly this.
//!
//! Cyclic-prefix lengths, TS 38.211 §5.3.1 (normal CP), expressed in samples at
//! FFT size `N`:
//!   * normal symbol:  N·144/2048 = 9N/128
//!   * the first symbol of each 0.5 ms half-subframe (l = 0 or l = 7·2^µ within
//!     the subframe) carries an extra 2^µ·N/128 samples.

use num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use std::sync::Arc;

/// A demodulated resource grid for one antenna port: `nof_symbols` OFDM symbols
/// each of `nof_subc` subcarriers, stored symbol-major (symbol 0's subcarriers
/// first). This matches `ResourceGrid.to_numpy()[0]` on the Python side.
#[derive(Debug, Clone)]
pub struct Grid {
    pub nof_symbols: usize,
    pub nof_subc: usize,
    pub data: Vec<Complex32>,
}

impl Grid {
    #[inline]
    pub fn get(&self, symbol: usize, subc: usize) -> Complex32 {
        self.data[symbol * self.nof_subc + subc]
    }
}

/// OFDM symbols per slot, normal cyclic prefix.
pub const SYMBOLS_PER_SLOT_NORMAL: usize = 14;

/// Cyclic-prefix length in samples for the symbol at subframe-relative index
/// `l_subframe`, at FFT size `dft_size` and numerology `mu` (normal CP).
pub fn cp_len(dft_size: usize, mu: u32, l_subframe: usize) -> usize {
    let normal = 9 * dft_size / 128;
    if l_subframe == 0 || l_subframe == 7 * (1usize << mu) {
        normal + ((dft_size << mu) / 128)
    } else {
        normal
    }
}

/// A reusable OFDM demodulator for a fixed FFT size.
pub struct OfdmDemod {
    fft: Arc<dyn Fft<f32>>,
    dft_size: usize,
    nof_subc: usize,
}

impl OfdmDemod {
    /// `n_rb` is the carrier bandwidth in resource blocks; the grid has
    /// `12 * n_rb` used subcarriers centred on DC.
    pub fn new(dft_size: usize, n_rb: usize) -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(dft_size);
        Self {
            fft,
            dft_size,
            nof_subc: 12 * n_rb,
        }
    }

    pub fn nof_subc(&self) -> usize {
        self.nof_subc
    }

    /// Demodulate one slot (normal CP, 14 symbols).
    ///
    /// `slot_in_subframe` selects the cyclic-prefix pattern — it is what ocudu's
    /// modulator was given, and getting it wrong shifts every symbol boundary
    /// (see the note in `iq.py`).
    pub fn demod_slot(&self, samples: &[Complex32], mu: u32, slot_in_subframe: u32) -> Grid {
        let nof_symbols = SYMBOLS_PER_SLOT_NORMAL;
        let scale = 1.0 / self.dft_size as f32;
        let half = self.nof_subc / 2;

        let mut data = vec![Complex32::new(0.0, 0.0); nof_symbols * self.nof_subc];
        let mut buf = vec![Complex32::new(0.0, 0.0); self.dft_size];

        let mut cursor = 0usize;
        for sym in 0..nof_symbols {
            let l_subframe = slot_in_subframe as usize * SYMBOLS_PER_SLOT_NORMAL + sym;
            let cp = cp_len(self.dft_size, mu, l_subframe);
            cursor += cp; // drop the cyclic prefix

            // Copy the useful part and transform in place.
            buf.copy_from_slice(&samples[cursor..cursor + self.dft_size]);
            self.fft.process(&mut buf);
            cursor += self.dft_size;

            // Place used subcarriers around DC: grid subcarrier `sc` sits at FFT
            // bin (sc - nof_subc/2) mod N, so the grid centre lands on DC.
            let row = &mut data[sym * self.nof_subc..(sym + 1) * self.nof_subc];
            for (sc, cell) in row.iter_mut().enumerate() {
                let bin = (sc + self.dft_size - half) % self.dft_size;
                *cell = buf[bin] * scale;
            }
        }

        Grid {
            nof_symbols,
            nof_subc: self.nof_subc,
            data,
        }
    }
}
