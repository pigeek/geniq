# System Information (SIB) — Design

Goal: **spec-accurate, no shortcuts.**

## Concept

Unlike SSB (a raw physical signal with a fixed time/frequency footprint), **SIBs are
scheduled DL data**: every SIB transmission is a **PDCCH (SI-RNTI, DCI 1_0) + PDSCH**
pair. What is fixed is *when it may appear* (a periodic window / occasion), not the grid
cell. So SIBs are built from the existing PDCCH→PDSCH primitives, tagged as system
information, and projected onto qualifying slots.

Dependency chain: **SSB → MIB (`pdcch-ConfigSIB1`) → SIB1 → `si-SchedulingInfo` → SI messages (other SIBs)**.

## Fixed vs flexible

| | Period | Fixed | Flexible |
|---|---|---|---|
| SIB1 | 20 ms | Type0-PDCCH occasions from CORESET#0 / SS#0 (TS 38.213 §13) | PDSCH allocation via DCI |
| Other SIBs | `si-Periodicity` (80 ms … 5120 ms) | SI-window (run of slots), TS 38.331 §5.2.2.3.2 | PDCCH occasion + PDSCH within window |

Real networks keep SI **deterministic** (same place each occurrence). So the tool models
each SIB as **fixed placement within its window, cloned every period**, with a per-occurrence override.

## Data model (`waveform.si`)

```
Placement    = { startSymbol; numSymbols; startRb; numRb }        // reused
SibContent   = { sib: "SIB1"|"SIB2"|…; dataHex: string }
SiTemplate   = {
  slotOffsetInWindow: number
  pdcch: { placement; aggregationLevel; coresetDuration }
  pdsch: { placement?; mcs; mcsTable }          // auto-sized from payload if placement omitted
}
Sib1Config   = { enabled; periodicityMs:20; coreset0Index; searchSpace0Index;
                 content; template; overrides?: Record<occ, SiTemplate> }
SiMessage    = { id; index; sibs: SibContent[]; siPeriodicityFrames; siWindowLengthSlots;
                 template; overrides? }
SiConfig     = { sib1: Sib1Config; messages: SiMessage[] }
```

`template` is the source of truth; `overrides[k]` is the escape hatch (beam sweep / collision).

## Derivation (spec-accurate)

**SI messages (TS 38.331 §5.2.2.3.2).** `slotsPerFrame = 10·2^µ`. Windows are consecutive,
non-overlapping, length `w` slots, repeating every `T` frames:
```
windowStartInPeriod(n) = (n-1)·w                    // n 1-based
occasionSlotInPeriod(m) = windowStartInPeriod(m.index) + m.template.slotOffsetInWindow
absolute(period k)      = k·(T·slotsPerFrame) + occasionSlotInPeriod(m)
```
Validation: `Σ w ≤ T·slotsPerFrame`.

**SIB1 / Type0-PDCCH (TS 38.213 §13).** From `searchSpaceZero` → (O, #SS sets/slot, M,
first-symbol) [Table 13-11 FR1 pattern 1, 13-12..13-15A for FR2 patterns], and
`controlResourceSetZero` → (mux pattern, N_RB, N_symb, offset) [Tables 13-1..13-10A by
{SSB SCS, PDCCH SCS}]. Occasion (mux pattern 1):
```
n0 = (O·2^µ + ⌊i·M⌋) mod N_slot,frame^µ            // i = SSB index
SFN_C: (SFN mod 2) per ⌊(O·2^µ + ⌊i·M⌋)/N_slot,frame^µ⌋
firstSymbol from table (for 2 SS sets/slot: 0 for even i, and N_symb_coreset or 7 for odd i)
```
Patterns 2/3 (FR2) put SIB1 beside its SSB: the PDSCH in the symbols of the SSB, the PDCCH where Tables 13-13 to
13-15A say, which for two of eight beams at {240, 120} kHz is the slot before (K0 = 1). The DCI then indexes default
time allocation table B or C. The dialog offers the rows of `controlResourceSetZero` and `searchSpaceZero` that apply
to the carrier and its SSB (`coreset0.ts`). The document keeps the resolved values, and the validator refuses any that
no row has.

