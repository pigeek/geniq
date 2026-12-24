//! Uplink control information, TS 38.212: its coding (§5.3.3, §6.3.1) and its share of a PUSCH (§6.2.7,
//! §6.3.2.4).

use crate::crc::{Crc, CRC11, CRC6};
use crate::fields::Result;
use crate::gold::Gold;
use crate::polar;

/// Coded "bits" for the placeholders x and y, which scrambling turns into a 1 and a copy of the bit before
/// (TS 38.211 §6.3.1.1).
pub const X: u8 = 2;
pub const Y: u8 = 3;

/// Table 5.3.3.3-1: the basis sequences M_{i,k}, k = 0 in the most significant of eleven bits.
const BASIS: [u16; 32] = [
    0b11000000001, 0b11100000011, 0b10010010111, 0b10110000101, 0b11110001001, 0b11001011101, 0b10101010111, 0b10011001101,
    0b11011001011, 0b10111010011, 0b10100111011, 0b11100110101, 0b10010101111, 0b11010101011, 0b10001101001, 0b11001111011,
    0b11101110010, 0b10011100100, 0b11011111000, 0b10000110000, 0b10100010001, 0b11010000011, 0b10001001101, 0b11101000111,
    0b11111011110, 0b11000111001, 0b10110100110, 0b11110101110, 0b10101110100, 0b10111111100, 0b11111111111, 0b10000000000,
];

/// The CRC each code block of `a` bits of UCI gets, §6.3.1.2; none where the small block codes are used.
fn crc(a: usize) -> Option<Crc> {
    match a {
        ..=11 => None,
        ..=19 => Some(CRC6),
        _ => Some(CRC11),
    }
}

/// One to eleven bits, §5.3.3.
fn small_block(c: &[u8], qm: usize) -> Vec<u8> {
    let filled = |bits: &[u8]| bits.iter().copied().chain(std::iter::repeat(X)).take(qm.max(bits.len())).collect::<Vec<u8>>();
    match *c {
        [c0] if qm == 1 => vec![c0],
        [c0] => filled(&[c0, Y]),
        [c0, c1] => {
            let code = [c0, c1, c0 ^ c1];
            if qm == 1 { code.to_vec() } else { (0..3).flat_map(|i| filled(&[code[2 * i % 3], code[(2 * i + 1) % 3]])).collect() }
        }
        _ => {
            let word = c.iter().enumerate().fold(0u16, |word, (k, &bit)| word | (bit as u16) << (10 - k));
            BASIS.iter().map(|row| ((row & word).count_ones() % 2) as u8).collect()
        }
    }
}

/// A field of UCI as `e` coded bits, §6.3.1.2 to §6.3.1.5.
pub fn encode(a: &[u8], e: usize, qm: usize) -> Result<Vec<u8>> {
    let Some(crc) = crc(a.len()) else {
        return Ok(small_block(a, qm).into_iter().cycle().take(e).collect());
    };
    let segments = if (a.len() >= 360 && e >= 1088) || a.len() >= 1013 { 2 } else { 1 };
    // §5.2.1: an odd number of bits is led by a zero.
    let mut padded = vec![0; a.len() % segments];
    padded.extend_from_slice(a);
    let mut coded = Vec::with_capacity(e);
    for block in padded.chunks(padded.len() / segments) {
        let mut block = block.to_vec();
        crc.attach(&mut block);
        coded.extend(polar::encode_uplink(&block, e / segments)?);
    }
    coded.resize(e, 0); // the odd bit of two segments, which the clauses leave without a value
    Ok(coded)
}

/// b̃ of TS 38.211 §6.3.1.1, §6.3.2.5.1 and §6.3.2.6.1: scrambled, with the placeholders resolved.
pub fn scramble(bits: &mut [u8], rnti: usize, n_id: usize) {
    let c = Gold::new(((rnti << 15) + n_id) as u32 & 0x7fff_ffff).bits(bits.len());
    for i in 0..bits.len() {
        bits[i] = match bits[i] {
            X => 1,
            Y => bits[i - 1],
            bit => bit ^ c[i],
        };
    }
}

/// A factor the clauses multiply sizes with, held in whole thousandths so that every ⌈⌉ is exact.
#[derive(Clone, Copy)]
pub struct Thousandths(u128);

impl Thousandths {
    pub fn new(value: f64) -> Result<Self> {
        let scaled = (value * 1000.0).round();
        if !(0.0..1e9).contains(&scaled) || (scaled - value * 1000.0).abs() > 1e-6 {
            return Err(format!("{value} is not a factor in thousandths"));
        }
        Ok(Thousandths(scaled as u128))
    }
}

