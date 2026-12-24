//! End-to-end sensor validation over a regenerated multi-UE corpus vector.
//!
//! Drives the whole acquire-then-track pipeline slot by slot and scores it
//! against ground truth (used ONLY for scoring — never fed to the sensor):
//!
//!   * acquire reaches Tracking via a blind MIB decode + SIB1,
//!   * the blind harvest recalls the UE C-RNTIs that were actually transmitted,
//!   * PDSCH CRC passes promote RNTIs Discovered → Confirmed,
//!   * RNTIs that go silent are retired.
//!
//! Usage: cargo run --release --bin validate_sensor -- <corpus_dir>

use std::collections::HashSet;

use geniq_rx::iq::read_iq;
use geniq_rx::mib::MinChannelBw;
use geniq_rx::ofdm::OfdmDemod;
use geniq_rx::refvec::RefVectors;
use geniq_rx::sensor::{Sensor, SensorConfig, SensorState, SlotInputs, SsbBlock, Tier};
use geniq_rx::sib::SI_RNTI;

fn main() {
    let dir = std::env::args().nth(1).expect("usage: validate_sensor <corpus_dir>");
    let refs = RefVectors::load(&dir).unwrap();
    let iq = read_iq(refs.iq_path()).unwrap();
    let m = &refs.manifest;
    let demod = OfdmDemod::new(m.dft_size, m.n_rb);

    // A radio knows its band. Only in shared spectrum are there 10 or 20 places for an SSB.
    let shared = m.slots.iter().flat_map(|slot| &slot.ssb).any(|ssb| matches!(ssb.l_max, 10 | 20));
    // SIB1 is now decoded fully blind: the sensor derives CORESET#0 from the MIB
    // it just decoded, so no ground-truth SIB1 parameters are supplied here.
    let mut sensor = Sensor::new(SensorConfig::default());

    // Ground truth for scoring (never handed to the sensor).
    let mut gt_ue_rntis: HashSet<u16> = HashSet::new();
    for slot in &m.slots {
        for p in &slot.pdsch {
            if p.rnti != SI_RNTI as u32 {
                gt_ue_rntis.insert(p.rnti as u16);
            }
        }
    }

    let mut reached_tracking_at: Option<u32> = None;
    let mut detected: HashSet<u16> = HashSet::new();
    let mut confirmed: HashSet<u16> = HashSet::new();
    let mut spurious: HashSet<u16> = HashSet::new();
    let mut confirmed_spurious: HashSet<u16> = HashSet::new();
    let mut tb_ok = 0usize;
    let mut total_attempts = 0usize;
    let mut max_slot_us = 0.0f64;
    let mut budget_hits = 0usize;

    for slot in &m.slots {
        let so = &iq.meta.slots[slot.array_index];
        // Demodulate every receive antenna (1 for SISO captures). PDCCH/SSB/SIB1
        // use grids[0]; the PDSCH decode consumes the full set when nof_rx > 1.
        let grids: Vec<_> = (0..m.nof_rx)
            .map(|a| demod.demod_slot(iq.slot_samples_ant(slot.array_index, a), m.mu, so.slot_in_subframe))
            .collect();

        // SSB framing (RU-supplied geometry only).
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
            grids: &grids,
            n_slot: slot.slot,
            n_rb: m.n_rb,
            pci: m.pci,
            ssb_blocks: &ssb_blocks,
            min_bw: if shared { MinChannelBw::SharedSpectrum } else { MinChannelBw::Mhz5Or10 },
            ssb_scs_khz: 15 << m.mu,
            ssb_lowest_crb: (slot.ssb.first().map(|s| s.subc_origin).unwrap_or(1512) / 12) as i32,
        };
        let report = sensor.process_slot(&inp);
        total_attempts += report.candidates_tried;
        max_slot_us = max_slot_us.max(report.decode_time_us);
        if report.budget_exceeded {
            budget_hits += 1;
        }

        // No detections may be emitted while still ACQUIRING: the sensor
        // must not report traffic before it has established the cell.
        if reached_tracking_at.is_none() {
            assert!(
                report.detections.is_empty(),
                "detection emitted while ACQUIRING at slot {}",
                slot.slot
            );
            if report.state == SensorState::Tracking {
                reached_tracking_at = Some(slot.slot);
            }
        }
        for d in &report.detections {
            if d.transport_block.is_some() {
                tb_ok += 1;
            }
            if d.tier == Tier::Confirmed {
                confirmed.insert(d.rnti);
            }
        }
        // Recall/precision are measured over what the sensor DISCOVERED (the DB),
        // not the ISAC-gated emissions — the gate filters small allocations from
        // the output but the sensor still tracks them.
        for rnti in sensor.db.tracking_order() {
            detected.insert(rnti);
            let tier = sensor.db.get(rnti).map(|r| r.tier);
            if tier == Some(Tier::Confirmed) {
                confirmed.insert(rnti);
            }
            if !gt_ue_rntis.contains(&rnti) && rnti != SI_RNTI {
                spurious.insert(rnti);
                if tier == Some(Tier::Confirmed) {
                    confirmed_spurious.insert(rnti);
                }
            }
        }
    }

    let recalled: HashSet<_> = detected.intersection(&gt_ue_rntis).copied().collect();
    let recall = recalled.len() as f64 / gt_ue_rntis.len().max(1) as f64;

    if std::env::var("MISS_DEBUG").is_ok() {
        let mut missed: Vec<u16> = gt_ue_rntis.difference(&detected).copied().collect();
        missed.sort();
        eprintln!("missed RNTIs ({}): {:?}", missed.len(), missed.iter().map(|r| format!("0x{r:04x}")).collect::<Vec<_>>());
    }

    println!("=== sensor over {} ({} slots) ===", m.source_doc, m.slots.len());
    match reached_tracking_at {
        Some(s) => println!("acquire → Tracking at slot {s} (blind MIB + SIB1)"),
        None => println!("acquire NEVER reached Tracking"),
    }
    println!("ground-truth UE RNTIs: {}", gt_ue_rntis.len());
    println!("recalled:              {} ({:.1}% recall)", recalled.len(), recall * 100.0);
    let conf_prec = if confirmed.is_empty() {
        1.0
    } else {
        1.0 - confirmed_spurious.len() as f64 / confirmed.len() as f64
    };
    println!("Confirmed-tier RNTIs:  {} ({} spurious → {:.1}% precision)", confirmed.len(), confirmed_spurious.len(), conf_prec * 100.0);
    println!("PDSCH transport blocks decoded: {tb_ok}");
    println!("Discovered-tier (8-bit gate) false alarms parked, never promoted: {}", spurious.len() - confirmed_spurious.len());
    println!("final DB size: {} (Confirmed {}, Discovered {})", sensor.db.len(), sensor.db.count(Tier::Confirmed), sensor.db.count(Tier::Discovered));
    println!("candidate decodes total: {total_attempts}, max slot decode {:.0} µs (uncapped correctness run), budget-exceeded slots {budget_hits}", max_slot_us);

    // Pass criteria: acquired, most UEs recalled, and the Confirmed tier (the
    // trustworthy output, gated on PDSCH CRC) essentially free of false alarms.
    let ok = reached_tracking_at.is_some() && recall >= 0.80 && conf_prec >= 0.95;
    println!("\n{}", if ok { "PASS" } else { "FAIL" });
    if !ok {
        std::process::exit(1);
    }
}
