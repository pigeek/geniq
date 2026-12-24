//! MIMO PDSCH receiver (up to 8 layers and two codewords).
//!
//! The transmit ports are identity-precoded (one layer per port), so a blind
//! receiver never needs the precoder: it estimates the effective channel `H·W`
//! straight from the multi-port DM-RS (`PdschCfg::channel`) and separates the
//! layers by zero-forcing.

use num_complex::Complex32;

use crate::ofdm::Grid;
use crate::pdsch::{codeword_to_tb, PdschCfg};

/// Decode a PDSCH of one codeword from `grids` (one per RX antenna), one layer
/// per DM-RS port of `cfg`.
pub fn decode_pdsch_mimo(grids: &[Grid], cfg: &PdschCfg, n_slot: u32, max_iter: usize) -> Option<Vec<u8>> {
    if cfg.dmrs_ports.len() == 1 {
        return crate::pdsch::decode_pdsch(grids.first()?, cfg, n_slot, max_iter);
    }
    decode_codewords(grids, cfg, n_slot, max_iter).into_iter().next()?
}

/// Every codeword of a PDSCH, `None` for one whose CRC fails: zero-forces the
/// layers at every data RE, undoes the layer mapping, and runs the codeword
/// receive tail on each. Empty when `cfg` describes nothing that can be received
/// with these antennas.
pub fn decode_codewords(grids: &[Grid], cfg: &PdschCfg, n_slot: u32, max_iter: usize) -> Vec<Option<Vec<u8>>> {
    decode_codewords_among(grids, cfg, &[], n_slot, max_iter)
}

/// The same with PDSCHs of other devices on some of the resource blocks (MU-MIMO). Their layers are
/// estimated from their DM-RS and forced to zero like those of the PDSCH itself, so there have to be
/// antennas for all of them.
pub fn decode_codewords_among(
    grids: &[Grid],
    cfg: &PdschCfg,
    others: &[PdschCfg],
    n_slot: u32,
    max_iter: usize,
) -> Vec<Option<Vec<u8>>> {
    let nof_layers = cfg.dmrs_ports.len();
    // TS 38.211 §7.3.1.3: a second codeword from five layers on, eight at most.
    if grids.len() < nof_layers || nof_layers > 8 || (nof_layers > 4) != cfg.second_codeword.is_some() {
        return vec![];
    }
    // Of every PDSCH, this one first: the channel by receive antenna, as `PdschCfg::channel` has it.
    let all: Vec<&PdschCfg> = std::iter::once(cfg).chain(others).collect();
    let estimate = |cfg: &PdschCfg| grids.iter().map(|g| cfg.channel(g, n_slot)).collect::<Option<Vec<_>>>();
    let Some(channels) = all.iter().map(|&cfg| estimate(cfg)).collect::<Option<Vec<_>>>() else {
        return vec![];
    };
    // Which PDSCHs are on a symbol, and per resource block of this one [rx * layers + layer] of them all.
    let present = |sym: usize| -> Vec<bool> {
        all.iter().map(|c| (c.start_symbol..c.start_symbol + c.nof_symbols).contains(&sym)).collect()
    };
    let matrices = |present: &[bool]| -> Vec<Vec<Complex32>> {
        let on_block = |crb: usize| -> Vec<(usize, usize)> {
            let place = |(n, c): (usize, &&PdschCfg)| c.crbs.iter().position(|&own| own == crb).map(|i| (n, i));
            all.iter().enumerate().filter(|(n, _)| present[*n]).filter_map(place).collect()
        };
        let matrix = |&crb: &usize| {
            let on_block = on_block(crb);
            let row = |rx: usize| {
                let channels = &channels;
                let all = &all;
                on_block.clone().into_iter().flat_map(move |(n, i)| {
                    let layers = all[n].dmrs_ports.len();
                    channels[n][rx][i * layers..(i + 1) * layers].iter().copied()
                })
            };
            (0..grids.len()).flat_map(row).collect()
        };
        cfg.crbs.iter().map(matrix).collect()
    };
    let mut on_air = present(cfg.start_symbol);
    let mut chan = matrices(&on_air);

    // The co-scheduled layers are the innermost codeword index, and the first
    // codeword has the smaller half of them (Table 7.3.1.3-1).
    let first = if cfg.second_codeword.is_some() { nof_layers / 2 } else { nof_layers };
    let mut syms = [Vec::new(), Vec::new()];
    let mut y = vec![Complex32::new(0.0, 0.0); grids.len()];
    let mut current = cfg.start_symbol;
    for (sym, i, k) in cfg.data_res() {
        if sym != current {
            current = sym;
            if present(sym) != on_air {
                on_air = present(sym);
                chan = matrices(&on_air);
            }
        }
        for (yr, grid) in y.iter_mut().zip(grids) {
            *yr = grid.get(sym, k);
        }
        let columns = chan[i].len() / grids.len();
        if columns > grids.len() {
            return vec![];
        }
        let Some(x) = zero_force(&chan[i], &y, grids.len(), columns) else {
            return vec![];
        };
        syms[0].extend_from_slice(&x[..first]);
        syms[1].extend_from_slice(&x[first..nof_layers]);
    }

    let layers = [first, nof_layers - first];
    let codewords = if cfg.second_codeword.is_some() { 2 } else { 1 };
    syms.into_iter()
        .zip(layers)
        .take(codewords)
        .enumerate()
        .map(|(q, (syms, layers))| codeword_to_tb(syms, cfg, q as u32, layers, max_iter))
        .collect()
}

