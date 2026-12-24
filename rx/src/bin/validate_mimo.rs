//! Validate the MIMO PDSCH receiver: OFDM-demodulate every RX antenna, estimate
//! the effective channel from the multi-port DM-RS, zero-force the layers, and
//! check the transport blocks byte-for-byte against ground truth. Closes the
//! chain: generate → N×N channel → multi-layer decode.
//!
//! Up to four layers on consecutive single-symbol type 1 ports, the layer count
//! is found blind. Any other DM-RS, and a second codeword, is received with the
//! transmitted configuration, as by a UE that knows its RRC and DCI. So are several
//! PDSCHs in one slot, each with the layers of the others forced to zero.
//!
//! Usage: cargo run --release --bin validate_mimo -- <corpus_dir> [max_iter]

use geniq_rx::dci::transport_block_size;
use geniq_rx::iq::read_iq;
use geniq_rx::mimo::{decode_codewords, decode_codewords_among, decode_pdsch_mimo, decode_pdsch_mimo_blind};
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::pdsch::{Codeword, PdschCfg};
use geniq_rx::refvec::RefVectors;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_mimo <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);
    let max_iter: usize = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(30);

    println!("=== MIMO over {} ({} RX antennas) ===", m.source_doc, m.nof_rx);
    let mut ok = 0usize;
    let mut total = 0usize;
    let mut blind = 0usize;
    let mut max_us = 0.0f64;
    let mut sum_us = 0.0f64;
    let mut sum_known_us = 0.0f64;

    for slot in &m.slots {
        if slot.pdsch.is_empty() {
            continue;
        }
        let p = &slot.pdsch[0];

        // Demodulate every receive antenna into its own grid.
        let so = &iq.meta.slots[slot.array_index];
        let grids: Vec<_> = (0..m.nof_rx)
            .map(|a| demod.demod_slot(iq.slot_samples_ant(slot.array_index, a), m.mu, so.slot_in_subframe))
            .collect();

        if slot.pdsch.len() > 1 {
            let cfgs: Vec<PdschCfg> = slot.pdsch.iter().map(|p| p.cfg()).collect();
            for (n, p) in slot.pdsch.iter().enumerate() {
                let others: Vec<PdschCfg> = cfgs.iter().enumerate().filter(|(i, _)| *i != n).map(|(_, c)| c.clone()).collect();
                let decoded = decode_codewords_among(&grids, &cfgs[n], &others, slot.slot, max_iter);
                let good = decoded == slot.codewords(p).into_iter().map(Some).collect::<Vec<_>>();
                total += 1;
                ok += good as usize;
                println!(
                    "slot {:2}: RNTI {} on ports {:?} (known), among {} other(s) {}",
                    slot.slot, p.rnti, p.dmrs_ports, others.len(), if good { "✓" } else { "FAILED" }
                );
            }
            continue;
        }
        total += 1;

        let truth = p.cfg();
        let ports = &p.dmrs_ports;
        let consecutive = ports[0] % 2 == 0 && ports.windows(2).all(|w| w[1] == w[0] + 1);
        if truth.dmrs_type != 1 || truth.double_symbol || !consecutive {
            let decoded = decode_codewords(&grids, &truth, slot.slot, max_iter);
            let good = decoded == slot.codewords(p).into_iter().map(Some).collect::<Vec<_>>();
            ok += good as usize;
            println!(
                "slot {:2}: DM-RS type {} on ports {ports:?} (known), {} codeword(s) {}",
                slot.slot,
                truth.dmrs_type,
                decoded.len(),
                if good { "✓" } else { "FAILED" }
            );
            continue;
        }

        // Rank is NOT read from ground truth — the receiver sweeps it. Each rank
        // recomputes its TBS, which scales with the layers.
        blind += 1;
        // Neither is the first port: the second CDM group can carry one or two layers alone.
        let make_cfg = |first: usize, rank: usize| PdschCfg {
            dmrs_ports: (first..first + rank).collect(),
            codeword: Codeword {
                tbs_bits: transport_block_size(
                    p.qam_mod_order,
                    p.target_code_rate,
                    p.rb_size,
                    p.nof_symbols,
                    6 * p.num_dmrs_cdm_grps_no_data * p.dmrs_symbols.len(),
                    rank,
                    0,
                ),
                ..truth.codeword
            },
            ..truth.clone()
        };
        let want = slot.transport_block(p);
        let nof_layers = p.dmrs_ports.len();

        let t0 = std::time::Instant::now();
        let decoded = [0, 2].into_iter().find_map(|first| {
            let most = m.nof_rx.min(4 - first);
            decode_pdsch_mimo_blind(&grids, |rank| make_cfg(first, rank), slot.slot, most, max_iter)
        });
        let us = t0.elapsed().as_secs_f64() * 1e6;
        max_us = max_us.max(us);
        sum_us += us;

        // Known-rank cost: the channel-est + ZF + a single converging LDPC pass,
        // i.e. what a tracked RNTI (rank already cached) pays. The gap up to the
        // blind cost above is the wrong-rank LDPC hypotheses that never converge.
        let tk = std::time::Instant::now();
        let _ = decode_pdsch_mimo(&grids, &truth, slot.slot, max_iter);
        sum_known_us += tk.elapsed().as_secs_f64() * 1e6;
        match decoded {
            Some((rank, tb)) if tb == want && rank == nof_layers => {
                ok += 1;
                println!("slot {:2}: discovered {} layers (truth {}), TB {} bytes ✓ [{:.0} µs]", slot.slot, rank, nof_layers, tb.len(), us);
            }
            Some((rank, _)) => println!("slot {:2}: MISMATCH discovered rank {} (truth {})", slot.slot, rank, nof_layers),
            None => println!("slot {:2}: no rank decoded (truth {})", slot.slot, nof_layers),
        }
    }

    println!("\nMIMO PDSCH decode: {ok}/{total} transport blocks recovered");
    if blind > 0 {
        // The full blind decode = rank sweep (1..=nof_rx) × (channel est + ZF +
        // codeword tail) per hypothesis. This is the whole per-PDSCH cost against
        // the 500 µs slot budget, worst case (the true rank is found last).
        println!(
            "blind rank-sweep decode: {:.0} µs mean, {:.0} µs max (budget 500 µs/slot)",
            sum_us / blind as f64,
            max_us
        );
        println!(
            "known-rank decode (tracked RNTI): {:.0} µs mean — the channel-est + ZF + one LDPC pass",
            sum_known_us / blind as f64
        );
    }
    if ok != total {
        std::process::exit(1);
    }
}
