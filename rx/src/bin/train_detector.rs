//! Train the neural PDCCH region detector on ground-truth reference vectors.
//!
//!   cargo run --release --bin train_detector -- \
//!       --manifest <dir1> [<dir2> ...] --out models/pdcch-detector.json \
//!       --epochs 20 --seed 1 [--lr 0.2]
//!
//! Each `--manifest` directory is a `dump_reference.py` vector set. Labels are the
//! generator's own PDCCH placement (never a decoder's output). Deterministic for a
//! fixed `--seed`.

use std::path::PathBuf;

use geniq_rx::detector::dataset::{load_labeled_slots, training_samples};
use geniq_rx::detector::model::Model;
use geniq_rx::detector::Detector;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut manifests: Vec<String> = Vec::new();
    let mut out = PathBuf::from("models/pdcch-detector.json");
    let mut seed = 1u64;
    let mut epochs = 20usize;
    let mut lr = 0.2f32;
    let mut batch = 4096usize;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--manifest" => {
                i += 1;
                while i < args.len() && !args[i].starts_with("--") {
                    manifests.push(args[i].clone());
                    i += 1;
                }
                continue;
            }
            "--out" => { out = PathBuf::from(&args[i + 1]); i += 2; }
            "--seed" => { seed = args[i + 1].parse().expect("seed"); i += 2; }
            "--epochs" => { epochs = args[i + 1].parse().expect("epochs"); i += 2; }
            "--lr" => { lr = args[i + 1].parse().expect("lr"); i += 2; }
            "--batch" => { batch = args[i + 1].parse().expect("batch"); i += 2; }
            other => { eprintln!("unknown arg: {other}"); std::process::exit(2); }
        }
    }
    if manifests.is_empty() {
        eprintln!("usage: train_detector --manifest <dir>... --out <file> [--epochs N --seed S --lr R]");
        std::process::exit(2);
    }

    // Load and flatten all vector sets into per-RB samples.
    let mut samples = Vec::new();
    let (mut n_slots, mut n_pos) = (0usize, 0usize);
    for dir in &manifests {
        let slots = load_labeled_slots(dir).unwrap_or_else(|e| {
            eprintln!("load {dir}: {e}");
            std::process::exit(1);
        });
        n_slots += slots.len();
        for s in &slots {
            n_pos += s.occupancy.iter().filter(|&&o| o == 1).count();
        }
        samples.extend(training_samples(&slots));
    }
    if samples.is_empty() {
        eprintln!("no DL slots found in the given manifests");
        std::process::exit(1);
    }
    let frac_pos = n_pos as f32 / samples.len().max(1) as f32;
    println!(
        "loaded {n_slots} DL slots, {} per-RB samples ({:.1}% positive)",
        samples.len(),
        100.0 * frac_pos
    );

    // Deterministic shuffle order via an index permutation (SplitMix-driven).
    let mut model = Model::new(seed);
    let n = samples.len();
    let mut order: Vec<usize> = (0..n).collect();
    let mut rng_state = seed ^ 0xD1B5_4A32_D192_ED03;

    for epoch in 0..epochs {
        shuffle(&mut order, &mut rng_state);
        let mut loss_sum = 0f32;
        let mut nb = 0usize;
        let mut start = 0;
        while start < n {
            let end = (start + batch).min(n);
            let mb: Vec<(Vec<f32>, f32)> =
                order[start..end].iter().map(|&i| samples[i].clone()).collect();
            loss_sum += model.train_step(&mb, lr);
            nb += 1;
            start = end;
        }
        println!("epoch {:>3}: mean BCE {:.4}", epoch + 1, loss_sum / nb.max(1) as f32);
    }

    let det = Detector::from_model(model);
    if let Some(parent) = out.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    det.save(&out).unwrap_or_else(|e| {
        eprintln!("save {}: {e}", out.display());
        std::process::exit(1);
    });
    println!("wrote weights to {}", out.display());
}

/// Fisher–Yates with a SplitMix64 stream (deterministic, no external RNG).
fn shuffle(v: &mut [usize], state: &mut u64) {
    for i in (1..v.len()).rev() {
        *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = *state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        let j = (z % (i as u64 + 1)) as usize;
        v.swap(i, j);
    }
}