/// What the sizes and places of UCI in a PUSCH depend on.
pub struct Layout {
    /// Resource elements for data by symbol of the PUSCH, M_sc^UL-SCH(l).
    pub elements: Vec<usize>,
    /// Which of those symbols have DM-RS.
    pub dmrs: Vec<bool>,
    /// First symbol of each hop.
    pub hops: Vec<usize>,
    /// Coded bits per resource element, N_L · Q_m.
    pub unit: usize,
    pub qm: usize,
    pub code_rate: f64,
    pub alpha: Thousandths,
    /// Σ K_r of the transport block, None without one.
    pub information_bits: Option<usize>,
    /// β_offset of HARQ-ACK, CSI part 1 and CSI part 2.
    pub beta: [Thousandths; 3],
    /// Slots that the transport block is spread over, N_s.
    pub slots: usize,
    /// Σ M_sc,nominal^UCI(l) of a repetition of type B with a transport block, which may have been cut since.
    pub nominal: Option<usize>,
}

impl Layout {
    /// M_sc^UCI(l): symbols with DM-RS have no UCI.
    fn for_uci(&self, l: usize) -> usize {
        if self.dmrs[l] { 0 } else { self.elements[l] }
    }

    fn sum(&self, symbols: std::ops::Range<usize>) -> usize {
        symbols.map(|l| self.for_uci(l)).sum()
    }

    /// l^(hop): the first symbol after the first run of DM-RS symbols of the hop.
    fn after_dmrs(&self, hop: usize) -> usize {
        let first = (self.hops[hop]..self.dmrs.len()).find(|&l| self.dmrs[l]).unwrap_or(self.dmrs.len());
        (first..self.dmrs.len()).find(|&l| !self.dmrs[l]).unwrap_or(self.dmrs.len())
    }

    /// l_CSI^(hop): the first symbol of the hop without DM-RS.
    fn without_dmrs(&self, hop: usize) -> usize {
        (self.hops[hop]..self.dmrs.len()).find(|&l| !self.dmrs[l]).unwrap_or(self.dmrs.len())
    }

    /// The first term of each minimum in §6.3.2.4: elements the field needs at its own code rate.
    fn wanted(&self, bits: usize, beta: Thousandths) -> usize {
        let coded = (bits + crc(bits).map_or(0, Crc::len)) as u128 * beta.0;
        let ceil = |numerator: u128, denominator: u128| numerator.div_ceil(denominator) as usize;
        match self.information_bits {
            Some(sum) => {
                let whole = self.nominal.unwrap_or_else(|| self.sum(0..self.elements.len()));
                ceil(coded * whole as u128, 1000 * (self.slots * sum) as u128)
            }
            // R is a multiple of 1/2048 in every MCS table.
            None => ceil(coded * 2048, 1000 * (self.code_rate * 2048.0).round() as u128 * self.qm as u128),
        }
    }

    /// ⌈α Σ M_sc^UCI(l)⌉ from a symbol on. A repetition of type B counts all it had before it was cut, and then
    /// takes no more than there is.
    fn limit(&self, from: usize) -> usize {
        let share = |elements: usize| (self.alpha.0 * elements as u128).div_ceil(1000) as usize;
        match self.nominal {
            Some(whole) => share(whole).min(self.sum(0..self.elements.len())),
            None => share(self.sum(from..self.elements.len())),
        }
    }

    /// Q'_ACK, §6.3.2.4.1.1 and §6.3.2.4.2.1.
    fn ack(&self, bits: usize) -> usize {
        self.wanted(bits, self.beta[0]).min(self.limit(self.after_dmrs(0)))
    }

    /// Q'_CSI-1 and Q'_CSI-2 for these numbers of bits, §6.3.2.4.1.2 to §6.3.2.4.2.3.
    fn csi(&self, [ack, first, second]: [usize; 3]) -> (usize, usize) {
        let all = self.sum(0..self.elements.len());
        // Part 1 keeps clear of the elements reserved for one or two HARQ-ACK bits, part 2 does not.
        let (clear_of_1, clear_of_2) = (self.ack(ack.max(2)), if ack > 2 { self.ack(ack) } else { 0 });
        let capped = |bits: usize, beta, room: usize| if bits > 0 { self.wanted(bits, beta).min(room) } else { 0 };
        if self.information_bits.is_some() {
            let limit = self.limit(0);
            let q1 = capped(first, self.beta[1], limit.saturating_sub(clear_of_1));
            (q1, capped(second, self.beta[2], limit.saturating_sub(clear_of_2 + q1)))
        } else if second > 0 {
            let q1 = capped(first, self.beta[1], all.saturating_sub(clear_of_1));
            (q1, all.saturating_sub(clear_of_2 + q1))
        } else {
            (if first > 0 { all.saturating_sub(clear_of_1) } else { 0 }, 0)
        }
    }

