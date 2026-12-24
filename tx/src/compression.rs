//! Compression of samples on the fronthaul: ETSI TS 103 859 V17.1.0 §8.3.3.13 to §8.3.3.21 and Annex A.

use crate::fields::Result;
use crate::grid::{bf16, Pen, BLANK, SUBCARRIERS};
use crate::modulation;
use num_complex::Complex32;
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Method {
    /// Integers of fewer bits.
    None,
    BlockFloatingPoint,
    BlockScaling,
    MuLaw,
    /// Constellation points, with their scale in the C-plane. Downlink only (Annex A.5).
    Modulation,
}

/// Whether elements that are 0 are left out, and where it says which (Annex A.6).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Selection {
    All,
    /// A mask with every resource block.
    MaskPerBlock,
    /// Two masks in the section's header, which its resource blocks use in turn.
    MasksInHeader,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Compression {
    pub method: Method,
    pub selection: Selection,
    /// Bits of each I and Q. Modulation compression has its own for every section instead.
    pub width: u32,
    /// `udCompHdr` in every section of the U-plane. Without it the receiver is configured to know.
    pub header: bool,
}

/// By the name the page uses, in the order of `udCompMeth` (Table 8.3.3.13-3).
const NAMES: [(&str, Method, Selection); 9] = [
    ("none", Method::None, Selection::All),
    ("bfp", Method::BlockFloatingPoint, Selection::All),
    ("block-scaling", Method::BlockScaling, Selection::All),
    ("mu-law", Method::MuLaw, Selection::All),
    ("modulation", Method::Modulation, Selection::All),
    ("bfp-selective", Method::BlockFloatingPoint, Selection::MaskPerBlock),
    ("modulation-selective", Method::Modulation, Selection::MaskPerBlock),
    ("bfp-selective-header", Method::BlockFloatingPoint, Selection::MasksInHeader),
    ("modulation-selective-header", Method::Modulation, Selection::MasksInHeader),
];

impl Compression {
    pub fn new(name: &str, width: u32, header: bool) -> Result<Self> {
        let (_, method, selection) = NAMES.into_iter().find(|(known, ..)| *known == name).ok_or(format!("unknown compression {name}"))?;
        // µ-law has a sign and a mantissa of 2 bits, and what is left for the exponent.
        let least = if method == Method::MuLaw { 3 } else { 1 };
        if !(least..=16).contains(&width) {
            return Err(format!("I and Q of {width} bits are outside {least} to 16"));
        }
        // The width of modulation compression changes from section to section, so each has to say it.
        Ok(Compression { method, selection, width, header: header || method == Method::Modulation })
    }

    /// The same for signals a radio receives, which have no constellation: block floating point instead.
    pub fn for_uplink(self) -> Self {
        let method = if self.method == Method::Modulation { Method::BlockFloatingPoint } else { self.method };
        Compression { method, ..self }
    }

    /// `udCompHdr`, for samples of `width` bits.
    pub fn code(&self, width: u32) -> u8 {
        let method = NAMES.iter().position(|(_, method, selection)| (*method, *selection) == (self.method, self.selection));
        (width as u8 & 0xf) << 4 | method.unwrap_or(0) as u8
    }

    /// Octets in front of a section's blocks, after its first four.
    pub fn section_header(&self) -> usize {
        let masks = if self.selection == Selection::MasksInHeader { 4 } else { 0 };
        2 * usize::from(self.header) + 2 * usize::from(self.selection != Selection::All) + masks
    }

    /// Whether every block fills whole octets by itself.
    fn aligned(&self) -> bool {
        (self.method, self.selection) != (Method::Modulation, Selection::MasksInHeader)
    }
}

/// How modulation compression represents the elements of a resource block.
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct Recipe {
    /// Bits of each I and Q.
    pub width: u32,
    pub groups: Vec<Group>,
}

/// Elements of one constellation and power.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Group {
    /// Bit *k* for subcarrier *k*.
    pub mask: u16,
    /// `csf`: the points are sent lower than they are, by half their spacing.
    pub shifted: bool,
    /// `modCompScaler` or `mcScaleOffset`: an exponent of 4 bits and a mantissa of 11.
    pub scaler: u16,
}

