//! Budget-aware per-slot decode planner.
//!
//! Sampling and decoding are decoupled: a slot arrives every 0.5 ms, and the
//! decode of that slot must itself fit in a 0.5 ms budget (it may lag in wall
//! clock, but must keep up on average). The planner spends that budget in
//! priority order:
//!
//!   1. **Track** every known RNTI at its own hashed candidate locations — cheap
//!      (a handful of attempts per RNTI) and the highest-value, since Confirmed
//!      RNTIs are the persistent ISAC targets. Always scheduled.
//!   2. **Harvest** — the blind AL-aligned sweep over all candidate locations —
//!      with whatever budget remains, so new RNTIs are still found but never at
//!      the expense of keeping the ones we have.
//!
//! Costs are measured (µs/candidate), not guessed; the planner just accumulates
//! against `slot_budget_us` and reports when harvest had to be truncated.

use crate::rntidb::RntiDb;
use crate::sensor::SensorConfig;

/// Aggregation levels the blind harvest scans, largest first (large PDSCH /
/// robust DCIs are the ISAC priority, and AL8 candidates are fewest).
pub const HARVEST_ALS: [u8; 4] = [8, 4, 2, 1];

/// One decode attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Attempt {
    /// Targeted: a known RNTI, decoded at one aggregation level (full 24-bit CRC).
    Track { rnti: u16, al: u8 },
    /// Blind: one candidate location (CCE index) at one aggregation level.
    Harvest { al: u8, cce: usize },
}

/// The plan for one slot.
#[derive(Debug, Clone)]
pub struct SlotPlan {
    pub attempts: Vec<Attempt>,
    /// True if the harvest sweep did not fully fit in the budget.
    pub budget_exceeded: bool,
    /// Number of the attempts that are Track (the rest are Harvest).
    pub track_count: usize,
}

/// AL-aligned candidate CCE indices for a blind sweep of `n_cce` CCEs at `al`.
/// Aligning to `al` matches how a real search space places candidates and cuts
/// the candidate count from O(n_cce) per AL to O(n_cce/al).
pub fn harvest_candidates(n_cce: usize, al: u8) -> impl Iterator<Item = usize> {
    let al = al as usize;
    (0..n_cce / al).map(move |i| i * al)
}

/// Plan the slot. `track_als` are the aggregation levels each tracked RNTI is
/// re-tried at (its history if known, else all of them). Budget is spent Track
/// first (never dropped), then Harvest until `slot_budget_us` is exhausted.
pub fn plan_slot(db: &RntiDb, cfg: &SensorConfig, n_cce: usize) -> SlotPlan {
    let mut attempts = Vec::new();
    let cost = cfg.us_per_candidate.max(f64::MIN_POSITIVE);
    let mut spent = 0.0f64;

    // 1. Track: known RNTIs first, each at the ALs it has been seen at.
    for rnti in db.tracking_order() {
        let als: Vec<u8> = db
            .get(rnti)
            .map(|r| r.seen_als.clone())
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| HARVEST_ALS.to_vec());
        for al in als {
            attempts.push(Attempt::Track { rnti, al });
            spent += cost;
        }
    }
    let track_count = attempts.len();

    // 2. Harvest: blind sweep, largest AL first, until the budget is spent.
    let mut budget_exceeded = false;
    'sweep: for al in HARVEST_ALS {
        for cce in harvest_candidates(n_cce, al) {
            if spent + cost > cfg.slot_budget_us {
                budget_exceeded = true;
                break 'sweep;
            }
            attempts.push(Attempt::Harvest { al, cce });
            spent += cost;
        }
    }

    SlotPlan { attempts, budget_exceeded, track_count }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sensor::Tier;

    #[test]
    fn harvest_is_al_aligned() {
        assert_eq!(harvest_candidates(90, 8).collect::<Vec<_>>(), vec![0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80]);
        assert_eq!(harvest_candidates(12, 4).collect::<Vec<_>>(), vec![0, 4, 8]);
    }

    #[test]
    fn track_before_harvest_and_budget_truncates() {
        let mut cfg = SensorConfig::default();
        cfg.us_per_candidate = 7.0;
        cfg.slot_budget_us = 100.0; // only ~14 attempts fit
        let mut db = RntiDb::new();
        db.observe_pdcch(0x11, 0, 4);
        db.confirm_pdsch(0x11, 0);

        let plan = plan_slot(&db, &cfg, 90);
        // The one tracked RNTI (AL 4) is scheduled first.
        assert_eq!(plan.track_count, 1);
        assert_eq!(plan.attempts[0], Attempt::Track { rnti: 0x11, al: 4 });
        // Harvest fills the rest of the budget and is truncated.
        assert!(plan.budget_exceeded);
        assert!(plan.attempts.len() <= 15);
        assert!(matches!(plan.attempts[1], Attempt::Harvest { al: 8, cce: 0 }));
    }

    #[test]
    fn empty_db_is_pure_harvest_within_budget() {
        let mut cfg = SensorConfig::default();
        cfg.us_per_candidate = 1.0;
        cfg.slot_budget_us = 100000.0; // generous → whole sweep fits
        let db = RntiDb::new();
        let plan = plan_slot(&db, &cfg, 90);
        assert_eq!(plan.track_count, 0);
        assert!(!plan.budget_exceeded);
        // 90/8 + 90/4 + 90/2 + 90/1 = 11+22+45+90 = 168 candidates.
        assert_eq!(plan.attempts.len(), 168);
        let _ = Tier::Discovered;
    }
}
