//! Top-level sensor: core types and the per-slot orchestration loop.
//!
//! Ties acquire (SSB/MIB/SIB1) → schedule (track then harvest) → decode →
//! database → emit. Everything the sensor knows about the cell is *learned*; the
//! only inputs are timing/numerology (from the capturing radio) and the IQ.

use crate::acquire::Acquire;
use crate::dci::{
    dci_1_0_size, dci_1_1_size, parse_dci_1_0, parse_dci_1_1_blind, tbs_lbrm_bits, Dci10Layout,
    Dci11Layout, PdschSchedule,
};
use crate::detector::{Detector, GuidedSearchConfig, SearchMode};
use crate::mib::{parse_mib, MinChannelBw};
use crate::mimo::decode_pdsch_mimo;
use crate::ofdm::Grid;
use crate::pdcch::{
    blind_search_guided, blind_search_parallel, energy_locations, recover_data_rnti,
    recover_pdcch_dmrs_id, BlindSearch, CceMapping, Coreset, DciHit, GuidedCandidate, PdcchCtx,
    SearchSpaceHypothesis,
};
use crate::pdsch::{allocated_crbs, PdschCfg, Unavailable, VrbMapping};
use crate::rntidb::RntiDb;
use crate::sib::find_sib1;
use crate::ssb::{decode_pbch, SSB_SUBC, SSB_SYMBOLS};
use num_complex::Complex32;

/// What the capturing radio supplies — never cell config.
#[derive(Debug, Clone)]
pub struct CaptureParams {
    pub mu: u32,
    pub n_rb: usize,
    pub dft_size: usize,
    pub pci_hint: Option<u32>, // only if the radio already knows it; else learned
}

/// DCI downlink formats the sensor blind-searches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DciFormat {
    Format1_0,
    Format1_1,
}

/// RNTI database tier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Discovered,
    Confirmed,
}

/// The sensor state machine.
#[derive(Debug, Clone, PartialEq)]
pub enum SensorState {
    /// Bootstrapping: waiting on MIB, then SIB1.
    Acquiring { mib_ok: bool, sib1_ok: bool },
    /// Cell context established; running the per-slot track/harvest loop.
    Tracking,
}

/// Everything the sensor may sweep / assume, plus the tunables.
#[derive(Debug, Clone)]
pub struct SensorConfig {
    // Energy pre-gate.
    pub energy_threshold_factor: f32,
    // ISAC grid-footprint gate (Confirmed tier), bandwidth-dependent.
    pub isac_gate_fraction: f32,
    pub isac_gate_min_bwp_rb: usize,
    // Retirement windows (slots), per tier.
    pub retire_window_discovered: u32,
    pub retire_window_confirmed: u32,
    // Blind harvest sweep.
    pub search_space_hypotheses: Vec<SearchSpaceHypothesis>,
    pub mappings: Vec<CceMapping>,
    pub durations: Vec<usize>,
    /// CORESET start symbols to sweep (a UE CORESET need not begin at symbol 0).
    pub start_symbols: Vec<usize>,
    /// CORESET frequencyDomainResources bitmaps to sweep (one bit per 6-RB
    /// group). Empty → full-band only. Partial-band UE CORESETs are RRC-config
    /// (unknown to a passive sensor), so blind discovery needs a hypothesis set
    /// here; the machinery decodes any bitmap given.
    pub pdcch_freq_configs: Vec<Vec<u8>>,
    pub dci_formats: Vec<DciFormat>,
    // Budget.
    pub slot_budget_us: f64,
    /// Measured decode cost per candidate location (µs); the planner accumulates
    /// against `slot_budget_us` with it. Set from the profiling harness.
    pub us_per_candidate: f64,
    /// PDSCH (LDPC) decode is far costlier than a PDCCH candidate, so the number
    /// attempted per slot is bounded. Tracked RNTIs and the largest (ISAC-worthy)
    /// new allocations are decoded first.
    pub max_pdsch_decodes_per_slot: usize,
    // Blind PDCCH DM-RS scrambling-identity recovery (when RRC overrides the PCI).
    pub recover_dmrs_id: bool,
    pub dmrs_id_range: std::ops::Range<u32>,
    pub dmrs_id_min_confidence: f32,
    // Deep acquisition: brute-force the PDCCH data-scrambling n_RNTI = C-RNTI for
    // a UE-specific search space (TS 38.211 §7.3.2.3).
    pub recover_data_rnti: bool,
    pub data_rnti_range: std::ops::Range<u32>,
    pub deep_acq_max_locations: usize,
    /// How many slots to run the (expensive) deep acquisition over once it is
    /// triggered — each slot brings in the C-RNTIs present in it.
    pub deep_acq_slots: u32,
    pub max_threads: usize,
    /// Neural PDCCH region detector: the guided-search operating point. Mode
    /// `Exhaustive` (default) keeps today's brute-force harvest exactly.
    pub guided: GuidedSearchConfig,
    /// Path to the trained detector weights; loaded at `Sensor::new` when the
    /// guided mode is not `Exhaustive`.
    pub detector_weights: Option<std::path::PathBuf>,
}

