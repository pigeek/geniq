# Where geniq and ocudu part ways

The specification decides what geniq supports, not ocudu. This file records each place where
following the specification means leaving ocudu behind: features it does not implement, or treats
differently. Our own unfinished work is in [known-gaps.md](known-gaps.md).

- **ocudu version:** upstream `d2d42df4` (pinned in `third_party/ocudu`).
- **Specification texts used:** TS 38.211, 38.212 and 38.214 v17.5.0, and the O-RAN fronthaul
  CUS-plane specification as ETSI TS 103 859 v7.0.2. Later releases have not been reviewed.
- **Two generators.** The Python backend renders with ocudu, and adjusts what it asks for where the
  result would not follow the specification (OD-007 to OD-009, OD-013, OD-016). The Rust generator in `tx/` follows the
  specification by itself. It is checked against ocudu wherever ocudu can do what is asked, and against
  the reference implementation (`backend/src/geniq_reference`) everywhere.

## How to use this file

Each entry has a matching `test_od_NNN_…` in `backend/tests/test_ocudu_deviations.py` that pins what
ocudu does today. If one fails after an ocudu update, ocudu has probably changed there: read the new
behaviour, compare it with the clause, then update or remove the entry together with its test.

To add an entry, take the next number, fill in the same fields and add the test. A test checks that
entries and tests match one to one. Numbers are never reused.

## Entries

### OD-001 — PDSCH DMRS configuration type 2

- **Specification:** two DMRS configuration types. Type 2 has three CDM groups and up to 12 ports
  (TS 38.211 §7.4.1.1.2, Table 7.4.1.1.2-2; port tables in TS 38.212 Tables 7.3.1.2.2-3 and -4).
- **ocudu:** the PDSCH validator refuses it: "Only DM-RS Type 1 is currently supported." The DMRS
  generator behind it does contain type 2 resource-element masks, but they are never reached.
- **geniq:** authors, exports, generates (in Rust) and receives (`rx/`) type 2. The Python backend,
  which is ocudu, cannot.
- **Checked by:** `backend/tests/test_rust_generator.py`, Rust against the reference, which itself is
  matched against ocudu on type 1.

### OD-002 — PT-RS when DMRS port 1000 is not in use

- **Specification:** with one codeword, PT-RS is associated with the lowest-indexed DMRS port assigned
  to the PDSCH (TS 38.214 §5.1.6.3). That can be any port from 1000 to 1003 for DMRS type 1, or 1005
  for type 2, each with its own subcarrier offsets (TS 38.211 Table 7.4.1.2.2-1).
- **ocudu:** refuses PT-RS unless port 1000 is among the assigned ports.
- **geniq:** authors, exports and, in Rust, generates it. The Python backend cannot.
- **Checked by:** `backend/tests/test_rust_generator.py`, Rust against the reference, which itself is
  matched against ocudu on port 1000. PT-RS is taken as the DMRS sequence without its cover code; the
  other reading of §7.4.1.2.1 would change its sign on some ports, and ocudu cannot tell which is meant.

### OD-003 — 480 and 960 kHz subcarrier spacing

- **Specification:** numerologies µ = 5 and µ = 6 (TS 38.211 Table 4.2-1).
- **ocudu:** subcarrier spacing stops at 240 kHz.
- **geniq:** has both, for carriers above 52.6 GHz (TS 38.104 Table 5.3.2-3). The Python backend, which is
  ocudu, refuses them. There is no fronthaul capture at these spacings, because O-RAN's own specification has
  no code for them (`docs/design/fronthaul.md`).
- **Checked by:** `backend/tests/test_fr2_2.py`: every resource element against the reference, the samples
  against a demodulator written from TS 38.211 §5.3.1, and the MIB with ocudu's PBCH decoder, which does not
  depend on the spacing.

### OD-004 — Transmitting PUSCH, PUCCH and SRS

- **Specification:** TS 38.211 §6.3.1 (PUSCH), §6.3.2 (PUCCH) and §6.4.1.4 (SRS).
- **ocudu:** is a base station, so it only receives these. It has no transmit processing for them.
  PRACH is different: ocudu does include a preamble generator, which gives its sequence and not its samples.
- **geniq:** the Rust generator transmits all of them, and PRACH. The Python backend, which is ocudu, leaves out the
  uplink with a warning.
- **Checked by:** `backend/tests/test_uplink.py`: Rust against the reference, and ocudu's own receiver on
  what Rust sends. It has to give back every transport block and every bit of control information, and to
  measure from each SRS a channel that sends port *i* to port *i* at the right power and time. What that
  receiver cannot do is OD-018 to OD-029.

### OD-005 — Fronthaul compression other than none and BFP

