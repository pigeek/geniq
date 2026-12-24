//! O-RAN 7.2x fronthaul: C-plane and U-plane messages over eCPRI and Ethernet, in a pcap.
//!
//! Clauses are those of O-RAN.WG4.CUS as published in ETSI TS 103 859 V7.0.2; see
//! `docs/design/fronthaul.md` for the choices the specification leaves open.

use crate::compression::{self, Block, Compression, Method, Recipe, Recipes};
use crate::fields::Result;
use crate::generator::Link;
use crate::grid::{Grid, SUBCARRIERS};
use crate::prach::{self, Preamble, TC_PER_SUBFRAME};
use crate::ssb;
use crate::time::Timing;
use num_complex::Complex32;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

/// Bytes of Ethernet header, 802.1Q tag included.
const ETHERNET_HEADER: usize = 18;
/// Shortest Ethernet frame, without its check sequence.
const SHORTEST_FRAME: usize = 60;
/// Where a frame's eCPRI message type and its sequence number are.
const MESSAGE_TYPE_AT: usize = ETHERNET_HEADER + 1;
const FLOW_AT: usize = ETHERNET_HEADER + 4;
const SEQUENCE_AT: usize = ETHERNET_HEADER + 6;
/// Where the sender's address is. Each end counts its own messages.
const SENDER_AT: usize = 6;
const ECPRI_IQ_DATA: u8 = 0;
const ECPRI_REAL_TIME_CONTROL: u8 = 2;
/// numPrbc and numPrbu have 8 bits; 0 means the whole carrier.
const MAX_SECTION_BLOCKS: usize = 255;
const SECTION_HEADER: usize = 4;
/// Uplink sections are numbered from here. A slot can have both links on one eAxC, where a sectionId may
/// occur only once (§7.4.1.2.1), and the downlink cannot have this many sections: a run and the gap after
/// it take two of at most 275 blocks on each of 14 symbols.
const FIRST_UPLINK_SECTION: usize = 2048;
/// PRACH's are the last 64, above any the uplink can reach, in case it shares an eAxC.
const FIRST_PRACH_SECTION: usize = 4032;
/// Several SS/PBCH blocks can be in one slot of their numerology. The sections of each are numbered from this
/// many times its first symbol there, and it has at most 4 × 20.
const BLOCK_SECTIONS: usize = 128;

#[derive(Clone)]
pub struct Config {
    /// eAxC of transmit port 0. Each further port adds one, in the RU_Port_ID bits (§5.1.3.1.6).
    pub eaxc: u16,
    /// eAxC of PRACH. By default the one after those of the ports. Further random access settings have the next ones.
    pub prach_eaxc: Option<u16>,
    /// eAxC of port 0 for SS/PBCH blocks that are not on the carrier's grid. By default the second one after those of
    /// the ports. Where such blocks are at several frequencies, the next have those after all ports of the one before.
    pub ssb_eaxc: Option<u16>,
    pub vlan_id: u16,
    pub vlan_priority: u16,
    pub radio_unit: [u8; 6],
    pub distributed_unit: [u8; 6],
    /// Of the downlink's samples; [`Compression::for_uplink`] says what the uplink has.
    pub compression: Compression,
    /// How long before its first symbol a C-plane message is sent.
    pub control_advance_ns: u64,
    /// Longest Ethernet payload; the default is a common jumbo frame.
    pub mtu: usize,
    /// Reproduce ocudu's compressor: samples through its 16-bit float, mantissas truncated, not rounded.
    pub like_ocudu: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            eaxc: 0,
            prach_eaxc: None,
            ssb_eaxc: None,
            vlan_id: 1,
            vlan_priority: 7,
            radio_unit: [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01],
            distributed_unit: [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x02],
            compression: Compression { method: Method::BlockFloatingPoint, selection: compression::Selection::All, width: 9, header: false },
            control_advance_ns: 500_000,
            mtu: 9000,
            like_ocudu: false,
        }
    }
}

/// A frame and when it leaves. Its sequence number is still open; see [`Capture`].
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Frame {
    pub time_ns: u64,
    pub bytes: Vec<u8>,
}

