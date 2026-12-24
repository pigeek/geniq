//! A slot's resource grid, one layer per antenna port.

use num_complex::Complex32;

pub const SUBCARRIERS: usize = 12;
/// All twelve subcarriers of a resource block.
pub const FULL_BLOCK: u16 = 0xfff;

/// How the base station made a resource element. Modulation compression sends the constellation point and
/// the amplitude apart. An element it did not make has [`BLANK`].
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Pen {
    /// Q_m; 1 is the BPSK of PSS and SSS, on the real axis.
    pub qm: usize,
    pub amplitude: f64,
}

/// The mark of an element nothing was written to; `Grid::pens` starts with its pen.
pub const BLANK: u16 = 0;

/// Resource elements of the carrier, for every transmit port and symbol of one slot.
pub struct Grid {
    pub ports: usize,
    pub symbols: usize,
    /// Resource blocks in the carrier.
    pub blocks: usize,
    /// The carrier's first common resource block, `offsetToCarrier`.
    pub first_crb: usize,
    /// What port 0 of the channel being written is here. Reading and the SSB need it to be 0.
    first_port: usize,
    data: Vec<Complex32>,
    /// For each element, its place in `pens`. Only the downlink's are kept.
    marks: Vec<u16>,
    pens: Vec<Pen>,
}

impl Grid {
    pub fn new(ports: usize, symbols: usize, blocks: usize, first_crb: usize) -> Self {
        let elements = ports * symbols * blocks * SUBCARRIERS;
        let pens = vec![Pen { qm: 0, amplitude: 0.0 }];
        Grid { ports, symbols, blocks, first_crb, first_port: 0, data: vec![Complex32::default(); elements], marks: vec![BLANK; elements], pens }
    }

    /// Write a channel with its ports counted from `first`, then count from 0 again.
    pub fn from_port<T>(&mut self, first: usize, write: impl FnOnce(&mut Self) -> T) -> T {
        self.first_port = first;
        let out = write(self);
        self.first_port = 0;
        out
    }

    /// The mark for elements of this modulation and amplitude.
    pub fn pen(&mut self, qm: usize, amplitude: f64) -> u16 {
        let pen = Pen { qm, amplitude };
        let known = self.pens.iter().position(|p| *p == pen).unwrap_or_else(|| {
            self.pens.push(pen);
            self.pens.len() - 1
        });
        known as u16
    }

    pub fn pens(&self) -> &[Pen] {
        &self.pens
    }

    pub fn put(&mut self, mark: u16, (port, symbol, subcarrier): (usize, usize, usize), value: Complex32) {
        let at = ((self.first_port + port) * self.symbols + symbol) * self.subcarriers() + subcarrier;
        self.data[at] = value;
        self.marks[at] = mark;
    }

    /// The marks of one symbol of one port.
    pub fn marks(&self, port: usize, symbol: usize) -> &[u16] {
        let size = self.subcarriers();
        &self.marks[(port * self.symbols + symbol) * size..][..size]
    }

    pub fn subcarriers(&self) -> usize {
        self.blocks * SUBCARRIERS
    }

    /// One symbol of one port, lowest subcarrier first.
    pub fn symbol(&self, port: usize, symbol: usize) -> &[Complex32] {
        let size = self.subcarriers();
        &self.data[(port * self.symbols + symbol) * size..][..size]
    }

    pub fn symbol_mut(&mut self, port: usize, symbol: usize) -> &mut [Complex32] {
        let size = self.subcarriers();
        &mut self.data[((self.first_port + port) * self.symbols + symbol) * size..][..size]
    }

    /// The carrier block a common resource block is, or an error naming what does not fit.
    pub fn carrier_block(&self, crb: usize, what: &str) -> Result<usize, String> {
        crb.checked_sub(self.first_crb).filter(|&rb| rb < self.blocks).ok_or_else(|| {
            format!("{what} reaches common resource block {crb}, outside the carrier ({} to {})", self.first_crb, self.first_crb + self.blocks - 1)
        })
    }

    pub fn data(&self) -> &[Complex32] {
        &self.data
    }

    pub fn data_mut(&mut self) -> &mut [Complex32] {
        &mut self.data
    }
}

/// Rounds to the bfloat16 ocudu keeps its grid in, half to even.
pub fn bf16(value: f32) -> f32 {
    let bits = value.to_bits();
    f32::from_bits((bits.wrapping_add(0x7fff + (bits >> 16 & 1))) & 0xffff_0000)
}

/// EPRE ratio in dB to amplitude ratio.
pub fn amplitude(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}