impl Default for SensorConfig {
    fn default() -> Self {
        SensorConfig {
            energy_threshold_factor: 3.0,
            isac_gate_fraction: 0.09,
            isac_gate_min_bwp_rb: 106, // ~40 MHz at 30 kHz; below → decode all
            retire_window_discovered: 40,
            retire_window_confirmed: 200,
            search_space_hypotheses: [39827u64, 39829, 39839]
                .into_iter()
                .flat_map(|a| (1..=8).map(move |m| SearchSpaceHypothesis { a, nof_candidates: m }))
                .collect(),
            mappings: vec![
                CceMapping::NonInterleaved,
                CceMapping::Interleaved { reg_bundle_size: 6, interleaver_size: 2 },
            ],
            durations: vec![1, 2, 3],
            start_symbols: vec![0, 1, 2],
            pdcch_freq_configs: vec![], // full-band by default
            dci_formats: vec![DciFormat::Format1_0, DciFormat::Format1_1],
            slot_budget_us: 500.0,
            us_per_candidate: 7.0, // ~7 µs/candidate measured; refined by profiling
            max_pdsch_decodes_per_slot: 8,
            recover_dmrs_id: true,
            dmrs_id_range: 0..65536, // pdcch-DMRS-ScramblingID is 16 bits
            dmrs_id_min_confidence: 1.2,
            recover_data_rnti: true,
            data_rnti_range: 0..65536, // C-RNTI is 16 bits
            deep_acq_max_locations: 12,
            deep_acq_slots: 12,
            max_threads: 0,
            guided: GuidedSearchConfig::default(), // Exhaustive → no behaviour change
            detector_weights: None,
        }
    }
}

impl SensorConfig {
    /// The Confirmed-tier ISAC gate in RB span for a BWP of `n_rb` RBs: a
    /// fraction of the BWP, disabled (0) below the small-BWP threshold.
    pub fn isac_min_rb(&self, n_rb: usize) -> usize {
        if n_rb < self.isac_gate_min_bwp_rb {
            0
        } else {
            (self.isac_gate_fraction * n_rb as f32).ceil() as usize
        }
    }
}

/// A recovered PDSCH detection emitted to the sensing consumer.
#[derive(Debug, Clone)]
pub struct Detection {
    pub slot: u32,
    pub rnti: u16,
    pub tier: Tier,
    pub crc_strength_bits: u8, // 8 (harvest) | 24 (tracked)
    pub rb: usize,
    pub nof_symbols: usize,
    pub modulation_order: u32,
    pub tbs_bytes: usize,
    pub transport_block: Option<Vec<u8>>,
}

/// What `process_slot` returns.
#[derive(Debug, Clone)]
pub struct SlotReport {
    pub state: SensorState,
    pub detections: Vec<Detection>,
    pub decode_time_us: f64,
    pub candidates_tried: usize,
    pub budget_exceeded: bool,
}

/// An SS/PBCH block the capturing radio framed this slot: geometry only (what a
/// gNB RU inherently knows), never the MIB — that is decoded.
#[derive(Debug, Clone)]
pub struct SsbBlock {
    pub pci: u32,
    pub block_index: u32,
    pub start_symbol: usize,
    pub subc_origin: usize,
    pub hrf: bool,
    pub l_max: u32,
}

