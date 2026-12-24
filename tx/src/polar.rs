//! Polar coding, TS 38.212 §5.3.1, §5.4.1. The tables are the receiver crate's file; see `ldpc`.

use crate::polar_tables as tables;

/// ⌈log2 N⌉ for K information bits (CRC included) sent as E bits, §5.3.1.
fn exponent(k: usize, e: usize, n_max: u32) -> u32 {
    let ceil_log2 = |x: usize| x.next_power_of_two().trailing_zeros();
    let up = ceil_log2(e);
    // Take the smaller power when E barely exceeds it and the rate is low.
    let n1 = if 8 * e <= 9 << (up - 1) && 16 * k < 9 * e { up - 1 } else { up };
    n1.min(ceil_log2(8 * k)).min(n_max).max(5)
}

/// The K_max = 164 input interleaver, §5.3.1.1.
fn interleave(bits: &[u8]) -> Vec<u8> {
    let unused = tables::INTERLEAVER_PATTERN.len() - bits.len();
    let pattern = tables::INTERLEAVER_PATTERN.iter().map(|&p| p as usize);
    pattern.filter(|&p| p >= unused).map(|p| bits[p - unused]).collect()
}

/// Which input positions carry the `k` information and `parity` check bits, §5.4.1.1. True where they do.
fn information_set(k: usize, parity: usize, e: usize, n: u32) -> Vec<bool> {
    let size = 1usize << n;
    let interleaver = tables::blk_interleaver(n);
    let mut usable = vec![true; size];
    if e < size {
        if 16 * k <= 7 * e {
            // Punctured: the first N − E outputs are never sent.
            interleaver[..size - e].iter().for_each(|&j| usable[j as usize] = false);
            let limit = if 4 * e >= 3 * size { (3 * size - 2 * e).div_ceil(4) } else { (9 * size - 4 * e).div_ceil(16) };
            usable[..limit].fill(false);
        } else {
            interleaver[e..].iter().for_each(|&j| usable[j as usize] = false);
        }
    }
    let mut chosen = vec![false; size];
    let by_reliability = tables::mother_code(n).iter().rev().map(|&q| q as usize);
    by_reliability.filter(|&q| usable[q]).take(k + parity).for_each(|q| chosen[q] = true);
    chosen
}

/// Encode `bits` (CRC included) into `e` bits as PDCCH and PBCH do: interleaved input, no parity-check
/// bits, no output interleaver, N ≤ 512.
pub fn encode_downlink(bits: &[u8], e: usize) -> Vec<u8> {
    let (k, n) = (bits.len(), exponent(bits.len(), e, 9));
    let mut input = interleave(bits).into_iter();
    let places = information_set(k, 0, e, n);
    transform_and_match(places.iter().map(|&i| if i { input.next().unwrap_or(0) } else { 0 }).collect(), k, e)
}

/// Encode one code block of uplink control information (CRC included) into `e` bits, TS 38.212
/// §6.3.1.3.1 and §6.3.1.4.1: N ≤ 1024, three parity-check bits for 18 to 25 bits, output interleaved.
pub fn encode_uplink(bits: &[u8], e: usize) -> Result<Vec<u8>, String> {
    let k = bits.len();
    let parity = if (18..=25).contains(&k) { 3 } else { 0 };
    let by_weight = usize::from(parity > 0 && e + 3 > k + 192);
    let refused = || format!("{k} bits of control information do not fit in {e} coded bits");
    if k + parity > e {
        return Err(refused());
    }
    let n = exponent(k, e, 10);
    let places = information_set(k, parity, e, n);
    if places.iter().filter(|&&i| i).count() < k + parity {
        return Err(refused());
    }
    let checks = parity_set(&places, n, parity, by_weight);

    // §5.3.1.2: a five-bit shift register, turned once per input position, collects the information.
    let (mut input, mut register) = (bits.iter(), [0u8; 5]);
    let u = places.iter().enumerate().map(|(i, &used)| {
        register.rotate_left(1);
        if checks.contains(&i) {
            return register[0];
        }
        let bit = if used { input.next().copied().unwrap_or(0) } else { 0 };
        register[0] ^= bit;
        bit
    });
    let selected = transform_and_match(u.collect(), k, e);

    // §5.4.1.3: written into a triangle by rows, each one shorter than the last, and read by columns.
    let side = (1..).find(|t| t * (t + 1) / 2 >= e).unwrap_or(0);
    let start = |row: usize| row * side - row * row.saturating_sub(1) / 2;
    let cells = (0..side).flat_map(|column| (0..side - column).map(move |row| start(row) + column));
    Ok(cells.filter_map(|i| selected.get(i).copied()).collect())
}

/// Where parity-check bits go: the least reliable places, and the most reliable of lowest row weight.
fn parity_set(places: &[bool], n: u32, parity: usize, by_weight: usize) -> Vec<usize> {
    let ascending: Vec<usize> = tables::mother_code(n).iter().map(|&q| q as usize).filter(|&q| places[q]).collect();
    let mut checks = ascending[..parity - by_weight].to_vec();
    // Row j of G_N has 2^(ones in j) ones. Searched from the most reliable on, so that one wins a tie.
    let others = ascending[parity..].iter().rev().copied();
    checks.extend(others.min_by_key(|j| j.count_ones()).filter(|_| by_weight == 1));
    checks
}

/// u to the `e` bits that are sent, ahead of the output interleaver. `k` bits of u are information.
fn transform_and_match(mut d: Vec<u8>, k: usize, e: usize) -> Vec<u8> {
    let size = d.len();
    // d = u · G_N, with G_N the n-th Kronecker power of [[1, 0], [1, 1]].
    let mut half = 1;
    while half < size {
        for pair in d.chunks_mut(2 * half) {
            let (low, high) = pair.split_at_mut(half);
            low.iter_mut().zip(high).for_each(|(l, h)| *l ^= *h);
        }
        half *= 2;
    }
    // Sub-block interleaving and bit selection, §5.4.1.1 and §5.4.1.2.
    let y: Vec<u8> = tables::blk_interleaver(size.trailing_zeros()).iter().map(|&j| d[j as usize]).collect();
    if e >= size {
        y.iter().cycle().take(e).copied().collect()
    } else if 16 * k <= 7 * e {
        y[size - e..].to_vec()
    } else {
        y[..e].to_vec()
    }
}
