//! Demodulation reference signals of PDSCH (TS 38.211 §7.4.1.1) and of PUSCH without transform
//! precoding (§6.4.1.1), which use the same sequence and the same tables, and where PT-RS goes between them.

use crate::gold::Gold;
use crate::grid::SUBCARRIERS;
use num_complex::Complex32;
use std::ops::Range;

/// k_ref^RE by DM-RS port and resourceElementOffset, Tables 7.4.1.2.2-1 and 6.4.1.2.2.1-1.
const PTRS_TYPE1: [[usize; 4]; 4] = [[0, 2, 6, 8], [2, 4, 8, 10], [1, 3, 7, 9], [3, 5, 9, 11]];
const PTRS_TYPE2: [[usize; 4]; 6] =
    [[0, 1, 6, 7], [1, 6, 7, 0], [2, 3, 8, 9], [3, 8, 9, 2], [4, 5, 10, 11], [5, 10, 11, 4]];

/// Tables 7.4.1.1.2-1 and -2 for one antenna port.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Port {
    pub cdm_group: usize,
    /// Δ, the first subcarrier.
    pub delta: usize,
    /// w_f(1) and w_t(1); both are +1 at 0.
    pub frequency_sign: f32,
    pub time_sign: f32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ConfigType {
    One,
    Two,
}

impl ConfigType {
    pub fn new(value: usize) -> Result<Self, String> {
        match value {
            1 => Ok(ConfigType::One),
            2 => Ok(ConfigType::Two),
            _ => Err(format!("DM-RS configuration type {value} does not exist")),
        }
    }

    pub fn cdm_groups(self) -> usize {
        if self == ConfigType::One { 2 } else { 3 }
    }

    /// Port 1000 + `index` (0 + `index` for PUSCH), or an error past the table's end.
    pub fn port(self, index: usize, double_symbol: bool) -> Result<Port, String> {
        // Ports come in pairs per CDM group; the second half of the table is the second w_t.
        let half = 2 * self.cdm_groups();
        if index >= half * if double_symbol { 2 } else { 1 } {
            let symbols = if double_symbol { "double" } else { "single" };
            return Err(format!("{symbols}-symbol DM-RS type {self:?} has no port {}", 1000 + index));
        }
        let cdm_group = index % half / 2;
        Ok(Port {
            cdm_group,
            delta: if self == ConfigType::One { cdm_group } else { 2 * cdm_group },
            frequency_sign: if index % 2 == 0 { 1.0 } else { -1.0 },
            time_sign: if index < half { 1.0 } else { -1.0 },
        })
    }

    /// Reference signals per resource block and port.
    pub fn per_block(self) -> usize {
        if self == ConfigType::One { 6 } else { 4 }
    }

    /// Subcarriers of a resource block that CDM group `group` occupies, as a mask.
    pub fn group_mask(self, group: usize) -> u16 {
        (0..SUBCARRIERS).filter(|k| self.group_of(*k) == group).fold(0, |mask, k| mask | 1 << k)
    }

    fn group_of(self, k: usize) -> usize {
        if self == ConfigType::One { k % 2 } else { k % 6 / 2 }
    }

    /// k_ref^RE of the PT-RS that goes with DM-RS port `port`.
    pub fn ptrs_subcarrier(self, port: usize, offset: usize) -> Result<usize, String> {
        let row = if self == ConfigType::One { PTRS_TYPE1.get(port) } else { PTRS_TYPE2.get(port) };
        let row = row.ok_or_else(|| format!("PT-RS cannot go with DM-RS port {port}"))?;
        row.get(offset).copied().ok_or_else(|| format!("resourceElementOffset {offset} does not exist"))
    }

    /// Where reference signal `i` of a block sits for `port`: its subcarrier and k'.
    pub fn position(self, port: Port, i: usize) -> (usize, usize) {
        let (n, k_prime) = (i / 2, i % 2);
        match self {
            ConfigType::One => (4 * n + 2 * k_prime + port.delta, k_prime),
            ConfigType::Two => (6 * n + k_prime + port.delta, k_prime),
        }
    }
}

/// Which symbols of an allocation have DM-RS.
pub struct Timing {
    pub allocation: Range<usize>,
    /// By symbol of the slot, 1 where there is DM-RS.
    pub marked: Vec<u8>,
    pub double_symbol: bool,
}

impl Timing {
    pub fn is_dmrs(&self, symbol: usize) -> bool {
        self.marked.get(symbol) == Some(&1)
    }

    /// Whether `symbol` is the second of a double-symbol DM-RS, l' = 1.
    pub fn is_second(&self, symbol: usize) -> bool {
        self.double_symbol && (0..symbol).rev().take_while(|&s| self.is_dmrs(s)).count() % 2 == 1
    }

    /// The first DM-RS symbol of a part of the allocation.
    pub fn first_in(&self, mut symbols: Range<usize>) -> Option<usize> {
        symbols.find(|&s| self.is_dmrs(s))
    }

    /// Symbols with PT-RS on every `step`-th, by the procedure of §7.4.1.2.2 and §6.4.1.2.2.
    pub fn ptrs_symbols(&self, step: usize) -> Vec<usize> {
        let (start, length) = (self.allocation.start, self.allocation.len());
        let (mut reference, mut i, mut found) = (0, 0, Vec::new());
        while reference + i * step < length {
            // max(l_ref + (i − 1)L + 1, l_ref) … l_ref + iL
            let from = if i == 0 { reference } else { reference + (i - 1) * step + 1 };
            if let Some(hit) = (from..=reference + i * step).find(|&l| self.is_dmrs(start + l)) {
                reference = if self.double_symbol && !self.is_second(start + hit) { hit + 1 } else { hit };
                i = 1;
                continue;
            }
            found.push(start + reference + i * step);
            i += 1;
        }
        found
    }
}

/// What seeds the sequences of DM-RS, §7.4.1.1.1 and §6.4.1.1.1.1.
#[derive(Clone, Copy)]
pub struct Identity {
    /// N_ID^0 and N_ID^1.
    pub n_id: [usize; 2],
    pub n_scid: usize,
    /// dmrs-Downlink or dmrs-Uplink of Release 16: each CDM group has a sequence of its own. With one for all,
    /// the ports of several groups add up to peaks.
    pub low_papr: bool,
}

/// r(m) of one symbol for each CDM group, or one for all of them.
pub struct Sequences(Vec<Vec<Complex32>>);

impl Sequences {
    pub fn one(sequence: Vec<Complex32>) -> Self {
        Sequences(vec![sequence])
    }

    pub fn of(&self, port: Port) -> &[Complex32] {
        self.0.get(port.cdm_group).unwrap_or(&self.0[0])
    }
}

impl Identity {
    /// The sequences of symbol `time` − 1 of the frame, up to `blocks` resource blocks above the reference point.
    pub fn sequences(&self, config: ConfigType, time: usize, blocks: usize) -> Sequences {
        let groups = if self.low_papr { config.cdm_groups() } else { 1 };
        let sequence = |group: usize| {
            // n̄_SCID and ⌊λ̄/2⌋, where λ̄ is the group.
            let n_scid = if group == 1 { 1 - self.n_scid } else { self.n_scid };
            let n_id = self.n_id[n_scid] as u64;
            let c_init = ((time as u64 * (2 * n_id + 1) + group as u64 / 2) << 17) + 2 * n_id + n_scid as u64;
            Gold::new((c_init & 0x7fff_ffff) as u32).qpsk(blocks * config.per_block())
        };
        Sequences((0..groups).map(sequence).collect())
    }
}
