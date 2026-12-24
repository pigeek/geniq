# Developing geniq

How the code is laid out, how to test a change, and the rules it follows. The [README](../README.md) says what geniq is.

## Principles

1. **The specification decides what geniq supports**: 3GPP's, and O-RAN's for the fronthaul. A refusal by ocudu says something
   about ocudu. Every restriction in the editor or a generator cites its clause; one without is a mistake.
2. **Every difference from ocudu is recorded** in [ocudu-deviations.md](conformance/ocudu-deviations.md), with its clause, the
   reason, what checks geniq instead, and a test that pins what ocudu does. An unexplained mismatch looks just like a bug. What we
   have not built yet goes in [known-gaps.md](conformance/known-gaps.md).
3. **The reference is independent.** `backend/src/geniq_reference` is written from the clauses, in plain Python, and shares no code
   with ocudu or with `tx/`. Where ocudu follows the specification, the reference has to match it, which is what earns it trust
   where ocudu cannot check it.
4. **Nothing is dropped silently.** A setting changes the signal as specified, or is refused, or is reported as missing. "Not
   allowed by the specification", "not built yet" and "ocudu cannot do this" are different statements.
5. **No skipped tests.** What a test needs is installed, or the run fails.

When sources disagree, the text of the specification settles it.

## Commands

```bash
npm install
npm run dev       # builds the generator, then http://localhost:5173 (add -- --host for other devices)
npm run build     # the static site, in dist/
npm run check     # before every commit: tests what the change can have broken, seconds for a cosmetic one
npm test          # vitest: the rules of the specification, and running the generator in workers
npm run lint      # oxlint
npm run fixtures  # writes backend/tests/fixtures again, with the real serializer
npx tsc -b        # types. NOT `tsc --noEmit`: the root tsconfig has "files": [], so that checks nothing
```

`npm run wasm` compiles `tx/` to `src/generator/geniq_tx.wasm`, which is not in git. `dev`, `build` and `test` run it first, so they
need Rust. `rust-toolchain.toml` names the version.

`npm run check` tests the signal (`tx/`, `rx/`, `backend/`) only if it can be another one: if the FAPI documents that the editor
exports for `backend/tests/fixtures` changed, or the sources of those three did. That needs the setup in
[backend/README.md](../backend/README.md). `backend/tests/passed.json` says for which documents and sources the tests passed last:
commit it, and never write it by hand. A new feature needs a fixture that has it, or nothing tests its signal.

After a change of the FAPI's fields:

```bash
(cd backend && PYTHONPATH=src ./.venv/bin/python -m geniq_backend.fapi.schema > ../tx/src/fapi.signature)
```

Every push to `main` that passes is published: see "Hosting" in [browser-generator.md](design/browser-generator.md).

## Architecture

Strict split between **domain logic** (`src/domain`, pure, framework-free, spec-accurate) and
**UI** (`src/components`) wired through a single reducer store (`src/state/store.tsx`).

### Domain (`src/domain/`) — the source of truth
- `nr.ts` — 5G NR fundamentals: numerology µ↔SCS, slots/frame, symbols/slot, frequency range → spacings and bandwidth→N_RB, one or two TDD patterns → the format of each slot (`slotFormat`: downlink symbols first, uplink last, flexible between; whole flexible slots come before the uplink ones).
- `carrier.ts` — the **common RB grid**: Point A, `offsetToCarrier`, CRB↔absolute frequency, and
  bandwidth parts (`Bwp`, `locationAndBandwidth` RIV per TS 38.213 §12 and its inverse).
- `types.ts` — `Waveform` (`config` + `slots` + `coresets` + `ssb` + `si`), `Slot`, `ChannelAllocation`, the channel catalog, `channelDef`, and `drawOrder`/`channelZ` (draw/rate-match priority: PDCCH & reference signals paint **over** PDSCH).
- `channelParams.ts` — per-channel editable parameter schemas (incl. the `hex` payload kind),
  bucketed into UI `group`s that mirror the FAPI PDU layout. 3GPP ranges are frequently
  conditional, so specs carry `maxFor`/`minFor`/`optionsFor`/`visibleFor` hooks resolved
  against the allocation's *current* params via `resolveSpec()` — encode the real dependency
  rather than a loose superset.
