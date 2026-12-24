# Rust brute-force PDCCH/PDSCH decoder (`rx/`)

A pure-Rust blind decoder for 5G NR downlink control and shared channels, built
for **ISAC passive sensing**: recover other cells' DCIs and PDSCH transport
blocks from captured RF, without being told the RNTI or the search-space
configuration. It lives in `rx/` (a Cargo crate, `geniq-rx`) and is validated
stage by stage against ground truth produced by the Python/ocudu backend.

## Why "brute force" is tractable

The RNTI is not searched over 65536 values. TS 38.212 §7.3.2 masks the last 16
of a DCI's 24 CRC parity bits with the RNTI. So per candidate *location* we
polar-decode **once**, recompute the CRC over the payload, and read the RNTI off
as `received_crc XOR computed_crc` over those 16 bits. The search is therefore
over candidate **locations** — CORESET geometry, CCE-to-REG mapping, aggregation
level, CCE offset, and DCI size hypotheses — not over RNTIs. That is the whole
reason a real-time blind decoder is possible.

The existing Python receiver (`backend/src/geniq_backend/receiver/`) blind-
searches AL × CCE but always takes the RNTI as a *known input* (`DciDecoder`
unmasks with a given RNTI and returns pass/fail). RNTI recovery from the CRC is
the novel piece this decoder adds.

## Decisions

- **Pure Rust reimplementation** of the decode chain (OFDM, DMRS/channel est,
  polar decode + CRC-RNTI, scrambling, demap, LDPC), not FFI into ocudu — the
  end goal is a standalone real-time ISAC sensor. ocudu remains the spec-exact
  *transmitter* we validate against.
- **Full chain through the PDSCH transport block**, not just DCI.
- **Input is time-domain IQ.** Capture point is the **gNB RU**, not a UE: frame/
  symbol timing is known (the RU owns it), so there is **no blind PSS/SSS
  acquisition or CFO estimation**. The RU's own job — sample → remove CP → FFT →
  resource grid — is still implemented here (that is the OFDM front end); the
  frequency-domain grid is the interface into the brute-force decoder.
- **Operating point: FR1, 30 kHz SCS, 100 MHz / 273 RB, 4096-point FFT** (slot =
  0.5 ms). This is the real-time deadline the search must beat.

## Pipeline

```
IQ (time domain)
  └─ OFDM demod  (CP removal + FFT + subcarrier map)   ── "the RU"
      └─ resource grid (freq domain)
          └─ PDCCH blind search over candidate locations
              └─ polar decode + CRC → DCI bits + recovered RNTI
                  └─ DCI parse (1_0 / 1_1) → PDSCH config (RIV/TDRA/MCS/TBS)
                      └─ PDSCH decode (DMRS ch.est, equalize, descramble,
                         demap, LDPC) → transport block
```

## Validation strategy

`rx/tools/dump_reference.py` turns any waveform document into a **vector set**:
the IQ capture + sidecar, one `slot_NNN.grid` per generated slot (the *trans-
mitted* grid, complex64, symbol-major), and `manifest.json` carrying the ground
truth — recovered-against values: RNTIs, the FAPI DCI/PDSCH PDUs, and the
transport blocks actually encoded. Because ocudu's modulate/demodulate round
trip is exact up to the int16 quantisation of its modulator output (about −80 dB),
each Rust stage must reproduce the corresponding reference to that floor.

Run it from `backend/` with the extension on the path:

```bash
cd backend
PYTHONPATH=build/ext:src ./.venv/bin/python ../rx/tools/dump_reference.py \
    tests/fixtures/full-band-64qam-ssb-si.json --out /tmp/refvectors
```

Build + validate the Rust side:

```bash
cd rx
cargo build --release && cargo test --release
cargo run --release --bin validate_ofdm  -- <refvectors>   # OFDM vs ocudu grids
cargo run --release --bin bench_ofdm     -- <refvectors>   # front-end throughput
cargo run --release --bin validate_pdcch -- <corpus>       # decode at true candidate
cargo run --release --bin validate_blind -- <corpus>       # blind search + timing
```

The blind corpus is built with the domain layer, then dumped:

