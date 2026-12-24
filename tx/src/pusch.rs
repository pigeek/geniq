//! PUSCH: TS 38.211 §6.3.1, §6.4.1.1 and §6.4.1.2, from a projection PDU to resource elements.

use crate::cell::Cell;
use crate::dmrs::{ConfigType, Identity, Port, Sequences, Timing};
use crate::fields::{Fields, Result};
use crate::gold::Gold;
use crate::grid::{amplitude, Grid, FULL_BLOCK, SUBCARRIERS};
use crate::hops::{has_transform, transform_peak, Hop};
use crate::ldpc::{encode_transport_block, information_bits, RateMatch};
use crate::low_papr;
use crate::modulation;
use crate::pdsch::DMRS_BOOST_DB;
use crate::precoders::{codebook, identity, Precoder};
use crate::uci::{self, Layout, Thousandths};
use num_complex::Complex32;
use rustfft::FftPlanner;
use serde_json::Value;

struct Ptrs {
    time_density: usize,
    frequency_density: usize,
    amplitude: f64,
    /// Layer and subcarrier of each PT-RS port.
    ports: Vec<(usize, usize)>,
}

/// PT-RS ahead of the transform.
struct TransformPtrs {
    time_density: usize,
    groups: usize,
    samples: usize,
}

/// How DM-RS of a transform-precoded PUSCH picks its sequence.
#[derive(PartialEq, Eq)]
enum Hopping {
    Neither,
    Group,
    Sequence,
}

struct Control {
    alpha: Thousandths,
    /// β_offset of HARQ-ACK, CSI part 1 and CSI part 2, and of HARQ-ACK of the other priority.
    beta: [Thousandths; 4],
    /// CG-UCI and its β_offset, no bits where there is none.
    configured_grant: (Vec<u8>, Thousandths),
    /// The PUSCH has priority 1. It only matters next to HARQ-ACK of the other priority.
    high_priority: bool,
    /// Elements for control information before a repetition of type B was cut.
    nominal: Option<usize>,
}

pub struct Pusch {
    pub index: usize,
    /// Transport block size in bits, None where the PUSCH has only control information.
    pub transport_block: Option<usize>,
    /// Bits of HARQ-ACK, CSI part 1, CSI part 2 and HARQ-ACK of the other priority.
    pub control_bits: [usize; 4],
    rnti: usize,
    n_id: usize,
    qm: usize,
    code_rate: f64,
    rv: usize,
    tbs_lbrm: Option<usize>,
    /// Slots that share the transport block, and which of them this is.
    slots_per_block: usize,
    slot_of_block: usize,
    hops: Vec<Hop>,
    dmrs: Timing,
    config: ConfigType,
    ports: Vec<Port>,
    groups_without_data: usize,
    dmrs_identity: Identity,
    /// The DM-RS of a transform-precoded PUSCH is a low-PAPR sequence of type 2.
    type_2: bool,
    /// n_ID^RS, for transform precoding.
    identity: usize,
    hopping: Hopping,
    transformed: bool,
    precoder: Precoder,
    amplitude: f64,
    dmrs_amplitude: f64,
    ptrs: Option<Ptrs>,
    transform_ptrs: Option<TransformPtrs>,
    control: Option<Control>,
}

/// What a PUSCH carries. Control fields are bits, one per byte, in the order of `control_bits`.
pub struct Content {
    pub transport_block: Option<Vec<u8>>,
    pub control: [Vec<u8>; 4],
}

