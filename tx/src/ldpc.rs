//! The downlink and uplink shared channel coding chain, TS 38.212 §5.2.2, §5.3.2, §5.4.2 and §7.2.
//!
//! The base graph tables are the receiver crate's file, so the numbers exist once. What checks them is
//! not that crate but ocudu and the reference implementation, which each have their own copy.

use crate::crc::{Crc, CRC16, CRC24A, CRC24B};
use crate::ldpc_tables as tables;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BaseGraph {
    One,
    Two,
}

impl BaseGraph {
    /// Base graph selection, §7.2.2.
    pub fn select(a: usize, code_rate: f64) -> Self {
        if a <= 292 || (a <= 3824 && code_rate <= 0.67) || code_rate <= 0.25 {
            BaseGraph::Two
        } else {
            BaseGraph::One
        }
    }

    fn k_cb(self) -> usize {
        if self == BaseGraph::One { 8448 } else { 3840 }
    }

    /// Systematic columns, K / Z_c.
    fn info_columns(self) -> usize {
        if self == BaseGraph::One { 22 } else { 10 }
    }

    /// Coded columns after the two punctured ones, N / Z_c.
    fn coded_columns(self) -> usize {
        if self == BaseGraph::One { 66 } else { 50 }
    }

    /// One row of the parity-check matrix for lifting set `set`: (column, shift) of its entries.
    fn row(self, set: usize, row: usize) -> Vec<(usize, usize)> {
        let entries: &[u16] = match self {
            BaseGraph::One => &tables::BG1_MATRICES[set][row],
            BaseGraph::Two => &tables::BG2_MATRICES[set][row],
        };
        let present = entries.iter().enumerate().filter(|(_, &v)| v != tables::NO_EDGE);
        present.map(|(column, &v)| (column, v as usize)).collect()
    }
}

/// How a transport block is cut into code blocks, §5.2.2.
struct Segmentation {
    /// Number of code blocks C.
    blocks: usize,
    /// Bits per block with its CRC, K'.
    k_prime: usize,
    zc: usize,
}

impl Segmentation {
    fn new(b: usize, graph: BaseGraph) -> Result<Self, String> {
        let (blocks, b_prime) = if b <= graph.k_cb() {
            (1, b)
        } else {
            let blocks = b.div_ceil(graph.k_cb() - CRC24B.len());
            (blocks, b + blocks * CRC24B.len())
        };
        if b_prime % blocks != 0 {
            return Err(format!("a transport block of {b} bits with its CRC does not split into {blocks} equal code blocks"));
        }
        let k_prime = b_prime / blocks;
        let k_b = match graph {
            BaseGraph::One => 22,
            BaseGraph::Two if b > 640 => 10,
            BaseGraph::Two if b > 560 => 9,
            BaseGraph::Two if b > 192 => 8,
            BaseGraph::Two => 6,
        };
        let sizes = tables::ALL_LIFTING_SIZES.iter().map(|&z| z as usize);
        let zc = sizes.filter(|z| k_b * z >= k_prime).min().ok_or("no lifting size is large enough")?;
        Ok(Segmentation { blocks, k_prime, zc })
    }
}

/// Σ K_r: bits that enter the encoder for a transport block of `a` bits, CRCs and fillers included.
pub fn information_bits(a: usize, code_rate: f64) -> Result<usize, String> {
    let graph = BaseGraph::select(a, code_rate);
    let seg = Segmentation::new(a + transport_crc(a).len(), graph)?;
    Ok(seg.blocks * seg.zc * graph.info_columns())
}

/// The CRC of a transport block, §6.2.1 and §7.2.1.
fn transport_crc(a: usize) -> Crc {
    if a > 3824 { CRC24A } else { CRC16 }
}

/// `target` += P^shift · `source`: row i of a circulant has its one in column (i + shift) mod Z_c.
fn add_rotated(target: &mut [u8], source: &[u8], shift: usize) {
    let shift = shift % source.len();
    let (head, tail) = source.split_at(shift);
    let (first, second) = target.split_at_mut(source.len() - shift);
    first.iter_mut().zip(tail).for_each(|(t, s)| *t ^= s);
    second.iter_mut().zip(head).for_each(|(t, s)| *t ^= s);
}

/// The parity-check matrix, lifted, ready to encode blocks of one size.
struct Encoder {
    graph: BaseGraph,
    zc: usize,
    rows: Vec<Vec<(usize, usize)>>,
}

impl Encoder {
    /// `used` coded bits are needed; parity past them is not computed.
    fn new(graph: BaseGraph, zc: usize, used: usize) -> Self {
        let set = tables::LIFTING_INDEX[zc] as usize;
        let extension = used.div_ceil(zc).saturating_sub(graph.info_columns() - 2).max(4);
        let rows = (0..extension.min(graph.coded_columns() + 2 - graph.info_columns())).map(|r| graph.row(set, r));
        Encoder { graph, zc, rows: rows.collect() }
    }