- `constraints.ts` — where a channel may legally sit: `symbolWindow` (a link keeps out of the other's symbols; flexible ones are open to both), size/granularity rules, `clampAllocation`, and `resolveAllocation` (channel-specific sizing + clamp; used by BOTH the store on commit AND the grid drag preview so drag is WYSIWYG). What a pulled edge or a move does to an RBG bitmap is `dragged`, and whether a channel has edges to pull at is `resizable`.
- `scheduling.ts` — PDCCH sizing (CCE→REG→RB), TBS (TS 38.214 §5.1.3.2 with the real table + quantization), rate-matched capacity/effective code rate, TBS_LBRM, RIV/SLIV and the default time allocation tables.
- `coresets.ts` — the waveform's CORESETs (`waveform.coresets`). A PDCCH names one with `coresetId` and has a **copy** of its place and
  settings, which is what the other modules read; the list always wins (`inCoreset`, `resolveCoresets`). A recipe's PDCCHs, and those of
  documents before 2.1, describe their CORESET themselves, and `withCoresets` makes the list. Change a CORESET in the list, never in a PDCCH.
  CORESET#0 (`CORESET_0`) is never in the list: `coreset0In` derives it from the MIB, once for each bandwidth part that has all of it.
  Ask `allCoresets(waveform)` for what a PDCCH can be in. A new waveform has none, and none is ever made silently: the author adds them.
  No two have the same number (`freeNumbers`), though different devices could: in the editor nobody could tell them apart. Documents
  that have it are renumbered.
- `grants.ts` — which PDCCH schedules which PDSCH or PUSCH. `scheduledBy` is a name, and slots are copied with their
  names, so it means the nearest PDCCH of that name in the same slot or before. Always ask `grantLinks(slots)`.
  What a channel is shown under is `pdcchInSlot`: a test model's PDCCH schedules nothing, but its PDSCHs still belong to it.
- `repetition.ts` — which PUSCHs carry the same transport block (repetition types A and B, one block over several slots).
  Each transmission is an allocation of its own; `occasion` counts them. Size and UCI come from `nominalRepetition()`,
  not from what is left after a cut.
- `rbSets.ts` — the uplink of shared spectrum (`config.sharedSpectrum`): RB sets, guard bands and interlaces. An interlaced
  channel is stored as whole RB sets and sent on every fifth or tenth block of them: ask `allocatedPrbs`.
- `channelAccess.ts` — how a device gets hold of a shared channel: the cyclic prefix extended before an uplink channel
  (TS 38.211 §5.3.1, `prefixExtension`) and the DCI tables that ask for it. A parameter that only some cells know has `onlyIn` in its spec:
  pass the config to `resolveSpec`, and expect the parameter to be missing.
- `dci.ts` — the DCIs of every format (TS 38.212 §7.3.1), and their size alignment. 2_x and 3_x are written out as bits. What RRC told a device is **derived
  from all its grants in the waveform**, so a payload needs `context.slots` and one grant can change another's bits.
- `mbs.ts` — multicast and broadcast: which RNTI is for whom, and the common frequency resource that such a PDSCH counts
  from instead of its bandwidth part (`inCfr`). Ask `knowsCsiRs` and `knowsReservedResources` what a PDSCH goes around.
- `redcap.ts` — devices with less bandwidth on the same carrier (`config.redCap`), and with them **which bandwidth parts a device
  has**. A DCI's sizes, the indicator in it and TBS_LBRM follow from the list of its own device: ask `bwpsFor(config, bwps, channel, pdcch)`,
  never count `waveform.bwps`. RedCap devices can have an initial part of their own (`isRedCapInitial`), and a part of
  theirs an SSB of its own (`redCap.ssbs`): `ssbsKnownTo` says which SSBs a PDSCH goes around.
- `turnaround.ts` — what a device sends too close to what it receives: any device in TDD, half-duplex RedCap ones in FDD.
- `dmrs.ts` — antenna-port tables (TS 38.212 §7.3.1.2.2) and what follows from the chosen row; `vrb.ts` — VRB-to-PRB mapping and RBGs (TS 38.211 §7.3.1.6); `scrambling.ts` — identities and what they fall back to.
- `pusch.ts` — what a PUSCH's parameters resolve to: antenna-port tables (TS 38.212 §7.3.1.1.2), codebook
  sizes and coherence, PT-RS ports, UCI shares (§6.3.2.4), hops. Precoder *values* are only in `tx/` and the
  reference; the editor needs their number.
- `pucch.ts` — the same for a PUCCH: symbols and RBs of each format, DM-RS symbols, how many devices fit on one RB, and
  how many RBs a device would use for its UCI (TS 38.213 §9.2.3).
- `srs.ts` — the same for an SRS: bandwidth, hops, comb and cyclic shift per port (TS 38.211 §6.4.1.4). `cSrs` and
  `numSymbols` decide its size on the grid, the place gives its frequency shift and the slot its periodic offset.
- `coreset0.ts` — TS 38.213 Tables 13-1 to 13-10A (13-1A and 13-4A in shared spectrum) and 13-13 to 13-15A: which CORESET#0 a MIB can point to, and where SIB1's
  PDCCH is when it goes beside its SSB (patterns 2 and 3; it can be in the slot before the PDSCH).
- `ssb.ts` — SSB timing (TS 38.213 §4.1): case A–G candidate symbols, L_max, half-frame burst, `ssbOccurrencesForSlot`. SSB is a fixed **overlay**, not a scheduled channel.
  In shared spectrum several candidates are places for one SSB. Ask `ssbSpansForSlot(…, "assumed")` for where a device expects one, and leave it out for what is sent.
  There can be SSBs at several frequencies: go through `cellSsbs(config, ssb)`, and use `waveform.ssb` only for the cell's own.
- `prach.ts` — PRACH occasions, **derived** from prach-ConfigurationIndex (`prachTables.ts` has TS 38.211 Tables
  6.3.3.2-2 to -4 in full) and, in TDD, from which of them devices may use (TS 38.213 §8.1). A preamble has a subcarrier
  spacing and symbols of its own and may span slots, so it is never a rectangle of the grid: times are exact, in κ·T_c.
  RedCap devices can have settings of their own: go through `prachSetups(waveform)`, not `waveform.prach`.
  Each occasion can have another preamble (`preambles`, by slot and occasion): ask `preambleOf` or `preamblesSent`, never `preambleIndex`.
- `power.ts` — power resolution. Every per-channel power parameter is an EPRE *ratio*;
  `WaveformConfig.ssbPowerDbm` (ss-PBCH-BlockPower) is the single absolute anchor everything
  resolves against. Sum powers in the linear domain via `sumDbm`, never by adding dB.
- `csirs.ts`, `prs.ts` — which elements CSI-RS (Table 7.4.1.5.3-1, TRS and ZP included) and PRS use.
  Collisions with them are decided per element, not per rectangle.
- `sharing.ts` — several devices on the same blocks (MU-MIMO): what two PDSCHs or PUSCHs that overlap have to agree on. Each has
  transmit ports of its own (`firstTxPort`); in the generators that offset is applied in one place, not by the channels.
- `lteCrs.ts` — the reference signals of an LTE carrier on the same frequencies (`config.lteCrs`), which a C-RNTI PDSCH is
  mapped around. They also move DM-RS, so read DM-RS symbols from a slot that went through `withDmrsPlaced`. LTE is never sent.
- `rateMatch.ts` — blocks that devices were told to keep free (`config.rateMatchPatterns`, "Reserved blocks" in the palette), always or
  when their DCI says so. Two channels on the same blocks are no collision there: ask `reservedBlocks`, and `avoidsCoreset` for a CORESET.
- `occupancy.ts` — the RBs a channel really occupies (interleaving, type 0, CORESET bitmaps, SIB1 in CORESET#0). Draw and sum power from this, never from `startRb`/`numRb`.
- `reMap.ts` — **resource-element level** occupancy: real comb/CDM patterns for PDSCH/PUSCH
  DMRS (type 1/2, mapping A/B position tables, double-symbol), PT-RS, CSI-RS (Table
  7.4.1.5.3-1 structure), SRS, PRS (staggered comb), PDCCH DMRS, and the SSB's PSS/SSS/PBCH.
  Only *non-data* REs are enumerated — data is whatever is left in the rectangle.
- `fapi.ts` — **FAPI-shaped** projection: cell config plus per-slot DL_TTI/UL_TTI/TX_Data
  PDUs. FAPI field names and structure (so the mapping to real FAPI is 1:1) but readable
  values, not packed numeric enums. Its real job is **expansion**: SSB, SI and PRACH
  occasions become concrete PDUs with explicit SFN+slot, so the generator never reimplements
  §4.1 / §13 / §6.3.3.
- `sib1.ts` — what SIB1 says, written from the waveform and `si.sib1.settings` (`builtSib1`; null if the author gives bytes instead).
  `asn1.ts` encodes, `sib1Types.ts` has the types and `bands.ts` the bands. What a device learns from SIB1 has to get there: add its
  field, and ocudu's decoder checks it (`test_sib1_contents.py`). The projection and the validator go through `withBuiltSib1`, and
  the store keeps SIB1's PDSCH large enough with `withRoomForSib1`.
- `serialize.ts` — the waveform document. One versioned JSON file with two sections:
  `waveform` (authored config, lossless, what import reads) and `fapi` (derived, what the
  generator consumes). **`fapi` is a cache, never an input** — import ignores and re-derives
  it, and a test asserts re-deriving reproduces it exactly, so they cannot drift.
- `recipe.ts` — a waveform from a description of its slots, through the same `resolveAllocation` path as
  hand-authored channels. Decodable signals for tests are recipes in `fixtures.ts`.
- `defaults.ts` — what a new waveform starts with. Whatever is turned on has to be valid as it is, on every carrier: `defaults.test.ts` turns
  everything on for each spacing, bandwidth and duplex mode and expects no errors. Defaults that depend on the carrier go here.
- `retune.ts` — the same waveform at another carrier frequency (`retuned`; ask `whyNotAt` first). The store uses it to change the
  waveform's frequency and the Generate dialog for one run at another. Channels stay where they are; what the specification ties to the
  frequency follows. A setting that depends on the frequency has to be adapted here.
- `presets.ts` — the FR1 test models (TS 38.141-1 §4.9.2) and downlink reference channels (TS 38.101-1 Annex A.3) as
  recipes for any carrier. `presets.test.ts` holds them to the standards' tables; what a standard leaves open goes in
  `notes`. Test models carry PN23 bits without coding (`pn23Start`, `sendsTestBits`): no TBS, no DCI, nothing to decode.
- `validate.ts` — **configuration** validation, organised by the FAPI P7 PDU each finding maps
  to (`DL_TTI.request/PDSCH`, `TX_Data.request`, …), with error/warning severity and a
  `generatable` rollup. Deliberately *not* signal analysis: EVM/PAPR/spectrum/decode need
  generated samples, and geniq does not measure them.
- `si.ts` — System Information (SIB1 + SI messages). SIBs are **scheduled** PDCCH(SI-RNTI, DCI 1_0)+PDSCH, derived (not stored) via `siInstancesForSlot`. Occasions per TS 38.213 §13 (`n0` formula, mux patterns 1/2/3, beam sweep), windows per TS 38.331 §5.2.2.3.2. See `docs/design/system-information.md`.

### State (`src/state/store.tsx`)
Context + `useReducer`. One `Waveform` at a time. Actions cover slots (incl. `ADD_SLOTS` bulk),
allocations (add/update/remove with clamp + PDCCH→PDSCH binding + cascade delete), `SET_SSB`,
`SET_SI`, `SET_CORESETS`, brush, and selection. `resolveAllocation` runs on every add/update so stored
allocations are always legal.

`saved.ts` keeps waveforms in the browser (IndexedDB), by name, as documents without `fapi`. In the store, `saved` is what is there of
the open waveform, and `kept` what is there or in a file: if the waveform is another object than `kept`, closing it asks first.
A waveform is opened on the start page only (new, standard, saved or imported); in the editor it can be saved, exported and generated.

### UI (`src/components/`)
`WaveformEditor` = 3 collapsible/resizable panes: left palette (`ChannelTree`) · center
(`ResourceGrid` canvas + `SlotTimeline`) · right (`SlotInspector`). `AllocationProperties`
renders the two-column property grid + DCI. `SlotInspector` ("Contents") shows what the slot has: the CORESETs used there
(`usedCoresets`), in each its PDCCHs, and under a PDCCH what it schedules. SIB1 and SI messages are such pairs too
(`SiPair`), without a ✕, and never one thing of their own. The palette lists every CORESET one can add to, Contents only those in use.
CORESETs are added in the slot section of the palette and nowhere else, and each has a dialog of its own. PRACH is set under "General", and
`PrachNode` in Contents has the preamble of each occasion.
`NewWaveformDialog`/`SsbDialog`/`SiDialog` are the config modals. Every modal is a `Dialog` (one frame: Esc, ✕,
buttons that stay in sight), and what is on or off as a whole ends in `OnOffButtons`. The palette is grouped
by scope: "General", what is set once for the whole waveform, in a dialog, and what is placed (+) in the selected slot, by link.
System information hangs under the SSB, which leads to it, and in the slot PDCCH under each
CORESET of the bandwidth part in use. Name a thing the same in the palette,
its dialog and the start page. A phone or tablet without a mouse gets `NeedsComputer` in place of the start page (`src/handheld.ts`).

## Key patterns & conventions

- **Allocations are BWP-relative:** `ChannelAllocation.startRb` is an offset into its
  `bwpId`'s bandwidth part, never a carrier RB — this is the coordinate system the spec
  schedules in (DCI RIV is over N_BWP^size). The grid axis is the *carrier*, so
  `allocationCarrierRb()` projects for drawing/hit-testing and the inverse applies on commit.
  A new waveform gets one full-carrier BWP per link, which makes the two coincide until the
  user narrows one.
- **SSB has its own numerology:** the SSB SCS (from the SSB case) need not match the carrier
  SCS, and k_SSB can put it between two subcarriers. Then it is not on the carrier's grid at all
  (`ssbIsOnCarrierGrid`): `tx/` keeps it apart like a preamble, adds its samples, and gives it an eAxC of its
  own. Ask `ssbSpansForSlot` for the carrier symbols it touches (it can go on in the next slot) and
  `ssbExtent`/`ssbBlockedRbs` for its frequencies. Never map candidate symbols with a bare `sym % 14`.
- **Derived projection, not materialization:** SSB, SIBs and PRACH are computed per-slot from
  waveform-level config (`ssb`, `si`, `prach`) at render time — never stored as per-slot
  allocations. Edits go to the config (`SET_SSB`/`SET_SI`/`SET_PRACH`) and re-project. These
  three are filtered out of the placeable palette and have empty `CHANNEL_PARAMS` entries. SI supports a per-occurrence
  `overrides[occ]` escape hatch on top of a shared `template` (`siTemplateOf`, `withSiTemplate`). Their PDSCH has the longest symbols that are free,
  or a row of the default table that the author chose (`template.pdsch.symbols`).
- **The grid is canvas** (`ResourceGrid`). Allocations draw back-to-front by `channelZ`;
  read-only (derived) items get a dashed border.
  Those of system information can be selected and resized all the same: that changes their settings (`draggedSi`).
  The selected channel is on top of its like, and its edges go before whatever covers them; a click on it goes on to what is under it (`hitsAt`).
  Scroll wheel zooms the frequency axis, and Shift with it or the scrollbar moves along it; once a subcarrier clears `RE_DETAIL_PX` the RE-level
  patterns from `reMap.ts` are drawn on top and the SSB switches from a filled block to an
  outline so its internal structure stays visible. All content drawing is clipped to the plot
  rect, since zoomed allocations extend past the visible RB window.
- **Drag is WYSIWYG:** the preview uses the same `resolveAllocation` as commit. Fixed-shape
  channels (SRS) use stamp/position-only; resizable ones rubber-band, snapped to the legal region.
- **Numbers are typed in a `NumberField`:** what is typed counts once the field is left, because on the way to 12 there is a 1, which
  the store may raise or clamp. Use it wherever a value can come back as another.
- **A PDCCH is drawn in two shades:** its CORESET lightly and the blocks it is sent on (`sentRbsOf`) in full. A new one
  is added to a CORESET in the palette, not drawn, and gets the first free CCEs there (`placeInCoreset`, `hasRoom`).
- **Boosted PRBs are separate allocations**, not a power profile inside one allocation. A test
  model's non-uniform power is expressed as several *disjoint* PDSCHs at different
  `powerControlOffsetSsDb`; overlapping them is a collision the validator rejects.
- **Spec accuracy, no fabrication:** implement the real formulas/tables, and don't invent spec values.
- **CORESET#0 is a real 24-RB initial DL BWP, not a full-band CORESET** (`si.ts` `coreset0Bwp`,
  matching ocudu's scheduler). It sits at CRB `ssb.startRb − rbOffset`; SIB1's PDCCH (interleaved
  L6/R2, n_shift = PCI) and PDSCH live inside it, so the DCI 1_0 FD-RA is sized over N_RB^CORESET0.
  With multiplexing pattern 1 SIB1 is sent in **n0+1** (n0+4 at 480 kHz, n0+8 at 960) with the PDSCH in post-CORESET symbols to clear the SSB. The synthetic
  BWP is scoped to the SI builders — putting it in the shared BWP set would widen every UE DCI
  1_1 BWP-indicator field. The blind receiver (`rx/`) re-derives all of this from the MIB.
- Comments cite the 3GPP clause (e.g. `TS 38.214 §5.1.3.2`) where math is non-obvious.

### Generating in the browser (`src/generator/`)
`docs/design/browser-generator.md` has the design. `run.ts` hands slots to workers and puts them back in
order, `core.ts` is what a worker does, `wasm.ts` speaks to `tx/src/wasm.rs`, `browser.ts` asks what the
browser can do. Chrome and Edge write to a folder the user picks; Safari and Firefox to private storage, from where
`downloads.ts` hands the files over and later deletes them. The page's thread hands out the work: anything slow in `GenerateDialog` during a run slows
the run (re-validating per progress update once made it several times slower).

### The test bench (`backend/`)

The app does not use it. It is a second generator for the same document, which reads back what it writes, and the tests that
hold `tx/` to it. Python orchestration over a thin pybind11 binding (`backend/ocudu_py/module.cpp`) onto
ocudu's PHY. The rule for what goes in C++: it must be spec-critical DSP ocudu already
implements correctly. If it can be written in numpy without reimplementing a 3GPP procedure,
it belongs in Python, where it can be changed without a rebuild.

- **Two oracles.** `backend/src/geniq_reference/` is the deliberate exception: plain Python that
  reimplements the 3GPP procedures from the spec clauses, sharing no code with ocudu, with the rest of
  the backend or with `tx/`, so that something can check what ocudu does not cover. Never import from
  the others into it, and never fix it by copying their answer: go back to the clause.
- **The uplink is a signal of its own** (own grid, samples, gain and centre frequency), next to the downlink in
  TDD too. ocudu cannot send it, so `tx/` alone does, and ocudu's *receiver* checks it (`tests/uplink.py`).
  That receiver has limits that crash instead of refusing (OD-020): keep random tests inside them.
- **`tx/`** is the generator the browser runs: a Rust crate, native (`geniq-tx`) and wasm. It
  shares only the LDPC and polar tables with `rx/`. `backend/tests/test_rust_generator.py` holds it to
  ocudu bit for bit and to the reference everywhere, including `fixtures/beyond-ocudu/`.
- **Several layers share the power:** each layer, its DMRS and its PT-RS are at 1/√ν.

- `document.py` — reads the exported JSON. The test bench consumes the **`fapi` section**, which
  is the mirror image of the TypeScript importer: *it* ignores `fapi` and re-derives, because
  trusting derived data would let a hand-edited file reach a state the editor could not
  author; the test bench ignores `waveform`'s scheduling detail, because re-deriving §4.1/§13
  occasions is exactly what that section exists to prevent.
- `docs/design/fapi-projection.md` is the contract for the `fapi` section: what each field means, in
  whose numbering, and what the document assumes about RRC. Change it with `fapi.ts` and `schema.py`.
- `fapi/` — the FAPI artifact: `wire.py` primitives, `schema.py` field tables, `codec.py`
  framing. Numbers are **tagged** int-or-float so `epreDbm: 20` does not come back as `20.0`;
  that is what lets verification assert exact equality with no tolerance. The header carries a
  digest of the field table, so an artifact from a different schema is refused, not misparsed.
  Encoding raises on an unknown field, so a field added to `fapi.ts` breaks the build here.
- `generate/` — `grid.py` walks the projection into ocudu's processors; `iq.py` modulates and
  writes the sample file plus its sidecar; `mib.py` builds the MIB.
- `ofh/` + `pcap/` — O-RAN 7.2x C/U-plane in a replayable capture, and its verifier. The layout is
  `docs/design/fronthaul.md`; `tx/src/fronthaul.rs` writes the same file, so change both. `tx/` also has the
  compression methods ocudu lacks (`compression.rs`); `geniq_reference/fronthaul.py` reads them all.
  Channels write to the downlink's grid with `Grid::put`, which records modulation and amplitude: modulation
  compression needs both.
- `channel/` — CFO, fractional timing offset, AWGN and TS 38.901 TDL fading.
- `receiver/` — the blind UE-side receiver.

### The receiver (`rx/`)

A pure-Rust blind decoder: `docs/design/rust-blind-decoder.md`. `rx/src/detector/` adds a learned PDCCH region detector that ranks
candidate locations from the grid so `pdcch::blind_search_guided` decodes the
hottest first under a per-slot budget (brute-force fallback; CRC still the sole
arbiter). It is a pure-Rust MLP (no ML framework) trained via the `train_detector`
bin on `dump_reference.py` ground truth; `SearchMode::Exhaustive` (default) keeps
the original brute-force harvest. See `docs/design/pdcch-detector.md`.

## Trying a change in the app

The user interface has no automated tests, so drive the real app: `npm run dev`, create a waveform, add slots, place channels,
turn on SSB and SIB1, generate. A change of the code resets the waveform that is open. In scripts that send pointer events to
the canvas, choose the channel and start the drag in **separate** ticks: React has to render in between.

## Gotchas

### The test bench and ocudu

- **Two different slot conventions.** ocudu's OFDM modulator and demodulator index slots
  *within the subframe* (`slot % 2**mu`); its upper-PHY processors take the slot *within the
  frame*, because that is what `slot_point` means. Passing the wrong one is not an off-by-one:
  the modulator reads past the end of its cyclic-prefix table and returns both a wrong slot
  length and unusable samples. Use `generate.iq.slot_in_subframe()`.
- **The DFT pair is unnormalised, and the modulator emits saturated int16.** ocudu's OFDM
  modulator writes complex int16 (amplitude 1.0 after its scale = full scale) and *clips*
  silently, so `generate.iq.modulator_scale()` leaves headroom (`FULL_LOAD_LEVEL_DBFS`) and
  `demodulator_scale()` = `1/(N_DFT·scale)` inverts it. The binding hands samples to Python as
  complex64 in full-scale units. The grid round trip is still exact, because the int16 error
  (~−80 dB) is far below the bf16 step of ocudu's grid. The Rust demodulator gets the
  same amplitude by undoing the sidecar's `modulatorScale` in `read_iq`.
- **`ssb-OffsetPointA` is in 15 kHz resource blocks** (60 kHz in FR2), never the carrier's. A
  30 kHz carrier reports twice its CRB index. `ssbOffsetToPointA()` in `ssb.ts` does this;
  ocudu rejects an odd value outright, which is how the bug first surfaced.
- **`pbch_mib_pack` returns the MIB left-aligned in a 32-bit word** (bits 31..8), not in the
  low 24. Reading the low 24 gives a MIB shifted by a byte that still round-trips through our
  own decoder and is unreadable by any real UE.
- **CORESET#0 is not freely configurable.** A UE recovers it by looking `controlResourceSetZero`
  up in TS 38.213 Tables 13-1..13-10, so only triples those tables contain are reachable from a
  MIB. `generate/mib.py` inverts ocudu's tables to find the index pair, and *reports* rather
  than approximating when there is none.
- **TBS_LBRM comes from the document** (`tbsLbrm`, in **bits**; ocudu wants bytes). It follows from the
  cell, not the allocation (TS 38.212 §5.4.2.1): `N_ref = floor(3·TBS_LBRM / 2C)`. Too small a value
  truncates the circular buffer of a transport block with many code blocks, which nobody can then
  decode, and at some sizes ocudu's rate matcher writes past its buffer and corrupts the heap.
  Transmitter and receiver must agree.
- **ocudu's PDSCH power ratios have the opposite sign** from ours and the specification's (OD-007), its
  CORESETs count groups of six from the BWP instead of common RB 0 (OD-008), and it maps data across
  PT-RS (OD-009). `pdsch.py` and `coreset.py` translate; nothing else should talk to ocudu directly.
- **RB numbers have four origins.** Authored allocations are BWP-relative, the grid is the carrier's,
  DMRS sequences and VRB bundles and CORESET groups count from Point A (common RB 0), and SIB1 counts
  from CORESET#0. They only coincide while `offsetToCarrier` and the BWP start are 0. The
  `fdd-qpsk-ssb-si-offset` fixture starts the carrier at 9 to keep them apart.
- **A blank scrambling identity means the cell ID**, never 0. Use `configured()` from `scrambling.ts`:
  `Number("")` is 0, which is a valid identity and a different signal.
- **A receiver that shares our code cannot find our mistakes.** SIB1 round-tripped perfectly for months
  with 11 of 24 RBs in the wrong place. Expected values in tests come from the clause, worked out
  separately (`test_pdsch_mapping.py`, `grant.test.ts`).
- **Two DCIs from one CORESET need two CCE ranges.** `fapi.ts` spaces successive DCIs by the
  aggregation level; emitting them all at `cceStart` stacks them on the same control resources
  and only the last one written survives on air — invisible in the grid, total on the wire.
- **PDSCH must rate match around the SSB** (TS 38.214 §5.1.4). The editor draws the SSB *over*
  PDSCH, so without a reserved region the encoder maps a codeword onto REs the SSB then
  overwrites. `grid.py` passes those regions to ocudu, and the receiver skips the same ones.
  Where the overlay would cover the PDSCH **DMRS**, no rate matching is possible — ocudu
  refuses, correctly — so the generator warns and marks the transport block undecodable rather
  than emitting something no receiver could read.
- **ocudu builds PBCH but never decodes it**, and its U-plane decoder is uplink-only — it is a
  gNB. Decode chains here run its encoders backwards using its own primitives; the fronthaul
  verifier clears the direction bit before handing a downlink message to its parser.
- **Decoded fronthaul IQ comes back as `cbf16_t`** (bf16, 8-bit mantissa), so no capture round
  trip is bit-exact regardless of compression. Roughly 2⁻⁸ is the floor.
- Skipping a scrambling stage produces a codeword XORed with a pseudo-random sequence, which
  is indistinguishable from a broken decoder. Check every stage in the matching
  `*_encoder_impl.cpp` **and** `*_modulator_impl.cpp` — PBCH scrambles in both.
- Build the extension against a **system** Python. conda's `libstdc++` predates the
  `GLIBCXX_3.4.30` the system GCC emits, and the import fails.
- `overflow-x: auto` on a container also clips overflow-y (dropdowns): the timeline's bulk-add
  menu lives in the header, not the scrolling track.
- React registers `wheel` listeners as **passive**, so `preventDefault()` throws. The grid's
  zoom handler is attached natively with `{ passive: false }`.
- Don't read `geomRef` during render to derive UI state — it is populated inside the draw
  effect, i.e. *after* render, so it is always one frame stale. Anything the JSX depends on
  (the RE-detail flag) must be state set from within `draw()`.
- `.grid-wrap` is already `position: absolute; inset: 0`. Restating `position: relative` on it
  collapses the pane to the canvas's intrinsic height.
- Any effect that draws must list **every** input in its dependency array — `view` was missed
  once and the canvas silently stopped redrawing while the surrounding UI kept updating.
- SIB1 needs SSB (MIB) to be a valid config; the SI dialog warns if SSB is off.
- `Placement` type lives in `state/store.tsx`; domain modules use their own small shapes to
  avoid importing state into `domain/`.