/// Per-slot inputs: the demodulated grid plus the framing the radio supplies.
pub struct SlotInputs<'a> {
    /// Receive antennas; grids[0] is the primary (single-port) grid.
    pub grids: &'a [Grid],
    pub n_slot: u32,
    pub n_rb: usize,
    pub pci: u32,
    /// SSB blocks framed this slot (empty on non-SSB slots).
    pub ssb_blocks: &'a [SsbBlock],
    /// Table-selection context for CORESET#0 resolution from the MIB.
    pub min_bw: MinChannelBw,
    pub ssb_scs_khz: u32,
    /// SSB lowest RB in the common grid at PDCCH SCS (for the CORESET#0 offset).
    pub ssb_lowest_crb: i32,
}

/// The sensor: cell acquisition state + the RNTI database, driven one slot at a
/// time. Everything it knows about the cell is learned.
pub struct Sensor {
    pub cfg: SensorConfig,
    pub acquire: Acquire,
    pub db: RntiDb,
    /// The learned UE PDCCH DM-RS scrambling identity (None → use PCI).
    pub pdcch_dmrs_id: Option<u32>,
    /// The loaded neural detector (None → exhaustive harvest).
    detector: Option<Detector>,
    dmrs_id_attempts: u32,
    /// Slots of deep acquisition still to run (0 = not in deep-acq mode).
    deep_acq_left: u32,
    deep_acq_started: bool,
    tracking_slots: u32,
}

impl Sensor {
    pub fn new(cfg: SensorConfig) -> Self {
        // Load the detector only when the guided mode actually needs it; a load
        // failure falls back to the exhaustive sweep rather than aborting.
        let detector = match (&cfg.detector_weights, cfg.guided.mode) {
            (Some(path), mode) if mode != SearchMode::Exhaustive => Detector::load(path).ok(),
            _ => None,
        };
        Self {
            cfg,
            acquire: Acquire::new(),
            db: RntiDb::new(),
            pdcch_dmrs_id: None,
            detector,
            dmrs_id_attempts: 0,
            deep_acq_left: 0,
            deep_acq_started: false,
            tracking_slots: 0,
        }
    }

    /// The harvest PDCCH sweep. With a loaded detector and a non-`Exhaustive`
    /// mode, the neural region detector ranks candidates and `blind_search_guided`
    /// decodes them first under the per-slot budget (with brute-force fallback in
    /// `Guided` mode); otherwise the exhaustive parallel sweep runs unchanged.
    fn run_harvest(&self, grid: &Grid, search: &BlindSearch, n_slot: u32) -> (Vec<DciHit>, usize) {
        match (&self.detector, self.cfg.guided.mode) {
            (Some(det), mode) if mode != SearchMode::Exhaustive => {
                let props =
                    det.infer(grid, search.bwp_size_rb, n_slot, search.n_id_dmrs, search);
                let ordered: Vec<GuidedCandidate> = props
                    .into_iter()
                    .filter(|p| p.score >= self.cfg.guided.min_score)
                    .map(|p| p.to_guided())
                    .collect();
                let fallback = mode == SearchMode::Guided && self.cfg.guided.fallback;
                blind_search_guided(
                    grid,
                    search,
                    n_slot,
                    &ordered,
                    self.cfg.guided.budget.max_attempts,
                    self.cfg.guided.budget.max_micros,
                    fallback,
                )
            }
            _ => blind_search_parallel(grid, search, n_slot),
        }
    }

    pub fn state(&self) -> SensorState {
        self.acquire.state.clone()
    }

