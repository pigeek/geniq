//! PRACH preambles, TS 38.211 §6.3.3 and §5.3.2.
//!
//! A preamble has subcarriers and symbols of its own and may last for several slots, so it is never on the
//! resource grid. It goes into the samples directly, and into the fronthaul as what a radio unit's own
//! transform would find. Times are whole numbers of T_c, counted from the start of a subframe.

use crate::cell::Cell;
use crate::fields::{Fields, Result};
use crate::ofdm;
use crate::time::Timing;
use num_complex::{Complex32, Complex64};
use rustfft::FftPlanner;
use serde_json::Value;
use std::f64::consts::{PI, TAU};

/// T_c in a subframe and in κ·T_c = 1 / 30.72 MHz (§4.1).
pub const TC_PER_SUBFRAME: i64 = 1_966_080;
const KAPPA: i64 = 64;
/// How long the longest preamble lasts, in subframes, rounded up: format 2.
pub const LONGEST: usize = 4;

struct Format {
    name: &'static str,
    /// Of a long preamble, whose format fixes it.
    spacing_hz: Option<u32>,
    /// N_CP^RA and one sequence in κ·T_c, for a short preamble at 15 kHz.
    prefix: i64,
    sequence: i64,
    repetitions: usize,
}

const fn long(name: &'static str, spacing_hz: u32, prefix: i64, repetitions: usize) -> Format {
    Format { name, spacing_hz: Some(spacing_hz), prefix, sequence: 30_720_000 / spacing_hz as i64, repetitions }
}

const fn short(name: &'static str, prefix: i64, repetitions: usize) -> Format {
    Format { name, spacing_hz: None, prefix, sequence: 2048, repetitions }
}

/// Tables 6.3.3.1-1 and 6.3.3.1-2.
const FORMATS: [Format; 13] = [
    long("0", 1250, 3168, 1),
    long("1", 1250, 21024, 2),
    long("2", 1250, 4688, 4),
    long("3", 5000, 3168, 4),
    short("A1", 288, 2),
    short("A2", 576, 4),
    short("A3", 864, 6),
    short("B1", 216, 2),
    short("B2", 360, 4),
    short("B3", 504, 6),
    short("B4", 936, 12),
    short("C0", 1240, 1),
    short("C2", 2048, 4),
];

/// Table 6.3.3.2-1: L_RA, Δf_RA and the carrier's Δf in Hz, then N_RB^RA and k̄.
const MAPPING: [(usize, u32, u32, usize, usize); 39] = [
    (839, 1250, 15_000, 6, 7),
    (839, 1250, 30_000, 3, 1),
    (839, 1250, 60_000, 2, 133),
    (839, 5000, 15_000, 24, 12),
    (839, 5000, 30_000, 12, 10),
    (839, 5000, 60_000, 6, 7),
    (139, 15_000, 15_000, 12, 2),
    (139, 15_000, 30_000, 6, 2),
    (139, 15_000, 60_000, 3, 2),
    (139, 30_000, 15_000, 24, 2),
    (139, 30_000, 30_000, 12, 2),
    (139, 30_000, 60_000, 6, 2),
    (139, 60_000, 60_000, 12, 2),
    (139, 60_000, 120_000, 6, 2),
    (139, 120_000, 60_000, 24, 2),
    (139, 120_000, 120_000, 12, 2),
    (139, 120_000, 480_000, 3, 1),
    (139, 120_000, 960_000, 2, 23),
    (139, 480_000, 120_000, 48, 2),
    (139, 480_000, 480_000, 12, 2),
    (139, 480_000, 960_000, 6, 2),
    (139, 960_000, 120_000, 96, 2),
    (139, 960_000, 480_000, 24, 2),
    (139, 960_000, 960_000, 12, 2),
    (571, 30_000, 15_000, 96, 2),
    (571, 30_000, 30_000, 48, 2),
    (571, 30_000, 60_000, 24, 2),
    (571, 120_000, 120_000, 48, 2),
    (571, 120_000, 480_000, 12, 1),
    (571, 120_000, 960_000, 7, 47),
    (571, 480_000, 120_000, 192, 2),
    (571, 480_000, 480_000, 48, 2),
    (571, 480_000, 960_000, 24, 2),
    (1151, 15_000, 15_000, 96, 1),
    (1151, 15_000, 30_000, 48, 1),
    (1151, 15_000, 60_000, 24, 1),
    (1151, 120_000, 120_000, 97, 6),
    (1151, 120_000, 480_000, 25, 23),
    (1151, 120_000, 960_000, 13, 45),
];