- **Specification:** also defines block scaling, µ-law, modulation compression, and four methods that
  leave out elements that are 0 (ETSI TS 103 859 V17.1.0 §8.3.3.13).
- **ocudu:** implements no compression and block floating point only. Asking for another method ends
  the whole process instead of raising an error.
- **geniq:** has all nine (`tx/src/compression.rs`). The Python backend has ocudu's two.
- **Checked by:** `backend/tests/test_fronthaul_compression.py`. The reference implementation
  (`geniq_reference/fronthaul.py`) reads every message back and does the arithmetic of Annex A itself. With
  ocudu's two methods the capture is ocudu's, octet for octet. Wireshark 4.2.2 was also used once by hand: it reads the
  headers and the section extensions as they are meant, and finds no malformed message.

### OD-006 — Reading a downlink U-plane message

- **Specification:** `dataDirection` marks a message as uplink (0) or downlink (1) (ETSI TS 103 859
  §7.4.4.1, applied to the U-plane by §8.3.3.1).
- **ocudu:** builds downlink U-plane messages but its decoder accepts uplink only, because a base
  station never receives downlink ones.
- **geniq:** writes the bit as specified. The verifier clears it on a copy before handing the message
  to ocudu's decoder, and reports the true direction separately.
- **Checked by:** `backend/tests/test_ofh.py`, which pins the bit's position and the round trip.

### OD-007 — The sign of the PDSCH power ratios

- **Specification:** `powerControlOffsetSS` and the DMRS offsets of TS 38.214 §4.1 are ratios of one
  EPRE to another, so a positive value means more power.
- **ocudu:** its header names the fields "ratio of PDSCH data EPRE to SSS EPRE", but its processor
  applies the negated value: +6 dB comes out 6 dB lower. Its FAPI translator passes the offset through
  unchanged, so by its source the inversion applies there too; we have not run that path.
- **geniq:** the document keeps the specification's sign. `backend/src/geniq_backend/pdsch.py`
  negates both ratios on the way into ocudu.
- **Checked by:** `backend/tests/test_pdsch_mapping.py`, which measures data and DMRS power on the grid.

### OD-008 — Where a CORESET's groups of six resource blocks start

- **Specification:** without `rb-Offset`, the first group starts at common resource block
  6·⌈N_BWP^start/6⌉ (TS 38.213 §10.1). CORESET#0 is exempt: it starts where the MIB puts it.
- **ocudu:** counts the groups from the first resource block of the bandwidth part, which is the same
  only when that is a multiple of 6.
- **geniq:** hands ocudu a start already rounded up to the common grid
  (`backend/src/geniq_backend/coreset.py`).
- **Checked by:** `backend/tests/test_reference.py`, on a carrier that starts at common resource block 9.

### OD-009 — PDSCH data and PT-RS

- **Specification:** PDSCH is not mapped to resource elements used for PT-RS (TS 38.211 §7.3.1.5), and
  PT-RS itself stays off resource elements that are not available for PDSCH (§7.4.1.2.2).
- **ocudu:** shortens the codeword by the number of PT-RS resource elements, but still maps it across
  them and then overwrites. Every symbol after the first PT-RS is therefore out of place for a
  receiver that follows the specification. PT-RS is also written over reserved resource elements.
- **geniq:** passes the PT-RS resource elements as a reserved pattern too, which makes ocudu's mapper
  go around them. Where PT-RS would fall on reserved resource elements, generation stops with an error.
- **Checked by:** `backend/tests/test_pdsch_mapping.py`, which decodes a PDSCH carrying PT-RS.

### OD-010 — Which common grants fit the bandwidth part

- **Specification:** a DCI 1_0 grant from a common search space numbers its blocks from the CORESET and
  may interleave them over the initial bandwidth (TS 38.211 §7.3.1.6). What has to stay inside the
  active bandwidth part is where they land: a device receives no PDSCH outside it (§4.4.5).
- **ocudu:** compares the last *virtual* block with the end of the bandwidth part. Interleaved, that
  refuses some grants that land inside, and accepts some that land outside.
- **geniq:** works out the blocks and refuses those that land outside, in the editor and in
  `backend/src/geniq_backend/validate.py`. Grants ocudu wrongly refuses are authored and exported.
- **Checked by:** `backend/tests/test_pdsch_mapping.py`, which compares our blocks with ocudu's mapping.

### OD-011 — PDCCH DMRS over whole contiguous blocks

- **Specification:** with `precoderGranularity` "allContiguousRBs", PDCCH DMRS is in every resource
  element group of the contiguous blocks of the CORESET that hold the PDCCH (TS 38.211 §7.4.1.3.2).
