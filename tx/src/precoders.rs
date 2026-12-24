//! The codebooks of a PUSCH, TS 38.211 §6.3.1.5: W by antenna ports, layers and TPMI.

use num_complex::Complex32;

/// `+` and `-` are 1 and −1, `j` and `i` are j and −j. A row per antenna port, layers from left to right.
type Codebook = &'static [&'static str];

/// Table 6.3.1.5-1.
const ONE_LAYER_TWO_PORTS: Codebook = &["+/0", "0/+", "+/+", "+/-", "+/j", "+/i"];

/// Table 6.3.1.5-2, with transform precoding.
const ONE_LAYER_TRANSFORMED: Codebook = &[
    "+/0/0/0", "0/+/0/0", "0/0/+/0", "0/0/0/+", "+/0/+/0", "+/0/-/0", "+/0/j/0", "+/0/i/0",
    "0/+/0/+", "0/+/0/-", "0/+/0/j", "0/+/0/i", "+/+/+/-", "+/+/j/j", "+/+/-/+", "+/+/i/i",
    "+/j/+/j", "+/j/j/+", "+/j/-/i", "+/j/i/-", "+/-/+/+", "+/-/j/i", "+/-/-/-", "+/-/i/j",
    "+/i/+/i", "+/i/j/-", "+/i/-/j", "+/i/i/+",
];

/// Table 6.3.1.5-3, without.
const ONE_LAYER_FOUR_PORTS: Codebook = &[
    "+/0/0/0", "0/+/0/0", "0/0/+/0", "0/0/0/+", "+/0/+/0", "+/0/-/0", "+/0/j/0", "+/0/i/0",
    "0/+/0/+", "0/+/0/-", "0/+/0/j", "0/+/0/i", "+/+/+/+", "+/+/j/j", "+/+/-/-", "+/+/i/i",
    "+/j/+/j", "+/j/j/-", "+/j/-/i", "+/j/i/+", "+/-/+/-", "+/-/j/i", "+/-/-/+", "+/-/i/j",
    "+/i/+/i", "+/i/j/+", "+/i/-/j", "+/i/i/-",
];

/// Table 6.3.1.5-4.
const TWO_LAYERS_TWO_PORTS: Codebook = &["+0/0+", "++/+-", "++/ji"];

/// Table 6.3.1.5-5.
const TWO_LAYERS_FOUR_PORTS: Codebook = &[
    "+0/0+/00/00", "+0/00/0+/00", "+0/00/00/0+", "00/+0/0+/00", "00/+0/00/0+", "00/00/+0/0+",
    "+0/0+/+0/0i", "+0/0+/+0/0j", "+0/0+/i0/0+", "+0/0+/i0/0-", "+0/0+/-0/0i", "+0/0+/-0/0j",
    "+0/0+/j0/0+", "+0/0+/j0/0-", "++/++/+-/+-", "++/++/ji/ji", "++/jj/+-/ji", "++/jj/ji/-+",
    "++/--/+-/-+", "++/--/ji/ij", "++/ii/+-/ij", "++/ii/ji/+-",
];

/// Table 6.3.1.5-6.
const THREE_LAYERS_FOUR_PORTS: Codebook = &[
    "+00/0+0/00+/000", "+00/0+0/+00/00+", "+00/0+0/-00/00+", "+++/+-+/++-/+--",
    "+++/+-+/jji/jii", "+++/-+-/++-/-++", "+++/-+-/jji/ijj",
];

/// Table 6.3.1.5-7.
const FOUR_LAYERS_FOUR_PORTS: Codebook = &[
    "+000/0+00/00+0/000+", "++00/00++/+-00/00+-", "++00/00++/ji00/00ji",
    "++++/+-+-/++--/+--+", "++++/+-+-/jjii/jiij",
];

/// W, a row per antenna port and in it a value per layer.
pub type Precoder = Vec<Vec<Complex32>>;

/// Without a codebook each layer has an antenna port of its own, and the layers share the power.
pub fn identity(layers: usize) -> Precoder {
    let value = |on: bool| Complex32::from(if on { 1.0 / (layers as f32).sqrt() } else { 0.0 });
    (0..layers).map(|port| (0..layers).map(|layer| value(port == layer)).collect()).collect()
}

pub fn codebook(ports: usize, layers: usize, transformed: bool, tpmi: usize) -> Result<Precoder, String> {
    let table = match (ports, layers) {
        (1, 1) => &["+"],
        (2, 1) => ONE_LAYER_TWO_PORTS,
        (4, 1) if transformed => ONE_LAYER_TRANSFORMED,
        (4, 1) => ONE_LAYER_FOUR_PORTS,
        (2, 2) => TWO_LAYERS_TWO_PORTS,
        (4, 2) => TWO_LAYERS_FOUR_PORTS,
        (4, 3) => THREE_LAYERS_FOUR_PORTS,
        (4, 4) => FOUR_LAYERS_FOUR_PORTS,
        _ => return Err(format!("there is no codebook for {layers} layer(s) on {ports} antenna ports")),
    };
    let text = table.get(tpmi).ok_or_else(|| format!("TPMI {tpmi} is past the {} of its table", table.len()))?;
    // A single layer has the same factor whichever ports are off. With more, the tables' factors are what
    // makes the power over all ports 1 for precoders that use every port with every layer or once each.
    let used = text.chars().filter(|c| !"0/".contains(*c)).count();
    let scale = match (ports, layers) {
        (2, 1) => 0.5f32.sqrt(),
        (4, 1) => 0.5,
        // Selection of some ports: 1/√2 of two, 1/2 of four.
        (2, 2) if used == 2 => 0.5f32.sqrt(),
        (4, _) if used <= 4 => 0.5,
        _ => 1.0 / (used as f32).sqrt(),
    };
    let value = |c: char| match c {
        '+' => Complex32::new(scale, 0.0),
        '-' => Complex32::new(-scale, 0.0),
        'j' => Complex32::new(0.0, scale),
        'i' => Complex32::new(0.0, -scale),
        _ => Complex32::default(),
    };
    Ok(text.split('/').map(|row| row.chars().map(value).collect()).collect())
}