/// Tables 6.3.3.1-5 to 6.3.3.1-7: N_CS by zeroCorrelationZoneConfig.
const N_CS_1250: [&[usize]; 3] = [
    &[0, 13, 15, 18, 22, 26, 32, 38, 46, 59, 76, 93, 119, 167, 279, 419],
    &[15, 18, 22, 26, 32, 38, 46, 55, 68, 82, 100, 128, 158, 202, 237],
    &[15, 18, 22, 26, 32, 38, 46, 55, 68, 82, 100, 118, 137],
];
const N_CS_5000: [&[usize]; 3] = [
    &[0, 13, 26, 33, 38, 41, 49, 55, 64, 76, 93, 119, 139, 209, 279, 419],
    &[36, 57, 72, 81, 89, 94, 103, 112, 121, 132, 137, 152, 173, 195, 216, 237],
    &[36, 57, 60, 63, 65, 68, 71, 77, 81, 85, 97, 109, 122, 137],
];
const N_CS_139: [usize; 16] = [0, 2, 4, 6, 8, 10, 12, 13, 15, 17, 19, 23, 27, 34, 46, 69];
const N_CS_571: [usize; 16] = [0, 8, 10, 12, 15, 17, 21, 25, 31, 40, 51, 63, 81, 114, 190, 285];
const N_CS_1151: [usize; 16] = [0, 17, 21, 25, 30, 35, 44, 52, 63, 82, 104, 127, 164, 230, 383, 575];

/// Table 6.3.3.1-3 for L_RA = 839: the sequence number of every even logical index. The odd one after it is
/// 839 less that.
#[rustfmt::skip]
const ROOTS_839: [u16; 419] = [
    129, 140, 120, 210, 168, 84, 105, 93, 70, 60, 2, 1, 56, 112, 148, 80, 42, 40, 35, 73, 146, 31, 28, 30,
    27, 29, 24, 48, 68, 74, 178, 136, 86, 78, 43, 39, 20, 21, 95, 202, 190, 181, 137, 125, 151, 217, 128,
    142, 122, 203, 118, 110, 89, 103, 61, 55, 15, 14, 12, 23, 34, 37, 46, 207, 179, 145, 130, 223, 228, 227,
    132, 133, 143, 135, 161, 201, 173, 106, 83, 91, 66, 53, 10, 9, 7, 8, 16, 47, 64, 57, 104, 101, 108, 208,
    184, 197, 191, 121, 141, 149, 216, 218, 152, 144, 134, 138, 199, 162, 176, 119, 158, 164, 174, 171, 170,
    87, 169, 88, 107, 81, 82, 100, 98, 71, 59, 65, 50, 49, 26, 17, 13, 6, 5, 33, 51, 75, 99, 96, 97, 166,
    172, 175, 187, 163, 185, 200, 114, 189, 115, 194, 195, 192, 182, 157, 156, 211, 154, 123, 139, 212, 153,
    213, 215, 150, 225, 224, 221, 220, 127, 147, 124, 193, 205, 206, 116, 160, 186, 167, 79, 85, 77, 92, 58,
    62, 69, 54, 36, 32, 25, 18, 11, 4, 3, 19, 22, 41, 38, 44, 52, 45, 63, 67, 72, 76, 94, 102, 90, 109, 165,
    111, 209, 204, 117, 188, 159, 198, 113, 183, 180, 177, 196, 155, 214, 126, 131, 219, 222, 226, 230, 232,
    262, 252, 418, 416, 413, 411, 376, 395, 283, 285, 379, 390, 363, 384, 388, 386, 361, 387, 360, 310, 354,
    328, 315, 337, 349, 335, 324, 323, 320, 334, 359, 295, 385, 292, 291, 381, 399, 380, 397, 369, 377, 410,
    407, 281, 414, 247, 277, 271, 272, 264, 259, 237, 239, 244, 243, 275, 278, 250, 246, 417, 248, 394, 393,
    370, 365, 300, 299, 364, 362, 298, 312, 313, 314, 353, 352, 343, 327, 350, 326, 319, 332, 333, 348, 347,
    322, 330, 338, 341, 340, 342, 301, 366, 401, 371, 408, 375, 249, 269, 238, 234, 257, 273, 255, 254, 245,
    251, 412, 372, 282, 403, 396, 392, 391, 382, 389, 294, 297, 311, 344, 345, 318, 331, 325, 321, 346, 339,
    351, 306, 289, 400, 378, 374, 415, 270, 241, 231, 260, 268, 276, 409, 398, 290, 304, 308, 358, 316, 293,
    288, 284, 368, 253, 256, 263, 242, 274, 402, 383, 357, 329, 317, 307, 286, 287, 266, 261, 236, 303, 356,
    355, 405, 404, 406, 235, 267, 302, 309, 265, 233, 367, 296, 336, 305, 373, 280, 279, 419, 240, 258, 229,
];