    /// All columns of the codeword, the two punctured ones first (§5.3.2). `info` is K bits, fillers 0.
    fn encode(&self, info: &[u8]) -> Vec<u8> {
        let (z, k) = (self.zc, self.graph.info_columns());
        let mut word = vec![0u8; (k + self.rows.len()) * z];
        word[..k * z].copy_from_slice(info);

        // The four core rows without their parity columns.
        let mut sums = vec![vec![0u8; z]; 4];
        for (sum, row) in sums.iter_mut().zip(&self.rows) {
            for &(column, shift) in row.iter().filter(|(c, _)| *c < k) {
                add_rotated(sum, &word[column * z..][..z], shift);
            }
        }
        // Adding all four rows cancels the staircase and leaves the first parity column, which sits in
        // three of them. Two of its shifts are equal and cancel too; the odd one out remains.
        let first: Vec<usize> = self.rows[..4].iter().flatten().filter(|(c, _)| *c == k).map(|&(_, s)| s % z).collect();
        let odd = if first[0] == first[1] { first[2] } else if first[1] == first[2] { first[0] } else { first[1] };
        let mut total = vec![0u8; z];
        sums.iter().for_each(|sum| add_rotated(&mut total, sum, 0));
        add_rotated(&mut word[k * z..][..z], &total, (z - odd) % z);

        // Down the staircase: row r holds parity columns r and r + 1.
        for (r, row) in self.rows[..3].iter().enumerate() {
            let mut value = sums[r].clone();
            for &(column, shift) in row.iter().filter(|(c, _)| (k..=k + r).contains(c)) {
                add_rotated(&mut value, &word[column * z..][..z], shift);
            }
            word[(k + r + 1) * z..][..z].copy_from_slice(&value);
        }
        // Every further row adds one column of its own.
        for (r, row) in self.rows.iter().enumerate().skip(4) {
            let mut value = vec![0u8; z];
            for &(column, shift) in row.iter().filter(|(c, _)| *c < k + r) {
                add_rotated(&mut value, &word[column * z..][..z], shift);
            }
            word[(k + r) * z..][..z].copy_from_slice(&value);
        }
        word
    }
}

/// What rate matching needs to know about the allocation.
pub struct RateMatch {
    /// Coded bits available to the transport block, G.
    pub g: usize,
    pub qm: usize,
    /// Layers this transport block is mapped to.
    pub layers: usize,
    pub rv: usize,
    /// TBS_LBRM in bits, or None where the buffer is not limited.
    pub tbs_lbrm: Option<usize>,
    /// Coded bits that earlier slots took of a transport block spread over several, TS 38.212 §6.2.5: this one
    /// goes on after them.
    pub taken: usize,
}

/// Starting position k_0, Table 5.4.2.1-2.
fn k0(graph: BaseGraph, rv: usize, n_cb: usize, zc: usize) -> usize {
    let (numerators, denominator) = match graph {
        BaseGraph::One => ([0, 17, 33, 56], 66),
        BaseGraph::Two => ([0, 13, 25, 43], 50),
    };
    numerators[rv] * n_cb / (denominator * zc) * zc
}