    /// Elements each field has in each hop: HARQ-ACK, the two parts of CSI, and those reserved, §6.2.7.
    fn shares(&self, bits: [usize; 3], [ack, first, second, reserved]: [usize; 4]) -> [Vec<usize>; 4] {
        let halves = |all: usize| vec![all / 2, all.div_ceil(2)];
        let Some(&middle) = self.hops.get(1) else {
            return [vec![ack], vec![first], vec![second], vec![reserved]];
        };
        if self.information_bits.is_some() {
            return [halves(ack), halves(first), halves(second), halves(reserved)];
        }
        let hops = [self.sum(0..middle), self.sum(middle..self.elements.len())];
        let split = |of_first: usize, all: usize| vec![of_first, all - of_first];
        let acks = split(if bits[0] > 0 { (ack / 2).min(self.sum(self.after_dmrs(0)..middle)) } else { 0 }, ack);
        let own = |hop: usize| if bits[0] > 2 { acks[hop] } else { 0 };
        if bits[2] == 0 {
            // There are two bits of HARQ-ACK at least, see `multiplex`.
            let of_first = hops[0].saturating_sub(acks[0]);
            return [acks.clone(), split(of_first.min(first), first), vec![0, 0], halves(reserved)];
        }
        let kept = if bits[0] > 2 { acks[0] } else { halves(reserved)[0] };
        let firsts = split((first / 2).min(hops[0].saturating_sub(kept)), first);
        let seconds = (0..2).map(|hop| hops[hop].saturating_sub(firsts[hop] + own(hop))).collect();
        [acks.clone(), firsts, seconds, halves(reserved)]
    }
}

/// `wanted` of the elements offered in a symbol: all of them, or evenly spaced ones.
fn spread(offered: &[usize], wanted: usize) -> Vec<usize> {
    let step = offered.len() / wanted.min(offered.len()).max(1);
    offered.iter().copied().step_by(step.max(1)).take(wanted).collect()
}

/// The codeword as it fills up. Elements are numbered within their symbol.
struct Codeword<'a> {
    layout: &'a Layout,
    /// Where each symbol's elements start.
    starts: Vec<usize>,
    /// Φ_l^UCI and Φ_l^UL-SCH: what is still free for control, and whether an element is still free for data.
    control: Vec<Vec<usize>>,
    data: Vec<Vec<bool>>,
    bits: Vec<u8>,
}

impl Codeword<'_> {
    /// Walks over the symbols of each hop and picks elements until its share is reached.
    fn pick(&self, shares: &[usize], first: impl Fn(usize) -> usize, offered: impl Fn(usize) -> Vec<usize>) -> Result<Vec<(usize, usize)>> {
        let mut picked = Vec::new();
        for (hop, &share) in shares.iter().enumerate() {
            let (mut l, mut left) = (first(hop), share);
            while left > 0 {
                if l >= self.layout.elements.len() {
                    return Err("the control information does not fit in the PUSCH".into());
                }
                let taken = spread(&offered(l), left);
                left -= taken.len();
                picked.extend(taken.into_iter().map(|i| (l, i)));
                l += 1;
            }
        }
        Ok(picked)
    }

    fn write(&mut self, places: &[(usize, usize)], coded: &[u8]) {
        let unit = self.layout.unit;
        for (&(l, i), group) in places.iter().zip(coded.chunks_exact(unit)) {
            self.bits[(self.starts[l] + i) * unit..][..unit].copy_from_slice(group);
        }
    }

    /// Code a field, write it, and take its elements from what is free.
    fn place(&mut self, field: &[u8], places: Vec<(usize, usize)>) -> Result<()> {
        self.write(&places, &encode(field, places.len() * self.layout.unit, self.layout.qm)?);
        for &(l, i) in &places {
            self.data[l][i] = false;
        }
        for (control, data) in self.control.iter_mut().zip(&self.data) {
            control.retain(|&i| data[i]);
        }
        Ok(())
    }
}

