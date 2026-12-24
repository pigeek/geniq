# Neural PDCCH region detector

A learned front end for the blind PDCCH harvest sweep. It reads the demodulated
resource grid as an image and proposes the areas most likely to carry a PDCCH,
confidence-ranked, so the decoder tries the hottest candidates first and stops at
a per-slot budget — with the exhaustive brute force still available as a fallback.
The CRC remains the sole arbiter of a real DCI; the detector only changes the
*order and extent* of the search, never what counts as a hit.

## Why

The harvest sweep (`pdcch::blind_search_parallel`) brute-forces every CORESET
hypothesis × start symbol × duration × mapping × AL × CCE × DCI size. Most
attempts point at empty resources. The ISAC goal is PDCCH → PDSCH → channel
estimation; the bits are discarded and the sensor tracks UEs across slots, so a
missed subframe is cheap. That makes a fast, occasionally-imperfect prioritiser a
good trade — exactly what a learned region detector provides.

## Pipeline (`rx/src/detector/`)

1. **`features.rs`** — `extract_features`: the first ≤3 OFDM symbols become a
   per-RB, band-normalised feature map with two physical channels: mean RE power,
   and DM-RS matched-filter energy against the cell's known DM-RS identity (the
   same signal `energy_locations` uses). Band normalisation makes it invariant to
   absolute receive power. Fully convolutional along RB ⇒ bandwidth-agnostic.
2. **`model.rs`** — a tiny per-RB sliding-window MLP (`Linear(28→16) → ReLU →
   Linear(16→1) → sigmoid`, ~480 params) predicting per-RB occupancy. Pure Rust,
   hand-rolled backprop + SGD, deterministic for a fixed seed, weights as JSON.
3. **`proposals.rs`** — pools the per-RB heatmap over each candidate's PRBs
   (`Coreset::candidate_prbs`) to score every `(start, duration, mapping, AL, CCE)`
   in the hypothesis space; returns them sorted by score. Aggregation level falls
   out of the pooling — no separate AL head.
4. **`pdcch::blind_search_guided`** — decodes proposals first (score order) under
   an attempt/time budget, reusing the existing `PdcchCtx`/`decode_candidate_ctx`
   and every gate (CRC, `plausible_rnti`, RNTI↔location, DCI-legality). With
   `fallback` it completes the exhaustive sweep if budget remains.

**Superset guarantee**: unlimited budget + fallback decodes every candidate
exactly once, so the hit set equals the exhaustive sweep's — the detector can only
reorder. `SearchMode::Exhaustive` (the default) bypasses the detector entirely, so
there is no regression when it is off.

## Pure Rust, without a framework

The net is dependency-free Rust, with its weights in JSON: no ML runtime and no
Python in the real-time loop. The model is tiny enough that this costs nothing and
keeps training and inference deterministic. A framework would touch only the inside
of `model.rs`.

## Data & tooling

- **Labels** come from generator ground truth via `rx/tools/dump_reference.py`
  (`_pdcch_ground_truth`: AL, CceIndex, full CORESET, candidate PRBs) — never from
  a decoder. `detector::dataset` reads the manifest through the existing
  `refvec` reader and pairs each DL grid with a per-RB occupancy target.
- **`train_detector`** — fits the model on one or more reference-vector dirs →
  `models/pdcch-detector.json` (regenerable; reproducible for a fixed `--seed`).
- **`eval_detector`** — band-coverage recall@K, search-space reduction, and
  guided-vs-brute attempts + true-RNTI recovery at recall/speed operating points.

## Measured on the full 1000-vector corpus

Validation: trained on 900 multi-UE vectors (18k DL slots, 4.9M per-RB samples,
17% positive; training BCE → 0.0001), evaluated on the 100 held-out vectors
(2000 slots, 7583 true PDCCHs), good SNR. The committed
`models/pdcch-detector.json` is then retrained on all 1000 vectors.

The guided search's recovery vs. the exhaustive baseline is a **budget knob**
(`GuidedSearchConfig.budget.max_attempts`). Measured true-RNTI recovery and
attempt reduction across the budget:

| budget (attempts/slot) | attempts vs brute | true-RNTI recovery (guided/brute) |
|---|---|---|
| 256  | **23.5× fewer** | 0.49 |
| 512  | 11.8× fewer | 0.63 |
| **1024** *(recall pt)* | **5.9× fewer** | **0.93** |
| 2048 | 2.9× fewer | 1.00 |
| 4096 | 1.5× fewer | 1.00 |

The tuned **recall operating point (budget 1024)** decodes **5.9× fewer
candidates while recovering 93% of what brute force recovers** — on realistic multi-UE traffic (up to 4 PDCCHs/slot, DCI
1_0 + 1_1, UE-specific scrambling, arrivals/departures). Budget 2048 recovers
100% at 2.9×. The **speed point (budget 256)** trades to 23.5× at 49%, relying on
the sensor's multi-slot tracking to pick up the rest.

Notes:

- The exhaustive baseline itself recovers only ~89.5% of the 7583 true PDCCHs,
  because the harvest search uses common-search-space scrambling (`n_id_data` =
  PCI, `n_RNTI` = 0) and cannot descramble UE-specific DCIs without deep
  acquisition — that gap is orthogonal to the detector.
- Earlier toy-corpus figures (4 single-UE fixtures) showed 100% at 11.8×; that was
  optimistic/over-fit. The 1000-vector numbers above are the ones to trust.
- `band-coverage recall@8` on the held-out set is 0.385 — a stringent top-8 metric
  (≈3.8 true PDCCHs/slot compete with ~6000 hypotheses); end-to-end recovery under
  a real budget is the meaningful figure.
- Improving the operating curve (deeper model, richer features, a learned AL head,
  or larger context window) is future work; the current shallow MLP already earns
  a ~6× reduction at the ≥90% bar.