```bash
npx vite-node scripts/gen-blind-corpus.ts backend/tests/fixtures/blind-corpus.json 20 1
cd backend && PYTHONPATH=build/ext:src ./.venv/bin/python \
    ../rx/tools/dump_reference.py tests/fixtures/blind-corpus.json --out <corpus>
```

## Test corpus (random RNTIs)

The corpus of "many PDSCH with completely random C-RNTIs" is authored through
the TS domain layer (so it is exactly what the editor would export), then run
through the dumper. The one field that stamps a random C-RNTI everywhere it
matters is **`pdsch.params.rnti`** — the scheduling DCI's CRC, the PDSCH PDU and
the TX_Data all derive from it (see `src/domain/scheduling.ts`, `fapi.ts`).
The generator (`scripts/gen-blind-corpus.ts`) builds FDD all-DL frames off the
100 MHz carrier (273 RB / 30 kHz), each slot a non-interleaved CORESET + PDSCH,
AL rotating 1/2/4/8, PCI-keyed common-search-space scrambling (so a passive
sensor can derive it from PCI alone), no SSB (RU owns timing). The dumper adds
per-DCI ground truth — candidate PRBs (from ocudu's CCE→PRB), CORESET geometry,
payload, RNTI — used to *score* the blind result, never to drive it.

## Assumptions and limitations on the way to *fully blind* passive decoding

The objective is fully-blind passive decoding. The pipeline now runs the full
acquire-then-track sensor (SSB→MIB→SIB1 bootstrap, blind harvest, two-tier RNTI
DB, budget scheduler) and decodes both control and data end to end — but it does
so against a controlled corpus, and several things a real field sensor must
acquire or brute-force are still assumed. Terms: **[framing]** = implied by the
"gNB RU capture" premise; **[assume]** = relied on, spec-exact for the common
case; **[gap]** = a real un-implemented step.

### Support matrix (what is implemented and validated)

| Area | Supported | Not yet |
|------|-----------|---------|
| **OFDM** | CP removal + FFT → grid, exact round-trip vs ocudu | — |
| **SSB / MIB** | blind PBCH decode (polar K=56/E=864), CRC24C, 8/8 byte-exact | PSS/SSS PCI detection (PCI is framed in) |
| **CORESET#0 / SIB1** | 24-RB initial BWP resolved from MIB (§13 FR1 tables), interleaved L6/R2 n_shift=PCI, SI-RNTI PDCCH + PDSCH decoded fully blind, at any start RB | FR2 §13 tables; a carrier that does not start at Point A |
| **PDCCH mapping** | non-interleaved **and** interleaved (L=6, R=2) | — |
| **CORESET freq extent** | full-band **and** partial-band (`frequencyDomainResources` bitmap swept as a hypothesis) | blind *discovery* of an arbitrary UE bitmap (2⁴⁵) — bounded contiguous-block sweep only |
| **CORESET duration** | swept **{1, 2, 3}** symbols | — |
| **CORESET start symbol** | swept **{0, 1, 2}** | — |
| **Aggregation levels** | {1, 2, 4, 8}, AL-aligned scan | — |
| **DCI formats** | **1_0** (C-, SI- and P-RNTI layouts) **and 1_1** (layers and ports from its antenna-port field; both payload sizes swept) | 0_x uplink, 2_x |
| **RNTI recovery** | from CRC parity; §10.1 location cross-check (A_p × M swept) | — |
| **PDCCH DM-RS N_ID** | PCI default **and** blind recovery of an RRC override (correlation, `recover_pdcch_dmrs_id`) | — |
| **PDCCH data scrambling** | common `n_RNTI = 0` **and** UE-specific `n_RNTI = C-RNTI` (self-consistent brute force, `recover_data_rnti`) | cheap tracking of UE-specific-scrambled UEs (each needs its own brute force) |
| **Modulation** | QPSK / 16 / 64 / **256-QAM** (`qam.rs`), MCS tables 1 & 2 | — |
| **PDSCH coding** | 5G LDPC BG1 **and** BG2, multi-code-block, E>N repetition, limited buffer (TBS_LBRM), one or two codewords | the blind search assumes one codeword |
| **VRB-to-PRB** | non-interleaved **and** interleaved, with SIB1's own bundles or L = 2/4 on the common grid; whole or partial allocations | — |
| **DM-RS (PDSCH)** | types 1 and 2, single- and double-symbol, every port, mapping types A and B; positions from `dmrs-TypeA-Position` (MIB); `additionalPosition` implied by 1_0 and swept for 1_1 | the blind search assumes type 1, single-symbol |
| **Sensor** | acquire→track state machine, two-tier DB (Discovered→Confirmed), per-tier retirement, budget scheduler, ISAC size gate, rayon harvest | — |

### Assumptions relied on

- [framing] **Timing, numerology, bandwidth, DFT size, and PCI are known** — the
  RU-capture premise. No carrier scan, no PSS/SSS, no timing acquisition.
- [assume] **Scrambling identity N_ID = PCI**, n_RNTI = 0, n_SCID = 0. This is
  **spec-exact** for CORESET#0 and any common search space (TS 38.211 §7.4.1.3.1 /
  §7.3.2.3: `N_ID = pdcch-DMRS-ScramblingID` *if RRC-configured, else the PCI*).
  It is **not** exact for a UE-specific CORESET whose RRC config overrides it —
  see below.