/// Sequence number u of a logical root index. The order is cyclic. Tables 6.3.3.1-4 to -4B follow a rule.
fn sequence_number(length: usize, logical: usize) -> usize {
    let logical = logical % (length - 1);
    let even = if length == 839 { ROOTS_839[logical / 2] as usize } else { logical / 2 + 1 };
    if logical % 2 == 0 { even } else { length - even }
}

#[derive(Clone, Copy, PartialEq)]
enum Set {
    Unrestricted,
    TypeA,
    TypeB,
}

/// The cyclic shifts C_v of one root, in order.
fn cyclic_shifts(length: usize, u: usize, n_cs: usize, set: Set) -> Vec<usize> {
    if set == Set::Unrestricted {
        return if n_cs == 0 { vec![0] } else { (0..length / n_cs).map(|v| v * n_cs).collect() };
    }
    let (l, n, u) = (length as i64, n_cs as i64, u as i64);
    // d_u: the shift that a Doppler of one subcarrier looks like.
    let q = (1..l).find(|q| q * u % l == 1).unwrap_or(0);
    let d = q.min(l - q);
    // A group is a run of shifts n apart. `unit` is the room for one, `spread` what a group takes besides them,
    // and `span` is where groups are placed, with `after` left over at its end.
    let regular = |unit: i64, spread: i64, span: i64, after: i64, at_most_a_group: bool| {
        let per_group = unit / n;
        let start = spread + per_group * n;
        let groups = span / start;
        let rest = ((after - groups * start).div_euclid(n)).max(0);
        (per_group, start, groups, if at_most_a_group { rest.min(per_group) } else { rest })
    };
    let mut second = (0, 0);
    let mut third = (0, 0);
    let (per_group, start, groups, rest) = match set {
        Set::TypeA if n <= d && 3 * d < l => regular(d, 2 * d, l, l - 2 * d, false),
        Set::TypeA if 3 * d >= l && 2 * d <= l - n => regular(l - 2 * d, l - 2 * d, d, d, true),
        Set::TypeB if n <= d && 5 * d < l => regular(d, 4 * d, l, l - 4 * d, false),
        Set::TypeB if 5 * d >= l && 4 * d <= l - n => regular(l - 4 * d, l - 4 * d, d, d, true),
        Set::TypeB if 4 * d >= l + n && 7 * d < 2 * l => {
            let found = regular(4 * d - l, 4 * d - l, d, l - 3 * d, false);
            let (_, start, groups, rest) = found;
            let (left, room) = (d - groups * start, 4 * d - l - rest * n);
            let more = left.min(room).div_euclid(n);
            second = (l - 3 * d + groups * start + rest * n, more);
            third = (l - 2 * d + groups * start + more * n, if rest == 0 { left } else { room }.div_euclid(n) - more);
            found
        }
        Set::TypeB if 7 * d >= 2 * l && 3 * d <= l - n => {
            let found = regular(l - 3 * d, l - 3 * d, d, 4 * d - l, false);
            let (_, start, groups, rest) = found;
            second = (d + groups * start + rest * n, (d - groups * start).min(l - 3 * d - rest * n).div_euclid(n));
            found
        }
        Set::TypeB if 3 * d >= l + n && 5 * d < 2 * l => regular(3 * d - l, 3 * d - l, d, l - 2 * d, false),
        Set::TypeB if 5 * d >= 2 * l && 2 * d <= l - n => regular(l - 2 * d, 2 * (l - 2 * d), l - d, 3 * d - l, false),
        _ => return Vec::new(),
    };
    let first = (0..per_group * groups + rest).map(|v| start * (v / per_group) + v % per_group * n);
    let more = [second, third].into_iter().flat_map(|(from, count)| (0..count).map(move |i| from + i * n));
    first.chain(more).map(|shift| shift as usize).collect()
}

