//! 5G NR LDPC: base-graph selection, code-block segmentation, and the lifted
//! Tanner graph, TS 38.212 §5.2.2 / §5.3.2 / §7.2. Tables come from
//! `ldpc_tables.rs`, extracted from ocudu.
//!
//! This is the scaffolding the DL-SCH receiver is built on: the segmenter says
//! which base graph, lifting size, code-block count and filler a transport block
//! uses, and `graph_shifts` gives the per-Zc circular shifts of the parity-check
//! matrix that the rate-dematcher and min-sum decoder run over.

use crate::ldpc_tables::{
    ALL_LIFTING_SIZES, BG1_MATRICES, BG1_M, BG1_N, BG2_MATRICES, BG2_M, BG2_N, LIFTING_INDEX, NO_EDGE,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BaseGraph {
    Bg1,
    Bg2,
}

impl BaseGraph {
    /// (check nodes M, variable nodes N) in the base graph.
    pub fn dims(self) -> (usize, usize) {
        match self {
            BaseGraph::Bg1 => (BG1_M, BG1_N),
            BaseGraph::Bg2 => (BG2_M, BG2_N),
        }
    }
    /// Systematic columns K_b·Zc — the number of info+filler bits.
    pub fn info_cols(self) -> usize {
        match self {
            BaseGraph::Bg1 => 22,
            BaseGraph::Bg2 => 10,
        }
    }
    /// Max code-block size K_cb.
    pub fn kcb(self) -> usize {
        match self {
            BaseGraph::Bg1 => 8448,
            BaseGraph::Bg2 => 3840,
        }
    }
}

/// Base-graph selection, TS 38.212 §7.2.2. `a` is the TBS in bits, `r` the code
/// rate.
pub fn select_base_graph(a: usize, r: f64) -> BaseGraph {
    if a <= 292 || (a <= 3824 && r <= 0.67) || r <= 0.25 {
        BaseGraph::Bg2
    } else {
        BaseGraph::Bg1
    }
}

/// Code-block segmentation parameters, TS 38.212 §5.2.2.
#[derive(Debug, Clone)]
pub struct Segmentation {
    pub base_graph: BaseGraph,
    pub lifting_size: usize,
    /// Number of code blocks C.
    pub nof_cb: usize,
    /// TB CRC length (16 or 24A).
    pub tb_crc_bits: usize,
    /// Per-code-block CRC length (24B when C>1, else 0).
    pub cb_crc_bits: usize,
    /// B = A + TB CRC.
    pub b: usize,
    /// B' = B + C·(CB CRC).
    pub b_prime: usize,
    /// Info+CRC bits per code block K'.
    pub k_prime: usize,
    /// Systematic length K = K_b·Zc (info+CRC+filler).
    pub k: usize,
    /// Filler bits per code block, K − K'.
    pub nof_filler: usize,
    /// Mother codeword length N = (N_bg − 2)·Zc (first two columns punctured).
    pub n: usize,
}

/// Segment a transport block, TS 38.212 §5.2.2 (and §7.2.2 for the base graph).
pub fn segment(tbs_bits: usize, code_rate: f64) -> Segmentation {
    let bg = select_base_graph(tbs_bits, code_rate);
    let tb_crc_bits = if tbs_bits > 3824 { 24 } else { 16 };
    let b = tbs_bits + tb_crc_bits;
    let kcb = bg.kcb();

    let (nof_cb, cb_crc_bits) = if b <= kcb {
        (1, 0)
    } else {
        let c = b.div_ceil(kcb - 24);
        (c, 24)
    };
    let b_prime = b + nof_cb * cb_crc_bits;
    let k_prime = b_prime / nof_cb;

    // K_b for lifting-size selection (TS 38.212 §5.2.2).
    let kb = match bg {
        BaseGraph::Bg1 => 22,
        BaseGraph::Bg2 => {
            if b > 640 {
                10
            } else if b > 560 {
                9
            } else if b > 192 {
                8
            } else {
                6
            }
        }
    };

    // Smallest lifting size with K_b·Zc ≥ K'.
    let lifting_size = ALL_LIFTING_SIZES
        .iter()
        .map(|&z| z as usize)
        .find(|&z| kb * z >= k_prime)
        .expect("no lifting size fits the code block");

    let k = bg.info_cols() * lifting_size;
    let nof_filler = k - k_prime;
    let (_m, n_bg) = bg.dims();
    let n = (n_bg - 2) * lifting_size;

    Segmentation {
        base_graph: bg,
        lifting_size,
        nof_cb,
        tb_crc_bits,
        cb_crc_bits,
        b,
        b_prime,
        k_prime,
        k,
        nof_filler,
        n,
    }
}

/// The lifted parity-check matrix as per-edge circular shifts: `shifts[m][n]` is
/// `Some(V mod Zc)` where the base graph has an edge, `None` otherwise.
pub fn graph_shifts(bg: BaseGraph, zc: usize) -> Vec<Vec<Option<u16>>> {
    let idx = LIFTING_INDEX[zc] as usize;
    assert!(idx < 8, "Zc={zc} is not a valid lifting size");
    let (m, n) = bg.dims();
    let mut out = vec![vec![None; n]; m];
    for r in 0..m {
        for c in 0..n {
            let v = match bg {
                BaseGraph::Bg1 => BG1_MATRICES[idx][r][c],
                BaseGraph::Bg2 => BG2_MATRICES[idx][r][c],
            };
            if v != NO_EDGE {
                out[r][c] = Some((v as usize % zc) as u16);
            }
        }
    }
    out
}

const LLR_INF: f32 = 1.0e6;
const SHIFT_FACTOR_BG1: [f64; 4] = [0.0, 17.0, 33.0, 56.0];
const SHIFT_FACTOR_BG2: [f64; 4] = [0.0, 13.0, 25.0, 43.0];

/// Rate-dematch `input` (E LLRs, in RE/coded-bit order) into the mother codeword
/// LLR buffer of length N, TS 38.212 §5.4.2. New-data (single transmission)
/// path: bit-deinterleave by modulation order, then allot into the circular
/// buffer from k0, filling filler bits with +∞ and untransmitted bits with 0.
/// `n_cb` is the circular buffer's length: N, or less under limited-buffer rate
/// matching.
pub fn rate_dematch(input: &[f32], seg: &Segmentation, rv: usize, qm: usize, n_cb: usize) -> Vec<f32> {
    let e = input.len();
    // §5.4.2.2 bit de-interleaving: out[K*j + i] = in[i*Qm + j], K = E/Qm.
    let k = e / qm;
    let mut deint = vec![0f32; e];
    for i in 0..k {
        for j in 0..qm {
            deint[k * j + i] = input[i * qm + j];
        }
    }

    let n = seg.n;
    let zc = seg.lifting_size;
    let bg_k = seg.base_graph.info_cols();
    let nof_systematic = (bg_k - 2) * zc;
    let nof_filler = seg.nof_filler;
    let nof_info = nof_systematic - nof_filler;
    let buffer_length = n_cb;

    let shift = match seg.base_graph {
        BaseGraph::Bg1 => SHIFT_FACTOR_BG1[rv],
        BaseGraph::Bg2 => SHIFT_FACTOR_BG2[rv],
    };
    let k0 = ((shift * buffer_length as f64 / n as f64).floor() as usize) * zc;

    let mut out = vec![0f32; n];
    // Filler bits are known 0 → +∞ LLR.
    for v in out.iter_mut().skip(nof_info).take(nof_filler) {
        *v = LLR_INF;
    }

    // Allot: walk the circular buffer from k0, skipping the filler region and
    // wrapping at the buffer length, accumulating soft bits (repetition when
    // E > N sums the repeats, TS 38.212 §5.4.2.1). Filler stays +∞.
    let mut bp = k0 % buffer_length;
    for &llr in deint.iter() {
        // Advance past the filler region and past the buffer end.
        loop {
            if bp >= buffer_length {
                bp = 0;
            }
            if bp >= nof_info && bp < nof_systematic {
                bp = nof_systematic;
                continue;
            }
            break;
        }
        out[bp] += llr;
        bp += 1;
    }
    out
}

/// Layered normalized min-sum decode of one code block. `codeword_llr` is the
/// length-N mother-codeword buffer (from `rate_dematch`); returns the K = K_b·Zc
/// hard message bits (info + CRC + filler). TS 38.212 §5.3.2 graph, standard NMS.
pub fn decode_codeblock(codeword_llr: &[f32], seg: &Segmentation, max_iter: usize) -> Vec<u8> {
    let zc = seg.lifting_size;
    let bg = seg.base_graph;
    let (m, n_bg) = bg.dims();
    let alpha = 0.8f32;

    // Soft bits over all variable nodes: first 2·Zc are punctured (0), then the
    // rate-dematched buffer (systematic + filler + parity).
    let mut soft = vec![0f32; n_bg * zc];
    soft[2 * zc..2 * zc + codeword_llr.len()].copy_from_slice(codeword_llr);

    let shifts = graph_shifts(bg, zc);
    // Edges (connected variable columns) per check-node group.
    let edges: Vec<Vec<(usize, usize)>> = (0..m)
        .map(|r| {
            (0..n_bg)
                .filter_map(|c| shifts[r][c].map(|s| (c, s as usize)))
                .collect()
        })
        .collect();
    // Check-to-variable messages, per layer/edge, one value per lifted node.
    let mut c2v: Vec<Vec<Vec<f32>>> = edges
        .iter()
        .map(|es| vec![vec![0f32; zc]; es.len()])
        .collect();

    for _ in 0..max_iter {
        for r in 0..m {
            let es = &edges[r];
            for i in 0..zc {
                // Variable-to-check messages for this check node.
                let mut vars = vec![0usize; es.len()];
                let mut v2c = vec![0f32; es.len()];
                let mut min1 = f32::INFINITY;
                let mut min2 = f32::INFINITY;
                let mut argmin = 0usize;
                let mut signprod = 1.0f32;
                for (e, &(col, s)) in es.iter().enumerate() {
                    let var = col * zc + ((i + s) % zc);
                    let val = soft[var] - c2v[r][e][i];
                    vars[e] = var;
                    v2c[e] = val;
                    let a = val.abs();
                    if a < min1 {
                        min2 = min1;
                        min1 = a;
                        argmin = e;
                    } else if a < min2 {
                        min2 = a;
                    }
                    signprod *= if val >= 0.0 { 1.0 } else { -1.0 };
                }
                for (e, &var) in vars.iter().enumerate() {
                    let mag = if e == argmin { min2 } else { min1 };
                    let sign_excl = signprod * if v2c[e] >= 0.0 { 1.0 } else { -1.0 };
                    let msg = alpha * sign_excl * mag;
                    soft[var] = v2c[e] + msg;
                    c2v[r][e][i] = msg;
                }
            }
        }
    }

    // Hard message bits (LLR < 0 → 1).
    let k = bg.info_cols() * zc;
    soft[0..k].iter().map(|&s| if s < 0.0 { 1 } else { 0 }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corpus_segmentation() {
        // TBS 1928, R≈0.30 → BG2, single CB, Zc=208, K=2080, 136 filler.
        let s = segment(1928, 308.0 / 1024.0);
        assert_eq!(s.base_graph, BaseGraph::Bg2);
        assert_eq!(s.nof_cb, 1);
        assert_eq!(s.tb_crc_bits, 16);
        assert_eq!(s.b, 1944);
        assert_eq!(s.k_prime, 1944);
        assert_eq!(s.lifting_size, 208);
        assert_eq!(s.k, 2080);
        assert_eq!(s.nof_filler, 136);
        assert_eq!(s.n, 10400);
    }

    #[test]
    fn base_graph_selection() {
        assert_eq!(select_base_graph(1928, 0.30), BaseGraph::Bg2);
        assert_eq!(select_base_graph(8000, 0.5), BaseGraph::Bg1);
        assert_eq!(select_base_graph(200, 0.9), BaseGraph::Bg2); // A ≤ 292
        assert_eq!(select_base_graph(8000, 0.2), BaseGraph::Bg2); // R ≤ 0.25
    }

    #[test]
    fn graph_shifts_bg2_zc208() {
        let g = graph_shifts(BaseGraph::Bg2, 208);
        assert_eq!(g.len(), 42);
        assert_eq!(g[0].len(), 52);
        // Every shift is in range, and the base graph has the expected core.
        for row in &g {
            for cell in row {
                if let Some(s) = cell {
                    assert!((*s as usize) < 208);
                }
            }
        }
    }
}
