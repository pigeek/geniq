//! Rough throughput of the OFDM front end, against the per-slot deadline.
//!
//! At FR1 30 kHz a slot is 0.5 ms of air time; the RU must demodulate one slot
//! in less than that to keep up in real time. This measures wall-clock per slot
//! (14 symbols, one port) for the manifest's FFT size.
//!
//! Usage: cargo run --release --bin bench_ofdm -- <refvectors_dir> [iters]

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::refvec::RefVectors;
use std::time::Instant;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: bench_ofdm <dir> [iters]");
    let iters: usize = std::env::args()
        .nth(2)
        .and_then(|s| s.parse().ok())
        .unwrap_or(2000);

    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;

    // Pick the first slot that actually carries signal.
    let idx = m
        .slots
        .iter()
        .find(|s| s.direction == "D")
        .map(|s| s.array_index)
        .unwrap_or(0);
    let so = &iq.meta.slots[idx];
    let samples = iq.slot_samples(idx).to_vec();

    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    // Warm up.
    for _ in 0..50 {
        std::hint::black_box(demod.demod_slot(&samples, m.mu, so.slot_in_subframe));
    }

    let t0 = Instant::now();
    for _ in 0..iters {
        std::hint::black_box(demod.demod_slot(&samples, m.mu, so.slot_in_subframe));
    }
    let elapsed = t0.elapsed();
    let per_slot_us = elapsed.as_secs_f64() * 1e6 / iters as f64;
    let budget_us = 1000.0 / 2f64.powi(m.mu as i32); // slot = 1ms / 2^mu

    println!(
        "OFDM demod: dft={} n_rb={} mu={}  ->  {:.1} us/slot ({} iters)",
        m.dft_size, m.n_rb, m.mu, per_slot_us, iters
    );
    println!(
        "slot budget at mu={} is {:.1} us  ->  front end uses {:.1}% of the slot",
        m.mu,
        budget_us,
        100.0 * per_slot_us / budget_us
    );
}