/// The gain before compression. Compression takes samples in ±1, and a constant gain keeps
/// one slot's power comparable with the next's, so it follows from the loudest configured channel.
/// A quiet waveform is not amplified. With modulation compression it is the magnitude of an element that has to stay
/// within 1 (Annex A.5), not its real and imaginary part.
pub fn gain(peak: f64, compression: &Compression) -> f64 {
    const HEADROOM: f64 = 0.95;
    let peak = if compression.method == Method::Modulation { peak * std::f64::consts::SQRT_2 } else { peak };
    if peak > 0.0 { (HEADROOM / peak).min(1.0) } else { 1.0 }
}

/// A rectangle of occupied resource blocks: one data section.
#[derive(Debug, PartialEq, Clone, Copy)]
struct Section {
    first_symbol: usize,
    symbols: usize,
    start: usize,
    blocks: usize,
    /// What all of its blocks have in common, besides being used.
    recipe: usize,
}

/// Cuts what one port transmits into rectangles, ordered by first symbol and then by block. The
/// position in the list is the sectionId, which therefore is unique in the slot (§7.4.1.2.1).
/// Blocks for which `recipe` differs, given their symbol and number, are in different ones.
fn sections(grid: &Grid, port: usize, mut recipe: impl FnMut(usize, usize) -> usize) -> Vec<Section> {
    let mut done: Vec<Section> = Vec::new();
    let mut open: Vec<usize> = Vec::new();
    for symbol in 0..grid.symbols {
        let line = grid.symbol(port, symbol);
        let used = |rb: usize| line[rb * SUBCARRIERS..][..SUBCARRIERS].iter().any(|v| *v != Complex32::default());
        let mut runs: Vec<(usize, usize, usize)> = Vec::new();
        for rb in (0..grid.blocks).filter(|&rb| used(rb)) {
            let own = recipe(symbol, rb);
            match runs.last_mut() {
                Some((start, blocks, recipe)) if *start + *blocks == rb && *recipe == own => *blocks += 1,
                _ => runs.push((rb, 1, own)),
            }
        }
        // The whole carrier fits one section however wide it is; any other run is cut at 255.
        let cut = |(start, blocks, recipe): (usize, usize, usize)| {
            let size = if blocks == grid.blocks { blocks } else { MAX_SECTION_BLOCKS };
            (0..blocks).step_by(size).map(move |from| (start + from, size.min(blocks - from), recipe))
        };
        let mut next = Vec::new();
        for (start, blocks, recipe) in runs.into_iter().flat_map(cut) {
            let same = open.iter().copied().find(|&i| (done[i].start, done[i].blocks, done[i].recipe) == (start, blocks, recipe));
            let index = same.unwrap_or_else(|| {
                done.push(Section { first_symbol: symbol, symbols: 0, start, blocks, recipe });
                done.len() - 1
            });
            done[index].symbols += 1;
            next.push(index);
        }
        open = next;
    }
    done
}

/// Ethernet and eCPRI around one O-RAN message, sequence number left at 0. Only the samples of the
/// uplink come from the radio unit.
fn frame(config: &Config, link: Link, eaxc: u16, message_type: u8, message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(ETHERNET_HEADER + 8 + message.len());
    let mut addresses = [config.radio_unit, config.distributed_unit];
    if (link, message_type) == (Link::Up, ECPRI_IQ_DATA) {
        addresses.reverse();
    }
    out.extend(addresses.concat());
    out.extend([0x81, 0x00]);
    out.extend((config.vlan_priority << 13 | config.vlan_id).to_be_bytes());
    out.extend([0xae, 0xfe]);
    // eCPRI: revision 1, no concatenation; the size counts from the flow identifier on.
    out.extend([0x10, message_type]);
    out.extend((message.len() as u16 + 4).to_be_bytes());
    out.extend(eaxc.to_be_bytes());
    out.extend([0, 0x80]); // sequence ID to come; E bit set, subsequence ID 0 (§5.1.3.1.7)
    out.extend(message);
    if out.len() < SHORTEST_FRAME {
        out.resize(SHORTEST_FRAME, 0);
    }
    out
}

/// The first four octets of a section in either plane: sectionId, rb = 0, symInc = 0, start and count.
fn section_header(id: usize, start: usize, blocks: usize) -> [u8; 4] {
    let count = if blocks > MAX_SECTION_BLOCKS { 0 } else { blocks };
    [(id >> 4) as u8, ((id & 0xf) << 4 | start >> 8) as u8, start as u8, count as u8]
}