- **ocudu:** has no such setting, and sends DMRS only in the PDCCH's own groups. Nothing says so.
- **geniq:** the Python backend refuses it, since ocudu would send another signal. The Rust generator
  and the reference implementation do it.
- **Checked by:** `backend/tests/test_rust_generator.py`, Rust against the reference.

### OD-012 — The largest DCI payloads

- **Specification:** a DCI has up to 140 bits (TS 38.212 §5.3.1, §7.3.1), and with its CRC may fill the
  coded bits exactly: §5.3.1 only rules out K > E.
- **ocudu:** encodes 129 to 140 bits wrongly, without an error. A DCI of 84 bits at aggregation level 1,
  where K = E = 108, ends the process.
- **geniq:** the Python backend refuses both. The Rust generator and the reference encode them. The DCIs
  the editor builds today are shorter.
- **Checked by:** `backend/tests/test_reference_control.py`, against values worked out from the clause.

### OD-013 — How the ports of a CSI-RS share its power

- **Specification:** `powerControlOffsetSS` is the ratio of CSI-RS EPRE to SSS EPRE (TS 38.214
  §5.2.2.3.1), and an EPRE is the energy of a resource element (§4.1). The ports of a CDM group are on
  the same resource elements, so they share it; ports of other groups are on other elements.
- **ocudu:** gives each of X ports 1/√X of the amplitude. With several CDM groups, a resource element
  then has less than the configured energy, by the number of groups.
- **geniq:** gives each port 1/√L, where L is the size of its CDM group. The Python backend passes ocudu
  the weights for that.
- **Checked by:** `backend/tests/test_reference_signals.py`, which adds up the energy per resource element.

### OD-014 — PRS on the symbols of an SS/PBCH block

- **Specification:** PRS is not mapped to any symbol an SS/PBCH block of the cell uses, on any resource
  block (TS 38.211 §7.4.1.7.3).
- **ocudu:** its PRS generator knows nothing of SS/PBCH blocks and fills every symbol of the resource.
- **geniq:** `symbPos` lists the symbols left. The Rust generator and the reference follow it. The Python
  backend refuses such a PRS.
- **Checked by:** `backend/tests/test_rust_generator.py` with `beyond-ocudu/prs`, and
  `test_reference_signals.py` for which symbols stay.

### OD-015 — CSI-RS of more than eight ports

- **Specification:** up to 32 ports, rows 9 to 18 of TS 38.211 Table 7.4.1.5.3-1.
- **ocudu:** precodes for at most 8 ports. Its table of positions stops at row 12.
- **geniq:** authors, exports and, in Rust, generates all 18 rows. The Python backend refuses rows 9 to 18.
- **Checked by:** `backend/tests/test_rust_generator.py` with `beyond-ocudu/csi-rs`, and
  `test_reference_signals.py`, where positions and cover codes are read from the clause.

### OD-016 — Reserved resource elements on a DMRS symbol

- **Specification:** what may not overlap unavailable resource elements is the PDSCH's own DMRS (TS 38.214
  §5.1.4). A CSI-RS may be on the same symbol in a CDM group that the PDSCH leaves free (TS 38.211
  §7.4.1.5.3).
- **ocudu:** refuses any reserved pattern that includes a DMRS symbol, whichever subcarriers or resource
  blocks it is on: "Reserved REs collide with DM-RS."
- **geniq:** leaves out the part of a pattern that this PDSCH does not send data on anyway, which does not
  change the signal (`backend/src/geniq_backend/pdsch.py`).
- **Checked by:** `backend/tests/test_rust_generator.py` with `reference-signals`, bit for bit.

### OD-017 — More than three different reserved patterns

- **Specification:** sets no limit on what a PDSCH is mapped around at once: CORESETs, SS/PBCH blocks,
  CSI-RS and zero-power CSI-RS (TS 38.214 §5.1.4).
- **ocudu:** its list holds four patterns, and the PDSCH's DMRS takes one. One more is caught by an
  assertion, which release builds leave out: they write past the end of the list.
- **geniq:** the Python backend refuses a PDSCH that needs a fourth. The Rust generator and the reference
  have no limit.
- **Checked by:** `backend/tests/test_rust_generator.py`, Rust against the reference.

### OD-018 — Receiving a PUSCH whose resource blocks have gaps

- **Specification:** uplink resource allocation type 0 takes any set of resource block groups (TS 38.214
  §6.1.2.2.1), and type 2 interlaces (OD-042).
- **ocudu:** accepts such a PUSCH and decodes it wrongly. For each resource block in turn its channel
  estimator writes to the start of the symbol's estimates instead of to that block's place. A comment there
  says the section needs to be double-checked (`port_channel_estimator_average_impl.cpp`).
