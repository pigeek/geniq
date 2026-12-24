//! Two-tier RNTI database with promotion and time-based retirement.
//!
//! The sensor never knows an RNTI a priori — it *harvests* them. A recovered
//! RNTI enters the **Discovered** tier the moment a PDCCH CRC descrambles by it
//! (an 8-bit unmasked gate, ~2⁻⁸ false alarm). It is promoted to **Confirmed**
//! only when a PDSCH it scheduled passes its own CRC — the payload backstop the
//! 8-bit gate cannot give. Confirmed RNTIs are tried first on later slots and
//! decoded with the full 24-bit CRC.
//!
//! RNTIs come and go, so each tier retires on its own silence window: a short
//! one for the speculative Discovered tier, a long one for Confirmed.

use std::collections::HashMap;

use crate::sensor::{SensorConfig, Tier};

/// One tracked RNTI.
#[derive(Debug, Clone)]
pub struct RntiRecord {
    pub rnti: u16,
    pub tier: Tier,
    /// Absolute slot it was last seen on (any evidence).
    pub last_seen: u64,
    /// Absolute slot it was first discovered.
    pub first_seen: u64,
    /// PDCCH hits (Discovered evidence) and PDSCH CRC passes (Confirmed).
    pub pdcch_hits: u32,
    pub pdsch_hits: u32,
    /// Aggregation levels it has appeared at — a hint for targeted tracking.
    pub seen_als: Vec<u8>,
}

impl RntiRecord {
    fn touch_al(&mut self, al: u8) {
        if !self.seen_als.contains(&al) {
            self.seen_als.push(al);
        }
    }
}

/// The RNTI database.
#[derive(Debug, Default)]
pub struct RntiDb {
    records: HashMap<u16, RntiRecord>,
}

impl RntiDb {
    pub fn new() -> Self {
        Self { records: HashMap::new() }
    }

    pub fn get(&self, rnti: u16) -> Option<&RntiRecord> {
        self.records.get(&rnti)
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    pub fn count(&self, tier: Tier) -> usize {
        self.records.values().filter(|r| r.tier == tier).count()
    }

    /// Record a PDCCH hit for `rnti` at `slot` / aggregation level `al`. Creates
    /// the record in the Discovered tier if new. Returns the record's tier.
    pub fn observe_pdcch(&mut self, rnti: u16, slot: u64, al: u8) -> Tier {
        let rec = self.records.entry(rnti).or_insert(RntiRecord {
            rnti,
            tier: Tier::Discovered,
            last_seen: slot,
            first_seen: slot,
            pdcch_hits: 0,
            pdsch_hits: 0,
            seen_als: Vec::new(),
        });
        rec.last_seen = slot;
        rec.pdcch_hits += 1;
        rec.touch_al(al);
        rec.tier
    }

    /// Record a PDSCH CRC pass for `rnti` at `slot`: promotes it to Confirmed.
    /// Returns true if this was a *new* promotion (Discovered → Confirmed).
    pub fn confirm_pdsch(&mut self, rnti: u16, slot: u64) -> bool {
        let Some(rec) = self.records.get_mut(&rnti) else {
            return false;
        };
        rec.last_seen = slot;
        rec.pdsch_hits += 1;
        if rec.tier == Tier::Discovered {
            rec.tier = Tier::Confirmed;
            true
        } else {
            false
        }
    }

    /// RNTIs to try first on the next slot: Confirmed before Discovered, and
    /// within a tier most-recently-seen first (they are the likeliest to recur).
    pub fn tracking_order(&self) -> Vec<u16> {
        let mut v: Vec<&RntiRecord> = self.records.values().collect();
        v.sort_by(|a, b| {
            tier_rank(a.tier)
                .cmp(&tier_rank(b.tier))
                .then(b.last_seen.cmp(&a.last_seen))
        });
        v.into_iter().map(|r| r.rnti).collect()
    }

    /// Retire records whose silence exceeds their tier's window. Returns the
    /// retired RNTIs. Confirmed RNTIs get a much longer grace period than the
    /// speculative Discovered ones.
    pub fn retire(&mut self, current_slot: u64, cfg: &SensorConfig) -> Vec<u16> {
        let mut retired = Vec::new();
        self.records.retain(|&rnti, rec| {
            let window = match rec.tier {
                Tier::Discovered => cfg.retire_window_discovered as u64,
                Tier::Confirmed => cfg.retire_window_confirmed as u64,
            };
            let alive = current_slot.saturating_sub(rec.last_seen) <= window;
            if !alive {
                retired.push(rnti);
            }
            alive
        });
        retired
    }
}

fn tier_rank(t: Tier) -> u8 {
    match t {
        Tier::Confirmed => 0,
        Tier::Discovered => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_then_promotes() {
        let mut db = RntiDb::new();
        assert_eq!(db.observe_pdcch(0x1234, 10, 4), Tier::Discovered);
        assert_eq!(db.count(Tier::Discovered), 1);
        assert_eq!(db.count(Tier::Confirmed), 0);
        // First PDSCH CRC pass promotes.
        assert!(db.confirm_pdsch(0x1234, 11));
        assert_eq!(db.count(Tier::Confirmed), 1);
        // A second pass is not a new promotion.
        assert!(!db.confirm_pdsch(0x1234, 12));
    }

    #[test]
    fn confirming_unknown_rnti_is_noop() {
        let mut db = RntiDb::new();
        assert!(!db.confirm_pdsch(0xABCD, 5));
        assert!(db.is_empty());
    }

    #[test]
    fn retires_per_tier_window() {
        let cfg = SensorConfig::default(); // Discovered 40, Confirmed 200
        let mut db = RntiDb::new();
        db.observe_pdcch(0x0001, 0, 1); // Discovered, last_seen 0
        db.observe_pdcch(0x0002, 0, 1);
        db.confirm_pdsch(0x0002, 0); // Confirmed, last_seen 0

        // At slot 41 the Discovered one is stale, the Confirmed one survives.
        let retired = db.retire(41, &cfg);
        assert_eq!(retired, vec![0x0001]);
        assert_eq!(db.count(Tier::Confirmed), 1);

        // The Confirmed one only retires past its 200-slot window.
        assert!(db.retire(200, &cfg).is_empty());
        assert_eq!(db.retire(201, &cfg), vec![0x0002]);
    }

    #[test]
    fn tracking_order_confirmed_first_then_recent() {
        let mut db = RntiDb::new();
        db.observe_pdcch(0x00AA, 5, 1); // Discovered, seen 5
        db.observe_pdcch(0x00BB, 9, 1); // Discovered, seen 9
        db.observe_pdcch(0x00CC, 1, 1);
        db.confirm_pdsch(0x00CC, 2); // Confirmed, seen 2
        // Confirmed first, then Discovered by recency (BB@9 before AA@5).
        assert_eq!(db.tracking_order(), vec![0x00CC, 0x00BB, 0x00AA]);
    }
}