impl Control {
    /// What goes where HARQ-ACK, CSI part 1 and CSI part 2 usually are, each with its β_offset, TS 38.212
    /// §6.3.2.4.1.4 to .6 and §6.3.2.7. CG-UCI leads the HARQ-ACK of its own priority. Of two priorities the
    /// higher one has the first place, and the lower one moves CSI part 1 back unless the PUSCH is of the higher.
    fn places(&self, [ack, csi_1, csi_2, other]: &[Vec<u8>; 4]) -> Result<[(Vec<u8>, Thousandths); 3]> {
        let (cg, beta_cg) = &self.configured_grant;
        let [beta_ack, beta_1, beta_2, beta_other] = self.beta;
        let own = ([cg.as_slice(), ack].concat(), if ack.is_empty() && !cg.is_empty() { *beta_cg } else { beta_ack });
        let (csi_1, csi_2, other) = ((csi_1.clone(), beta_1), (csi_2.clone(), beta_2), (other.clone(), beta_other));
        let nothing = (Vec::new(), beta_2);
        if other.0.is_empty() {
            return Ok([own, csi_1, csi_2]);
        }
        if !self.high_priority && own.0.is_empty() {
            return Ok([other, csi_1, csi_2]);
        }
        if !csi_2.0.is_empty() {
            return Err("CSI part 2 has no place next to HARQ-ACK of the other priority".into());
        }
        Ok(match (self.high_priority, csi_1.0.is_empty()) {
            (true, true) => [own, other, nothing],
            (true, false) => [own, csi_1, other],
            (false, _) => [other, own, csi_1],
        })
    }
}

/// Common resource blocks of the first hop, TS 38.214 §6.1.2.2. Virtual blocks are physical ones (§6.3.1.7).
fn assigned_blocks(pdu: &Value, bwp_start: usize) -> Result<Vec<usize>> {
    let size = pdu.unsigned("BWPSize")?;
    // Type 2 has a bit for each block, those of the interlaces it was given.
    let blocks: Vec<usize> = if pdu.unsigned("resourceAlloc")? != 1 {
        let (bitmap, p) = (pdu.bitmap("rbBitmap")?, pdu.unsigned("rbgSize")?.max(1));
        (0..size).filter(|vrb| bitmap.get((bwp_start % p + vrb) / p) == Some(&1)).collect()
    } else {
        let start = pdu.unsigned("rbStart")?;
        (start..start + pdu.unsigned("rbSize")?).collect()
    };
    match blocks.last() {
        Some(&last) if last < size => Ok(blocks.into_iter().map(|rb| bwp_start + rb).collect()),
        _ => Err("the allocation is empty or reaches outside its bandwidth part".into()),
    }
}