- **geniq:** authors, exports and, in Rust, generates it.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference. ocudu's receiver confirms
  type 0 without gaps.

### OD-019 — Receiving a PUSCH on other DM-RS ports than the first

- **Specification:** the DCI chooses the ports, and how many CDM groups carry no data, from the tables of
  TS 38.212 §7.3.1.1.2 (Tables 7.3.1.1.2-6 to -23).
- **ocudu:** only takes the ports from 0 on without a gap, and exactly two CDM groups without data. It refuses
  the rest with a message. That also excludes most of DM-RS type 2.
- **geniq:** authors, exports and, in Rust, generates every row of those tables.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-020 — Receiving control information that fills a PUSCH

- **Specification:** without UL-SCH, CSI part 1 has a share of its own if there is a part 2, and otherwise
  what HARQ-ACK leaves (TS 38.212 §6.3.2.4.1.2). A field may have any number of coded bits.
- **ocudu:** (1) sizes CSI part 1 before it knows of a part 2. Without UL-SCH that gives it the whole PUSCH, and
  neither part decodes. (2) Its polar rate matching has room for 8192 coded bits per field. More are caught by an
  assertion, which release builds leave out: they write past the end of the buffer.
- **geniq:** authors, exports and, in Rust, generates all of this.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-021 — Receiving PT-RS on PUSCH

- **Specification:** TS 38.211 §6.4.1.2, for both waveforms. PUSCH data is mapped around PT-RS.
- **ocudu:** has no setting for it in its PUSCH receiver, so it reads PT-RS as data.
- **geniq:** authors, exports and, in Rust, generates it.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-022 — Receiving a PUSCH that hops

- **Specification:** frequency hopping within the slot (TS 38.214 §6.3), and group or sequence hopping of
  the DM-RS under transform precoding (TS 38.211 §6.4.1.1.1.2).
- **ocudu:** its PUSCH receiver has no setting for either. The DM-RS sequence group is always n_ID^RS mod 30.
- **geniq:** authors, exports and, in Rust, generates both.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-023 — Receiving a PUCCH with group or sequence hopping

- **Specification:** pucch-GroupHopping makes the low-PAPR sequence of formats 0, 1, 3 and 4 change with the
  slot and the hop (TS 38.211 §6.3.2.2.1).
- **ocudu:** its receiver has no setting for it. The group is always n_ID mod 30 and the sequence number 0.
- **geniq:** authors, exports and, in Rust, generates both.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-024 — Receiving PUCCH formats 0, 1 and 4 on several resource blocks

- **Specification:** up to 16 resource blocks above 52.6 GHz (TS 38.213 §9.2.1, TS 38.211 §6.3.2.3 to §6.3.2.6).
- **ocudu:** its receiver takes a first resource block for these formats, and no number.
- **geniq:** authors, exports and, in Rust, generates them.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-025 — Receiving CSI of two parts on PUCCH

- **Specification:** the coded bits of part 1, with HARQ-ACK and SR, go to the symbols nearest to DM-RS and those
  of part 2 to what is left (TS 38.212 §6.3.1.6). The size of part 1 follows from its length and its CRC, which
  counts as 11 bits from 360 bits on (Table 6.3.1.4.1-1). Format 2 has no part 2 (TS 38.213 §9.2.5.2).
- **ocudu:** (1) reads part 2 right after part 1, as if there were no such multiplexing. Unless the
  two orders happen to be the same, neither part decodes. (2) Counts the CRC of both code blocks when part 1
  has two. (3) Accepts a part 2 on format 2.
- **geniq:** authors, exports and, in Rust, generates what the clauses say, and no part 2 on format 2.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference. The pin also shows that ocudu
  decodes both parts when they are sent one after the other, which confirms their coding and their sizes.

### OD-026 — Receiving a PUCCH above its code rate

- **Specification:** maxCodeRate decides how many of the configured resource blocks a device uses. A device that
  has HARQ-ACK for more than all of them uses all of them (TS 38.213 §9.2.3), at whatever code rate results.
- **ocudu:** refuses such a PUCCH with a message.
- **geniq:** authors, exports and, in Rust, generates it.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-027 — Measuring an SRS that hops

- **Specification:** an SRS can hop through a wider band than it occupies (b_hop < B_SRS), and its sequence can
  change with the symbol (groupOrSequenceHopping), TS 38.211 §6.4.1.4.2 and §6.4.1.4.3.
- **ocudu:** its estimator refuses both with a message.
- **geniq:** authors, exports and, in Rust, generates both.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-028 — Measuring an SRS of Release 16 or 17