/// One preamble.
pub struct Preamble {
    format: &'static Format,
    pub length: usize,
    pub spacing_hz: u32,
    carrier_hz: u32,
    /// Numerology its symbols are counted in.
    pub mu: usize,
    pub time_occasion: usize,
    pub frequency_occasion: usize,
    /// Which random access settings of the cell its occasion is of.
    pub setting: usize,
    /// When it starts and how long its prefix and one sequence are, in T_c from the start of its subframe.
    start: i64,
    prefix: i64,
    sequence: i64,
    /// Subcarriers of the carrier from its centre to the first one of the preamble's blocks.
    first_subcarrier: i64,
    /// Blocks of the carrier, and the preamble's own subcarriers left empty below it.
    blocks: usize,
    k_bar: usize,
    root: usize,
    shift: usize,
    /// Of a resource element of the carrier with the same power per Hz.
    pub amplitude: f64,
}

impl Preamble {
    pub fn parse(pdu: &Value, cell: &Cell) -> Result<Self> {
        let name = pdu.text("prachFormat")?;
        let format = FORMATS.iter().find(|f| f.name == name).ok_or_else(|| format!("there is no preamble format {name}"))?;
        let spacing_khz = pdu.number("prachSubcarrierSpacing")?;
        let (spacing_hz, carrier_hz) = ((spacing_khz * 1000.0) as u32, cell.scs_khz as u32 * 1000);
        let length = pdu.unsigned("prachSequenceLength")?;
        if format.spacing_hz.is_some_and(|hz| hz != spacing_hz) || format.spacing_hz.is_some() != (length == 839) {
            return Err(format!("format {name} has no preamble of {length} elements at {spacing_khz} kHz"));
        }
        let wanted = (length, spacing_hz, carrier_hz);
        let (.., blocks, k_bar) = *MAPPING.iter().find(|&&(l, own, carrier, ..)| (l, own, carrier) == wanted).ok_or_else(|| {
            format!("a preamble of {length} elements at {spacing_khz} kHz does not go with a carrier at {} kHz", cell.scs_khz)
        })?;
        let first_block = pdu.unsigned("rbStart")?;
        if pdu.unsigned("rbSize")? != blocks || first_block + blocks > cell.blocks {
            return Err(format!("the preamble takes {blocks} blocks of the {} in the carrier, from {first_block}", cell.blocks));
        }

        let set = match pdu.text("restrictedSetConfig")? {
            "unrestricted" => Set::Unrestricted,
            "typeA" => Set::TypeA,
            "typeB" => Set::TypeB,
            other => return Err(format!("there is no set {other} of cyclic shifts")),
        };
        let zones: &[usize] = match (length, spacing_hz) {
            (839, 1250) => N_CS_1250[set as usize],
            (839, _) => N_CS_5000[set as usize],
            _ if set != Set::Unrestricted => &[],
            (139, _) => &N_CS_139,
            (571, _) => &N_CS_571,
            _ => &N_CS_1151,
        };
        let zone = pdu.unsigned("numCs")?;
        let &n_cs = zones.get(zone).ok_or_else(|| format!("this set of cyclic shifts has no configuration {zone}"))?;
        let (root, shift) = root_and_shift(length, pdu.unsigned("rootSequenceIndex")?, pdu.unsigned("preambleIndex")?, n_cs, set)?;

        let mu = if format.spacing_hz.is_some() { 0 } else { (spacing_hz / 15_000).ilog2() as usize };
        let start = symbol_start(mu, pdu.unsigned("prachStartSymbol")?);
        let (mut prefix, sequence) = ((format.prefix * KAPPA) >> mu, (format.sequence * KAPPA) >> mu);
        if format.spacing_hz.is_none() {
            // Longer for each start of a half subframe that the preamble covers, itself taken without that.
            let end = start + prefix + format.repetitions as i64 * sequence;
            prefix += 16 * KAPPA * [0, TC_PER_SUBFRAME / 2].iter().filter(|&&half| start <= half && half < end).count() as i64;
        }
        Ok(Preamble {
            format,
            length,
            spacing_hz,
            carrier_hz,
            mu,
            time_occasion: pdu.unsigned("timeOccasion")?,
            frequency_occasion: pdu.unsigned("numRa")?,
            setting: pdu.optional("prachResConfigIndex").map(|_| pdu.unsigned("prachResConfigIndex")).transpose()?.unwrap_or(0),
            start,
            prefix,
            sequence,
            first_subcarrier: 12 * first_block as i64 - 6 * cell.blocks as i64,
            blocks,
            k_bar,
            root,
            shift,
            amplitude: crate::grid::amplitude(pdu.number("powerControlOffsetSSDb")?),
        })
    }

