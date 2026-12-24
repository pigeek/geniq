//! A document to resource grids, one slot at a time and in any order.

use crate::cell::Cell;
use crate::crc::bits_of;
use crate::document::Document;
use crate::fields::{Fields, Result};
use crate::grid::Grid;
use crate::hops::{meet, Hop};
use crate::pdsch::Pdsch;
use crate::off_grid::OffGrid;
use crate::prach::{self, Preamble};
use crate::pucch::Pucch;
use crate::pusch::{Content, Pusch};
use crate::srs::Srs;
use crate::{csi_rs, pdcch, prs, sha256, ssb};
use serde_json::Value;
use std::ops::Range;

/// Channels this generator builds. The projection may hold others.
const BUILT: [&str; 9] = ["PDSCH", "PDCCH", "SSB", "CSI-RS", "PRS", "PUSCH", "PUCCH", "SRS", "PRACH"];

/// What the base station sends, or what the devices send. Each is a signal of its own, with its own
/// antenna ports, level and, with FDD, frequency.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Link {
    Down,
    Up,
}

impl Link {
    fn request(self) -> &'static str {
        if self == Link::Down { "dlTti" } else { "ulTti" }
    }
}

/// One link over the whole document.
struct Carrier {
    link: Link,
    ports: usize,
    peak: f64,
}

pub struct Generator {
    document: Document,
    pub cell: Cell,
    seed: u64,
    carriers: Vec<Carrier>,
    headings: Vec<Heading>,
    /// Kept for the whole document: these may still be on the air in later slots.
    preambles: OffGrid<Preamble>,
    blocks: OffGrid<ssb::Block>,
    /// The frequencies those are at, in order.
    block_places: Vec<(bool, usize)>,
    extensions: OffGrid<Extension>,
}

/// An uplink channel whose first symbol has an extended cyclic prefix (TS 38.211 §5.3.1), which can begin in the slot
/// before its own.
pub struct Extension {
    /// Index of its slot in the document, and of the channel in the slot.
    index: usize,
    pdu: usize,
    /// First symbol of the channel.
    pub symbol: usize,
    /// In T_c.
    pub length: u64,
}

/// When a slot is, and which way it goes.
pub struct Heading {
    pub sfn: usize,
    pub slot: usize,
    pub absolute_slot: usize,
    pub direction: String,
}

/// One generated slot. [`Generator::preambles`] and [`Generator::blocks`] come on top.
pub struct Slot {
    pub sfn: usize,
    pub slot: usize,
    /// One for each of [`Generator::links`].
    pub grids: Vec<Grid>,
    pub warnings: Vec<String>,
}

/// The filler the contract defines for a transport block whose content is left open.
pub fn filler_payload(bytes: usize, seed: u64, sfn: usize, slot: usize, index: usize) -> Vec<u8> {
    let blocks = (0..bytes.div_ceil(32)).flat_map(|n| sha256::digest(format!("{seed}:{sfn}:{slot}:{index}:{n}").as_bytes()));
    blocks.take(bytes).collect()
}

pub(crate) fn from_hex(text: &str) -> Option<Vec<u8>> {
    let digits: Option<Vec<u8>> = text.chars().map(|c| c.to_digit(16).map(|d| d as u8)).collect();
    digits.filter(|d| d.len() % 2 == 0).map(|d| d.chunks_exact(2).map(|pair| pair[0] << 4 | pair[1]).collect())
}

/// The PDUs of one request of a slot.
fn pdus<'a>(slot: &'a Value, request: &str) -> &'a [Value] {
    slot.get(request).and_then(|r| r.get("pdus")).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn kind(pdu: &Value) -> &str {
    pdu.get("pduType").and_then(Value::as_str).unwrap_or("?")
}

/// A channel that devices send, and may send on the same resources.
enum Channel {
    Pusch(Pusch),
    Pucch(Pucch),
    Srs(Srs),
}

impl Channel {
    fn parse(pdu: &Value, cell: &Cell, time: (usize, usize)) -> Result<Option<Self>> {
        Ok(match kind(pdu) {
            "PUSCH" => Some(Channel::Pusch(Pusch::parse(pdu, cell)?)),
            "PUCCH" => Some(Channel::Pucch(Pucch::parse(pdu, cell)?)),
            "SRS" => Some(Channel::Srs(Srs::parse(pdu, cell, time)?)),
            _ => None,
        })
    }