impl Pusch {
    pub fn parse(pdu: &Value, cell: &Cell) -> Result<Self> {
        let layers = pdu.unsigned("nrOfLayers")?;
        let transformed = pdu.get_field("transformPrecoding")?.as_bool() == Some(true);
        if !(1..=4).contains(&layers) || (transformed && layers != 1) {
            return Err(format!("a PUSCH does not have {layers} layers"));
        }
        let antenna_ports = pdu.unsigned("nrOfAntennaPorts")?;
        let precoder = match pdu.optional("tpmi") {
            Some(_) => codebook(antenna_ports, layers, transformed, pdu.unsigned("tpmi")?)?,
            None if antenna_ports == layers => identity(layers),
            None => return Err("without a codebook every layer needs an antenna port of its own".into()),
        };

        let config = ConfigType::new(pdu.unsigned("dmrsConfigType")?)?;
        let double_symbol = pdu.unsigned("numFrontLoadDmrsSymbols")? == 2;
        let port_mask = pdu.unsigned("dmrsPorts")?;
        let dmrs_ports: Vec<usize> = (0..12).filter(|p| port_mask >> p & 1 == 1).collect();
        if dmrs_ports.len() != layers {
            return Err(format!("{layers} layer(s) but {} DM-RS port(s)", dmrs_ports.len()));
        }
        let groups_without_data = pdu.unsigned("numDmrsCdmGrpsNoData")?;
        if !(1..=config.cdm_groups()).contains(&groups_without_data) {
            return Err(format!("{groups_without_data} CDM groups without data"));
        }
        if transformed && (config != ConfigType::One || groups_without_data != 2) {
            return Err("with transform precoding DM-RS is of type 1 and shares its symbols with no data".into());
        }

        let start = pdu.unsigned("StartSymbolIndex")?;
        let symbols = start..start + pdu.unsigned("NrOfSymbols")?;
        let bwp_start = cell.first_crb + pdu.unsigned("BWPStart")?;
        let blocks = assigned_blocks(pdu, bwp_start)?;
        if transformed && !has_transform(blocks.len()) {
            return Err(format!("{} resource blocks have no transform", blocks.len()));
        }
        let hopping = pdu.get_field("frequencyHopping")?.as_bool() == Some(true);
        let second = if hopping { Some(bwp_start + pdu.unsigned("secondHopPRB")?) } else { None };
        let hops = Hop::split(symbols.clone(), blocks, second);

        let data_db = pdu.number("powerControlOffsetSSDb")?;
        let n_scid = pdu.unsigned("SCID")?.min(1);
        let low_papr = pdu.get_field("lowPaprDmrs")?.as_bool() == Some(true);
        let ptrs = pdu.optional("ptrs").map(|ptrs| -> Result<Ptrs> {
            let offset = ptrs.unsigned("PTRSReOffset")?;
            let ports = ptrs.list("ports")?.iter().map(|port| {
                let port = port.unsigned("PTRSDmrsPort")?;
                let layer = dmrs_ports.iter().position(|&p| p == port);
                let layer = layer.ok_or_else(|| format!("PT-RS goes with DM-RS port {port}, which is not used"))?;
                Ok((layer, config.ptrs_subcarrier(port, offset)?))
            });
            Ok(Ptrs {
                time_density: ptrs.unsigned("PTRSTimeDensity")?.max(1),
                frequency_density: ptrs.unsigned("PTRSFreqDensity")?.max(1),
                amplitude: amplitude(data_db + ptrs.number("PTRSEpreRatioDb")?),
                ports: ports.collect::<Result<_>>()?,
            })
        });
        let transform_ptrs = pdu.optional("transformPtrs").map(|ptrs| -> Result<TransformPtrs> {
            Ok(TransformPtrs {
                time_density: ptrs.unsigned("PTRSTimeDensity")?.max(1),
                groups: ptrs.unsigned("numPtrsGroups")?,
                samples: ptrs.unsigned("numSamplesPerGroup")?,
            })
        });
        if transformed && ptrs.is_some() || !transformed && transform_ptrs.is_some() {
            return Err("PT-RS is of the kind that does not go with this waveform".into());
        }

        let (mut control, mut control_bits) = (None, [0; 4]);
        if let Some(uci) = pdu.optional("uci") {
            let factor = |name: &str| Thousandths::new(uci.number(name)?);
            for (bits, name) in control_bits.iter_mut().zip(["harqAckBitLength", "csiPart1BitLength", "csiPart2BitLength"]) {
                *bits = uci.unsigned(name)?;
            }
            let mut beta = [factor("betaOffsetHarqAck")?, factor("betaOffsetCsi1")?, factor("betaOffsetCsi2")?, Thousandths::new(0.0)?];
            let mut high_priority = false;
            if uci.optional("otherHarqAckBitLength").is_some() {
                control_bits[3] = uci.unsigned("otherHarqAckBitLength")?;
                beta[3] = factor("betaOffsetOtherHarqAck")?;
                high_priority = uci.unsigned("priorityIndex")? == 1;
            }
            let configured_grant = match uci.optional("cgUciPayload") {
                Some(_) => (uci.bitmap("cgUciPayload")?, factor("betaOffsetCgUci")?),
                None => (Vec::new(), beta[0]),
            };
            let nominal = Some(uci.unsigned("nominalElements")?).filter(|&elements| elements > 0);
            control = Some(Control { alpha: factor("alphaScaling")?, beta, configured_grant, high_priority, nominal });
        }
        let slots = (pdu.unsigned("numSlotsTBoMS")?, pdu.unsigned("slotOfTBoMS")?);
        if slots.1 >= slots.0 || (slots.0 > 1 && layers > 1) {
            return Err(format!("{layers} layer(s) in slot {} of a transport block over {} slot(s)", slots.1, slots.0));
        }
        let has_transport_block = pdu.get_field("ulSchPresent")?.as_bool() == Some(true);
        if !has_transport_block && control.is_none() {
            return Err("it carries neither a transport block nor control information".into());
        }

        Ok(Pusch {
            index: pdu.unsigned("pduIndex")?,
            transport_block: if has_transport_block { Some(pdu.unsigned("TBSize")?) } else { None },
            control_bits,
            rnti: pdu.unsigned("RNTI")?,
            n_id: pdu.unsigned("nIdPusch")?,
            qm: modulation::order(pdu.text("modulation")?)?,
            code_rate: pdu.number("targetCodeRate")?,
            rv: pdu.unsigned("rvIndex")? % 4,
            tbs_lbrm: Some(pdu.unsigned("tbsLbrm")?).filter(|&bits| bits > 0),
            slots_per_block: slots.0,
            slot_of_block: slots.1,
            hops,
            dmrs: Timing { allocation: symbols, marked: pdu.bitmap("ulDmrsSymbPos")?, double_symbol },
            config,
            ports: dmrs_ports.iter().map(|&p| config.port(p, double_symbol)).collect::<Result<_>>()?,
            groups_without_data,
            dmrs_identity: Identity {
                n_id: [pdu.unsigned("ulDmrsScramblingId")?, pdu.unsigned("ulDmrsScramblingId1")?],
                n_scid,
                low_papr: low_papr && !transformed,
            },
            type_2: low_papr && transformed,
            identity: pdu.unsigned("puschIdentity")?,
            hopping: match pdu.text("groupOrSequenceHopping")? {
                "neither" => Hopping::Neither,
                "groupHopping" => Hopping::Group,
                "sequenceHopping" => Hopping::Sequence,
                other => return Err(format!("unknown hopping mode {other}")),
            },
            transformed,
            precoder,
            amplitude: amplitude(data_db),
            dmrs_amplitude: amplitude(data_db + DMRS_BOOST_DB[groups_without_data - 1]),
            ptrs: ptrs.transpose()?,
            transform_ptrs: transform_ptrs.transpose()?,
            control,
        })
    }