    /// Process one slot. In Acquiring it decodes MIB (from framed SSB blocks)
    /// then SIB1; in Tracking it runs the budget-ordered track/harvest sweep,
    /// decodes each scheduled PDSCH, updates the two-tier DB, retires stale
    /// RNTIs, and emits detections (Confirmed ones filtered by the ISAC gate).
    pub fn process_slot(&mut self, inp: &SlotInputs) -> SlotReport {
        let t0 = std::time::Instant::now();
        // The primary (single-port) grid. PDCCH, SSB and SIB1 decode against this
        // one; only the PDSCH data decode consumes the full RX-antenna set.
        let g0 = &inp.grids[0];
        let mut detections = Vec::new();
        let mut candidates_tried = 0usize;
        let mut budget_exceeded = false;
        let shared = inp.min_bw == MinChannelBw::SharedSpectrum;

        if !self.acquire.is_tracking() {
            // --- Acquire: MIB from each framed SSB block, then SIB1 ---
            for blk in inp.ssb_blocks {
                let mut block = [[Complex32::new(0.0, 0.0); SSB_SUBC]; SSB_SYMBOLS];
                for (s, row) in block.iter_mut().enumerate() {
                    for (k, cell) in row.iter_mut().enumerate() {
                        *cell = g0.get(blk.start_symbol + s, blk.subc_origin + k);
                    }
                }
                if let Some(dec) = decode_pbch(&block, blk.pci, blk.block_index, blk.hrf, blk.l_max) {
                    let mib = parse_mib(&dec.mib_bits).map(|mib| if shared { mib.in_shared_spectrum(inp.ssb_scs_khz) } else { mib });
                    if let Some(mib) = mib {
                        let k_ssb = mib.ssb_subcarrier_offset + 16 * dec.k_ssb_msb(blk.l_max);
                        self.acquire.on_mib(blk.pci, &mib, k_ssb, inp.ssb_scs_khz, inp.min_bw, inp.ssb_lowest_crb);
                    }
                }
            }
            // SIB1 attempt at the CORESET#0 the MIB resolved — fully blind, no
            // ground truth: geometry, interleaving (n_shift = PCI) and scrambling
            // all come from the decoded MIB + the cell's PCI.
            if let SensorState::Acquiring { mib_ok: true, .. } = self.acquire.state {
                if let Some(cell) = &self.acquire.cell {
                    let (sib1, tried) = find_sib1(g0, cell, inp.n_slot);
                    candidates_tried += tried;
                    if sib1.is_some() {
                        self.acquire.on_sib1();
                    }
                }
            }
            return SlotReport {
                state: self.state(),
                detections,
                decode_time_us: t0.elapsed().as_secs_f64() * 1e6,
                candidates_tried,
                budget_exceeded,
            };
        }

        // --- Track/harvest: the blind sweep recovers every present RNTI ---
        self.tracking_slots += 1;
        let onezero = dci_1_0_size(inp.n_rb, shared);
        let oneone = dci_1_1_size(inp.n_rb, &Dci11Layout::default());
        let mut payload_sizes = vec![onezero];
        if oneone != onezero {
            payload_sizes.push(oneone);
        }
        let mut search = BlindSearch {
            bwp_start_rb: 0,
            bwp_size_rb: inp.n_rb,
            start_symbols: self.cfg.start_symbols.clone(),
            durations: self.cfg.durations.clone(),
            mappings: self.cfg.mappings.clone(),
            freq_configs: self.cfg.pdcch_freq_configs.clone(),
            shift_index: inp.pci as usize,
            aggregation_levels: vec![8, 4, 2, 1],
            payload_sizes,
            // Use the recovered PDCCH DM-RS identity if we have it, else the PCI
            // default (spec-correct unless RRC overrode it).
            n_id_dmrs: self.pdcch_dmrs_id.unwrap_or(inp.pci),
            n_id_data: inp.pci,
            n_rnti: 0,
            search_space: self.cfg.search_space_hypotheses.clone(),
            check_dci_legality: true,
            shared_spectrum: shared,
        };
        let (mut hits, mut attempts) = self.run_harvest(g0, &search, inp.n_slot);

        // With the wrong PDCCH DM-RS identity the sweep still yields spurious
        // (unconfirmable) hits, so "empty" is not the tell — *nothing confirming*
        // is. If a few tracking slots pass with control energy but zero RNTIs
        // promoted, the identity is likely RRC-overridden (≠ PCI): recover it by
        // DM-RS correlation (payload-free, no RNTI needed), cache it, and
        // re-harvest this slot with it. Paid at most a few times per capture.
        if self.cfg.recover_dmrs_id
            && self.pdcch_dmrs_id.is_none()
            && self.db.count(Tier::Confirmed) == 0
            && self.tracking_slots >= 2
            && self.dmrs_id_attempts < 5
            && control_has_energy(g0, inp.n_rb)
        {
            self.dmrs_id_attempts += 1;
            if let Some((id, conf)) =
                recover_pdcch_dmrs_id(g0, inp.n_rb, &[0, 1], inp.n_slot, self.cfg.dmrs_id_range.clone())
            {
                if conf >= self.cfg.dmrs_id_min_confidence && id != search.n_id_dmrs {
                    self.pdcch_dmrs_id = Some(id);
                    search.n_id_dmrs = id;
                    let (h2, a2) = self.run_harvest(g0, &search, inp.n_slot);
                    hits = h2;
                    attempts += a2;
                }
            }
        }

        // Deep acquisition: if control energy is present but nothing confirms even
        // after the DM-RS id is settled, the cell likely uses UE-specific data
        // scrambling (n_RNTI = C-RNTI). Brute-force n_RNTI at the energetic
        // control locations (recover_data_rnti) to recover the C-RNTIs the fast
        // harvest cannot. Expensive, so run once per capture over the common
        // CORESET (full-band, non-interleaved, 2 symbols at 0).
        // Enter deep-acq mode once: energy present, nothing confirmed after a few
        // slots. Then run it for `deep_acq_slots` slots to accumulate C-RNTIs.
        if self.cfg.recover_data_rnti
            && !self.deep_acq_started
            && self.db.count(Tier::Confirmed) == 0
            && self.tracking_slots >= 3
            && control_has_energy(g0, inp.n_rb)
        {
            self.deep_acq_started = true;
            self.deep_acq_left = self.cfg.deep_acq_slots;
        }
        if self.deep_acq_left > 0 && control_has_energy(g0, inp.n_rb) {
            self.deep_acq_left -= 1;
            let n_id = self.pdcch_dmrs_id.unwrap_or(inp.pci);
            let coreset = Coreset::full_band(
                0, inp.n_rb, 0, 2, CceMapping::NonInterleaved, inp.pci as usize, n_id, n_id, 0,
            );
            let ctx = PdcchCtx::new(inp.n_slot, n_id, n_id, 0, &[0, 1], inp.n_rb, 8 * 108);
            let sizes: Vec<usize> = if oneone != onezero { vec![onezero, oneone] } else { vec![onezero] };
            let locs = energy_locations(g0, &coreset, &[8, 4, 2, 1], 3.0, self.cfg.deep_acq_max_locations);
            let mut rec = 0;
            for (al, cce) in &locs {
                for &size in &sizes {
                    candidates_tried += (self.cfg.data_rnti_range.end - self.cfg.data_rnti_range.start) as usize;
                    if let Some(hit) = recover_data_rnti(
                        g0, &ctx, &coreset, *al, *cce, size, self.cfg.data_rnti_range.clone(),
                    ) {
                        rec += 1;
                        hits.push(hit);
                        break; // location resolved
                    }
                }
            }
            if std::env::var("DEEP_DEBUG").is_ok() {
                eprintln!("deep-acq @slot {}: n_id={n_id} locs={} recovered={rec}", inp.n_slot, locs.len());
            }
        }
        candidates_tried += attempts;
        // Budget: decode may lag sampling, but must fit slot_budget_us on average.
        if attempts as f64 * self.cfg.us_per_candidate > self.cfg.slot_budget_us {
            budget_exceeded = true;
        }

        let isac_min = self.cfg.isac_min_rb(inp.n_rb);

        // 1. Parse every hit's DCI (cheap) and register the PDCCH evidence. This
        //    is what discovers RNTIs; PDSCH decode (costly) is gated below.
        //    A fallback DCI fixes the whole schedule; format 1_1 leaves choices to
        //    RRC, which the PDSCH decode settles.
        struct Parsed {
            rnti: u16,
            was_tracked: bool,
            schedules: Vec<PdschSchedule>,
        }
        let mut parsed = Vec::new();
        for hit in hits {
            let al = hit.aggregation_level as u8;
            let was_tracked = self.db.get(hit.rnti).map(|r| r.tier == Tier::Confirmed).unwrap_or(false);
            self.db.observe_pdcch(hit.rnti, inp.n_slot as u64, al);
            let schedules: Vec<PdschSchedule> = if hit.payload.len() != oneone {
                let layout = Dci10Layout::for_rnti(hit.rnti);
                parse_dci_1_0(&hit.payload, inp.n_rb, layout, self.dmrs_type_a()).into_iter().collect()
            } else {
                parse_dci_1_1_blind(&hit.payload, inp.n_rb, &Dci11Layout::default(), self.dmrs_type_a())
            };
            if !schedules.is_empty() {
                parsed.push(Parsed { rnti: hit.rnti, was_tracked, schedules });
            }
        }

        // 2. Prioritise which PDSCHs to actually decode within the per-slot cap:
        //    already-Confirmed RNTIs first (keep tracking them), then the largest
        //    new allocations (ISAC-worthy). The ISAC gate skips small new grants
        //    from decode entirely — the configurable guardrail.
        parsed.sort_by(|a, b| {
            b.was_tracked
                .cmp(&a.was_tracked)
                .then(b.schedules[0].rb_size.cmp(&a.schedules[0].rb_size))
        });
        let mut decodes_left = self.cfg.max_pdsch_decodes_per_slot;
        let unavailable: Vec<Unavailable> =
            inp.ssb_blocks.iter().map(|b| Unavailable::ssb(b.subc_origin, b.start_symbol)).collect();
        for p in parsed {
            let below_gate = isac_min > 0 && p.schedules[0].rb_size < isac_min;
            let decode = p.was_tracked || (!below_gate && decodes_left > 0);
            let mut tb = None;
            let mut decoded = &p.schedules[0];
            if decode {
                if !p.was_tracked {
                    decodes_left = decodes_left.saturating_sub(1);
                }
                for sched in &p.schedules {
                    let cfg = self.pdsch_cfg(p.rnti, sched, inp, &unavailable);
                    tb = decode_pdsch_mimo(inp.grids, &cfg, inp.n_slot, 30);
                    if tb.is_some() {
                        decoded = sched;
                        break;
                    }
                }
            }
            if tb.is_some() {
                self.db.confirm_pdsch(p.rnti, inp.n_slot as u64);
            }
            let now_tier = self.db.get(p.rnti).map(|r| r.tier).unwrap_or(Tier::Discovered);
            // ISAC gate on emission: drop small Confirmed footprints from output.
            if now_tier == Tier::Confirmed && below_gate {
                continue;
            }
            detections.push(Detection {
                slot: inp.n_slot,
                rnti: p.rnti,
                tier: now_tier,
                crc_strength_bits: if tb.is_some() { 24 } else { 8 },
                rb: decoded.rb_size,
                nof_symbols: decoded.nof_symbols,
                modulation_order: decoded.qm,
                tbs_bytes: decoded.tbs_bits / 8,
                transport_block: tb,
            });
        }

        // Retire RNTIs that have gone silent past their tier window.
        self.db.retire(inp.n_slot as u64, &self.cfg);

        SlotReport {
            state: self.state(),
            detections,
            decode_time_us: t0.elapsed().as_secs_f64() * 1e6,
            candidates_tried,
            budget_exceeded,
        }
    }