    fn hops(&self) -> &[Hop] {
        match self {
            Channel::Pusch(pusch) => pusch.hops(),
            Channel::Pucch(pucch) => pucch.hops(),
            Channel::Srs(srs) => srs.hops(),
        }
    }

    fn peak(&self) -> f64 {
        match self {
            Channel::Pusch(pusch) => pusch.peak(),
            Channel::Pucch(pucch) => pucch.peak(),
            Channel::Srs(srs) => srs.peak(),
        }
    }
}

/// The largest value a real or imaginary part of the elements can take of a PDU that shares them with no other.
fn pdu_peak(pdu: &Value, cell: &Cell) -> Result<f64> {
    Ok(match kind(pdu) {
        "PDSCH" => Pdsch::parse(pdu, cell)?.peak(),
        "PDCCH" => {
            let powers = pdu.list("dci")?.iter().map(|dci| dci.number("powerControlOffsetSSDb"));
            let strongest = powers.collect::<Result<Vec<_>>>()?.into_iter().fold(f64::NEG_INFINITY, f64::max);
            crate::grid::amplitude(strongest) * std::f64::consts::FRAC_1_SQRT_2
        }
        "SSB" => crate::grid::amplitude(pdu.number("BetaPssDb")?.max(0.0)),
        "CSI-RS" => csi_rs::peak(pdu)?,
        "PRS" => prs::peak(pdu)?,
        _ => 0.0,
    })
}

/// The transmit port that a PDSCH's first layer, or a device's first antenna port, is on.
fn first_port(pdu: &Value) -> Result<usize> {
    match kind(pdu) {
        "PDSCH" | "PUSCH" | "PUCCH" | "SRS" => pdu.unsigned("firstTxPort"),
        _ => Ok(0),
    }
}

/// The largest value of a slot. Signals of several devices add where they meet on a port; the base station's do not.
fn slot_peak(pdus: &[Value], cell: &Cell, time: (usize, usize)) -> Result<f64> {
    let alone = pdus.iter().map(|pdu| pdu_peak(pdu, cell)).collect::<Result<Vec<_>>>()?;
    let mut shared = Vec::new();
    for pdu in pdus {
        if let Some(channel) = Channel::parse(pdu, cell, time)? {
            let first = first_port(pdu)?;
            shared.push((channel, first..pdu_ports(pdu)?));
        }
    }
    let adds = |(one, ports): &(Channel, Range<usize>), (other, others): &(Channel, Range<usize>)| {
        ports.start.max(others.start) < ports.end.min(others.end) && meet(one.hops(), other.hops())
    };
    let sums = shared.iter().map(|one| shared.iter().filter(|other| adds(one, other)).map(|(channel, _)| channel.peak()).sum());
    let preambles = pdus.iter().filter(|pdu| kind(pdu) == "PRACH").map(|pdu| Preamble::parse(pdu, cell)).collect::<Result<Vec<_>>>()?;
    let heard = |one: &Preamble| preambles.iter().filter(|other| one.shares_occasion(other)).map(|other| other.amplitude).sum();
    Ok(alone.into_iter().chain(sums).chain(preambles.iter().map(heard)).fold(0.0, f64::max))
}

/// Transmit ports up to the last one of a PDU, which has one per layer, or per antenna or CSI-RS port.
fn pdu_ports(pdu: &Value) -> Result<usize> {
    let own = match kind(pdu) {
        "PDSCH" => pdu.unsigned("nrOfLayers"),
        "CSI-RS" => csi_rs::ports(pdu),
        "PUSCH" => pdu.unsigned("nrOfAntennaPorts"),
        "SRS" => pdu.unsigned("numAntPorts"),
        _ => Ok(1),
    };
    Ok(first_port(pdu)? + own?)
}