/// A transport block to G coded bits: CRC, segmentation, LDPC, rate matching, concatenation.
pub fn encode_transport_block(payload: &[u8], code_rate: f64, rm: &RateMatch) -> Result<Vec<u8>, String> {
    let mut b = crate::crc::bits_of(payload);
    let a = b.len();
    let graph = BaseGraph::select(a, code_rate);
    transport_crc(a).attach(&mut b);

    let seg = Segmentation::new(b.len(), graph)?;
    let (zc, k, c) = (seg.zc, seg.zc * graph.info_columns(), seg.blocks);
    let n = graph.coded_columns() * zc;
    // N_ref = floor(TBS_LBRM / (C · R_LBRM)) with R_LBRM = 2/3.
    let n_cb = rm.tbs_lbrm.map_or(n, |lbrm| n.min(3 * lbrm / (2 * c)));
    let unit = rm.layers * rm.qm;
    if rm.g % unit != 0 || rm.g < c * unit {
        return Err(format!("{} coded bits cannot be shared among {c} code block(s) on {} layer(s)", rm.g, rm.layers));
    }

    let fillers = seg.k_prime - 2 * zc..k - 2 * zc;
    if n_cb <= fillers.end {
        return Err(format!("a buffer limited to {n_cb} bits holds no parity"));
    }
    if rm.taken > 0 && c > 1 {
        return Err(format!("a transport block over several slots has one code block, not {c}"));
    }
    let start = {
        // Bits ahead of a position that are no fillers, and back.
        let sent = n_cb - fillers.len();
        let before = |position: usize| position - fillers.end.min(position).saturating_sub(fillers.start);
        let at = (before(k0(graph, rm.rv, n_cb, zc)) + rm.taken) % sent;
        if at < fillers.start { at } else { at + fillers.len() }
    };
    let long = rm.g / unit % c;
    let sizes = (0..c).map(|r| unit * (rm.g / (unit * c) + usize::from(r >= c - long)));
    // Only columns the buffer reaches have to be computed.
    let farthest = rm.g.div_ceil(c) + unit + fillers.len();
    let used = if start + farthest >= n_cb { n_cb } else { start + farthest };
    let encoder = Encoder::new(graph, zc, used.max(fillers.end));

    let mut out = Vec::with_capacity(rm.g);
    let mut selected = Vec::new();
    for (r, e) in sizes.enumerate() {
        let mut block = Vec::with_capacity(k);
        if c == 1 {
            block.extend_from_slice(&b);
        } else {
            let size = seg.k_prime - CRC24B.len();
            block.extend_from_slice(&b[r * size..][..size]);
            CRC24B.attach(&mut block);
        }
        block.resize(k, 0);
        let word = encoder.encode(&block);
        let d = &word[2 * zc..];

        // Bit selection, §5.4.2.1: around the circular buffer from k_0, passing over the fillers.
        selected.clear();
        let mut position = start;
        while selected.len() < e {
            if fillers.contains(&position) {
                position = fillers.end;
            }
            let end = if position < fillers.start { fillers.start.min(n_cb) } else { n_cb };
            let take = (end - position).min(e - selected.len());
            selected.extend_from_slice(&d[position..position + take]);
            position = if position + take == n_cb { 0 } else { position + take };
        }
        // Bit interleaving, §5.4.2.2: written by row, read by column.
        let columns = e / rm.qm;
        out.extend((0..columns).flat_map(|j| (0..rm.qm).map(move |i| (i, j))).map(|(i, j)| selected[i * columns + j]));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(len: usize, seed: u32) -> Vec<u8> {
        crate::gold::Gold::new(seed).bits(len)
    }

    /// H · c = 0 for every lifting size of both graphs, so every set index and both core layouts.
    #[test]
    fn codewords_satisfy_the_parity_checks() {
        for graph in [BaseGraph::One, BaseGraph::Two] {
            for &zc in tables::ALL_LIFTING_SIZES.iter() {
                let zc = zc as usize;
                let encoder = Encoder::new(graph, zc, graph.coded_columns() * zc);
                let word = encoder.encode(&message(graph.info_columns() * zc, zc as u32));
                assert_eq!(word.len(), (graph.coded_columns() + 2) * zc);
                for row in &encoder.rows {
                    let mut syndrome = vec![0u8; zc];
                    row.iter().for_each(|&(column, shift)| add_rotated(&mut syndrome, &word[column * zc..][..zc], shift));
                    assert!(syndrome.iter().all(|&s| s == 0), "{graph:?} Zc {zc}");
                }
            }
        }
    }

    #[test]
    fn unneeded_parity_does_not_change_what_is_sent() {
        // A short output takes the shortcut, a long one does not; they start the same way.
        let payload: Vec<u8> = (0..400).map(|i| (i * 37 % 251) as u8).collect();
        let sent = |g: usize, rv: usize| {
            encode_transport_block(&payload, 0.5, &RateMatch { g, qm: 2, layers: 1, rv, tbs_lbrm: None, taken: 0 }).unwrap()
        };
        let deinterleave = |bits: Vec<u8>| -> Vec<u8> {
            (0..2).flat_map(|i| bits.iter().skip(i).step_by(2).copied().collect::<Vec<_>>()).collect()
        };
        for rv in 0..4 {
            let (short, long) = (deinterleave(sent(3400, rv)), deinterleave(sent(30000, rv)));
            assert_eq!(short[..], long[..3400], "rv {rv}");
        }
    }

    /// Slots that share a transport block read on where the one before stopped (TS 38.212 §6.2.5), so together they
    /// have what one long transmission has, around the buffer and over the filler bits included.
    #[test]
    fn slots_of_one_transport_block_continue_each_other() {
        let payload: Vec<u8> = (0..50).map(|i| (i * 91 % 253) as u8).collect();
        let sent = |g: usize, rv: usize, tbs_lbrm: Option<usize>, taken: usize| {
            let bits = encode_transport_block(&payload, 0.3, &RateMatch { g, qm: 4, layers: 1, rv, tbs_lbrm, taken }).unwrap();
            (0..4).flat_map(|i| bits.iter().skip(i).step_by(4).copied().collect::<Vec<_>>()).collect::<Vec<u8>>()
        };
        for tbs_lbrm in [None, Some(600)] {
            for rv in 0..4 {
                let slots: Vec<u8> = (0..8).flat_map(|n| sent(1000, rv, tbs_lbrm, 1000 * n)).collect();
                assert_eq!(slots, sent(8000, rv, tbs_lbrm, 0), "rv {rv}, limit {tbs_lbrm:?}");
            }
        }
    }

    #[test]
    fn code_blocks_share_the_bits_as_the_clause_says() {
        // G/(N_L·Q_m) = 25001 units over 3 blocks: 8333, 8334, 8334 (§5.4.2.1, the longer ones last).
        let payload = vec![0u8; 2670];
        let rm = RateMatch { g: 25001 * 2, qm: 2, layers: 1, rv: 0, tbs_lbrm: None, taken: 0 };
        assert_eq!(encode_transport_block(&payload, 0.5, &rm).unwrap().len(), 50002);
    }
}