- **Specification:** 8, 10, 12 or 14 symbols, a comb of 8, a part of the bandwidth (P_F, k_F), and SRS for
  positioning (TS 38.211 §6.4.1.4).
- **ocudu:** has no values or fields for them. Its number of symbols stops at 4 and its comb at 4.
- **geniq:** authors, exports and, in Rust, generates them.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-029 — Where an SRS's frequency shift counts from

- **Specification:** from common resource block 0 if the bandwidth part starts at or below block n_shift, and
  from the start of the bandwidth part otherwise (TS 38.211 §6.4.1.4.3).
- **ocudu:** its estimator always counts from common resource block 0, and does not know the bandwidth part. It
  measures the wrong blocks when the clause's second case applies.
- **geniq:** authors, exports and, in Rust, generates both cases. The editor writes the first whenever the shift
  can reach that far.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference, with bandwidth parts that start
  below and above the shift.

### OD-030 — PRACH formats B1, B2 and B3

- **Specification:** B1 has configurations of its own, and is with B2 and B3 what the last occasion of a slot has
  where the format is A1/B1, A2/B2 or A3/B3 (TS 38.211 §5.3.2, Tables 6.3.3.2-2 to -4).
- **ocudu:** treats all rows with these formats as reserved: 50 of 256, 57 of 263 and 77 of 256. So it does with
  the last 7 of Table 6.3.3.2-3, which prach-ConfigurationIndex-v1610 added. Its demodulator knows the formats, but
  its detector has no thresholds for them.
- **geniq:** has every row, and authors, exports and, in Rust, generates these formats.
- **Checked by:** `backend/tests/test_prach.py`: Rust against the reference, ocudu's demodulator for the elements,
  and all other rows against ocudu's.

### OD-031 — PRACH sequences of 571 and 1151 elements

- **Specification:** short preambles can have 571 or 1151 elements instead of 139, for shared spectrum and for
  FR2-2 (TS 38.211 §6.3.3.1, Tables 6.3.3.1-2 and 6.3.3.2-1).
- **ocudu:** has the lengths 839 and 139 only.
- **geniq:** authors, exports and, in Rust, generates them.
- **Checked by:** `backend/tests/test_prach.py`, Rust against the reference.

### OD-032 — Restricted sets of PRACH cyclic shifts

- **Specification:** for devices at high speed, sets A and B leave out the cyclic shifts that Doppler would confuse
  (TS 38.211 §6.3.3.1).
- **ocudu:** has the tables of N_CS, but its generator asserts that the set is unrestricted, and so its detector
  cannot look for the others.
- **geniq:** authors, exports and, in Rust, generates both sets.
- **Checked by:** `backend/tests/test_prach.py`, Rust against the reference, and a test in `tx/src/prach.rs` that
  the zones of all preambles stay apart under the Doppler each set is made for.

### OD-033 — When a PRACH preamble at 60 or 120 kHz starts

- **Specification:** when the symbol does that it is on, counted in the preamble's own numerology, whose first
  symbol in half a subframe is 16κ longer (TS 38.211 §5.3.2 and §5.3.1).
- **ocudu:** its demodulator takes that into account at 15 and 30 kHz only. In the slots that begin half a
  subframe, it listens 0.52 µs too early for a preamble at 60 or 120 kHz that does not start with the slot. It
  still finds the preamble, and reports it as late by that much.
- **geniq:** follows the clause. It says the 60 kHz slot "is assumed to start at t = 0", which read literally would
  give each of them a longer first symbol and move preambles off the symbols of the uplink; geniq takes the
  symbols to be where §5.3.1 has them in the subframe.
- **Checked by:** `backend/tests/test_prach.py`, Rust against the reference.

### OD-034 — The fronthaul's filter for PRACH formats C0 and C2

- **Specification:** filterIndex 3 is for all short formats with 139 elements, C0 and C2 among them. 6 is for 1151
  elements at 15 kHz, and 7 for 571 at 30 kHz (ETSI TS 103 859 Table 7-10).
- **ocudu:** asks for 6 or 7 with formats C0 and C2, depending on the subcarrier spacing.
- **geniq:** follows the table.
- **Checked by:** `backend/tests/test_prach.py`, against the table.

### OD-035 — Several PRACH occasions in frequency, on the fronthaul

- **Specification:** msg1-FDM puts up to 8 occasions next to each other (TS 38.211 §6.3.3.2). A C-plane message of
  section type 3 can have a section for each (ETSI TS 103 859 §7.4.2).
- **ocudu:** its O-DU handles one, and its message builder writes one section.
- **geniq:** has a section for each.
- **Checked by:** `backend/tests/test_prach.py`: every section against ocudu's builder, and the samples they ask
  for against those in the IQ file.