impl Generator {
    pub fn new(document: Document, seed: u64) -> Result<Self> {
        if document.head.get("schemaVersion").and_then(Value::as_str).and_then(|v| v.split('.').next()) != Some("2") {
            return Err("this is not a version 2 geniq waveform document".into());
        }
        let cell = Cell::parse(&document.head)?;
        if document.slot_count() == 0 {
            return Err("the document has no slots, so there is nothing to generate".into());
        }
        let mut carriers = [Link::Down, Link::Up].map(|link| (Carrier { link, ports: 1, peak: 0.0 }, false));
        let mut headings = Vec::with_capacity(document.slot_count());
        let mut preambles = OffGrid::new(prach::LONGEST);
        let mut blocks = OffGrid::new(1);
        let mut extensions = OffGrid::new(1);
        for index in 0..document.slot_count() {
            let slot = document.slot(index)?;
            let time = (slot.unsigned("SFN")?, slot.unsigned("Slot")?);
            for (carrier, used) in &mut carriers {
                let pdus = pdus(&slot, carrier.link.request());
                for pdu in pdus {
                    carrier.ports = carrier.ports.max(pdu_ports(pdu)?);
                    *used |= BUILT.contains(&kind(pdu));
                }
                carrier.peak = carrier.peak.max(slot_peak(pdus, &cell, time)?);
            }
            let absolute_slot = slot.unsigned("absoluteSlot")?;
            for pdu in pdus(&slot, Link::Up.request()).iter().filter(|pdu| kind(pdu) == "PRACH") {
                let preamble = Preamble::parse(pdu, &cell).map_err(|reason| format!("Slot {}.{}: PRACH: {reason}", time.0, time.1))?;
                preambles.push(absolute_slot, preamble);
            }
            for (at, pdu) in pdus(&slot, Link::Up.request()).iter().enumerate() {
                if pdu.optional("cpExtensionTc").is_some() {
                    let symbol = pdu.unsigned(if kind(pdu) == "SRS" { "timeStartPosition" } else { "StartSymbolIndex" })?;
                    if symbol >= cell.symbols_per_slot() {
                        return Err(format!("Slot {}.{}: {} starts in symbol {symbol}", time.0, time.1, kind(pdu)));
                    }
                    let length = pdu.unsigned("cpExtensionTc")? as u64;
                    extensions.push(absolute_slot, Extension { index, pdu: at, symbol, length });
                }
            }
            for pdu in pdus(&slot, Link::Down.request()).iter().filter(|pdu| kind(pdu) == "SSB") {
                let block = ssb::Block::parse(pdu, &cell, time).map_err(|reason| format!("Slot {}.{}: SSB: {reason}", time.0, time.1))?;
                if !block.is_on_the_carriers_grid(&cell) {
                    blocks.push(absolute_slot, block);
                }
            }
            headings.push(Heading {
                sfn: time.0,
                slot: time.1,
                absolute_slot,
                direction: slot.text("direction")?.to_string(),
            });
        }
        let mut block_places: Vec<_> = blocks.iter().map(ssb::Block::place).collect();
        block_places.sort_unstable();
        block_places.dedup();
        // A link nobody sends on has no signal. A document without any channel is a silent downlink.
        let silent = carriers.iter().all(|(_, used)| !used);
        let kept = carriers.into_iter().filter(|(carrier, used)| *used || (silent && carrier.link == Link::Down));
        Ok(Generator { document, cell, seed, carriers: kept.map(|(carrier, _)| carrier).collect(), headings, preambles, blocks, block_places, extensions })
    }

    pub fn projection(&self) -> Result<Value> {
        self.document.projection()
    }

    pub fn slot_count(&self) -> usize {
        self.headings.len()
    }

