//! From options to output files, slot by slot, so that nothing larger than a slot is held in memory.
//!
//! Slots are independent: several workers can each hold a session and take different slots. Only
//! [`Session::write`] has to see them in order, because a capture interleaves neighbouring slots.

use crate::cell::Cell;
use crate::compression::Compression;
use crate::document::Document;
use crate::fapi;
use crate::fields::Result;
use crate::fronthaul::{self, Capture, Frame};
use crate::generator::{Generator, Link};
use crate::grid::{bf16, Grid};
use crate::ofdm::{self, Modulator};
use crate::prach::{Sampler, TC_PER_SUBFRAME};
use crate::ssb;
use crate::time::Timing;
use num_complex::Complex32;
use serde_json::{json, Value};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SampleFormat {
    /// Interleaved float32, full scale 1.
    Complex64,
    /// Interleaved 16-bit integers, full scale 32767.
    Int16,
}

#[derive(Clone)]
pub struct Options {
    /// Start of every file name.
    pub name: String,
    pub seed: u64,
    pub fapi: bool,
    pub fronthaul: bool,
    pub iq: bool,
    pub sample_format: SampleFormat,
    /// Apply TS 38.211 §5.4's phase for a mixer at the carrier's centre frequency.
    pub phase_compensation: bool,
    /// Keep the grid in ocudu's 16-bit floats and round as it does, for byte-exact comparisons.
    pub like_ocudu: bool,
    pub transport: fronthaul::Config,
}

impl Options {
    /// From the page's settings. Everything is optional.
    pub fn parse(settings: &Value) -> Result<Self> {
        let flag = |name: &str, default: bool| settings.get(name).and_then(Value::as_bool).unwrap_or(default);
        let number = |name: &str, default: u64| settings.get(name).and_then(Value::as_u64).unwrap_or(default);
        let sample_format = match settings.get("sampleFormat").and_then(Value::as_str) {
            None | Some("complex64") => SampleFormat::Complex64,
            Some("int16") => SampleFormat::Int16,
            Some(other) => return Err(format!("unknown sample format {other}")),
        };
        let like_ocudu = flag("likeOcudu", false);
        let usual = fronthaul::Config::default();
        let transport = fronthaul::Config {
            eaxc: number("eaxcId", usual.eaxc as u64) as u16,
            vlan_id: number("vlanId", usual.vlan_id as u64) as u16,
            compression: Compression::new(
                settings.get("compression").and_then(Value::as_str).unwrap_or("bfp"),
                number("iqWidth", usual.compression.width as u64) as u32,
                flag("compressionHeader", false),
            )?,
            mtu: number("mtu", usual.mtu as u64) as usize,
            prach_eaxc: settings.get("prachEaxcId").and_then(Value::as_u64).map(|eaxc| eaxc as u16),
            ssb_eaxc: settings.get("ssbEaxcId").and_then(Value::as_u64).map(|eaxc| eaxc as u16),
            like_ocudu,
            ..usual
        };
        if !(1..=4094).contains(&transport.vlan_id) {
            return Err(format!("VLAN {} is outside 1 to 4094", transport.vlan_id));
        }
        if !(1500..=16000).contains(&transport.mtu) {
            return Err(format!("an MTU of {} is outside 1500 to 16000", transport.mtu));
        }
        Ok(Options {
            name: settings.get("name").and_then(Value::as_str).unwrap_or("waveform").to_string(),
            seed: number("seed", 0),
            fapi: flag("fapi", false),
            fronthaul: flag("fronthaul", false),
            iq: flag("iq", false),
            sample_format,
            phase_compensation: flag("phaseCompensation", false),
            like_ocudu,
            transport,
        })
    }
}

/// What one slot contributes, before the capture is put in order.
#[derive(Default)]
pub struct SlotOutput {
    pub frames: Vec<Frame>,
    /// Sample bytes, one entry per sample file: the ports of the first link, then of the next.
    pub samples: Vec<Vec<u8>>,
    pub warnings: Vec<String>,
}

/// Bytes to append to the output file at `file` in [`Session::files`].
pub struct Chunk {
    pub file: usize,
    pub bytes: Vec<u8>,
}

pub struct Session {
    pub generator: Generator,
    pub options: Options,
    timing: Timing,
    /// One of each per link of the generator.
    modulators: Vec<Modulator>,
    sampler: Sampler,
    block_sampler: ssb::Sampler,
    gains: Vec<f64>,
    /// Radio frames from the first slot's frame to each slot's, across a wrap of the SFN.
    frames: Vec<u64>,
    capture: Capture,
    written: usize,
    clipped: u64,
}

impl Session {
    /// The eAxC of PRACH, if there is any.
    pub fn prach_eaxc(&self) -> Option<u16> {
        self.options.transport.prach_eaxc.filter(|_| !self.generator.preambles().is_empty())
    }