/// Bits that hold one axis of a constellation by itself (Table 7.7.4.2-1). BPSK takes -1/2, 0 and 1/2.
fn own_width(qm: usize) -> u32 {
    if qm == 1 { 2 } else { qm as u32 / 2 }
}

/// The nearest `mantissa · 2^(−11−exponent)` with the largest mantissa.
fn scaler(value: f64) -> u16 {
    let exponent = (0..15).find(|&e| value * 2f64.powi(e + 1) >= 1.0).unwrap_or(15);
    match (value * 2f64.powi(11 + exponent)).round() as u16 {
        2048 if exponent > 0 => (exponent as u16 - 1) << 11 | 1024,
        mantissa => (exponent as u16) << 11 | mantissa.min(2047),
    }
}

/// Recipes by the pens of a block, so that each is worked out once.
#[derive(Default)]
pub struct Recipes {
    known: HashMap<[u16; SUBCARRIERS], usize>,
    pub all: Vec<Recipe>,
}

impl Recipes {
    /// The place in `all` of a block's recipe. Blocks with the same one can share a section.
    pub fn of(&mut self, marks: &[u16], pens: &[Pen], gain: f64) -> usize {
        let mut key = [BLANK; SUBCARRIERS];
        key.copy_from_slice(marks);
        if let Some(&index) = self.known.get(&key) {
            return index;
        }
        let used = || key.iter().filter(|&&mark| mark != BLANK).map(|&mark| pens[mark as usize]);
        let width = used().map(|pen| own_width(pen.qm)).max().unwrap_or(1);
        let mut recipe = Recipe { width, groups: Vec::new() };
        for (k, pen) in key.iter().enumerate().filter(|(_, &mark)| mark != BLANK).map(|(k, &mark)| (k, pens[mark as usize])) {
            // Points of a smaller constellation are on the grid of the largest one's shifted ones already.
            let shifted = pen.qm > 1 && own_width(pen.qm) == width;
            // Annex A.5 multiplies by √2; its points are odd multiples of 2^−width, or ±1/2 for BPSK.
            let unit = if pen.qm == 1 { 2.0 } else { modulation::normalisation(pen.qm) * f64::from(1 << own_width(pen.qm)) };
            let scaler = scaler(pen.amplitude * gain * unit * std::f64::consts::FRAC_1_SQRT_2);
            match recipe.groups.iter_mut().find(|g| (g.shifted, g.scaler) == (shifted, scaler)) {
                Some(group) => group.mask |= 1 << k,
                None => recipe.groups.push(Group { mask: 1 << k, shifted, scaler }),
            }
        }
        let index = self.all.iter().position(|known| *known == recipe).unwrap_or_else(|| {
            self.all.push(recipe);
            self.all.len() - 1
        });
        self.known.insert(key, index);
        index
    }
}

/// One resource block, ready to be written.
pub struct Block {
    /// `udCompParam` without a mask, if the method has one.
    parameter: Option<u8>,
    /// Elements that are not 0.
    mask: u16,
    values: [i32; 2 * SUBCARRIERS],
}

/// Rounds halves away from zero, as Annex A's pseudo-code does.
fn divide(value: i64, by: i64) -> i32 {
    ((2 * value.abs() + by) / (2 * by) * value.signum()) as i32
}