/// Section extension 4 or 5: how to turn the constellation points of a section back into samples (§7.7.4, §7.7.5).
fn scaling_extension(recipe: &Recipe) -> Vec<u8> {
    let scaler = |shifted: bool, scaler: u16| u32::from(shifted) << 15 | u32::from(scaler);
    if let [only] = recipe.groups.as_slice() {
        let [.., high, low] = scaler(only.shifted, only.scaler).to_be_bytes();
        return vec![4, 1, high, low];
    }
    let mut out = vec![5, 0];
    let (mut held, mut count) = (0u64, 0);
    for group in &recipe.groups {
        held = held << 28 | u64::from(re_mask(group.mask)) << 16 | u64::from(scaler(group.shifted, group.scaler));
        count += 28;
        while count >= 8 {
            count -= 8;
            out.push((held >> count) as u8);
        }
    }
    if count > 0 {
        out.push((held << (8 - count)) as u8);
    }
    out.resize(out.len().next_multiple_of(4), 0);
    out[1] = (out.len() / 4) as u8;
    out
}

/// A mask of subcarriers as the C-plane has it: the lowest is the most significant of its 12 bits (§7.5.3.5).
fn re_mask(subcarriers: u16) -> u16 {
    subcarriers.reverse_bits() >> 4
}

/// Consecutive resource blocks of one section on one symbol.
struct Data {
    section: usize,
    start: usize,
    /// Bits of each I and Q.
    width: u32,
    blocks: Vec<Block>,
}

/// The U-plane messages of one symbol, as many as the MTU makes necessary.
fn user_messages(config: &Config, compression: &Compression, header: [u8; 4], sections: impl Iterator<Item = Data>) -> Vec<Vec<u8>> {
    let room = config.mtu - 8;
    let mut done = Vec::new();
    let mut message = header.to_vec();
    for Data { section, start, width, blocks } in sections {
        let mut sent = 0;
        while sent < blocks.len() {
            let left = room.saturating_sub(message.len() + SECTION_HEADER);
            let fits = compression::fitting(compression, &blocks[sent..], width, left);
            if fits == 0 {
                done.push(std::mem::replace(&mut message, header.to_vec()));
                continue;
            }
            // A section too long for one message, or for its masks, is cited again (§5.5).
            let whole = blocks.len() > MAX_SECTION_BLOCKS && fits == blocks.len();
            let count = if whole { fits } else { fits.min(MAX_SECTION_BLOCKS) };
            message.extend(section_header(section, start + sent, count));
            compression::write(&mut message, compression, &blocks[sent..][..count], width);
            sent += count;
        }
    }
    if message.len() > header.len() {
        done.push(message);
    }
    done
}

/// What a grid is, besides its samples.
#[derive(Clone, Copy)]
pub struct About {
    pub link: Link,
    pub sfn: usize,
    pub slot: usize,
    /// When the slot's frame starts.
    pub frame_start_ns: u64,
    pub gain: f64,
}

/// Where the sections of a grid go.
struct Flow {
    eaxc: u16,
    first_section: usize,
    /// For a grid that is not the carrier's: from the carrier's centre to the grid's first subcarrier, in half
    /// subcarriers of the grid. Its sections have type 3, which says that and the numerology (§7.4.2).
    offset: Option<i32>,
}

/// Frames of one slot on every port.
pub fn slot_frames(config: &Config, timing: Timing, grid: &Grid, about: About) -> Result<Vec<Frame>> {
    let first_section = if about.link == Link::Down { 0 } else { FIRST_UPLINK_SECTION };
    grid_frames(config, timing, grid, about, Flow { eaxc: config.eaxc, first_section, offset: None })
}