- [assume] **Flat channel, LS per-RB estimate.** Noise is validated (SNR sweep to
  ~−6 dB); TS 38.901 fading is **not** tracked (no freq/time interpolation).

### Known gaps (real field-blind work)

- [gap] **No CFO / fractional-timing estimation** — assumed zero (the corpus has
  none; real RF does).
- [gap] **Blind discovery of an arbitrary partial-band CORESET bitmap** (2⁴⁵) is
  infeasible — the harvest decodes any given `frequencyDomainResources` and
  sweeps a bounded set; a UE-specific bitmap not in that set is missed. (The
  *decode* of partial-band, non-zero start symbol, and swept freq/start are all
  implemented — see the support matrix.)
- [gap] The PDCCH **data** scrambling `n_RNTI = C-RNTI` (UE-specific) **is** now
  resolved (`recover_data_rnti`, see below), but only as a deep-acquisition step:
  each UE costs a 16-bit brute force at its location, and there is no cheap
  tracking afterwards, so recall over a UE-specific-scrambled cell is bounded by
  how much deep acquisition you spend — an inherently costly regime.
- [gap] **PDSCH**: no HARQ combining across redundancy versions. The receiver rate-matches around the
  SSB it already knows; PT-RS, CSI-RS and RRC rate-match patterns it can skip when told, but cannot
  discover (they are RRC configuration). SIB1 needs none of this. **Multi-layer MIMO (≤ 4 layers, single
  codeword) is now supported** — see [`mimo-4t4r.md`](mimo-4t4r.md): blind rank
  discovery + per-RB channel-est + ZF layer separation, threaded into the sensor.
- [gap] A general **DM-RS energy / SNR presence pre-gate** before coherent decode
  exists (`energy.rs`) but is not yet wired into the harvest hot loop; today the
  all-zero-codeword rejection + CRC are the false-alarm backstop.

### Recovering an RRC-overridden scrambling identity (blind) — implemented

When a UE-specific CORESET configures `pdcch-DMRS-ScramblingID ≠ PCI`, the value
lives in RRC signalling a passive sensor never sees. It is nonetheless
**blindly recovered** (`pdcch.rs::recover_pdcch_dmrs_id`), because the **PDCCH
DM-RS is a known sequence** (a QPSK-modulated Gold sequence fixed by `N_ID` and
the known slot/symbol) that carries no payload — no chicken-and-egg with the RNTI:

1. For each candidate `N_ID` ∈ 0…65535, generate its DM-RS reference and
   correlate against the received DM-RS REs; metric = Σ over control-energy RBs of
   |Σ over the 3 DM-RS REs of y·conj(ref)|, over the CORESET symbols. The true
   `N_ID` makes a coherent peak (in-phase within each RB); wrong ones are √3-down.
   No polar decode — the metric is cheap (~190 ms for the full 16-bit sweep).
2. The identity is **semi-static** (per CORESET, not per slot), so the sensor
   tries PCI first and pays this sweep **once**, only when tracking sees control
   energy but promotes zero RNTIs (the tell that the id is wrong), then caches it
   — the acquire-then-track pattern used for RNTIs. Validated by `validate_dmrsid`
   (recovers a configured id from a real slot) and end to end in `validate_sensor`.