/// Blindly discover the layer count and decode: a MIMO transmission's rank is
/// not known a priori (a passive sensor need not read the DCI antenna-port
/// field), so try each rank 1..=`max_ranks` and let the PDSCH CRC decide. The
/// transport block size scales with the layers, so `make_cfg(rank)` supplies the
/// `PdschCfg` — including the rank's ports and TBS — for each hypothesis. Returns the `(rank, transport_block)` that checks out.
pub fn decode_pdsch_mimo_blind(
    grids: &[Grid],
    make_cfg: impl Fn(usize) -> PdschCfg,
    n_slot: u32,
    max_ranks: usize,
    max_iter: usize,
) -> Option<(usize, Vec<u8>)> {
    for rank in 1..=max_ranks.min(grids.len()) {
        if let Some(tb) = decode_pdsch_mimo(grids, &make_cfg(rank), n_slot, max_iter) {
            return Some((rank, tb));
        }
    }
    None
}

/// Zero-forcing layer separation at one RE: solve `(Hᴴ H) x = Hᴴ y` for the
/// `nof_layers`-vector `x`, where `H` is `nof_rx × nof_layers` (row-major).
fn zero_force(h: &[Complex32], y: &[Complex32], nof_rx: usize, l: usize) -> Option<Vec<Complex32>> {
    // A = Hᴴ H (l×l), b = Hᴴ y (l).
    let mut a = vec![Complex32::new(0.0, 0.0); l * l];
    let mut b = vec![Complex32::new(0.0, 0.0); l];
    for i in 0..l {
        for j in 0..l {
            let mut acc = Complex32::new(0.0, 0.0);
            for rx in 0..nof_rx {
                acc += h[rx * l + i].conj() * h[rx * l + j];
            }
            a[i * l + j] = acc;
        }
        let mut acc = Complex32::new(0.0, 0.0);
        for rx in 0..nof_rx {
            acc += h[rx * l + i].conj() * y[rx];
        }
        b[i] = acc;
    }
    solve(&mut a, &mut b, l)
}

/// Solve the `l×l` complex system `A x = b` (Gaussian elimination with partial
/// pivoting). Returns `None` if `A` is singular.
fn solve(a: &mut [Complex32], b: &mut [Complex32], l: usize) -> Option<Vec<Complex32>> {
    for col in 0..l {
        // Pivot: the largest-magnitude entry in this column at or below the row.
        let mut piv = col;
        let mut best = a[col * l + col].norm();
        for row in (col + 1)..l {
            let m = a[row * l + col].norm();
            if m > best {
                best = m;
                piv = row;
            }
        }
        if best < 1e-12 {
            return None;
        }
        if piv != col {
            for c in 0..l {
                a.swap(col * l + c, piv * l + c);
            }
            b.swap(col, piv);
        }
        let d = a[col * l + col];
        for row in 0..l {
            if row == col {
                continue;
            }
            let factor = a[row * l + col] / d;
            for c in col..l {
                let v = a[col * l + c];
                a[row * l + c] -= factor * v;
            }
            let vb = b[col];
            b[row] -= factor * vb;
        }
    }
    Some((0..l).map(|i| b[i] / a[i * l + i]).collect())
}