/// Frames of an SS/PBCH block that is not on the carrier's grid, for a slot of numerology `mu` that it starts in.
/// `which` counts the frequencies with such blocks.
pub fn block_frames(config: &Config, mu: usize, (which, block): (usize, &ssb::Block), ports: usize, about: About) -> Result<Vec<Frame>> {
    let timing = Timing { mu: block.mu, extended_cp: false };
    let spacing_khz = 15 << block.mu;
    let half_subcarriers = 2 * block.offset_khz();
    if half_subcarriers % spacing_khz != 0 {
        return Err(format!(
            "O-RAN's fronthaul places a grid in steps of half a subcarrier, and this SSB is {} kHz off its {spacing_khz} kHz: leave the capture out",
            block.offset_khz().rem_euclid(spacing_khz)
        ));
    }
    let mut frames = Vec::new();
    for (in_subframe, first_symbol, grid) in block.own_grids(ports) {
        let about = About { slot: ((about.slot >> mu) << block.mu) + in_subframe, ..about };
        let flow = Flow {
            eaxc: config.ssb_eaxc.unwrap_or(config.eaxc).wrapping_add((which * ports) as u16),
            first_section: BLOCK_SECTIONS * first_symbol,
            offset: Some((half_subcarriers / spacing_khz) as i32),
        };
        frames.extend(grid_frames(config, timing, &grid, about, flow)?);
    }
    Ok(frames)
}

fn grid_frames(config: &Config, timing: Timing, grid: &Grid, about: About, flow: Flow) -> Result<Vec<Frame>> {
    let About { link, sfn, slot, frame_start_ns, gain } = about;
    let first_section = flow.first_section;
    let (subframe, in_subframe) = (slot >> timing.mu, slot % (1 << timing.mu));
    // dataDirection, 1 for the downlink; payloadVersion = 1, filterIndex = 0; frame, subframe, slot, symbol.
    let first = if link == Link::Down { 0x90 } else { 0x10 };
    let header = |symbol: usize| {
        [first, sfn as u8, (subframe << 4 | in_subframe >> 2) as u8, ((in_subframe & 3) << 6 | symbol) as u8]
    };
    let starts = |symbol: usize| config.control_advance_ns + frame_start_ns + timing.nanoseconds(slot, symbol);
    // A symbol is sent when it starts, and once it has been received whole.
    let samples_leave = |symbol: usize| starts(if link == Link::Down { symbol } else { symbol + 1 });

    let compression = &if link == Link::Down { config.compression } else { config.compression.for_uplink() };
    let points = compression.method == Method::Modulation;
    // What the radio unit is to send; it ignores this for the downlink (§7.5.2.10).
    let wanted = if link == Link::Up && compression.header { compression.code(compression.width) } else { 0 };

    // Of eCPRI and of the section type.
    let headers = if flow.offset.is_some() { 8 + 12 } else { 8 + 8 };

    let mut recipes = Recipes::default();
    let mut control = Vec::new();
    let mut user = Vec::new();
    for port in 0..grid.ports {
        let sections = sections(grid, port, |symbol, rb| {
            if points { recipes.of(&grid.marks(port, symbol)[rb * SUBCARRIERS..][..SUBCARRIERS], grid.pens(), gain) } else { 0 }
        });
        if link == Link::Down && sections.len() > FIRST_UPLINK_SECTION {
            return Err(format!(
                "slot {sfn}.{slot} needs {} sections on port {port}, and its eAxC has {FIRST_UPLINK_SECTION}: use another compression",
                sections.len()
            ));
        }
        let extensions: Vec<Vec<u8>> = recipes.all.iter().map(scaling_extension).collect();
        let eaxc = flow.eaxc.wrapping_add(port as u16);

        for symbol in 0..grid.symbols {
            let mut send = |group: &[Vec<u8>]| {
                let mut message = header(symbol).to_vec();
                if flow.offset.is_none() {
                    // Section type 1 (Table 7-5).
                    message.extend([group.len() as u8, 1, wanted, 0]);
                } else {
                    // Section type 3 (Table 7-6). timeOffset says the same as startSymbolId (§7.4.4.12), and
                    // cpLength is that of all symbols of the message. Both are in units of T_s.
                    let slot_start = in_subframe * grid.symbols;
                    let time_offset = (timing.start(slot_start + symbol) - timing.start(slot_start)) >> timing.mu;
                    let prefix = timing.prefix(slot_start + symbol) >> timing.mu;
                    message.extend([group.len() as u8, 3]);
                    message.extend((time_offset as u16).to_be_bytes());
                    // The smallest transform that holds the grid. The radio may use another.
                    message.push((grid.subcarriers().next_power_of_two().ilog2() as u8) << 4 | timing.mu as u8);
                    message.extend((prefix as u16).to_be_bytes());
                    message.push(wanted);
                }
                message.extend(group.concat());
                let time_ns = starts(symbol) - config.control_advance_ns;
                control.push(Frame { time_ns, bytes: frame(config, link, eaxc, ECPRI_REAL_TIME_CONTROL, &message) });
            };
            let mut group: Vec<Vec<u8>> = Vec::new();
            for (id, section) in sections.iter().enumerate().filter(|(_, section)| section.first_symbol == symbol) {
                let mut bytes = section_header(first_section + id, section.start, section.blocks).to_vec();
                // Every subcarrier, or those that are sent; beam 0, and whether an extension follows.
                let recipe = recipes.all.get(section.recipe);
                let mask = recipe.map_or(0xfff, |recipe| re_mask(recipe.groups.iter().fold(0, |all, group| all | group.mask)));
                bytes.extend((mask << 4 | section.symbols as u16).to_be_bytes());
                bytes.extend([u8::from(points) << 7, 0]);
                if let Some(offset) = flow.offset {
                    bytes.extend(&offset.to_be_bytes()[1..]);
                    bytes.push(0);
                }
                bytes.extend(extensions.get(section.recipe).into_iter().flatten());
                let length: usize = group.iter().map(Vec::len).sum();
                if group.len() == 255 || headers + length + bytes.len() > config.mtu {
                    send(&std::mem::take(&mut group));
                }
                group.push(bytes);
            }
            if !group.is_empty() {
                send(&group);
            }
        }

        for symbol in 0..grid.symbols {
            let (line, marks) = (grid.symbol(port, symbol), grid.marks(port, symbol));
            let active = |s: &Section| (s.first_symbol..s.first_symbol + s.symbols).contains(&symbol);
            let data = sections.iter().enumerate().filter(|(_, s)| active(s)).map(|(id, s)| {
                let width = if points { recipes.all[s.recipe].width } else { compression.width };
                let of = |rb: usize| {
                    let range = rb * SUBCARRIERS..(rb + 1) * SUBCARRIERS;
                    if points {
                        Block::of_points(&line[range.clone()], &marks[range], grid.pens(), width)
                    } else {
                        Block::of_samples(&line[range], gain as f32, compression, config.like_ocudu)
                    }
                };
                Data { section: first_section + id, start: s.start, width, blocks: (s.start..s.start + s.blocks).map(of).collect() }
            });
            for message in user_messages(config, compression, header(symbol), data) {
                user.push(Frame { time_ns: samples_leave(symbol), bytes: frame(config, link, eaxc, ECPRI_IQ_DATA, &message) });
            }
        }
    }
    control.append(&mut user);
    Ok(control)
}