    /// Antenna ports the device sends on.
    pub fn antenna_ports(&self) -> usize {
        self.precoder.len()
    }

    /// The largest value a real or imaginary part can take, and with transform precoding one it hardly
    /// ever exceeds.
    pub fn peak(&self) -> f64 {
        let data = if self.transformed {
            transform_peak(self.hops[0].subcarriers(), modulation::peak(self.qm))
        } else {
            modulation::peak(self.qm)
        };
        // Type 1 has constant amplitude, type 2 only ahead of its transform.
        let subcarriers = self.hops[0].subcarriers();
        let height = if self.type_2 { transform_peak(subcarriers / 2, std::f64::consts::FRAC_1_SQRT_2).max(1.0) } else { 1.0 };
        let pilots = (self.dmrs_amplitude * height).max(self.ptrs.as_ref().map_or(0.0, |p| p.amplitude));
        // W has entries on the axes only, so a port's parts add up over its layers and do not mix.
        let over_layers = |row: &Vec<Complex32>| row.iter().map(|w| w.norm() as f64).sum::<f64>();
        let strongest = self.precoder.iter().map(over_layers).fold(0.0, f64::max);
        (data * self.amplitude).max(pilots * std::f64::consts::FRAC_1_SQRT_2) * strongest
    }

    pub fn hops(&self) -> &[Hop] {
        &self.hops
    }