    /// The eAxC of the preambles that RedCap devices have settings of their own for, if there are any.
    pub fn redcap_prach_eaxc(&self) -> Option<u16> {
        let has_own = self.generator.preambles().iter().any(|preamble| preamble.setting == 1);
        self.options.transport.prach_eaxc.filter(|_| has_own).map(|eaxc| eaxc.wrapping_add(1))
    }

    /// The first eAxC of the SS/PBCH blocks that are not on the carrier's grid, if there are any.
    pub fn ssb_eaxc(&self) -> Option<u16> {
        self.options.transport.ssb_eaxc.filter(|_| !self.generator.blocks().is_empty())
    }

    pub fn new(document: Document, mut options: Options) -> Result<Self> {
        let generator = Generator::new(document, options.seed)?;
        let cell = &generator.cell;
        if options.fronthaul {
            fronthaul::check_spacing(cell.mu)?;
            generator.preambles().iter().try_for_each(|preamble| fronthaul::check_spacing(preamble.mu))?;
            generator.blocks().iter().try_for_each(|block| fronthaul::check_spacing(block.mu))?;
        }
        let timing = Timing { mu: cell.mu, extended_cp: cell.extended_cp };
        let mixer = |link| if options.phase_compensation { centre_hz(cell, link) } else { 0.0 };
        let modulators = generator.links().map(|link| Modulator::new(cell.blocks, timing, mixer(link))).collect();
        let sampler = Sampler::new(ofdm::dft_size(cell.blocks), cell.scs_khz as u32 * 1000);
        let block_sampler = ssb::Sampler::new(ofdm::dft_size(cell.blocks), cell.scs_khz, mixer(Link::Down));
        // PRACH is a flow of its own, after those of the ports, or several with several settings. An SSB on a grid of its
        // own has one for each port.
        let ports = (0..generator.links().len()).map(|index| generator.ports(index)).max().unwrap_or(1);
        options.transport.prach_eaxc.get_or_insert(options.transport.eaxc.wrapping_add(ports as u16));
        let settings = generator.preambles().iter().map(|preamble| preamble.setting + 1).max().unwrap_or(1);
        options.transport.ssb_eaxc.get_or_insert(options.transport.eaxc.wrapping_add((ports + settings) as u16));
        let compression = options.transport.compression;
        let gain = |(index, link)| {
            fronthaul::gain(generator.peak(index), &if link == Link::Up { compression.for_uplink() } else { compression })
        };
        let gains = generator.links().enumerate().map(gain).collect();
        let mut frames: Vec<u64> = Vec::with_capacity(generator.slot_count());
        let mut previous = None;
        for heading in generator.headings() {
            let sfn = heading.sfn as u64;
            let step = previous.map_or(0, |last: u64| (sfn + 1024 - last) % 1024);
            frames.push(frames.last().copied().unwrap_or(sfn) + step);
            previous = Some(sfn);
        }
        let capture = Capture::default();
        Ok(Session { generator, options, timing, modulators, sampler, block_sampler, gains, frames, capture, written: 0, clipped: 0 })
    }

    /// The sample files: their name, link and port.
    fn sample_files(&self) -> Vec<(String, Link, usize)> {
        let mut files = Vec::new();
        for (index, link) in self.generator.links().enumerate().filter(|_| self.options.iq) {
            let ports = self.generator.ports(index);
            let signal = if link == Link::Up { ".uplink" } else { "" };
            for port in 0..ports {
                let suffix = if ports == 1 { String::new() } else { format!(".port{port}") };
                files.push((format!("{}{signal}{suffix}.iq", self.options.name), link, port));
            }
        }
        files
    }

    /// Output files in the order [`Chunk::file`] counts them: FAPI, capture, samples, sample descriptions.
    pub fn files(&self) -> Vec<String> {
        let Options { name, fapi, fronthaul, .. } = &self.options;
        let mut files = Vec::new();
        files.extend(fapi.then(|| format!("{name}.fapi")));
        files.extend(fronthaul.then(|| format!("{name}.pcap")));
        let samples = self.sample_files();
        files.extend(samples.iter().map(|(name, ..)| name.clone()));
        files.extend(samples.iter().map(|(name, ..)| format!("{name}.json")));
        files
    }

    fn capture_file(&self) -> usize {
        usize::from(self.options.fapi)
    }

    fn first_sample_file(&self) -> usize {
        self.capture_file() + usize::from(self.options.fronthaul)
    }

    fn sample_bytes(&self) -> usize {
        if self.options.sample_format == SampleFormat::Int16 { 4 } else { 8 }
    }