    /// The PDSCH a schedule describes, with a UE's defaults for what only RRC
    /// says: a carrier-wide bandwidth part, bundles of two, PCI scrambling.
    fn pdsch_cfg(&self, rnti: u16, sched: &PdschSchedule, inp: &SlotInputs, unavailable: &[Unavailable]) -> PdschCfg {
        let mapping = if sched.vrb_interleaved {
            VrbMapping::Interleaved { bundle_size: 2 }
        } else {
            VrbMapping::NonInterleaved
        };
        PdschCfg {
            rnti: rnti as u32,
            n_id: inp.pci,
            crbs: allocated_crbs(0, inp.n_rb, sched.rb_start, sched.rb_size, mapping),
            start_symbol: sched.start_symbol,
            nof_symbols: sched.nof_symbols,
            dmrs_type: 1,
            dmrs_symbols: sched.dmrs_symbols.clone(),
            double_symbol: false,
            dmrs_ports: sched.dmrs_ports.clone(),
            nof_cdm_groups_without_data: sched.nof_cdm_groups_without_data,
            dmrs_ref_crb: 0,
            dmrs_scrambling_id: inp.pci,
            n_scid: 0,
            codeword: sched.codeword(),
            second_codeword: None,
            tbs_lbrm_bits: Some(tbs_lbrm_bits(inp.n_rb, sched.max_qm, 4)),
            unavailable: unavailable.to_vec(),
        }
    }