    /// Where PT-RS samples go ahead of the transform, by m', Table 6.4.1.2.2.2-1.
    fn sample_positions(ptrs: &TransformPtrs, subcarriers: usize) -> Result<Vec<usize>> {
        let (groups, m) = (ptrs.groups, subcarriers);
        let positions: Vec<usize> = match (groups, ptrs.samples) {
            (2 | 4, 2) => (0..groups).flat_map(|s| [0, 1].map(|k| ((2 * s + 1) * m / (2 * groups) + k).wrapping_sub(1))).collect(),
            (2 | 4 | 8, 4) => {
                let middle = |s: usize| (0..4).map(move |k| s * m / groups + m / (2 * groups) + k - 2);
                (0..4).chain((1..groups - 1).flat_map(middle)).chain(m - 4..m).collect()
            }
            _ => return Err(format!("there is no PT-RS of {groups} groups of {}", ptrs.samples)),
        };
        if positions.windows(2).any(|pair| pair[0] >= pair[1]) || positions.last() >= Some(&m) {
            return Err(format!("{groups} groups of PT-RS do not fit in {m} subcarriers"));
        }
        Ok(positions)
    }

    /// r̃ of §6.4.1.2.1.2, the same in every symbol, scaled to the outermost point of the constellation.
    fn samples(&self, ptrs: &TransformPtrs, slot: usize, symbols_per_slot: usize, first: usize) -> Vec<Complex32> {
        // Table 6.4.1.2.1.2-1: w(i) = ±1, a row of a Hadamard matrix picked by the RNTI.
        let row = self.rnti % ptrs.samples;
        let sign = |i: usize| if (row & i).count_ones() % 2 == 0 { 1.0 } else { -1.0 };
        let c_init = ((symbols_per_slot * slot + first + 1) * (2 * self.identity + 1) << 17) + 2 * self.identity;
        let bits = Gold::new((c_init & 0x7fff_ffff) as u32).bits(ptrs.groups * ptrs.samples);
        // β' is the outermost point over that of π/2-BPSK (TS 38.214 Table 6.2.3.2-2).
        let outermost = modulation::peak(self.qm) / modulation::peak(1);
        let r = modulation::modulate(&bits, 1, outermost * self.amplitude);
        r.into_iter().enumerate().map(|(m, r)| r * sign(m % ptrs.samples)).collect()
    }

    /// The DM-RS values of one symbol before cover codes: over whole resource blocks from common resource
    /// block 0, or with transform precoding over the allocation alone.
    fn dmrs_sequence(&self, slot: usize, symbols_per_slot: usize, symbol: usize, hop: &Hop) -> Result<Sequences> {
        if !self.transformed {
            let blocks = hop.blocks.last().map_or(0, |crb| crb + 1);
            return Ok(self.dmrs_identity.sequences(self.config, symbols_per_slot * slot + symbol + 1, blocks));
        }
        // §6.4.1.1.1.2. Both symbols of a double-symbol DM-RS have the sequence of the first.
        let position = symbols_per_slot * slot + symbol - usize::from(self.dmrs.is_second(symbol));
        let length = self.config.per_block() * hop.blocks.len();
        let Identity { n_id, n_scid, .. } = self.dmrs_identity;
        let identity = if self.type_2 { n_id[n_scid] } else { self.identity };
        let (f_gh, v) = match self.hopping {
            Hopping::Neither => (0, 0),
            Hopping::Group => (low_papr::group_hop(identity / 30, position), 0),
            Hopping::Sequence if length >= 72 => (0, low_papr::sequence_hop(identity, position)),
            Hopping::Sequence => (0, 0),
        };
        let u = (f_gh + identity) % 30;
        Ok(Sequences::one(if self.type_2 {
            low_papr::type_2(u, ((position + 1) * (2 * identity + 1) << 17) + 2 * identity + n_scid, length)?
        } else {
            low_papr::sequence(u, v, 0.0, length)?
        }))
    }

