//! Validate the Rust OFDM demodulator against ocudu's transmitted grids.
//!
//! Reads a reference-vector directory (see `rx/tools/dump_reference.py`),
//! demodulates each slot from the time-domain IQ, and compares the recovered
//! grid to the transmitted one. A correct demodulator recovers it to the
//! float32 noise floor plus the int16 quantisation of ocudu's modulator output.
//!
//! Usage: cargo run --bin validate_ofdm -- <refvectors_dir>

use geniq_rx::iq::read_iq;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::refvec::RefVectors;

fn main() {
    let dir = std::env::args().nth(1).unwrap_or_else(|| {
        eprintln!("usage: validate_ofdm <refvectors_dir>");
        std::process::exit(2);
    });

    let refs = RefVectors::load(&dir).unwrap_or_else(|e| {
        eprintln!("load: {e}");
        std::process::exit(1);
    });
    let iq = read_iq(refs.iq_path()).unwrap_or_else(|e| {
        eprintln!("read_iq: {e}");
        std::process::exit(1);
    });

    let m = &refs.manifest;
    println!(
        "manifest: n_rb={} mu={} dft={} nof_subc={} slots={}",
        m.n_rb,
        m.mu,
        m.dft_size,
        m.nof_subc,
        m.slots.len()
    );

    // Several receive antennas mean the capture went through a random channel, so
    // the transmitted grid is not what a correct demodulator returns.
    if m.nof_rx > 1 {
        eprintln!("{} receive antennas: use validate_mimo, this compares against the transmitted grid", m.nof_rx);
        std::process::exit(2);
    }

    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    // ocudu's modulator writes int16 (one LSB is 1/32767 of full scale), so a
    // capture carries quantisation the demodulator cannot undo. Uniform error on
    // I and Q is LSB²/6 per complex sample; read_iq divides by the modulator
    // scale s and the 1/N DFT sums N samples, leaving LSB/(sqrt(6)·s·sqrt(N))
    // per resource element. Eight of those clears the largest of ~10⁶ cells by a
    // wide margin while still sitting far below any real mapping error, which is
    // of the order of the signal itself.
    let s = iq.meta.modulator_scale.unwrap_or(1.0);
    let quant_rms = (1.0 / 32767.0) / 6f64.sqrt() / (s * (m.dft_size as f64).sqrt());
    let quant_floor = (8.0 * quant_rms) as f32;

    let mut worst_overall = 0.0f32;
    let mut worst_slot = 0usize;
    let mut fail = false;

    for slot in &m.slots {
        let so = &iq.meta.slots[slot.array_index];
        let samples = iq.slot_samples(slot.array_index);
        let grid = demod.demod_slot(samples, m.mu, so.slot_in_subframe);
        let reference = refs.load_grid(slot).unwrap();

        // Compare cell by cell.
        let mut max_abs = 0.0f32;
        let mut ref_energy = 0.0f64;
        for (got, want) in grid.data.iter().zip(reference.iter()) {
            let e = (got - want).norm();
            if e > max_abs {
                max_abs = e;
            }
            ref_energy += (want.norm() as f64).powi(2);
        }
        let rms_ref = (ref_energy / grid.data.len() as f64).sqrt();

        if max_abs > worst_overall {
            worst_overall = max_abs;
            worst_slot = slot.array_index;
        }
        // A recovered grid should match to ~1e-4 relative (float32 through a
        // 4096-point FFT) plus the capture's int16 quantisation. Flag anything
        // above 1e-3 * signal RMS or the quantisation floor, whichever is larger.
        let threshold = (1e-3 * rms_ref as f32).max(1e-4).max(quant_floor);
        let ok = max_abs <= threshold;
        if !ok {
            fail = true;
        }
        println!(
            "slot {:3} (sfn={} slot={} dir={}): max_abs_err={:.3e}  ref_rms={:.3e}  {}",
            slot.array_index,
            slot.sfn,
            slot.slot,
            slot.direction,
            max_abs,
            rms_ref,
            if ok { "OK" } else { "MISMATCH" }
        );
    }

    println!(
        "\nworst max_abs_err = {:.3e} at slot {}",
        worst_overall, worst_slot
    );
    if fail {
        eprintln!("FAILED: at least one slot did not match");
        std::process::exit(1);
    }
    println!("ALL SLOTS MATCH");
}