    /// The links the document has something to send on.
    pub fn links(&self) -> impl ExactSizeIterator<Item = Link> + '_ {
        self.carriers.iter().map(|carrier| carrier.link)
    }

    /// Antenna ports of the `index`-th of [`Generator::links`].
    pub fn ports(&self, index: usize) -> usize {
        self.carriers[index].ports
    }

    /// PRACH, which is on no resource grid.
    pub fn preambles(&self) -> &OffGrid<Preamble> {
        &self.preambles
    }

    /// The SS/PBCH blocks whose subcarriers are not the carrier's.
    pub fn blocks(&self) -> &OffGrid<ssb::Block> {
        &self.blocks
    }

    /// Which of the frequencies with such blocks one is at.
    pub fn block_place(&self, block: &ssb::Block) -> usize {
        self.block_places.iter().position(|&place| place == block.place()).unwrap_or(0)
    }

    /// Extended cyclic prefixes, which are only in the samples.
    pub fn extensions(&self) -> &OffGrid<Extension> {
        &self.extensions
    }

    /// The channel of an extended prefix alone, and the number of its slot in the frame.
    pub fn extended_channel(&self, extension: &Extension) -> Result<(Grid, usize)> {
        let slot = self.document.slot(extension.index)?;
        let Heading { sfn, slot: number, .. } = self.headings[extension.index];
        let ports = self.carriers.iter().find(|carrier| carrier.link == Link::Up).map_or(1, |carrier| carrier.ports);
        let mut grid = Grid::new(ports, self.cell.symbols_per_slot(), self.cell.blocks, self.cell.first_crb);
        let pdu = &pdus(&slot, Link::Up.request())[extension.pdu];
        self.send_uplink(&mut grid, &slot, pdu, (sfn, number)).map_err(|reason| format!("Slot {sfn}.{number}: {reason}"))?;
        Ok((grid, number))
    }

    /// One per slot, in the document's order.
    pub fn headings(&self) -> &[Heading] {
        &self.headings
    }

    /// The largest value any real or imaginary part of the `index`-th link's grid can take, from the
    /// configured powers.
    ///
    /// The fronthaul gain follows from this and not from the samples, so a slot can be written out
    /// before the next one exists.
    pub fn peak(&self, index: usize) -> f64 {
        self.carriers[index].peak
    }

    /// The transport block of codeword `cw`: what the document carries, or the filler.
    fn payload(&self, slot: &Value, time: (usize, usize), index: usize, cw: usize, bits: usize) -> Result<Vec<u8>> {
        if bits % 8 != 0 {
            return Err(format!("PDU {index}: a transport block of {bits} bits is not whole bytes"));
        }
        let matches = |p: &&Value| p.unsigned("pduIndex") == Ok(index) && p.unsigned("CwIndex") == Ok(cw);
        let entry = pdus(slot, "txData").iter().find(matches);
        let authored = entry.and_then(|p| p.optional("payloadHex"));
        match authored.and_then(Value::as_str).filter(|hex| !hex.is_empty()) {
            None => {
                // A transport block that was sent before keeps its filler.
                let (sfn, number, index) = match entry.and_then(|p| p.optional("repeats")) {
                    Some(first) => (first.unsigned("SFN")?, first.unsigned("Slot")?, first.unsigned("pduIndex")?),
                    None => (time.0, time.1, index),
                };
                Ok(filler_payload(bits / 8, self.seed, sfn, number, index + 1000 * cw))
            }
            Some(hex) => from_hex(hex)
                .filter(|bytes| bytes.len() == bits / 8)
                .ok_or_else(|| format!("PDU {index}: the payload is not {} bytes of hexadecimal", bits / 8)),
        }
    }

    /// The transport block of a PUSCH, if it has one, and its control information.
    fn pusch_content(&self, slot: &Value, time: (usize, usize), pdu: &Value, pusch: &Pusch) -> Result<Content> {
        let block = pusch.transport_block.map(|bits| self.payload(slot, time, pusch.index, 0, bits));
        let names = ["harqAckPayload", "csiPart1Payload", "csiPart2Payload", "otherHarqAckPayload"];
        let control = self.control(time, pusch.index, pdu.optional("uci").unwrap_or(pdu), names, pusch.control_bits)?;
        Ok(Content { transport_block: block.transpose()?, control })
    }

    /// Fields of UCI, one bit per byte: as the document has them, or filler. The order numbers the filler.
    fn control<const N: usize>(&self, time: (usize, usize), index: usize, from: &Value, names: [&str; N], counts: [usize; N]) -> Result<[Vec<u8>; N]> {
        let mut control = [const { Vec::new() }; N];
        for (part, (name, count)) in names.into_iter().zip(counts).enumerate().filter(|(_, (_, count))| *count > 0) {
            control[part] = if from.optional(name).is_some() {
                from.bitmap(name)?
            } else {
                let filler = filler_payload(count / 8 + 1, self.seed, time.0, time.1, index + 10_000 * (part + 1));
                bits_of(&filler)[..count].to_vec()
            };
            if control[part].len() != count {
                return Err(format!("`{name}` has {} bits and should have {count}", control[part].len()));
            }
        }
        Ok(control)
    }

    pub fn slot(&self, index: usize) -> Result<Slot> {
        let slot = self.document.slot(index)?;
        let Heading { sfn, slot: number, .. } = self.headings[index];
        self.fill(&slot, sfn, number).map_err(|reason| format!("Slot {sfn}.{number}: {reason}"))
    }

    fn fill(&self, slot: &Value, sfn: usize, number: usize) -> Result<Slot> {
        let mut warnings = Vec::new();
        let mut grids = Vec::with_capacity(self.carriers.len());
        for carrier in &self.carriers {
            let mut grid = Grid::new(carrier.ports, self.cell.symbols_per_slot(), self.cell.blocks, self.cell.first_crb);
            match carrier.link {
                Link::Down => self.fill_downlink(&mut grid, slot, (sfn, number), &mut warnings)?,
                Link::Up => self.fill_uplink(&mut grid, slot, (sfn, number))?,
            }
            grids.push(grid);
        }

        let both = pdus(slot, "dlTti").iter().chain(pdus(slot, "ulTti"));
        let mut missing: Vec<&str> = both.map(kind).filter(|k| !BUILT.contains(k)).collect();
        missing.sort_unstable();
        missing.dedup();
        warnings.extend(missing.iter().map(|k| format!("{k} is not built yet, so it is absent from the signal.")));
        let warnings = warnings.into_iter().map(|w| format!("Slot {sfn}.{number}: {w}")).collect();
        Ok(Slot { sfn, slot: number, grids, warnings })
    }

    fn fill_uplink(&self, grid: &mut Grid, slot: &Value, time: (usize, usize)) -> Result<()> {
        pdus(slot, "ulTti").iter().try_for_each(|pdu| self.send_uplink(grid, slot, pdu, time))
    }

    fn send_uplink(&self, grid: &mut Grid, slot: &Value, pdu: &Value, time: (usize, usize)) -> Result<()> {
        match kind(pdu) {
            "PUSCH" => {
                let pusch = Pusch::parse(pdu, &self.cell)?;
                let content = self.pusch_content(slot, time, pdu, &pusch)?;
                grid.from_port(first_port(pdu)?, |grid| pusch.map(grid, time.1, &content)).map_err(|reason| format!("PUSCH {}: {reason}", pusch.index))?;
            }
            "PUCCH" => {
                let pucch = Pucch::parse(pdu, &self.cell)?;
                let names = ["harqPayload", "csiPart1Payload", "csiPart2Payload", "srPayload", "lowPriorityHarqPayload"];
                let content = self.control(time, pucch.index, pdu, names, pucch.control_bits);
                let sent = content.and_then(|content| grid.from_port(first_port(pdu)?, |grid| pucch.map(grid, time.1, &content)));
                sent.map_err(|reason| format!("PUCCH {}: {reason}", pucch.index))?;
            }
            "SRS" => {
                let srs = Srs::parse(pdu, &self.cell, time)?;
                grid.from_port(first_port(pdu)?, |grid| srs.map(grid, time.1)).map_err(|reason| format!("SRS {}: {reason}", srs.index))?;
            }
            _ => {}
        }
        Ok(())
    }

    fn fill_downlink(&self, grid: &mut Grid, slot: &Value, time: (usize, usize), warnings: &mut Vec<String>) -> Result<()> {
        let (cell, (sfn, number)) = (&self.cell, time);
        let downlink = pdus(slot, "dlTti");
        let of_kind = |wanted: &'static str| downlink.iter().filter(move |p| kind(p) == wanted);

        // Where two channels do meet, the later one stays: reference signals, control and SSB over data.
        for pdu in of_kind("PDSCH") {
            let pdsch = Pdsch::parse(pdu, cell)?;
            let sizes = pdsch.block_sizes().into_iter().enumerate();
            let payloads = sizes.map(|(cw, bits)| self.payload(slot, (sfn, number), pdsch.index, cw, bits));
            let payloads = payloads.collect::<Result<Vec<_>>>()?;
            let notes = grid.from_port(first_port(pdu)?, |grid| pdsch.map(grid, number, &payloads)).map_err(|reason| format!("PDSCH {}: {reason}", pdsch.index))?;
            warnings.extend(notes);
        }
        for pdu in of_kind("CSI-RS") {
            csi_rs::map(pdu, cell, grid, number).map_err(|reason| format!("CSI-RS: {reason}"))?;
        }
        for pdu in of_kind("PRS") {
            prs::map(pdu, cell, grid, number).map_err(|reason| format!("PRS: {reason}"))?;
        }
        for pdu in of_kind("PDCCH") {
            pdcch::map(pdu, cell, grid, number).map_err(|reason| format!("PDCCH: {reason}"))?;
        }
        for pdu in of_kind("SSB") {
            let block = ssb::Block::parse(pdu, cell, time)?;
            if block.is_on_the_carriers_grid(cell) {
                block.map(grid).map_err(|reason| format!("SSB: {reason}"))?;
            }
        }
        Ok(())
    }
}