    /// The codeword, scrambled: §6.2.7 of TS 38.212 and §6.3.1.1. `elements` is by symbol of the PUSCH.
    fn coded_bits(&self, elements: Vec<usize>, content: &Content) -> Result<Vec<u8>> {
        let layers = self.ports.len();
        let unit = layers * self.qm;
        // Every slot counts as if it had no control information.
        let taken = self.slot_of_block * elements.iter().sum::<usize>() * unit;
        let transport_block = |g: usize| {
            let block = content.transport_block.as_ref().ok_or("the transport block is missing")?;
            if g == 0 {
                // Control information can fill a repetition of type B that was cut short.
                return Ok(Vec::new());
            }
            encode_transport_block(block, self.code_rate, &RateMatch { g, qm: self.qm, layers, rv: self.rv, tbs_lbrm: self.tbs_lbrm, taken })
        };
        let mut bits = match &self.control {
            None => transport_block(elements.iter().sum::<usize>() * unit)?,
            Some(control) => {
                let first = self.dmrs.allocation.start;
                let places = control.places(&content.control)?;
                let layout = Layout {
                    elements,
                    dmrs: self.dmrs.allocation.clone().map(|s| self.dmrs.is_dmrs(s)).collect(),
                    hops: self.hops.iter().map(|hop| hop.symbols.start - first).collect(),
                    unit,
                    qm: self.qm,
                    code_rate: self.code_rate,
                    alpha: control.alpha,
                    information_bits: self.transport_block.map(|a| information_bits(a, self.code_rate)).transpose()?,
                    beta: [0, 1, 2].map(|place| places[place].1),
                    slots: self.slots_per_block,
                    nominal: control.nominal,
                };
                uci::multiplex(&layout, [0, 1, 2].map(|place| places[place].0.as_slice()), transport_block)?
            }
        };
        uci::scramble(&mut bits, self.rnti, self.n_id);
        Ok(bits)
    }