    /// Whether another preamble is in the same occasion, where a radio hears the two as one signal. Devices share
    /// occasions, also those of different settings. Both have to begin in the same slot.
    pub fn shares_occasion(&self, other: &Self) -> bool {
        let occasion = |p: &Self| (p.format.name, p.length, p.spacing_hz, p.start, p.first_subcarrier);
        occasion(self) == occasion(other)
    }

    pub fn is_long(&self) -> bool {
        self.format.spacing_hz.is_some()
    }

    pub fn repetitions(&self) -> usize {
        self.format.repetitions
    }

    /// When the `index`-th sequence starts, after the prefix.
    pub fn sequence_start(&self, index: usize) -> i64 {
        self.start + self.prefix + index as i64 * self.sequence
    }

    /// From the carrier's centre to the first subcarrier of its blocks, in half subcarrier spacings of its own.
    pub fn frequency_offset(&self) -> i64 {
        2 * self.first_subcarrier * self.carrier_hz as i64 / self.spacing_hz as i64
    }

    /// y_u,v of §6.3.3.1, with a magnitude of 1.
    fn sequence(&self) -> Vec<Complex64> {
        let l = self.length;
        let unit = |numerator: usize| Complex64::from_polar(1.0, -PI * (numerator % (2 * l)) as f64 / l as f64);
        let mut y: Vec<_> = (0..l).map(|n| (n + self.shift) % l).map(|i| unit(self.root * (i * (i + 1) % (2 * l)))).collect();
        FftPlanner::new().plan_fft_forward(l).process(&mut y);
        let norm = 1.0 / (l as f64).sqrt();
        y.iter_mut().for_each(|v| *v *= norm);
        y
    }

    /// All of its own subcarriers in the blocks it takes, empty ones included, at the level of the grid.
    pub fn elements(&self) -> Vec<Complex32> {
        let count = self.blocks * 12 * self.carrier_hz as usize / self.spacing_hz as usize;
        let mut out = vec![Complex32::default(); count];
        for (element, y) in out[self.k_bar..].iter_mut().zip(self.sequence()) {
            let value = y * self.amplitude;
            *element = Complex32::new(value.re as f32, value.im as f32);
        }
        out
    }
}

/// Which root and cyclic shift a preamble is: all shifts of a logical root come before the next root.
fn root_and_shift(length: usize, first: usize, preamble: usize, n_cs: usize, set: Set) -> Result<(usize, usize)> {
    if first > length - 2 || preamble > 63 {
        return Err(format!("there is no preamble {preamble} from root sequence index {first}"));
    }
    let mut left = preamble;
    for logical in first..first + length - 1 {
        let u = sequence_number(length, logical);
        let shifts = cyclic_shifts(length, u, n_cs, set);
        match shifts.get(left) {
            Some(&shift) => return Ok((u, shift)),
            None => left -= shifts.len(),
        }
    }
    Err(format!("these roots do not have {} preambles", preamble + 1))
}

/// Where a symbol of a subframe starts, in T_c, with the normal prefix the preamble formats are made for.
pub fn symbol_start(mu: usize, symbol: usize) -> i64 {
    (Timing { mu, extended_cp: false }.start(symbol) as i64 * KAPPA) >> mu
}

/// Turns preambles into samples of the carrier's sample rate.
pub struct Sampler {
    planner: FftPlanner<f32>,
    /// Size of the carrier's own transform.
    size: usize,
    carrier_hz: u32,
}

impl Sampler {
    pub fn new(size: usize, carrier_hz: u32) -> Self {
        Sampler { planner: FftPlanner::new(), size, carrier_hz }
    }