    fn dmrs_type_a(&self) -> u32 {
        self.acquire.cell.as_ref().map(|c| c.dmrs_type_a_position).unwrap_or(2)
    }
}

/// Build the SIB1 decode parameters from the learned cell context alone (no
/// ground truth). CORESET#0 is its own initial DL BWP at the MIB-resolved CRBs,
/// interleaved L=6/R=2 with n_shift = PCI; the SI DCI/DM-RS/data scrambling
/// identity is the PCI (TS 38.211 §7.3.2 / §7.4.1.1.1, no dedicated config).
/// Is there any energy in the control region (symbols 0-1)? Used to decide the
/// empty harvest is worth a DM-RS-id recovery attempt rather than an idle slot.
fn control_has_energy(grid: &Grid, n_rb: usize) -> bool {
    let mut e = 0.0f32;
    for sym in 0..2 {
        for k in 0..n_rb * 12 {
            e += grid.get(sym, k).norm_sqr();
        }
    }
    e > 0.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isac_gate_is_bandwidth_dependent() {
        let cfg = SensorConfig::default();
        // 273 RB (100 MHz) → ~24 RB gate.
        assert_eq!(cfg.isac_min_rb(273), 25); // ceil(0.09*273)=25
        // Small carrier (below threshold) → gate disabled (decode all).
        assert_eq!(cfg.isac_min_rb(50), 0);
    }

    fn zero_grid(n_rb: usize) -> Grid {
        Grid { nof_symbols: 14, nof_subc: 12 * n_rb, data: vec![Complex32::new(0.0, 0.0); 14 * 12 * n_rb] }
    }

    fn small_search(n_rb: usize) -> BlindSearch {
        BlindSearch {
            bwp_start_rb: 0,
            bwp_size_rb: n_rb,
            start_symbols: vec![0],
            durations: vec![1, 2],
            mappings: vec![CceMapping::NonInterleaved],
            freq_configs: vec![],
            shift_index: 0,
            aggregation_levels: vec![1, 2, 4],
            payload_sizes: vec![40],
            n_id_dmrs: 1,
            n_id_data: 1,
            n_rnti: 0,
            search_space: vec![],
            check_dci_legality: false,
            shared_spectrum: false,
        }
    }

    #[test]
    fn detector_disabled_matches_exhaustive_harvest() {
        // The default (Exhaustive, no weights) harvest must be
        // identical to the plain exhaustive sweep — no regression.
        let sensor = Sensor::new(SensorConfig::default());
        assert!(sensor.detector.is_none());
        let grid = zero_grid(24);
        let search = small_search(24);
        let (hh, ah) = sensor.run_harvest(&grid, &search, 0);
        let (hb, ab) = blind_search_parallel(&grid, &search, 0);
        assert_eq!(ah, ab, "attempts must match the exhaustive sweep");
        assert_eq!(hh.len(), hb.len(), "hit count must match the exhaustive sweep");
    }

    #[test]
    fn guided_mode_without_weights_falls_back_gracefully() {
        // A guided config whose weights file is missing must not panic; it loads
        // no detector and reverts to the exhaustive sweep.
        let mut cfg = SensorConfig::default();
        cfg.guided.mode = SearchMode::Guided;
        cfg.detector_weights = Some(std::path::PathBuf::from("/nonexistent/model.json"));
        let sensor = Sensor::new(cfg);
        assert!(sensor.detector.is_none(), "missing weights must not load a detector");
        let grid = zero_grid(24);
        let search = small_search(24);
        let (_h, a) = sensor.run_harvest(&grid, &search, 0);
        let (_hb, ab) = blind_search_parallel(&grid, &search, 0);
        assert_eq!(a, ab);
    }
}