Caveat: the recovery correlates over the CORESET symbols (0-1 by default) and
needs enough DM-RS energy for a reliable peak.

### Resolving the PDCCH data scrambling (n_RNTI = C-RNTI) — implemented

The harder case is the PDCCH **data** scrambling for a UE-specific search space,
where `c_init = (n_RNTI·2¹⁶ + n_ID)` with `n_RNTI = C-RNTI` — the very value being
recovered. Descrambling needs the RNTI; the RNTI comes from decoding the
descrambled bits. It is resolved (`pdcch.rs::recover_data_rnti`) by a
**self-consistent brute force**:

- The channel estimate is computed once and shared across all 65536 `n_RNTI`
  hypotheses (`candidate_llrs`); per hypothesis only the descramble + polar decode
  re-run.
- A hypothesis is kept only if the RNTI its CRC parity yields **equals** the
  `n_RNTI` used to descramble. A wrong guess corrupts the LLRs so the 8-bit CRC
  gate rejects it (or, on the 2⁻⁸ chance it slips through, yields a different
  RNTI). Exactly the transmitted C-RNTI is self-consistent. `n_ID` is the DM-RS id
  recovered above. ~170 ms/location; `validate_datarnti` recovers 8/8.

Unlike the DM-RS id (semi-static, once per cell), this is **per-UE** and has no
cheap tracking afterwards, so the sensor runs it as a bounded deep-acquisition
step (`energy_locations` → `recover_data_rnti` at real control energy) and recall
over such a cell is limited by the acquisition budget spent. (The RNTI itself is
recovered from the CRC *parity*, which is independent of the data descramble — so
common-space and CORESET#0 decoding is exact regardless.)

**Bottom line:** the acquire-then-track sensor decodes the full SSB→MIB→SIB1→
UE-PDSCH chain fully blind on the corpus, keyed off PCI, and now also recovers an
RRC-overridden DM-RS scrambling id, resolves the UE-specific data-scrambling
`n_RNTI`, and decodes partial-band / non-zero-start CORESETs. The remaining
[gap]s — RF front-end acquisition (CFO/timing), fading, higher-layer PDSCH
features, and cheap tracking of UE-specific-scrambled cells — are the concrete
work toward a field-blind sensor.

## PDSCH decode, end to end

The full DL-SCH receiver, pure Rust, validated byte-for-byte against ocudu's
transport blocks:

- **LDPC tables** (`gen_ldpc_tables.py` → `ldpc_tables.rs`): BG1/BG2 shift
  matrices per lifting index, `Zc→index` map, 51 lifting sizes.
- **`ldpc.rs`**: base-graph selection (§7.2.2), segmentation (§5.2.2), lifted
  graph (`shift = V mod Zc`), rate-dematch (§5.4.2 — QPSK deinterleave, k0,
  filler=+∞, punctured/untransmitted=0), and a **layered normalized min-sum
  decoder** (α=0.8) over the lifted Tanner graph. Segmentation tested against the
  corpus (BG2, Zc 208, K 2080, 136 filler, N 10400).
- **`pdsch.rs`**: DM-RS type-1 (CDM group 0) channel estimate, equalize,
  descramble (c_init `(rnti<<15)+n_id`), QPSK demap → E soft bits → LDPC → CRC16.
- **`validate_pdsch`**: 20/20 transport blocks recovered, exact bytes.
- **`validate_e2e`**: the whole point — from IQ + PCI alone (no ground truth to
  the decoder), blind PDCCH → RNTI from CRC → DCI 1_0 parse → PDSCH decode →
  **20/20 transport blocks**. The PDSCH's own CRC is the final guardrail: a
  spurious PDCCH hit yields a wrong schedule whose PDSCH CRC fails, so it is
  dropped — collapsing the residual false-alarm rate to ~2⁻³².

**Scope note:** validated for the common real case — QPSK, single BG2 code block,
mapping type A, RV 0. Up to 4 spatial layers (single codeword) are supported via
the MIMO path (blind rank discovery + ZF, [`mimo-4t4r.md`](mimo-4t4r.md)). Higher
QAM soft-demap, BG1 / multi-code-block segmentation, and other RVs are the natural
extensions; the tables and segmenter already cover BG1 and multi-CB.

## Search-space hashing, guardrails, and noise

- **RNTI↔location (§10.1).** In a UE-specific search space the monitored CCEs are
  a function of the RNTI (`Y_{p,-1}=n_RNTI`). The corpus now plants each DCI where
  its RNTI hashes (`scripts/gen-blind-corpus.ts` via `src/domain/searchSpace.ts`),
  the editor validator warns on a mismatch (`validate.ts`), and the blind decoder
  (a) scans only AL-aligned CCEs and (b) post-checks the recovered RNTI against its
  hashed location. Effect (scenario A): candidates 424→173; spurious 17→0 with the
  *known* config, but 17→11 once the config is **swept** blindly (see below) —
  the PDSCH CRC is the real backstop.
- **Noise.** `dump_reference.py --snr-db` adds AWGN. Decode is 20/20 down to ~−6 dB
  wideband SNR, then degrades gracefully (17/20 @ −9, 11/20 @ −12). LLRs are
  unscaled hard-decision; noise-variance scaling + SCL would lower the floor.
- **DCI content legality.** `parse_dci_1_0` rejects an illegal format identifier,
  an out-of-range / off-BWP RIV, and reserved MCS/TDRA; `blind_search`
  (`check_dci_legality`) gates on it for 1_0-sized candidates *before* any PDSCH
  decode, so nonsensical CRC passes are dropped and never waste an LDPC decode.
  Measured false alarms per 20 slots, each guardrail alone: CRC-only 17 →
  DCI-legality 6 (~65% cut). The location hash is stronger *only when the config
  is known* (→0); swept blindly it is weaker (→11) — see the arithmetic below.
  Spurious at the *wrong* DCI size (the size-sweep scenarios) are not caught by a
  legality check — the right fix there is to search only real format sizes
  (1_0/1_1), not sweep.
- **Guardrails stack (cheapest→strongest):** AL-alignment → DCI-content legality
  → RNTI↔location hash → **PDSCH 24-bit CRC** (the one that decides).

### False-alarm arithmetic — why location beats legality, and the config caveat

When a spurious candidate passes the 8-bit CRC gate (2⁻⁸ per candidate), the
decoded payload+CRC bits are effectively random, so **the RNTI recovered from the
XOR is a ~uniform random 16-bit value**. Each cheap check then filters that random
RNTI/payload by a different number of bits:

- **RNTI↔location**: the random RNTI must hash (§10.1) to *exactly this CCE*.
  P ≈ M / ⌊N_CCE/L⌋ — for the corpus (M=1): 1/90 (AL1) … 1/11 (AL8), averaging
  ≈ 1/24, i.e. **~4.6 bits** of filtering.
- **DCI legality**: a random payload must pass the field ranges — identifier=1
  (½) · RIV valid (37401/65536) · MCS not reserved (29/32) ≈ 0.26, i.e.
  **~2 bits**.

Per candidate, with the *exact* config known, the location check is ~an order of
magnitude stronger (it *consumes the random RNTI itself*; legality only tests a
few field ranges). **But a blind sensor does not know the config and must sweep
it, which weakens the filter sharply.** Measured, scenario A (17 CRC-only
spurious / 20 slots):

| check | spurious |
|---|---|
| DCI-legality alone | 6 |
| location, **1 known config** (optimistic) | **0** |
| location, **swept 21 configs** (blind) | **11** |
| swept location + legality | 3 |

So the config-agnostic location filter drops only ~35% (17→11), not the
~100% the single-config number implied. `search_space` is now a
`Vec<SearchSpaceHypothesis>` swept over `A_p ∈ {39827,39829,39839}` × a plausible
`M` set; a hit is kept if it hashes under *any*. The definitive gate is the
**PDSCH decode** (24/16-bit CRC + all-zero-codeword rejection), which needs no
cell configuration — in the end-to-end run it confirms all 20 real DCIs and
rejects the 3 spurious survivors.

## Results (PCI-keyed corpus, 273 RB / 30 kHz, 20 slots, AL 1/2/4/8, random C-RNTI)

The pure-Rust chain — OFDM demod → DM-RS channel est → QPSK demap → Gold
descramble → polar rate-dematch + allocation-free SC decode → CRC24C — recovers
**every** DCI and its C-RNTI straight from the time-domain IQ. The RNTI is read
off the CRC (`received ⊕ recomputed`, low 16 bits), never supplied. The Rust
CCE→PRB mapping matches ocudu exactly (20/20).

Blind search (given only PCI + carrier params, sweeping duration × AL × every
CCE offset × DCI size) at **~7 µs / candidate**:

| Search breadth | candidates/slot | µs/slot | vs 0.5 ms budget |
|---|---|---|---|
| A: known duration+size, all CCE offsets, AL{1,2,4,8,16} | 424 | ~3000 | 6× over |
| B: + DCI size sweep (13 sizes) | 5512 | ~38000 | 77× over |
| C: + CORESET duration {1,2,3} | 16536 | ~115000 | 230× over |

**Real-time envelope.** A real monitored search space is ~40–50 candidates, not
424 — at 7 µs that is ~300 µs, inside the 500 µs slot on one core. Full
brute-force over *every* CCE offset is 6× over on one core but embarrassingly
parallel (fits on ~6 cores) or collapses to the search-space hashing. Sweeping
unknown DCI size and CORESET duration is what blows the budget (B, C); the DCI
1_0 size is computable from the BWP and duration has only three values, so both
are better pinned than swept.

**False-alarm floor.** Blind RNTI recovery gates on only the 8 *unmasked* CRC
bits, so each candidate has a 2⁻⁸ false-alarm probability (~1.6/slot over 424
candidates, matching the observed spurious counts). A C-RNTI-range filter barely
dents this. The real discriminator is **confirming the scheduled PDSCH's own
24-bit CRC**, which drops the joint false-alarm rate to ~2⁻³².

## Conventions to match (from the Python receiver)

- Grid is `(symbols, subcarriers)` per port, symbol-major.
- PDCCH: REG = 1 RB × 1 symbol; CCE = 6 REGs; DMRS at subcarriers 1,5,9; 9 data
  REs per REG → 108 QPSK bits per CCE at AL 1. Coded bits written symbol-major,
  ascending subcarrier. CCE→PRB via the three mappings (coreset0/non-interleaved/
  interleaved) — block interleavers, must match ocudu exactly.
- PDCCH descramble c_init = `(n_rnti << 16) + n_id`.
- PDSCH descramble c_init = `(rnti << 15) + (q << 14) + n_id`, q = 0.
- `tbs_lbrm` must be `tbs_lbrm_default` on both sides (TS 38.212 §5.4.2.1).
- OFDM: normal-CP lengths 9N/128, plus 2^µ·N/128 on the first symbol of each
  0.5 ms half-subframe (subframe-relative l = 0 or 7·2^µ). Demod scale 1/N.
```

## Acquire-then-track sensor

The single-frame blind decoder above became the *tracking* stage of a full
acquire-then-track passive sensor (`rx/src/sensor.rs`). Everything the sensor
knows about a cell is **learned**; the only inputs are the capturing radio's
framing (numerology, PCI, SSB geometry, slot timing) and the IQ.

### State machine (`acquire.rs`)

```
Acquiring{mib:✗ sib1:✗}  --blind PBCH/MIB-->  Acquiring{mib:✓ sib1:✗}
                         --SI-RNTI PDCCH--->   Tracking
```

- **MIB** (`ssb.rs`): the PBCH is decoded blind from a framed SS/PBCH block —
  §7.3.3.1 descramble → QPSK → polar (K=56, E=864) → §5.3.1.1 de-interleave →
  CRC24C → §7.1.2 de-scramble → G[] de-interleave → 24 MIB bits. Validated
  byte-exact (`validate_ssb`, 8/8 blocks).
- **Cell context** (`mib.rs`): the MIB's `controlResourceSetZero` /
  `searchSpaceZero` resolve to the CORESET#0 rectangle + Type0-PDCCH occasion via
  TS 38.213 Tables 13-1…13-6 / 13-11 (FR1), ported from ocudu.
- **SIB1** (`sib.rs`): recover the **SI-RNTI PDCCH** at the resolved CORESET#0
  (its own 24-RB initial DL BWP, interleaved with n_shift = PCI) — proof the cell
  is followable — then decode the SI PDSCH. Both are fully blind: the CORESET#0
  geometry, interleaving and PCI-derived scrambling all come from the decoded MIB.
  The editor now emits CORESET#0 the ocudu-faithful way, so the SI grant is a
  contiguous 24-RB allocation the DL-SCH receiver reads (309-byte SIB1 recovered).
- No detections are emitted while Acquiring (asserted in `validate_sensor`).

### Two-tier RNTI database (`rntidb.rs`)

A recovered RNTI enters the **Discovered** tier the moment a PDCCH CRC
descrambles by it (the 8-bit unmasked gate, ~2⁻⁸ false alarm). It is promoted to
**Confirmed** only when a PDSCH it scheduled passes its own CRC — the payload
backstop the gate cannot give. Retirement is per-tier: a short silence window for
the speculative Discovered tier (40 slots), a long one for Confirmed (200). This
is the whole design's point: the Confirmed tier is the trustworthy output.

### DCI 1_1

`dci.rs` parses format 1_1 alongside 1_0 (`dci_1_1_size`, `parse_dci_1_1`,
`Dci11Layout` — config-dependent field widths, defaults matching the corpus:
single BWP, 1 codeword, DM-RS type1/maxLen1, TCI present → 55 bits at 273 RB).
The corpus mixes 1_0 and 1_1 in distinct locations; the harvest sweeps both
payload sizes and the sensor parses by recovered length.

### Budget & scheduling (`scheduler.rs`)

Sampling and decoding are decoupled: a slot arrives every 0.5 ms and its decode
must fit a 0.5 ms budget on average (it may lag in wall-clock). `plan_slot`
spends the budget **track-first** (every known RNTI at its hashed locations —
cheap, highest-value) then **harvest** (the blind AL-aligned sweep) with what
remains, reporting truncation. PDSCH (LDPC) decode dominates cost, so the number
attempted per slot is capped (`max_pdsch_decodes_per_slot`): Confirmed RNTIs
first, then the largest new (ISAC-worthy) allocations; the ISAC size gate skips
small new grants from decode entirely — the configurable guardrail.

### Corpus as compact recipes

Raw IQ for a long multi-UE vector is ~1 GB, so the corpus stores ~80-byte
**recipes** (generator + seed + params); `rx/tools/regenerate_vector.py` expands
one to IQ + manifest on demand (`scripts/gen-multi-ue-corpus.ts` →
`dump_reference.py`). `scripts/gen-corpus-index.ts` writes 1000 randomized
recipes; identical seeds reproduce identical bytes.

### Results (`validate_sensor`, 40-slot vector, 30 UEs)

- Acquire → Tracking at slot 0 (blind MIB + SI-RNTI PDCCH).
- **96.7 % recall** of transmitted UE C-RNTIs.
- Confirmed tier **100 % precision** — the 10 large ISAC-worthy UEs, zero
  spurious; 124 8-bit-gate false alarms sit parked and unpromoted in Discovered.
- `profile_sensor`: the uncapped full sweep is ~170 ms/slot (the recall
  reference, ~340× over budget); the scheduler's capped plan (track-first +
  bounded harvest + ≤8 PDSCH/slot) fits the 0.5 ms budget while the corpus
  rotation still recovers UEs across slots. `blind_search_parallel` fans the
  independent (duration × mapping) hypotheses across rayon.

### Limitations

The comprehensive audit (support matrix + assumptions + gaps) is the
§"Assumptions and limitations" section above.
Sensor-specific notes:

- The budget model separates the cheap PDCCH scan cost from the expensive PDSCH
  decode; the per-slot real-time claim rests on the capped plan, not the full
  sweep.
- The SI-RNTI PDSCH uses **interleaved VRB-to-PRB** (TS 38.211 §7.3.1.6 Case 4,
  L=2): editor emits it, ocudu generates it, `pdsch.rs::vrb_to_prb_interleaved`
  reads the codeword back in VRB order — the full SIB1 transport block decodes.