impl Block {
    /// By any method that takes samples as they are.
    pub fn of_samples(elements: &[Complex32], gain: f32, compression: &Compression, like_ocudu: bool) -> Self {
        let width = compression.width;
        // The word length before compression is 16 bits (Annex A.2, A.3), or what is sent without any.
        let full = if compression.method == Method::None { ((1u32 << (width - 1)) - 1) as f32 } else { 32767.0 };
        let mut mask = 0;
        let mut samples = [0i32; 2 * SUBCARRIERS];
        for (k, value) in elements.iter().enumerate() {
            mask |= u16::from(*value != Complex32::default()) << k;
            for (sample, part) in samples[2 * k..].iter_mut().zip([value.re, value.im]) {
                let scaled = if like_ocudu { bf16(part * gain) } else { part * gain };
                *sample = (scaled * full).round_ties_even().clamp(-full - 1.0, full) as i32;
            }
        }
        // The largest magnitude; a negative value can be one larger and still fit.
        let largest = samples.iter().map(|&s| if s < 0 { -s - 1 } else { s }).max().unwrap_or(0);
        let highest = (1 << (width - 1)) - 1;
        let (parameter, values) = match compression.method {
            Method::None | Method::Modulation => (None, samples),
            Method::BlockFloatingPoint => {
                let exponent = (32 - largest.leading_zeros() + 1).saturating_sub(width);
                let half = if exponent > 0 && !like_ocudu { 1 << (exponent - 1) } else { 0 };
                (Some(exponent as u8), samples.map(|s| (s + half >> exponent).min(highest)))
            }
            Method::BlockScaling => {
                let scaler = ((largest + 255) / 256).max(1);
                let scaled = |s: i32| divide(i64::from(s) << 7, i64::from(scaler) << (16 - width));
                (Some(scaler as u8), samples.map(|s| scaled(s).clamp(-highest - 1, highest)))
            }
            Method::MuLaw => {
                let loudest = samples.iter().map(|s| s.abs()).max().unwrap_or(0);
                let shift = loudest.clamp(1 << 7, 32767).leading_zeros() - 17;
                let companded = |s: i32| {
                    let size = i64::from(s.abs() << shift).min(32767);
                    // Three straight pieces, each half as steep as the one before; everything times 4.
                    let (slope, offset) = match size {
                        ..=0x2000 => (4, 0),
                        ..=0x4000 => (2, 1 << width >> 1),
                        _ => (1, 1 << width),
                    };
                    // The top of the last piece would need one more value than there is.
                    divide((size * slope << width >> 1) + (offset << 14), 4 << 14).min(highest) * s.signum()
                };
                (Some((width as u8 & 0xf) << 4 | shift as u8), samples.map(companded))
            }
        };
        Block { parameter, mask, values }
    }

    /// The constellation points of a block, by its recipe.
    pub fn of_points(elements: &[Complex32], marks: &[u16], pens: &[Pen], width: u32) -> Self {
        let mut mask = 0;
        let mut values = [0; 2 * SUBCARRIERS];
        for (k, (value, &mark)) in elements.iter().zip(marks).enumerate().filter(|(_, (_, &mark))| mark != BLANK) {
            let pen = pens[mark as usize];
            mask |= 1 << k;
            for (point, part) in values[2 * k..].iter_mut().zip([value.re, value.im]) {
                let relative = f64::from(part) / pen.amplitude;
                *point = if pen.qm == 1 {
                    (relative.round() as i32) << (width - 2)
                } else {
                    // An odd multiple of 2^−own, less 2^−width if that is the same, in steps of 2^(1−width).
                    let below = ((relative / modulation::normalisation(pen.qm) - 1.0) / 2.0).round() as i32;
                    let own = own_width(pen.qm);
                    if own == width { below } else { (2 * below + 1) << (width - own - 1) }
                };
            }
        }
        Block { parameter: None, mask, values }
    }
}

/// Bits into octets.
struct Bits<'a> {
    out: &'a mut Vec<u8>,
    held: u64,
    count: u32,
}

impl Bits<'_> {
    fn push(&mut self, value: i32, width: u32) {
        self.held = self.held << width | (value as u64 & ((1 << width) - 1));
        self.count += width;
        while self.count >= 8 {
            self.count -= 8;
            self.out.push((self.held >> self.count) as u8);
        }
    }

    fn align(&mut self) {
        if self.count > 0 {
            self.push(0, 8 - self.count);
        }
    }
}

/// How many of `blocks`, from the first on, one data section can hold in `room` octets.
pub fn fitting(compression: &Compression, blocks: &[Block], width: u32, room: usize) -> usize {
    let Some(room) = room.checked_sub(compression.section_header()) else { return 0 };
    let mut bits = 0;
    let mut fits = |(n, block): (usize, &Block)| {
        // Blocks of a section share the masks in its header, one in turn with the other.
        if compression.selection == Selection::MasksInHeader && n >= 2 && block.mask != blocks[n % 2].mask {
            return false;
        }
        let elements = if compression.selection == Selection::All { SUBCARRIERS as u32 } else { block.mask.count_ones() };
        let masks = if compression.selection == Selection::MaskPerBlock { 16 } else { 8 * u32::from(block.parameter.is_some()) };
        bits += masks + 2 * elements * width;
        if compression.aligned() {
            bits = bits.next_multiple_of(8);
        }
        bits.div_ceil(8) as usize <= room
    };
    blocks.iter().enumerate().take_while(|&block| fits(block)).count()
}

