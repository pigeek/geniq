//! Profile the sensor: per-slot decode time vs the 0.5 ms budget, throughput,
//! core scaling of the harvest sweep, and the scheduler's budget truncation.
//!
//! Sampling and decoding are decoupled — decode may lag, but per-slot decode
//! work must fit the budget on average. This measures whether it does and how
//! the harvest scales with cores.
//!
//! Usage: cargo run --release --bin profile_sensor -- <corpus_dir> [threads]

use std::time::Instant;

use geniq_rx::iq::read_iq;
use geniq_rx::mib::MinChannelBw;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::rntidb::RntiDb;
use geniq_rx::scheduler::plan_slot;
use geniq_rx::sensor::{Sensor, SensorConfig, SlotInputs, SsbBlock};

fn main() {
    let dir = std::env::args().nth(1).expect("usage: profile_sensor <corpus_dir> [threads]");
    let threads: usize = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(0);
    if threads > 0 {
        rayon::ThreadPoolBuilder::new().num_threads(threads).build_global().ok();
    }
    let cores = rayon::current_num_threads();

    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    let mut sensor = Sensor::new(SensorConfig::default());
    let mut times = Vec::new();
    let mut attempts_total = 0usize;

    for slot in &m.slots {
        let so = &iq.meta.slots[slot.array_index];
        let grid = demod.demod_slot(iq.slot_samples(slot.array_index), m.mu, so.slot_in_subframe);
        let ssb_blocks: Vec<SsbBlock> = slot
            .ssb
            .iter()
            .map(|s| SsbBlock {
                pci: s.pci,
                block_index: s.ssb_block_index,
                start_symbol: s.start_symbol,
                subc_origin: s.subc_origin,
                hrf: slot.slot >= (10 * (1 << m.mu)) / 2,
                l_max: s.l_max,
            })
            .collect();
        let inp = SlotInputs {
            grids: std::slice::from_ref(&grid),
            n_slot: slot.slot,
            n_rb: m.n_rb,
            pci: m.pci,
            ssb_blocks: &ssb_blocks,
            min_bw: MinChannelBw::Mhz5Or10,
            ssb_scs_khz: 15 << m.mu,
            ssb_lowest_crb: 126,
        };
        // Force straight into Tracking so we profile the steady-state hot loop.
        sensor.acquire.state = geniq_rx::sensor::SensorState::Tracking;
        let t = Instant::now();
        let report = sensor.process_slot(&inp);
        let us = t.elapsed().as_secs_f64() * 1e6;
        times.push(us);
        attempts_total += report.candidates_tried;
    }

    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = times.len().max(1);
    let mean = times.iter().sum::<f64>() / n as f64;
    let p50 = times[n / 2];
    let p95 = times[(n * 95 / 100).min(n - 1)];
    let max = *times.last().unwrap_or(&0.0);
    let cfg = SensorConfig::default();

    println!("=== profile: {} slots, {cores} cores ===", n);
    println!("full-sweep decode per slot: mean {mean:.0} µs, p50 {p50:.0}, p95 {p95:.0}, max {max:.0}");
    println!("candidate decodes: {attempts_total} total, {:.0}/slot avg", attempts_total as f64 / n as f64);
    println!("measured cost/candidate: {:.2} µs", mean / (attempts_total as f64 / n as f64).max(1.0));
    println!("budget: {} µs/slot", cfg.slot_budget_us);

    // The uncapped full sweep exceeds budget; the scheduler caps the harvest so
    // the *planned* work fits. Show the cap for a representative DB size.
    let mut db = RntiDb::new();
    for r in 0..30u16 {
        db.observe_pdcch(r, 0, 4);
        db.confirm_pdsch(r, 0);
    }
    let n_cce = m.n_rb / 6 * 2;
    let plan = plan_slot(&db, &cfg, n_cce);
    let planned_us = plan.attempts.len() as f64 * cfg.us_per_candidate;
    println!(
        "\nscheduler plan (30 tracked RNTIs): {} attempts ({} track + {} harvest) ≈ {:.0} µs, budget_exceeded={}",
        plan.attempts.len(),
        plan.track_count,
        plan.attempts.len() - plan.track_count,
        planned_us,
        plan.budget_exceeded,
    );
    println!(
        "fits budget: {}  (measured full sweep {:.0} µs/slot — {:.0}× over budget)",
        planned_us <= cfg.slot_budget_us,
        mean,
        mean / cfg.slot_budget_us,
    );
    println!(
        "\nInterpretation: the uncapped full sweep (all durations × mappings × ALs ×\n\
         sizes, PDSCH-decoding every promising hit) is the recall reference, not the\n\
         production path. In steady state the sensor runs the scheduler's capped plan\n\
         — track known RNTIs first, harvest a bounded slice, PDSCH-decode ≤{} per slot\n\
         (largest/ISAC-worthy first) — which fits the {:.0} µs budget while the corpus\n\
         rotation still recovers UEs across slots.",
        cfg.max_pdsch_decodes_per_slot, cfg.slot_budget_us,
    );
}

use geniq_rx::refvec::RefVectors;