/// g of §6.2.7: HARQ-ACK, CSI part 1 and CSI part 2, empty where absent, around the transport block, whose
/// coded bits `transport_block` gives for the number of bits left to it.
///
/// With CSI part 1 alone and no transport block, HARQ-ACK has two bits or more, zeros if need be (§6.3.2.1.1):
/// nothing else would fill the elements reserved for them.
pub fn multiplex(layout: &Layout, fields: [&[u8]; 3], transport_block: impl FnOnce(usize) -> Result<Vec<u8>>) -> Result<Vec<u8>> {
    let [ack, first, second] = fields;
    let mut ack = ack.to_vec();
    if layout.information_bits.is_none() && !first.is_empty() && second.is_empty() {
        ack.resize(ack.len().max(2), 0);
    }
    let ack = ack.as_slice();
    let sizes = [ack, first, second].map(<[u8]>::len);
    let (q1, q2) = layout.csi(sizes);
    let q_ack = if ack.is_empty() { 0 } else { layout.ack(ack.len()) };
    let q_reserved = if ack.len() <= 2 { layout.ack(2) } else { 0 };
    let [acks, firsts, seconds, reserves] = layout.shares(sizes, [q_ack, q1, q2, q_reserved]);

    let symbols = 0..layout.elements.len();
    let total: usize = layout.elements.iter().sum();
    let mut word = Codeword {
        layout,
        starts: symbols.clone().map(|l| layout.elements[..l].iter().sum()).collect(),
        control: symbols.clone().map(|l| (0..layout.for_uci(l)).collect()).collect(),
        data: layout.elements.iter().map(|&n| vec![true; n]).collect(),
        bits: vec![0; total * layout.unit],
    };
    let (after, without) = (|hop| layout.after_dmrs(hop), |hop| layout.without_dmrs(hop));

    // Steps 1 and 2: reserve elements for up to two HARQ-ACK bits, or give more bits their own.
    let mut reserved = vec![Vec::new(); layout.elements.len()];
    for (l, i) in word.pick(&reserves, after, |l| word.control[l].clone())? {
        reserved[l].push(i);
    }
    if ack.len() > 2 {
        let places = word.pick(&acks, after, |l| word.control[l].clone())?;
        word.place(ack, places)?;
    }
    // Step 3: CSI.
    if !first.is_empty() {
        let clear = |l: usize| word.control[l].iter().copied().filter(|i| !reserved[l].contains(i)).collect();
        let places = word.pick(&firsts, without, clear)?;
        word.place(first, places)?;
    }
    if !second.is_empty() {
        let places = word.pick(&seconds, without, |l| word.control[l].clone())?;
        word.place(second, places)?;
    }
    // Step 4: the transport block takes the rest.
    if layout.information_bits.is_some() {
        let free = |l: usize| word.data[l].iter().enumerate().filter(|(_, &free)| free).map(move |(i, _)| (l, i));
        let places: Vec<(usize, usize)> = symbols.flat_map(free).collect();
        let coded = transport_block(places.len() * layout.unit)?;
        word.write(&places, &coded);
    }
    // Step 5: one or two HARQ-ACK bits go over whatever is on the reserved elements.
    if (1..=2).contains(&ack.len()) {
        let places = word.pick(&acks, after, |l| reserved[l].clone())?;
        word.write(&places, &encode(ack, places.len() * layout.unit, layout.qm)?);
    }
    Ok(word.bits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_blocks_follow_their_tables() {
        // Tables 5.3.3.1-1 and 5.3.3.2-1 for 16QAM and π/2-BPSK.
        assert_eq!(small_block(&[1], 4), [1, Y, X, X]);
        assert_eq!(small_block(&[1], 1), [1]);
        assert_eq!(small_block(&[1, 0], 4), [1, 0, X, X, 1, 1, X, X, 0, 1, X, X]);
        assert_eq!(small_block(&[1, 0], 1), [1, 0, 1]);
        // The last basis sequence is 1 for k = 0 alone, the one before it is all ones.
        let word = small_block(&[1, 1, 0], 2);
        assert_eq!((word.len(), word[30], word[31]), (32, 0, 1));
    }

    #[test]
    fn elements_are_spread_evenly() {
        let offered: Vec<usize> = (10..20).collect();
        assert_eq!(spread(&offered, 3), [10, 13, 16]);
        assert_eq!(spread(&offered, 10), offered);
        assert_eq!(spread(&offered, 99), offered);
        assert!(spread(&[], 4).is_empty());
    }
}