    /// Bytes of sample files to expect, all ports together.
    pub fn total_sample_bytes(&self) -> u64 {
        let samples: u64 = self.generator.headings().iter().map(|h| self.modulators[0].samples(h.slot) as u64).sum();
        samples * (self.sample_bytes() * self.sample_files().len()) as u64
    }

    /// What exists before the first slot: the FAPI artifact and the capture's header.
    pub fn begin(&self) -> Result<Vec<Chunk>> {
        let mut out = Vec::new();
        if self.options.fapi {
            out.push(Chunk { file: 0, bytes: fapi::encode(&self.generator.projection()?)? });
        }
        if self.options.fronthaul {
            out.push(Chunk { file: self.capture_file(), bytes: Capture::header() });
        }
        Ok(out)
    }

    /// Generate the slot at `index`, in any order.
    pub fn slot(&mut self, index: usize) -> Result<SlotOutput> {
        if !self.options.fronthaul && !self.options.iq {
            return Ok(SlotOutput::default());
        }
        let mut generated = self.generator.slot(index)?;
        if self.options.like_ocudu {
            generated.grids.iter_mut().for_each(round_like_ocudu);
        }
        self.outputs(index, generated.slot, &generated.grids, generated.warnings)
    }

    /// The artifacts of grids that exist already, one per link, as [`Session::slot`] makes them.
    fn outputs(&mut self, index: usize, slot: usize, grids: &[Grid], mut warnings: Vec<String>) -> Result<SlotOutput> {
        let (sfn, absolute_slot) = (self.generator.headings()[index].sfn, self.generator.headings()[index].absolute_slot);
        let mu = self.timing.mu;
        let (mut frames, mut samples) = (Vec::new(), Vec::new());
        for (which, (link, grid)) in self.generator.links().zip(grids).enumerate() {
            if self.options.fronthaul {
                let frame_start_ns = self.frames[index] * 10_000_000;
                let about = fronthaul::About { link, sfn, slot, frame_start_ns, gain: self.gains[which] };
                frames.extend(fronthaul::slot_frames(&self.options.transport, self.timing, grid, about)?);
                if link == Link::Up {
                    let preambles: Vec<_> = self.generator.preambles().starting_in(absolute_slot).collect();
                    frames.extend(fronthaul::preamble_frames(&self.options.transport, mu, &preambles, about));
                } else {
                    for block in self.generator.blocks().starting_in(absolute_slot) {
                        frames.extend(fronthaul::block_frames(&self.options.transport, mu, (self.generator.block_place(block), block), grid.ports, about)?);
                    }
                }
            }
            // Every port sends the same block.
            let mut blocks = Vec::new();
            if self.options.iq && link == Link::Down && self.generator.blocks().during(absolute_slot, mu).next().is_some() {
                let modulator = &self.modulators[which];
                blocks.resize(modulator.samples(slot), Complex32::default());
                let (subframe, first) = (modulator.samples_before(1 << mu), modulator.samples_before(slot % (1 << mu)));
                for (passed, block) in self.generator.blocks().during(absolute_slot, mu) {
                    self.block_sampler.add(block, (passed * subframe + first) as i64, &mut blocks);
                }
            }
            // Extended prefixes of the channels that start in this slot, or in the next one and reach back into it.
            let mut extended = Vec::new();
            if self.options.iq && link == Link::Up {
                let extensions = self.generator.extensions();
                for (extension, lead) in extensions.starting_in(absolute_slot).map(|e| (e, 0))
                    .chain(extensions.starting_in(absolute_slot + 1).map(|e| (e, self.modulators[which].samples(slot))))
                {
                    let (mut alone, number) = self.generator.extended_channel(extension)?;
                    if self.options.like_ocudu {
                        round_like_ocudu(&mut alone);
                    }
                    extended.push((alone, (number, extension.symbol), extension.length, lead));
                }
            }
            for port in (0..grid.ports).filter(|_| self.options.iq) {
                let mut baseband = self.modulators[which].slot(grid, port, slot);
                for (alone, at, length, lead) in &extended {
                    self.modulators[which].extend(alone, port, *at, *length, *lead, &mut baseband);
                }
                baseband.iter_mut().zip(&blocks).for_each(|(sample, block)| *sample += block);
                if (link, port) == (Link::Up, 0) {
                    let first = self.timing.start(slot % (1 << mu) * grid.symbols) as i64 * 64 >> mu;
                    for (passed, preamble) in self.generator.preambles().during(absolute_slot, mu) {
                        self.sampler.add(preamble, passed as i64 * TC_PER_SUBFRAME + first, &mut baseband);
                    }
                }
                let (bytes, clipped) = to_bytes(&baseband, self.options.sample_format);
                if clipped > 0 {
                    let signal = if link == Link::Up { "uplink port" } else { "port" };
                    warnings.push(format!("Slot {sfn}.{slot}: {clipped} sample(s) of {signal} {port} are clipped at 16 bits."));
                    self.clipped += clipped;
                }
                samples.push(bytes);
            }
        }
        Ok(SlotOutput { frames, samples, warnings })
    }