/// frameStructure has no code for 480 and 960 kHz (ETSI TS 103 859 V7.0.2 §7.4.4.13, and none in V17.1.0).
pub fn check_spacing(mu: usize) -> Result<()> {
    if mu > 4 {
        return Err(format!("O-RAN's fronthaul has no subcarrier spacing of {} kHz: leave the capture out", 15 << mu));
    }
    Ok(())
}

/// Frames of the preambles that start in one slot: one C-plane message of section type 3 for every occasion in
/// time, with a section for each in frequency, then a symbol of the U-plane for every repetition (§4.3.2).
/// A radio is asked for an occasion once, however many preambles are in it. What is left of further random access
/// settings is in flows of their own, as it can have another numerology.
pub fn preamble_frames(config: &Config, mu: usize, preambles: &[&Preamble], about: About) -> Vec<Frame> {
    let compression = &config.compression.for_uplink();
    let wanted = if compression.header { compression.code(compression.width) } else { 0 };
    let mut frames = Vec::new();
    let mut occasions: Vec<(&Preamble, Vec<Complex32>)> = Vec::new();
    for preamble in preambles {
        let elements = preamble.elements();
        match occasions.iter_mut().find(|(other, _)| other.shares_occasion(preamble)) {
            Some((_, sum)) => sum.iter_mut().zip(elements).for_each(|(sum, element)| *sum += element),
            None => occasions.push((preamble, elements)),
        }
    }
    let together = |(a, _): &(&Preamble, Vec<Complex32>), (b, _): &(&Preamble, Vec<Complex32>)| {
        (a.setting, a.sequence_start(0)) == (b.setting, b.sequence_start(0))
    };
    for occasion in occasions.chunk_by(together) {
        let first = occasion[0].0;
        let eaxc = config.prach_eaxc.unwrap_or(config.eaxc).wrapping_add(first.setting as u16);
        // Where its first repetition is, now that the prefix is over: maybe in a later slot than it began in.
        let from_frame = (about.slot >> mu) as i64 * TC_PER_SUBFRAME + first.sequence_start(0);
        let (subframe, time) = (from_frame.div_euclid(TC_PER_SUBFRAME), from_frame.rem_euclid(TC_PER_SUBFRAME));
        let symbols = 14 << first.mu;
        // The last symbol to start by then, in the preamble's numerology, or 15 kHz if that is less.
        let symbol = (0..symbols).rev().find(|&l| prach::symbol_start(first.mu, l) <= time).unwrap_or(0);
        let (slot, symbol_id) = (symbol / 14, symbol % 14);
        // Table 7-10, which has nothing for the longer sequences of FR2-2: the channel's own filter will do.
        let filter = match (first.length, first.spacing_hz) {
            (839, 1250) => 1,
            (839, _) => 2,
            (139, _) => 3,
            (1151, 15_000) => 6,
            (571, 30_000) => 7,
            _ => 0,
        };
        let header = |repetition: usize| {
            // dataDirection is 0 and payloadVersion 1.
            let frame = about.sfn as i64 + subframe / 10;
            [0x10 | filter, frame as u8, ((subframe % 10) << 4) as u8 | (slot >> 2) as u8, ((slot & 3) << 6 | (symbol_id + repetition)) as u8]
        };
        let nanoseconds = |time: i64| {
            let since = subframe * TC_PER_SUBFRAME + time;
            // T_c is 1 / 1.96608 GHz.
            config.control_advance_ns + about.frame_start_ns + since as u64 * 1_000_000_000 / (1000 * TC_PER_SUBFRAME as u64)
        };
        let section = |preamble: &Preamble| FIRST_PRACH_SECTION + 8 * preamble.time_occasion + preamble.frequency_occasion;

        // Table 7-6. A cpLength of 0 says that timeOffset, in units of T_s, is where the first repetition starts.
        let time_offset = (time - prach::symbol_start(first.mu, 14 * slot)) / 64;
        let spacing = match first.spacing_hz {
            1250 => 0b1100,
            5000 => 0b1110,
            _ => first.mu as u8,
        };
        // The smallest transform that holds the sequence.
        let transform = first.length.next_power_of_two().ilog2() as u8;
        let mut message = header(0).to_vec();
        message.extend([occasion.len() as u8, 3]);
        message.extend((time_offset as u16).to_be_bytes());
        message.extend([transform << 4 | spacing, 0, 0, wanted]);
        for (preamble, elements) in occasion {
            message.extend(section_header(section(preamble), 0, elements.len() / SUBCARRIERS));
            message.extend([0xff, 0xf0 | preamble.repetitions() as u8, 0, 0]);
            message.extend(&(preamble.frequency_offset() as i32).to_be_bytes()[1..]);
            message.push(0);
        }
        let time_ns = nanoseconds(prach::symbol_start(first.mu, symbol)) - config.control_advance_ns;
        frames.push(Frame { time_ns, bytes: frame(config, Link::Up, eaxc, ECPRI_REAL_TIME_CONTROL, &message) });

        for repetition in 0..first.repetitions() {
            // Every repetition is the same. It is sent once it has been received whole.
            let time_ns = nanoseconds(time + first.sequence_start(repetition + 1) - first.sequence_start(0));
            let block = |block: &[Complex32]| Block::of_samples(block, about.gain as f32, compression, config.like_ocudu);
            let data = occasion.iter().map(|(preamble, elements)| Data {
                section: section(preamble),
                start: 0,
                width: compression.width,
                blocks: elements.chunks_exact(SUBCARRIERS).map(block).collect(),
            });
            for message in user_messages(config, compression, header(repetition), data) {
                frames.push(Frame { time_ns, bytes: frame(config, Link::Up, eaxc, ECPRI_IQ_DATA, &message) });
            }
        }
    }
    frames
}

