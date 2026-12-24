//! Signals that are not on the carrier's resource grid: preambles, and SS/PBCH blocks on subcarriers of their own.
//! They do not end where the carrier's slots do.

/// All of one kind in a document, each with the slot it starts in.
pub struct OffGrid<T> {
    /// The most subframes one can last, rounded up.
    longest: usize,
    all: Vec<(usize, T)>,
}

impl<T> OffGrid<T> {
    pub fn new(longest: usize) -> Self {
        OffGrid { longest, all: Vec::new() }
    }

    /// Slots are taken in order.
    pub fn push(&mut self, absolute_slot: usize, signal: T) {
        self.all.push((absolute_slot, signal));
    }

    pub fn iter(&self) -> impl Iterator<Item = &T> {
        self.all.iter().map(|(_, signal)| signal)
    }

    pub fn is_empty(&self) -> bool {
        self.all.is_empty()
    }

    /// Those that start in one of `slots`.
    fn starting(&self, slots: std::ops::RangeInclusive<usize>) -> &[(usize, T)] {
        let from = self.all.partition_point(|(slot, _)| slot < slots.start());
        let to = self.all.partition_point(|(slot, _)| slot <= slots.end());
        &self.all[from..to.max(from)]
    }

    pub fn starting_in(&self, absolute_slot: usize) -> impl Iterator<Item = &T> {
        self.starting(absolute_slot..=absolute_slot).iter().map(|(_, signal)| signal)
    }

    /// Those that can be on the air in a slot, with the number of subframes from theirs to the slot's.
    pub fn during(&self, absolute_slot: usize, mu: usize) -> impl Iterator<Item = (usize, &T)> {
        let slots = absolute_slot.saturating_sub(self.longest << mu)..=absolute_slot;
        self.starting(slots).iter().map(move |(slot, signal)| ((absolute_slot >> mu) - (slot >> mu), signal))
    }
}