**CORESET#0 as the initial DL BWP (ocudu-faithful).** CORESET#0 is not dropped across the
full carrier — it is a real `N_RB`-wide (e.g. 24 RB) region at CRB `ssb.startRb − rbOffset`,
modelled as a synthetic initial DL BWP (`coreset0Bwp`, id `si-coreset0`), exactly as ocudu's
scheduler does (`coreset0_bwp_cfg.crbs = get_coreset0_crbs(...)`). SIB1's PDCCH and PDSCH live
inside it, so the DCI 1_0 FD-RA is sized over `N_RB^CORESET0`, the PDCCH uses the interleaved
CCE-REG mapping (L=6, R=2) with n_shift = PCI, and BWPStart/BWPSize resolve to the CORESET#0
band. This BWP is scoped to the SI builders only — adding it to the shared BWP set would widen
every UE's DCI 1_1 bandwidth-part-indicator field. SIB1 is transmitted in the second
of the two slots a device monitors, **n0+1**, not n0 (ocudu's *"use (n0 + 1) slot to avoid collisions
between SSB and SIB1"*). At 480 kHz that is n0+4 and at 960 kHz n0+8. And its PDSCH sits in
the symbols after the CORESET, so it never shares REs with the SSB.

The author can choose other symbols for it (`template.pdsch.symbols`), but only rows of the default time allocation
table, because a device that reads SIB1 knows no other (TS 38.214 §5.1.2.1.1). Some rows begin before the CORESET ends.
The PDSCH then goes around the PDCCH that schedules it (TS 38.214 §5.1.4), and around nothing else in CORESET 0.

**Beam sweeping:** one occasion per transmitted SSB beam → `i` ranges over active SSB
indices; produces N occurrences/period (one per beam).

## What SIB1 says

`waveform.si.sib1.settings` decides. With it, SIB1 is **written from the waveform** (`sib1.ts`), and the author gives only what
the waveform does not have: the PLMN, tracking area and cell identity, the lowest level, paging, the preamble's power and
which RedCap devices are kept out. Without it, `content.dataHex` is sent as it is. Documents from before have no
`settings`, so theirs stays as it was.

- `asn1.ts` is an encoder for the unaligned packed rules (ITU-T X.691), with the types as data. `sib1Types.ts` has those of SIB1
  from TS 38.331 v17.18, with every extension that geniq fills in. A value outside its type is an error with the field's name.
- `sib1.ts` puts the values in. `builtSib1(wf)` gives the bytes, the message as text, and what SIB1 **cannot say** of this
  waveform. An error leaves the bytes empty. Such errors are the waveform's own (`validateWaveform`).
- The bytes are derived, like everything in `fapi`: the document has the settings, and `txData` the bytes.
- **Search spaces** are those of the waveform's PDCCHs, by their type: 1 for random access, 2 for paging, 2A for early paging, 0A for SI messages,
  0 and 0B with format 4_0 for broadcast. For the rest there is one on the first symbol of every slot. Their numbers count over
  all bandwidth parts of the cell, so RedCap's part gets others where both have the same.
- **Paging** is announced where the waveform has it: `firstPDCCH-MonitoringOccasionOfPO` counts the places of the search space
  from the start of the paging frame, without those in the uplink (TS 38.304 §7.1). It is left out where the default places do.
- **RedCap** devices get their initial bandwidth parts, their random access, whether half duplex is allowed, and who is barred. Where they share
  occasions and sequences with normal devices, `featureCombinationPreamblesList` splits the preambles: normal devices have those
  before RedCap's, from a multiple of four on.
- **The band** is the narrowest one of `bands.ts` that has the carrier, unless the author names one.

`withRoomForSib1` gives the PDSCH what SIB1 needs, the MCS first (up to 9, the last with QPSK) and then blocks, after every
change in the editor. A document that is opened is left as it is.

ocudu's RRC decoder checks it (`test_sib1_contents.py`): it reads SIB1 of every test signal and of a sweep over all settings
(`tests/fixtures/tables/sib1.json`), and each field has to be the one that was meant. In `test_tx_to_rx.py` it reads what the
blind receiver found in the samples.

The contents of SI messages are given as bytes (GAP-54).

## Materialize → edit → override

1. Qualifying slot appears (manual or bulk-add) → `siInstancesForSlot` matches an occasion.
2. Auto-materialize a linked **PDCCH(SI-RNTI, DCI 1_0) + PDSCH** from `template` (no modal).
3. Later occurrences clone the same template (identical placement).
4. Editing an instance updates `template` (all move together); **Detach** writes `overrides[k]`.

If a computed occasion lands on a UL/guard slot (TDD), shift to next DL slot in window or flag.

## Rendering / UX

- **Grid:** SI PDSCH labeled `SIB1` / `SI#n (SIB2,3)`; DCI shows **SI-RNTI 0xFFFF, format 1_0**.
- **Timeline:** each window a highlighted band across its slots; occasion slot carries the pair.
- **Tree:** "System Information" group → SIB1, then SI messages (expand → SIBs, period/window, template).
- **Dialog:** SSB-style; SIB1 section + editable SI-message list.

## Bulk-add slots

`+ ▾` menu: +1 slot · +N slots · +1 frame (10 ms) · +1 TDD period · Fill to 1 SI period.
Waveform length becomes declared (N slots / ms / frames, shown in header). Timeline gets
frame/SFN markers, jump-to-slot, and thumbnail virtualization at scale.