### OD-036 — CORESET#0 above 52.6 GHz

- **Specification:** in FR2-2 a device looks `controlResourceSetZero` up in Table 13-10A, also at 120 kHz
  (TS 38.213 §13).
- **ocudu:** has band n263, but gives it Table 13-8, which is for FR2-1. The two agree on indices 0 and 1 only.
- **geniq:** uses Table 13-10A. The Python backend refuses a document with SIB1 there, because its MIB would
  send a device to the wrong place.
- **Checked by:** `backend/tests/test_fr2_2.py`, with the MIB's fields worked out from the tables, and
  `backend/tests/test_reference_control.py`.

### OD-037 — SS/PBCH blocks on subcarriers of their own

- **Specification:** a block has the spacing of its case, whatever the carrier's (TS 38.213 §4.1). In FR1 k_SSB counts
  15 kHz, so at 30 kHz every odd one puts the block between two subcarriers (TS 38.211 §7.4.3.1).
- **ocudu:** its DU refuses both. Its SSB processor makes a block of any spacing up to 240 kHz, on a grid of that
  spacing, but nothing turns two grids into one signal. It moves a block between two subcarriers to the lower one
  without a word, as assertions are off in our build.
- **geniq:** the Rust generator adds the samples of such a block to the carrier's and gives it an eAxC of its own on
  the fronthaul. The Python backend, which has ocudu's one grid, refuses the document.
- **Checked by:** `backend/tests/test_ssb_grids.py`: the elements against ocudu's on a grid of the block's spacing, and
  the elements, samples and capture against the reference.

### OD-038 — A padding bit that the size alignment takes back

- **Specification:** format 0_1 or 1_1 gets a bit more if it is as long as 0_0 and 1_0 in a UE-specific search space
  (TS 38.212 §7.3.1.0, step 2). If there are too many sizes even so, step 4A first removes that bit, then makes 0_0
  and 1_0 as long as in a common search space.
- **ocudu:** does the second part of step 4A and leaves the bit where it is.
- **geniq:** removes it.
- **Checked by:** `src/domain/dci.test.ts`, with the sizes counted from the clause.

### OD-039 — DCIs that ocudu does not pack

- **Specification:** TS 38.212 §7.3.1 has formats 0_2 and 1_2, 2_0 to 2_7 for groups of devices, 3_0 and 3_1 for
  sidelinks, and 4_0 to 4_2 for multicast and broadcast services. A 0_1 can give more than one layer without a
  codebook, name a PT-RS port, and have 64 rows of time allocations.
- **ocudu:** packs 0_0, 0_1, 1_0 and 1_1, and refuses those configurations of 0_1. Its PDCCH encoder takes any payload.
  It knows no G-RNTI and no common frequency resource (TS 38.211 §4.4.6), but sends the PDSCH of a service once that
  resource is named as its bandwidth part.
- **geniq:** has them all.
- **Checked by:** `src/domain/dci.test.ts` and `mbs.test.ts`, bit by bit from the clause, and
  `backend/tests/fixtures/mbs.json` for the PDSCHs of services. `backend/tests/test_dci_payloads.py` compares every
  other grant with ocudu's packer.

### OD-040 — Low-PAPR DMRS

- **Specification:** from Release 16 on each CDM group can have a DMRS sequence of its own (`dmrs-Downlink-r16`,
  `dmrs-Uplink-r16`; TS 38.211 §7.4.1.1.1, §6.4.1.1.1.1). With π/2-BPSK, PUSCH and PUCCH formats 3 and 4 can have
  sequences of type 2 (§5.2.3, §6.4.1.1.1.2, §6.4.1.3.3.1).
- **ocudu:** its scheduler always says no to the first, and its physical layer has a field for neither.
- **geniq:** has all of them. CDM group 0 keeps the sequence of Release 15 and group 1 has that of the other n_SCID, so
  the Python backend can ask ocudu for a PDSCH that uses only one of these. It refuses the others.
- **Checked by:** the reference implementation. `backend/tests/fixtures/pdsch-low-papr.json` compares the PDSCHs of one
  group with ocudu's.

### OD-041 — PUSCH repetition type B and transport blocks over several slots

- **Specification:** a device can send a transport block back to back, cut at slot borders (repetition type B, Release 16),
  or once over up to eight slots (Release 17). TS 38.214 §6.1.2.1, §6.1.4.2, TS 38.212 §6.2.5, §6.3.2.4.1.
- **ocudu:** has repetition type A only. A row of its time allocation list has a number of repetitions but no type and no
  number of slots, and its receiver starts every PUSCH where the redundancy version says.