    /// Add the PUSCH and its reference signals to what the grid holds: devices add up on the air.
    pub fn map(&self, grid: &mut Grid, slot: usize, content: &Content) -> Result<()> {
        let allocation = self.dmrs.allocation.clone();
        if allocation.end > grid.symbols {
            return Err(format!("symbol {} is past the end of the slot", allocation.end - 1));
        }
        let subcarriers = self.hops[0].blocks.len() * SUBCARRIERS;
        let layers = self.ports.len();
        let hop_of = |symbol: usize| &self.hops[usize::from(symbol >= self.hops[0].symbols.end)];

        // PT-RS: a mask of the blocks and subcarriers it has, or samples of the transform's input.
        let ptrs_symbols = |density: usize| self.dmrs.ptrs_symbols(density);
        let mut free = vec![vec![FULL_BLOCK; subcarriers / SUBCARRIERS]; allocation.len()];
        let mut lines = vec![vec![Complex32::default(); layers * subcarriers]; allocation.len()];
        if let Some(ptrs) = &self.ptrs {
            let (count, k) = (subcarriers / SUBCARRIERS, ptrs.frequency_density);
            let first_block = self.rnti % if count % k == 0 { k } else { count % k };
            for symbol in ptrs_symbols(ptrs.time_density) {
                let hop = hop_of(symbol);
                let reference = self.dmrs.first_in(hop.symbols.clone()).ok_or("PT-RS without DM-RS")?;
                let sequences = self.dmrs_sequence(slot, grid.symbols, reference, hop)?;
                for &(layer, subcarrier) in &ptrs.ports {
                    let on = |i: &usize| self.config.position(self.ports[layer], *i).0 == subcarrier;
                    let i = (0..self.config.per_block()).find(on).ok_or("PT-RS subcarrier without DM-RS")?;
                    let sequence = sequences.of(self.ports[layer]);
                    for block in (first_block..count).step_by(k) {
                        let r = sequence[hop.blocks[block] * self.config.per_block() + i];
                        let at = symbol - allocation.start;
                        lines[at][layer * subcarriers + block * SUBCARRIERS + subcarrier] = r * ptrs.amplitude as f32;
                        free[at][block] &= !(1 << subcarrier);
                    }
                }
            }
        }
        let mut samples: (Vec<usize>, Vec<Complex32>, Vec<usize>) = Default::default();
        if let Some(ptrs) = &self.transform_ptrs {
            let symbols = ptrs_symbols(ptrs.time_density);
            if let Some(&first) = symbols.first() {
                samples = (Self::sample_positions(ptrs, subcarriers)?, self.samples(ptrs, slot, grid.symbols, first), symbols);
            }
        }

        // DM-RS, a = β w_f(k') w_t(l') r(2n + k'), and the elements it leaves to data.
        let occupied = (0..self.groups_without_data).fold(0, |mask, g| mask | self.config.group_mask(g));
        for symbol in allocation.clone().filter(|&s| self.dmrs.is_dmrs(s)) {
            let (hop, at) = (hop_of(symbol), symbol - allocation.start);
            let sequences = self.dmrs_sequence(slot, grid.symbols, symbol, hop)?;
            for (block, crb) in hop.blocks.iter().enumerate() {
                for (layer, &port) in self.ports.iter().enumerate() {
                    let sequence = sequences.of(port);
                    let in_time = if self.dmrs.is_second(symbol) { port.time_sign } else { 1.0 };
                    for i in 0..self.config.per_block() {
                        let (k, k_prime) = self.config.position(port, i);
                        let sign = in_time * if k_prime == 1 { port.frequency_sign } else { 1.0 };
                        // With transform precoding the sequence is as long as the PUSCH, which may be interlaced.
                        let r = sequence[if self.transformed { block } else { *crb } * self.config.per_block() + i];
                        lines[at][layer * subcarriers + block * SUBCARRIERS + k] = r * (sign * self.dmrs_amplitude as f32);
                    }
                }
                free[at][block] &= !occupied;
            }
        }

        // Data: by subcarrier, then by symbol (§6.3.1.6), or into the transform (§6.3.1.4).
        let elements: Vec<Vec<usize>> = allocation.clone().zip(&free).map(|(symbol, blocks)| {
            let of_block = |(block, mask): (usize, &u16)| {
                let mask = *mask;
                (0..SUBCARRIERS).filter(move |k| mask >> k & 1 == 1).map(move |k| block * SUBCARRIERS + k)
            };
            let all = blocks.iter().enumerate().flat_map(of_block);
            if samples.2.contains(&symbol) { all.filter(|i| samples.0.binary_search(i).is_err()).collect() } else { all.collect() }
        }).collect();
        let bits = self.coded_bits(elements.iter().map(Vec::len).collect(), content)?;
        let values = modulation::modulate(&bits, self.qm, self.amplitude);
        let mut groups = values.chunks_exact(layers);
        for (line, places) in lines.iter_mut().zip(&elements) {
            for (&i, group) in places.iter().zip(&mut groups) {
                group.iter().enumerate().for_each(|(layer, &value)| line[layer * subcarriers + i] = value);
            }
        }
        if self.transformed {
            let transform = FftPlanner::new().plan_fft_forward(subcarriers);
            let scale = 1.0 / (subcarriers as f32).sqrt();
            for (symbol, line) in allocation.clone().zip(&mut lines).filter(|(s, _)| !self.dmrs.is_dmrs(*s)) {
                if samples.2.contains(&symbol) {
                    samples.0.iter().zip(&samples.1).for_each(|(&i, &value)| line[i] = value);
                }
                transform.process(line);
                line.iter_mut().for_each(|value| *value *= scale);
            }
        }

        // z = W x, on the hop's blocks.
        for (symbol, line) in allocation.zip(&lines) {
            for (block, &crb) in hop_of(symbol).blocks.iter().enumerate() {
                let rb = grid.carrier_block(crb, "PUSCH")?;
                for (port, row) in self.precoder.iter().enumerate() {
                    let out = &mut grid.symbol_mut(port, symbol)[rb * SUBCARRIERS..][..SUBCARRIERS];
                    for (layer, &w) in row.iter().enumerate().filter(|(_, w)| **w != Complex32::default()) {
                        let from = &line[layer * subcarriers + block * SUBCARRIERS..][..SUBCARRIERS];
                        out.iter_mut().zip(from).for_each(|(out, &x)| *out += w * x);
                    }
                }
            }
        }
        Ok(())
    }
}