    /// Take the next slot's output, in order, and return what can be written now.
    pub fn write(&mut self, output: SlotOutput) -> Vec<Chunk> {
        self.written += 1;
        let mut out = Vec::new();
        if self.options.fronthaul {
            self.capture.push(output.frames);
            // Nothing later than this slot leaves before the next one's first C-plane message.
            let ready = self.frames.get(self.written).map_or(u64::MAX, |frame| {
                let slot = self.generator.headings().get(self.written).map_or(0, |heading| heading.slot);
                frame * 10_000_000 + self.timing.nanoseconds(slot, 0)
            });
            out.push(Chunk { file: self.capture_file(), bytes: self.capture.drain(ready) });
        }
        let first = self.first_sample_file();
        out.extend(output.samples.into_iter().enumerate().map(|(file, bytes)| Chunk { file: first + file, bytes }));
        out
    }

    /// What comes after the last slot: a description beside each sample file.
    pub fn end(&self) -> Result<Vec<Chunk>> {
        let files = self.sample_files();
        let first = self.first_sample_file() + files.len();
        let describe = |(file, (_, link, port)): (usize, &(String, Link, usize))| {
            Ok(Chunk { file: first + file, bytes: self.describe_samples(*link, *port)?.into_bytes() })
        };
        files.iter().enumerate().map(describe).collect()
    }

    /// The sidecar of one port's samples, with the keys the backend's own files have.
    fn describe_samples(&self, link: Link, port: usize) -> Result<String> {
        let cell = &self.generator.cell;
        let modulator = &self.modulators[0];
        let size = modulator.size;
        let rate = size as f64 * cell.scs_khz as f64 * 1e3;
        let mut offset = 0;
        let mut slots = Vec::new();
        for heading in self.generator.headings() {
            let count = modulator.samples(heading.slot);
            let in_subframe = heading.slot % (1 << cell.mu);
            slots.push(json!({
                "sfn": heading.sfn,
                "slot": heading.slot,
                "absoluteSlot": heading.absolute_slot,
                "direction": heading.direction,
                "sampleOffset": offset,
                "sampleCount": count,
                "slotInSubframe": in_subframe,
            }));
            offset += count;
        }
        let int16 = self.options.sample_format == SampleFormat::Int16;
        let mut meta = json!({
            "format": "interleaved complex, little-endian",
            "dtype": if int16 { "int16" } else { "complex64" },
            "sampleCount": offset,
            "nofRx": 1,
            "link": if link == Link::Up { "uplink" } else { "downlink" },
            "port": port,
            "sampleRateHz": rate,
            "centreFrequencyHz": centre_hz(cell, link),
            "phaseCompensated": self.options.phase_compensation,
            "durationSeconds": offset as f64 / rate,
            "mu": cell.mu,
            "subcarrierSpacingKhz": cell.scs_khz,
            "carrierBandwidthRb": cell.blocks,
            "dftSize": size,
            "cyclicPrefix": if cell.extended_cp { "extended" } else { "normal" },
            "modulatorScale": ofdm::scale(size),
            "demodulatorScale": 1.0 / (size as f64 * ofdm::scale(size)),
            "slots": slots,
            "warnings": cell.warnings,
        });
        if int16 {
            meta["int16Scale"] = json!(32767.0);
        }
        serde_json::to_string_pretty(&meta).map(|text| text + "\n").map_err(|e| e.to_string())
    }
}

fn round_like_ocudu(grid: &mut Grid) {
    grid.data_mut().iter_mut().for_each(|v| *v = Complex32::new(bf16(v.re), bf16(v.im)));
}

fn centre_hz(cell: &Cell, link: Link) -> f64 {
    1e6 * if link == Link::Up { cell.uplink_centre_mhz } else { cell.centre_mhz }
}

/// Samples as file bytes, and how many had to be clipped.
fn to_bytes(samples: &[Complex32], format: SampleFormat) -> (Vec<u8>, u64) {
    let parts = samples.iter().flat_map(|s| [s.re, s.im]);
    if format == SampleFormat::Complex64 {
        return (parts.flat_map(f32::to_le_bytes).collect(), 0);
    }
    let mut clipped = 0;
    let bytes = parts.flat_map(|part| {
        let scaled = (part * 32767.0).round_ties_even();
        clipped += u64::from(scaled.abs() > 32767.0);
        (scaled.clamp(-32767.0, 32767.0) as i16).to_le_bytes()
    });
    (bytes.collect(), clipped)
}