- **geniq:** has both. Every transmission is a PUSCH of its own, with the size and the UCI of the whole one.
- **Checked by:** the reference implementation, with `backend/tests/fixtures/uplink/repetitions.json` and random PUSCHs. That
  the slots of one transport block continue each other is also held against one long transmission in `tx/`.

### OD-042 — The uplink of shared spectrum

- **Specification:** in the unlicensed bands below 7.125 GHz a cell can put its PUSCHs and PUCCHs of formats 0 to 3 on
  interlaces, every tenth resource block at 15 kHz and every fifth at 30 kHz (TS 38.211 §4.4.4.6, TS 38.214
  §6.1.2.2.3, TS 38.213 §9.2.1). DCI formats 0_0 and 1_0 have a field for the channel access, or two more reserved bits
  (TS 38.212 §7.3.1.1.1, §7.3.1.2.1).
- **ocudu:** knows which bands these are and no more. Its PUSCHs and PUCCHs have no resource allocation type 2, its
  receiver refuses a PUSCH with transform precoding whose blocks have gaps, and its DCIs have no such field.
- **geniq:** has all of it, and PRACH with one occasion in each RB set.
- **Checked by:** the reference implementation, with `backend/tests/fixtures/shared-spectrum/` and random channels. ocudu
  can still confirm the parts (`backend/tests/test_uplink.py`): it decodes the same PUSCH on blocks in a row, measures the
  DM-RS of the interlaced one, and receives every block of an interlaced PUCCH of format 0 or 1 by itself. The DCI fields
  are checked bit by bit in `src/domain/rbSets.test.ts`.

### OD-043 — UCI of configured grants, of two priorities, and padded HARQ-ACK

- **Specification:** (1) a PUSCH with a configured grant can carry CG-UCI in front of its HARQ-ACK (TS 38.212
  §6.3.2.1.3). (2) A PUSCH or PUCCH can carry HARQ-ACK of the other priority, which takes the place of a part of CSI
  (§6.3.1.1.4, §6.3.2.7, TS 38.213 §9.2.5.3). (3) On a PUSCH without UL-SCH that has CSI part 1 but no part 2,
  HARQ-ACK of less than two bits is padded to two with zeros (§6.3.2.1.1).
- **ocudu:** knows neither (1) nor (2). Of (3) it only does half: it keeps the elements of two bits free and expects
  no bits there. Where those would be all the elements after the first DMRS, which takes α = 1, its receiver never returns.
- **geniq:** authors, exports and, in Rust, generates all three.
- **Checked by:** the reference implementation, with `backend/tests/fixtures/uplink/uci-priorities*.json`,
  `shared-spectrum/configured-grants.json` and random channels. ocudu confirms the PUSCHs (`backend/tests/test_uplink.py`):
  told of HARQ-ACK and CSI of the same lengths, and of the padding, it decodes them. It decodes PUCCHs of formats 0 and
  1 as they are, and the two codewords of formats 2 to 4 if they are sent one after the other, because of OD-025.

### OD-044 — Receiving CSI part 2 behind a long part 1

- **Specification:** elements reserved for up to two HARQ-ACK bits are not for CSI part 1, but CSI part 2 may use them,
  from the first symbol that has CSI on (TS 38.212 §6.2.7, steps 2 and 3). If part 1 needs several symbols, part 2 begins
  before part 1 ends.
- **ocudu:** learns the size of part 2 from part 1, and looks for it from the symbol where part 1 ended. It does not go
  back for the elements before that, so part 2 is lost and not even reported.
- **geniq:** authors, exports and, in Rust, generates what the clause says.
- **Checked by:** `backend/tests/test_uplink.py`, Rust against the reference.

### OD-045 — SS/PBCH blocks of shared spectrum

- **Specification:** in shared spectrum below 7.125 GHz a half frame has 10 or 20 places for up to 8 SS/PBCH blocks, so that
  a cell that found the channel busy can still send them (TS 38.213 §4.1). The PBCH carries more of the place's index, in
  bits that are not scrambled (TS 38.212 §7.1.1, §7.1.2), the MIB says how many blocks there are, and CORESET#0 has two
  tables of its own (Tables 4.1-1, 13-1A and 13-4A).
- **ocudu:** refuses a place after the eighth. In the first eight it would scramble the PBCH as if there were no more, which a
  device in this band cannot read. It has neither of the tables.
- **geniq:** authors, exports and, in Rust, generates them, and `rx/` reads them and SIB1.
- **Checked by:** the reference implementation, for every place, number of blocks and several k_SSB
  (`backend/tests/test_rust_generator.py`), and with `backend/tests/fixtures/beyond-ocudu/ssb-shared-*.json`.

