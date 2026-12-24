# 4T/4R MIMO

How several layers are sent, passed through a spatial channel and separated again: up to four layers on as many transmit ports, a
4x4 channel, and `rx/src/mimo.rs`, which estimates the channel and recovers the transport block without being told the
number of layers. `backend/tests/test_tx_to_rx.py` runs the whole chain. Finding PDCCHs works as without MIMO.

## The one insight that makes it blind-friendly

A passive receiver never needs the TX **precoding matrix W**. The DM-RS is
precoded with the *same* W as the data, so estimating from the DM-RS yields the
**effective channel `H_eff = H·W`** directly (an `N_rx × N_layers` matrix per
RB). The receiver equalizes with `H_eff` and separates layers with no knowledge
of `H` or `W` — it only needs the **rank** (number of layers), which it reads off
**which DM-RS ports are present**. So MIMO reception adds channel-estimation and
equalization work, but no new "recover the secret" search.

## What there is

- **TX → channel → RX:** multi-layer precoded PDSCH generation
  (identity precoding, `pdsch` binding takes `nof_layers`), the `MimoChannel`
  spatial channel, and the `rx/src/mimo.rs` receiver (per-RB DM-RS channel
  estimation → zero-forcing → layer demap → shared codeword tail). `validate_mimo`
  decodes ranks 1–4 **byte-exact** through a random 4×4 channel.
- **Blind, in the sensor:** `decode_pdsch_mimo_blind` discovers the rank
  by CRC sweep (never from signalling), recomputing TBS per hypothesis. Threaded
  into the sensor: `SlotInputs` carries the RX-antenna set, PDCCH/SSB/SIB1 decode
  on `grids[0]`, the PDSCH decode goes MIMO when `nof_rx > 1`. A 2-layer 4×4 MIMO
  multi-UE corpus runs the full acquire-then-track loop at 100 % recall / 100 %
  precision.
- **Validation and profiling:**
  - **SNR sweep:** rank-3 through a 4×4 channel decodes down to **≈ −6 dB** SNR
    (ZF + LDPC + 4-RX diversity); below the cliff it fails *cleanly* — the blind
    rank sweep never returns a wrong rank (the 24-bit CRC guards it).
  - **Frequency-selective channel:** `MimoChannel.tdl` builds a TS 38.901 TDL
    `H(f)` per subcarrier (reusing the verified `fading.py` tap tables). The
    receiver's per-RB channel estimate tracks it — byte-exact on TDL-C to a
    2000 ns delay spread (the frequency-domain model is ISI-free beyond the CP).
  - **Profiling** (`validate_mimo` reports it): the MIMO-specific channel-est +
    ZF is **sub-millisecond**; LDPC dominates (~430 µs/iteration for a 640-byte
    TB at this MCS). The blind rank sweep costs ~50 ms only because wrong-rank
    hypotheses run LDPC to `max_iter`; a **tracked** RNTI (rank cached) pays one
    LDPC pass. Same budget levers as SISO: cache rank per RNTI, early LDPC
    termination, per-slot decode cap.

**Not built:** MMSE, because the SNR
sweep shows ZF is robust to ≈ −6 dB with a clean failure mode, so MMSE is *not*
the bottleneck at this operating point — left as a refinement, not implemented.
Spatial correlation (TS 38.901 §7.3) is still i.i.d.; frequency selectivity is
now modelled, spatial correlation is the remaining channel refinement.

## Limits of the blind search

- **Single codeword, ≤ 4 layers.** NR maps up to 4 layers to one codeword; 5–8
  layers use a second codeword (TS 38.211 §7.3.1.3).
- **No closed-loop precoding feedback** (PMI/CSI/SRS): a passive sensor sends
  nothing back. The TX precoder is whatever the generator chose; the receiver
  estimates `H_eff` and never needs it.
- **DM-RS type 1, single/double-symbol as needed for 4 ports.** Not type 2.
- PDCCH, SSB and SIB1 are on a single port.

When it is told the configuration, `rx/src/mimo.rs` takes up to 8 layers in two codewords, and every port of both DM-RS types.