    /// Adds a preamble to `samples`, the first of which is at `begin`, in T_c from the start of its subframe.
    pub fn add(&mut self, preamble: &Preamble, begin: i64, samples: &mut [Complex32]) {
        let rate = self.size as u64 * self.carrier_hz as u64;
        // A binary fraction, so nothing here is rounded.
        let per_tc = rate as f64 / (TC_PER_SUBFRAME * 1000) as f64;
        let at = |time: i64| (time - begin) as f64 * per_tc;
        let end = preamble.sequence_start(preamble.repetitions());
        let from = (at(preamble.start).ceil().max(0.0) as usize).min(samples.len());
        let to = (at(end).ceil().max(0.0) as usize).min(samples.len());
        if from >= to {
            return;
        }

        // One period of the sequence. Its phases count from the end of the prefix, which may be between two samples.
        let period = (rate / preamble.spacing_hz as u64) as usize;
        let origin = at(preamble.sequence_start(0));
        let (whole, between) = (origin.ceil() as i64, origin.ceil() - origin);
        let lowest = (preamble.first_subcarrier * preamble.carrier_hz as i64) as f64 / preamble.spacing_hz as f64;
        let (shift, off_grid) = (lowest.floor() as i64 + preamble.k_bar as i64, lowest - lowest.floor());
        let level = preamble.amplitude * (preamble.spacing_hz as f64 / self.carrier_hz as f64).sqrt() * ofdm::scale(self.size);
        let mut bins = vec![Complex32::default(); period];
        for (k, y) in preamble.sequence().into_iter().enumerate() {
            let bin = shift + k as i64;
            let value = y * Complex64::from_polar(level, TAU * (bin as f64 + off_grid) * between / period as f64);
            bins[bin.rem_euclid(period as i64) as usize] = Complex32::new(value.re as f32, value.im as f32);
        }
        self.planner.plan_fft_inverse(period).process(&mut bins);

        for (n, sample) in samples.iter_mut().enumerate().take(to).skip(from) {
            let m = n as i64 - whole;
            let mut value = bins[m.rem_euclid(period as i64) as usize];
            if off_grid != 0.0 {
                let turn = Complex64::from_polar(1.0, TAU * (off_grid * m as f64 / period as f64).fract());
                value *= Complex32::new(turn.re as f32, turn.im as f32);
            }
            *sample += value;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A preamble must still be told apart when Doppler makes it look like another shift: by ±d_u for one
    /// subcarrier, which is what restricted sets A and B are for, and by ±2·d_u for two, which only B is.
    #[test]
    fn restricted_sets_keep_their_zones_apart() {
        let sets = [(Set::TypeA, N_CS_1250[1]), (Set::TypeA, N_CS_5000[1]), (Set::TypeB, N_CS_1250[2]), (Set::TypeB, N_CS_5000[2])];
        for (set, zones) in sets {
            for &n_cs in zones {
                let mut found = 0;
                for u in 1..839 {
                    let shifts = cyclic_shifts(839, u, n_cs, set);
                    found += shifts.len();
                    assert!(shifts.is_sorted_by(|a, b| a < b) && shifts.iter().all(|&s| s < 839));
                    let q = (1..839).find(|q| q * u % 839 == 1).unwrap();
                    let turns: &[usize] = if set == Set::TypeA { &[0, 1, 838] } else { &[0, 1, 2, 837, 838] };
                    let mut zones: Vec<usize> = shifts.iter().flat_map(|s| turns.iter().map(move |t| (s + t * q) % 839)).collect();
                    zones.sort_unstable();
                    assert!(zones.windows(2).all(|w| w[1] - w[0] >= n_cs), "N_CS {n_cs}, u {u}");
                    assert!(zones.is_empty() || zones[0] + 839 - zones[zones.len() - 1] >= n_cs, "N_CS {n_cs}, u {u}");
                }
                assert!(found >= 64);
            }
        }
    }

    #[test]
    fn every_sequence_number_has_one_index() {
        for length in [139, 571, 839, 1151] {
            let mut all: Vec<usize> = (0..length - 1).map(|i| sequence_number(length, i)).collect();
            assert_eq!(sequence_number(length, length - 1), all[0]);
            all.sort_unstable();
            assert!(all.into_iter().eq(1..length));
        }
    }
}