### OD-046 — Channel access: extended cyclic prefixes, and shared spectrum above 52.6 GHz

- **Specification:** in shared spectrum below 7.125 GHz an uplink channel can begin its first symbol up to 72 µs
  early, so that the gap before it is short enough to keep the channel (TS 38.211 §5.3.1).
  The DCI names the extension and the type of channel access: with two bits in the fallback formats, and with a row of a
  list from RRC in the others (TS 38.212 Tables 7.3.1.1.1-4 and -4A, 7.3.1.1.2-35, 7.3.1.2.2-6). Above 52.6 GHz the
  field has the type alone (Tables 7.3.1.1.1-4B, 7.3.1.1.2-35A, 7.3.1.2.2-6A), and the MIB says whether a cell has 32 or 64
  SS/PBCH blocks (TS 38.213 Table 4.1-2).
- **ocudu:** has the RRC messages for it and nothing that uses them: no DCI field, and no uplink samples at all.
- **geniq:** has all of it. The extension is in the samples only, because the fronthaul carries resource elements.
- **Checked by:** `src/domain/channelAccess.test.ts` for the lengths and the DCI fields, and the reference implementation for
  every sample (`backend/tests/test_cp_extension.py`). `backend/tests/test_fr2_2.py` reads the MIB.

### OD-047 — Test models: bits without coding

- **Specification:** the test models of TS 38.141-1 §4.9.2 put PN23 bits on the PDCCH and the PDSCH in place of coded
  ones. They are scrambled and modulated as usual (§4.9.2.3.1 and §4.9.2.3.2).
- **ocudu:** always starts from a DCI or a transport block, and has no generator of test sequences.
- **geniq:** sends them where the document has `pn23Start`. The Python backend refuses such a document, because it takes
  its signal from ocudu.
- **Checked by:** `backend/tests/test_test_models.py`, which reads the bits back from the grid, and the reference
  implementation for every element (`fixtures/beyond-ocudu/nr-fr1-tm*`).

### OD-048 — RedCap devices on a wide carrier

- **Specification:** RedCap devices have 20 MHz in FR1 and 100 MHz in FR2 at most (TS 38.306 §4.2.21.1). That limits
  their bandwidth parts and not the carrier: where the cell's initial ones are wider, SIB1 gives RedCap devices initial
  ones of their own (`initialDownlinkBWP-RedCap`, `initialUplinkBWP-RedCap`, TS 38.213 §17.1).
- **ocudu:** its cell configuration allows RedCap in FR1 only, on carriers of at most 20 MHz, and has no initial bandwidth
  parts for them. Its physical layer needs to know nothing of RedCap, and does what a cell with both kinds asks for.
- **geniq:** has both kinds of device on a carrier of any width, in FR1 and FR2.
- **Checked by:** `backend/tests/test_redcap.py`. ocudu packs the DCIs from what each device was configured with, and
  generates and decodes `redcap`.

### OD-049 — An SSB that says there is no SIB1

- **Specification:** an SSB for RedCap devices alone has k_SSB = 31 in its MIB and PBCH, or 15 in FR2: there is no SIB1
  here (TS 38.213 §4.1 and §13). Where the block is has nothing to do with it (`absoluteFrequencySSB` of
  `NonCellDefiningSSB`, TS 38.331).
- **ocudu:** has no such SSB. Its processor has one number for the place and for the fifth bit in PBCH, and that number
  is 23 at most. In FR1 it can therefore send one only where the block really is 16 to 23 units of 15 kHz above a
  resource block, and none at a common spacing of 15 kHz, where it takes 11 at most. FR2 has no fifth bit, so there it
  can send all of them.
- **geniq:** sends them anywhere in the bandwidth part. The Python backend refuses those that ocudu cannot send.
- **Checked by:** `redcap-ssb` and `redcap-ssb-fr2` against ocudu, `beyond-ocudu/redcap-ssb` and `ssb/redcap-between`
  against the reference, whose PBCH `backend/tests/test_ssb_grids.py` holds to ocudu's. `backend/tests/test_tx_to_rx.py`
  reads the MIBs of both SSBs from the samples.

## Refusals that are the specification's own

ocudu also refuses these, but so does the specification. They are correct rules for the editor and
validator, not deviations.

| Refused | Clause |
|---|---|
| More than 4 layers with one codeword, or 4 or fewer with two | TS 38.211 Table 7.3.1.3-1 |
| CDM groups without data that do not cover the assigned DMRS ports | TS 38.212 Tables 7.3.1.2.2-1 to -4 |
| PDSCH DMRS overlapping resource elements that are not available for PDSCH | TS 38.214 §5.1.4 |