/// The rest of a data section, after sectionId and the block numbers.
pub fn write(out: &mut Vec<u8>, compression: &Compression, blocks: &[Block], width: u32) {
    let selective = compression.selection != Selection::All;
    if compression.header {
        out.extend([compression.code(width), 0]);
    }
    let length_at = out.len();
    if selective {
        out.extend([0, 0]);
    }
    if compression.selection == Selection::MasksInHeader {
        let mask = |n: usize| blocks.get(n).map_or(0, |block| block.mask);
        // The highest subcarrier is the most significant bit, unlike in reMask.
        out.extend([mask(0).to_be_bytes(), mask(1).to_be_bytes()].concat());
    }
    let from = out.len();
    let mut bits = Bits { out, held: 0, count: 0 };
    for block in blocks {
        if compression.selection == Selection::MaskPerBlock {
            bits.push(i32::from(block.mask >> 8) << 4 | i32::from(block.parameter.unwrap_or(0)), 8);
            bits.push(i32::from(block.mask & 0xff), 8);
        } else if let Some(parameter) = block.parameter {
            bits.push(i32::from(parameter), 8);
        }
        for (_, pair) in block.values.chunks_exact(2).enumerate().filter(|(k, _)| !selective || block.mask >> k & 1 == 1) {
            bits.push(pair[0], width);
            bits.push(pair[1], width);
        }
        if compression.aligned() {
            bits.align();
        }
    }
    bits.align();
    if selective {
        // udCompLen: octets of the blocks, padding included (§8.3.3.19).
        let length = ((out.len() - from) as u16).to_be_bytes();
        out[length_at..length_at + 2].copy_from_slice(&length);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scaler_keeps_eleven_bits_of_its_value() {
        for i in 1..4000 {
            let value = f64::from(i) / 4000.0;
            let packed = scaler(value);
            let back = f64::from(packed & 0x7ff) / 2048.0 * 2f64.powi(-i32::from(packed >> 11));
            assert!((back / value - 1.0).abs() <= 1.0 / 2048.0, "{value}: {back}");
        }
        assert_eq!(scaler(0.5), 0b0000_10000000000);
        assert_eq!(scaler(0.25), 0b0001_10000000000);
        assert_eq!(scaler(0.0), 0b1111_00000000000);
    }

    #[test]
    fn mu_law_bends_where_the_annex_says() {
        // Annex A.3.1 at 9 bits: 2^13 is 2^7, 2^14 is 2^7 + 2^6 and the largest value would be 2^8.
        let compression = Compression { method: Method::MuLaw, selection: Selection::All, width: 9, header: false };
        let block: Vec<Complex32> = [8192.0, 16384.0, 32767.0, -32767.0, 64.0, 0.0, 12288.0, 24576.0, 0.0, 0.0, 0.0, 0.0]
            .map(|v| Complex32::new(v / 32767.0, 0.0))
            .to_vec();
        let block = Block::of_samples(&block, 1.0, &compression, false);
        assert_eq!(block.parameter, Some(0x90));
        let real: Vec<i32> = block.values.iter().step_by(2).copied().collect();
        assert_eq!(real[..8], [128, 192, 255, -255, 1, 0, 160, 224]);
    }

    #[test]
    fn a_small_block_is_shifted_up_before_companding() {
        let compression = Compression { method: Method::MuLaw, selection: Selection::All, width: 9, header: false };
        for (loudest, shift) in [(16384, 0), (16383, 1), (8191, 2), (256, 6), (255, 7), (3, 7), (0, 7)] {
            let block = vec![Complex32::new(loudest as f32 / 32767.0, 0.0); SUBCARRIERS];
            assert_eq!(Block::of_samples(&block, 1.0, &compression, false).parameter, Some(0x90 | shift), "{loudest}");
        }
    }
}