/// Puts frames into transmission order and writes them as a pcap, without holding the whole capture.
///
/// Control for a slot leaves before the last symbols of the slot in front of it, so frames wait here
/// until nothing earlier can still come.
#[derive(Default)]
pub struct Capture {
    waiting: BinaryHeap<Reverse<(u64, u64, Vec<u8>)>>,
    pushed: u64,
    /// By sender, message type and eAxC.
    sequence: HashMap<(u8, u8, [u8; 2]), u8>,
}

impl Capture {
    /// The pcap's own header: nanosecond timestamps, Ethernet.
    pub fn header() -> Vec<u8> {
        let mut out = 0xa1b2_3c4du32.to_le_bytes().to_vec();
        out.extend([2, 0, 4, 0]);
        out.extend([0; 8]);
        out.extend(262_144u32.to_le_bytes());
        out.extend(1u32.to_le_bytes());
        out
    }

    pub fn push(&mut self, frames: Vec<Frame>) {
        for frame in frames {
            self.waiting.push(Reverse((frame.time_ns, self.pushed, frame.bytes)));
            self.pushed += 1;
        }
    }

    /// Records for every frame that leaves before `time_ns`.
    pub fn drain(&mut self, time_ns: u64) -> Vec<u8> {
        let mut out = Vec::new();
        while self.waiting.peek().is_some_and(|Reverse((time, ..))| *time < time_ns) {
            let Some(Reverse((time, _, mut bytes))) = self.waiting.pop() else { break };
            // Counted per eAxC and plane (§5.1.3.1.7), by each sender.
            let flow = (bytes[SENDER_AT + 5], bytes[MESSAGE_TYPE_AT], [bytes[FLOW_AT], bytes[FLOW_AT + 1]]);
            let sequence = self.sequence.entry(flow).or_default();
            bytes[SEQUENCE_AT] = *sequence;
            *sequence = sequence.wrapping_add(1);

            out.extend(((time / 1_000_000_000) as u32).to_le_bytes());
            out.extend(((time % 1_000_000_000) as u32).to_le_bytes());
            out.extend((bytes.len() as u32).to_le_bytes());
            out.extend((bytes.len() as u32).to_le_bytes());
            out.extend(bytes);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grid(blocks: usize, used: &[(usize, std::ops::Range<usize>)]) -> Grid {
        let mut grid = Grid::new(1, 14, blocks, 0);
        for (symbol, range) in used {
            for rb in range.clone() {
                grid.symbol_mut(0, *symbol)[rb * SUBCARRIERS + 5] = Complex32::new(0.5, -0.5);
            }
        }
        grid
    }

    #[test]
    fn sections_are_rectangles_and_nothing_is_sent_for_empty_blocks() {
        let grid = grid(50, &[(2, 0..10), (3, 0..10), (3, 20..25), (4, 0..12)]);
        let expected = [(2, 2, 0, 10), (3, 1, 20, 5), (4, 1, 0, 12)];
        let got: Vec<_> = sections(&grid, 0, |_, _| 0).iter().map(|s| (s.first_symbol, s.symbols, s.start, s.blocks)).collect();
        assert_eq!(got, expected);
    }

    #[test]
    fn wide_runs_are_cut_unless_they_are_the_carrier() {
        let of = |blocks, range| sections(&grid(blocks, &[(0, range)]), 0, |_, _| 0).iter().map(|s| (s.start, s.blocks)).collect::<Vec<_>>();
        assert_eq!(of(273, 0..273), [(0, 273)]);
        assert_eq!(of(273, 1..273), [(1, 255), (256, 17)]);
    }

    /// Undoes `compress`, to bound its error.
    fn decompress(bytes: &[u8], width: u32) -> Vec<f32> {
        let bits = crate::crc::bits_of(&bytes[1..]);
        let mantissa = |b: &[u8]| b.iter().skip(1).fold(-(b[0] as i32), |acc, &bit| acc * 2 + bit as i32);
        bits.chunks_exact(width as usize).map(|b| (mantissa(b) << bytes[0]) as f32 / 32767.0).collect()
    }

    #[test]
    fn block_floating_point_errs_by_half_a_step() {
        let random = crate::gold::Gold::new(5).bits(24 * 14);
        let parts: Vec<f32> =
            random.chunks(14).map(|b| b.iter().fold(0i32, |a, &x| a * 2 + x as i32) as f32 / 8192.0 - 1.0).collect();
        for level in [1.0f32, 0.3, 0.01, 0.0] {
            let block: Vec<Complex32> = parts.chunks(2).map(|p| Complex32::new(p[0] * level, p[1] * level)).collect();
            for iq_width in 7..=16 {
                let compression = Compression { width: iq_width, ..Config::default().compression };
                let mut out = Vec::new();
                compression::write(&mut out, &compression, &[Block::of_samples(&block, 1.0, &compression, false)], iq_width);
                assert_eq!(out.len(), 1 + 3 * iq_width as usize);
                let step = (1u32 << out[0]) as f32 / 32767.0;
                for (got, sent) in decompress(&out, iq_width).iter().zip(block.iter().flat_map(|c| [c.re, c.im])) {
                    // Half a step, or a whole one where rounding up would not fit the mantissa.
                    assert!((got - sent).abs() <= step * 1.01, "width {iq_width}: {got} for {sent}");
                }
            }
        }
    }

    #[test]
    fn a_capture_is_in_order_and_counts_each_flow() {
        let timing = Timing { mu: 1, extended_cp: false };
        let config = Config::default();
        let full: Vec<_> = (0..14).map(|s| (s, 0..50)).collect();
        let mut capture = Capture::default();
        let mut file = Vec::new();
        for slot in 0..3 {
            let about = About { link: Link::Down, sfn: 0, slot, frame_start_ns: 0, gain: 1.0 };
            capture.push(slot_frames(&config, timing, &grid(50, &full), about).unwrap());
            file.extend(capture.drain(timing.nanoseconds(slot + 1, 0)));
        }
        file.extend(capture.drain(u64::MAX));

        let (mut at, mut last, mut counts) = (0, 0u64, HashMap::<u8, u8>::new());
        while at < file.len() {
            let word = |i: usize| u32::from_le_bytes(file[at + i..at + i + 4].try_into().unwrap()) as u64;
            let (time, length) = (word(0) * 1_000_000_000 + word(4), word(8) as usize);
            assert!(time >= last);
            last = time;
            let frame = &file[at + 16..][..length];
            let count = counts.entry(frame[MESSAGE_TYPE_AT]).or_default();
            assert_eq!((frame[SEQUENCE_AT], frame[SEQUENCE_AT + 1]), (*count, 0x80));
            *count += 1;
            at += 16 + length;
        }
        assert_eq!(counts, HashMap::from([(ECPRI_REAL_TIME_CONTROL, 3), (ECPRI_IQ_DATA, 42)]));
    }

    #[test]
    fn uplink_samples_come_from_the_radio_unit_after_their_symbol() {
        let timing = Timing { mu: 1, extended_cp: false };
        let config = Config::default();
        let about = About { link: Link::Up, sfn: 0, slot: 1, frame_start_ns: 0, gain: 1.0 };
        let frames = slot_frames(&config, timing, &grid(50, &[(13, 0..4)]), about).unwrap();
        let [control, samples] = frames.as_slice() else { panic!("{} frames", frames.len()) };
        // Control goes from the O-DU to the O-RU ahead of the symbol, samples back when it is over.
        assert_eq!((&control.bytes[..6], &control.bytes[6..12]), (&config.radio_unit[..], &config.distributed_unit[..]));
        assert_eq!((&samples.bytes[..6], &samples.bytes[6..12]), (&config.distributed_unit[..], &config.radio_unit[..]));
        assert_eq!(control.time_ns, timing.nanoseconds(1, 13));
        assert_eq!(samples.time_ns, config.control_advance_ns + 1_000_000);
        // dataDirection is 0 in both.
        assert_eq!((control.bytes[26], samples.bytes[26]), (0x10, 0x10));
        // The first uplink section, in the 12 bits after each message's header.
        assert_eq!((control.bytes[34], samples.bytes[30]), (0x80, 0x80));
    }
}
