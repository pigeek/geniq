# The `fapi` section — contract

An exported document has two sections. `waveform` is what the user authored; `fapi` is derived from it
and lists, slot by slot, every channel to transmit. **A generator reads `fapi`.** This page says what
its fields mean, so that a generator can be written from this page and the 3GPP specifications alone.

- Built by `src/domain/fapi.ts`; checked and encoded by `backend/src/geniq_backend/fapi/schema.py` and
  `validate.py`. Change all of them together, and this page.
- Field names follow the Small Cell Forum FAPI. Values are readable (`"16QAM"`, `"interleaved"`), and
  where a meaning differs from FAPI's, this page is what counts.
- Clauses are those of Release 17 (v17.5.0).

Every field is in use. What geniq does not do yet is in [known-gaps.md](../conformance/known-gaps.md).

## Numbering

Four origins are in use. They coincide only when `offsetToCarrier` and the bandwidth part start are 0.

| What | Counted from |
|---|---|
| `BWPStart`, `rateMatchPatterns[].rbStart`, SSB and PRACH `rbStart`, CSI-RS and PRS `StartRB` | the carrier's first resource block |
| Common resource block (CRB) | Point A; the carrier's first block is CRB `offsetToCarrier` |
| PDSCH `rbStart` | the bandwidth part, plus `coresetStartPoint` |
| PUSCH `rbStart`, PUCCH `prbStart`, and `secondHopPRB` of both | the bandwidth part |
| `coresetStartPoint` | the bandwidth part |
| SRS `frequencyShift` | common resource block 0, or the bandwidth part: see [SRS](#srs) |

`Slot` is the slot within the frame `SFN`. `absoluteSlot` is the slot's place in the authored timeline.
Symbols count from the start of the slot. Bitmaps are strings of `0` and `1`; the first character is
symbol 0, subcarrier 0, or the lowest group.

## Amplitude

The reference is the SSS: an SSS resource element has amplitude 1 on each antenna port that carries
it. Every `…OffsetSSDb` is an EPRE ratio to that in dB, so amplitude is 10^(ratio/20). `epreDbm` and
`ssPbchBlockPowerDbm` are absolute levels for display and are not needed to generate.

## Antenna ports

There is no precoding: layer *i* of a PDSCH goes to transmit port `firstTxPort` + *i*, and CSI-RS port
3000 + *i* to transmit port *i*. The SSB is sent from every port at full amplitude. PDCCH and PRS are sent
from port 0. A waveform has as many transmit ports as it takes to reach the last layer of a PDSCH and the last
port of a CSI-RS, and at least one. Zero-power CSI-RS does not count.

Several PDSCHs may use the same resource elements (MU-MIMO). They then have different transmit ports, so nothing is
ever added on a port of the downlink. The document does not check that their DM-RS suit each other; the editor does
(TS 38.214 §5.1.6.2).

The layers of a PDSCH share its power. `powerControlOffsetSSDb` is the EPRE of all of them together, so
each of ν layers, its DMRS and its PT-RS have 1/√ν of the amplitude it gives, and raising the layer
count does not raise the transmit power. TS 38.214 §4.1 does not say how layers divide the EPRE. The
codebooks a UE assumes for its reports do it this way (§5.2.2.2, where W is normalised by 1/√ν).

## The uplink

`ulTti` holds what the devices send, and is a signal of its own next to the downlink, in a TDD cell too.

- It has the downlink's grid: `carrierBandwidthRb`, `offsetToCarrier` and numerology. With FDD its centre is
  `uplinkCarrierCentreFrequencyMHz`; without that field it is taken to be the downlink's. The frequency only
  enters the phase of TS 38.211 §5.4.
- Antenna port *p* of a PUSCH, PUCCH or SRS is on port `firstTxPort` + *p*, and there are as many ports as it takes to
  reach the last one. A PUCCH has one antenna port. Devices that use the same port add up there, as they would at a
  receiver with one antenna. PRACH, whose antenna port 4000 is a device's only one, is on port 0.
- Every device is on time: its timing advance, and the time to the receiver, are 0.
- `cpExtensionTc` of a PUSCH, PUCCH or SRS is T_ext of TS 38.211 §5.3.1 in T_c, rounded down: for that long before its
  first symbol the channel already sends what the symbol would have been, had it begun earlier. It is there only in shared
  spectrum below 7.125 GHz, and only on the first transmission of a grant. It can reach into the slot before. What else is
  sent then, by others, adds. It is part of the samples and of no resource element, so the fronthaul does not have it. The
  timing advance that its length depends on (`waveform.config.sharedSpectrum.timingAdvanceTc`) is used for nothing else.
- Amplitude is measured as in the downlink, so `powerControlOffsetSSDb` is over the SSS there. A document has
  no path loss: this is the level at the receiver, by choice, and not a device's transmit power.

## SSB

One PDU per block sent, in the slot it starts in. The block index, case and `Lmax` (TS 38.213 §4.1) are resolved.

- `ssbOffsetPointA` is `offsetToPointA`, in 15 kHz blocks for FR1 and 60 kHz blocks for FR2, whatever
  the carrier uses. `SsbSubcarrierOffset` is k_SSB, which shifts the block further up: by units of 15 kHz in FR1, of
  the common subcarrier spacing in FR2-1, and of its own spacing in FR2-2, above 52.6 GHz (TS 38.211 §7.4.3.1).
- `rbStart` and `rbSize` are the carrier's resource blocks it touches. With a shift that is one more than its width.
  No other channel uses them on the symbols it touches, not even in part.
- `ssbSubcarrierSpacing` need not be the carrier's, and k_SSB can put the block between two of the carrier's
  subcarriers. Its elements are then not the carrier's, and it is a signal on top of the grid.
  - `StartSymbolIndex` and `NrOfSymbols` count symbols of the carrier's spacing **with a normal prefix**, 14 to a slot,
    also where the carrier's is extended. They can be fractions: a 120 kHz carrier has eight symbols of 960 kHz in
    one. In the block's own numerology, its first symbol is `(14·(Slot mod 2^µ) + StartSymbolIndex)` times the ratio
    of the spacings from the start of the subframe, always a whole number.
  - It can go on past the end of the slot, and the later slots have no PDU for it. It never leaves the subframe.
  - An element has the same amplitude as one of the carrier's at the same level, however wide it is: levels are power
    for each element, in watts (TS 38.214 §4.1), and TS 38.211 §5.3.1 does not divide by anything.
- `ssbConfig.ssbPositionQcl` is N_SSB^QCL, and is there only in shared spectrum (TS 38.213 §4.1). Above 52.6 GHz it is 32
  or 64, `Lmax` is 64, and all it changes besides is `subCarrierSpacingCommon` (Table 4.1-2). Below 7.125 GHz:
  `SsbBlockIndex` is then the index of the **candidate**, 0 to `Lmax` − 1 with `Lmax` 10 or 20, and the block is that
  modulo `ssbPositionQcl`. `ssbPositionsInBurst` also says which candidates are sent. In the MIB, `subCarrierSpacingCommon`
  and the lowest bit of `ssb-SubcarrierOffset` say N_SSB^QCL (Table 4.1-1), so k_SSB is even, and the common spacing is
  the block's own. A dedicated PDSCH is mapped around every candidate of a block that is sent (TS 38.214 §5.1.4): its
  `rateMatchPatterns` have places where nothing is sent.
- **SSBs that only RedCap devices are told of** (`NonCellDefiningSSB`, TS 38.331; TS 38.213 §17.1) are PDUs like the
  cell's, at another frequency. All they share with it is the cell ID, the case, the blocks that are sent and the levels,
  so two PDUs of a slot can have the same `SsbBlockIndex`. `cellConfig.ssbConfig` is about the cell's own.
  `MibSubcarrierOffset` is there on these and on no other: it is what the MIB and PBCH say in place of k_SSB, 31 in FR1
  and 15 in FR2, with a `pdcch-ConfigSIB1` of 0. That means there is no SIB1 here, and nothing about where one is
  (TS 38.213 §13). `SsbSubcarrierOffset` is still where the block is. In shared spectrum they have the places of the
  cell's too, sent and empty. With 31, no bit of `ssb-SubcarrierOffset` says N_SSB^QCL (TS 38.211 §7.4.3.1).
- A PDSCH has the cell's SSBs in its `rateMatchPatterns`, and one of these only if its device knows it: a RedCap device in
  the bandwidth part that the SSB was given for. No PRS is sent on the symbols of any of them (TS 38.211 §7.4.1.7.3).
- `BetaPssDb` raises the PSS over the SSS. PBCH and its DMRS are at the SSS level.
- The MIB is not in `fapi`. Its frame number, half frame, block index and common subcarrier spacing
  follow from the PDU's place in time. `dmrs-TypeA-Position` is `cellConfig.dmrsTypeAPosition`.
  `cellBarred` is "not barred", `intraFreqReselection` "allowed", spare 0.
- `direction` of a slot is a remark for people: D, U, S for a slot with both or with some flexible symbols, F for a
  flexible one. `tddPattern`, and `tddPattern2` when two take turns, are what it follows from (TS 38.213 §11.1).
  Generators send what the slot lists and need neither.
- **One exception to "read only `fapi`":** `pdcch-ConfigSIB1` is found from
  `waveform.si.sib1.coreset0` and `searchSpace0`, by searching TS 38.213 Tables 13-1 to 13-15A for the
  entry pair that gives them. `searchSpace0.firstSymbol` is that of a block with an odd index: with two search
  space sets per slot (`nSlots`), an even one's is 0. With no such pair, or no SIB1, it is 0 and the generator says so.
  Tables 13-5 and 13-6, for bands of at least 40 MHz, apply at 4400 to 5000 MHz (n79) and 6425 to 7125 MHz
  (n104), and Table 13-10A from 52.6 GHz: the document has a frequency, not a band. With `ssbConfig.ssbPositionQcl`
  it is Table 13-1A or 13-4A.
  Multiplexing patterns 2 and 3 have one search space each, index 0. SIB1 is then sent at the same time as its SSB,
  and the PDCCH of some beams is in the slot before: a DCI is in the slot it is sent in, its PDSCH in its own.

## PDCCH

One PDU per PDCCH of the waveform, with one `dci` entry per DCI. Several PDUs can be of one CORESET, unless
they share DMRS (`"allContiguousRBs"`): those are one PDU, with the search space of the first.

- `FreqDomainResource` has 45 characters, one per group of six blocks. For `CoreSetType: "other"`, the
  first group starts at the first CRB inside the bandwidth part that is a multiple of 6
  (TS 38.213 §10.1, no `rb-Offset`). For `"coreset0"` it starts at `BWPStart`, and the bandwidth part
  *is* CORESET#0, for any RNTI. The PDSCH or PUSCH that such a PDCCH schedules has its own bandwidth part; only that of
  system information is in CORESET#0's as well.
- `"coreset0"` fixes interleaving at L = 6, R = 2, n_shift = cell ID (TS 38.211 §7.3.2.2). The fields
  say the same.
- DMRS subcarrier 0 is CRB 0's for `"other"`, and CORESET#0's own first block for `"coreset0"`
  (§7.4.1.3.2). DMRS uses `dmrsScramblingId`.
- `Payload` is the DCI, first bit first, without its CRC. `ScramblingId` and `ScramblingRNTI` are n_ID
  and n_RNTI of §7.3.2.3, already resolved: a generator never decides what a missing identity means.
  `RNTI` masks the CRC.
- With `pn23Start` there is no DCI: `Payload` is empty, and test bits take the place of the coded ones. See
  [Test bits](#test-bits).
- `powerControlOffsetSSDb` applies to data and DMRS alike.
- With `precoderGranularity: "allContiguousRBs"`, DMRS fills every REG of each contiguous piece of the
  CORESET that a PDCCH touches, in all of the CORESET's symbols, and not only the PDCCH's own (TS 38.211
  §7.4.1.3.2). A REG no PDCCH uses takes the power of the first `dci` whose piece it is in.
- PDCCHs never share a REG, wide DMRS included. The editor refuses them, so a generator may too.
- A PDCCH that schedules a later slot (K0, K2) has its DCI in the slot it is sent in; the PDSCH or PUSCH is in its own.
  One PDCCH can schedule several channels and then has a `dci` for each. All of them are here, uplink grants and
  the formats for groups of devices included, although FAPI has a message of its own for uplink grants (UL_DCI.request).
- `searchSpace` and `fields` describe the PDCCH to a reader. A generator needs neither.

## PDSCH

### Transport block

`TBSize` is in bits and always whole bytes. `TX_Data` holds one entry per codeword, matched by
`pduIndex` and `CwIndex`. An authored payload is as long as the block, zeros after a shorter one included. With
`payloadHex: null` the generator picks the content. To make generators
comparable, it is the first `TBSize / 8` bytes of SHA-256(`"seed:SFN:Slot:index:0"`),
SHA-256(`"seed:SFN:Slot:index:1"`) and so on, in decimal, where `index` is `pduIndex` for codeword 0 and
`pduIndex + 1000` for codeword 1.

Above four layers `secondCodeword` describes codeword 1, and layers are shared between the codewords by
TS 38.211 Table 7.3.1.3-1. It has its own `targetCodeRate`, `qamModOrder`, `modulation`, `mcsIndex`,
`rvIndex`, `newDataIndicator` and `TBSize`; the fields of the same names outside it are codeword 0's, and
everything else is shared. `targetCodeRate` is the rate itself, R between 0 and 1, not R × 1024.

`tbsLbrm` is TBS_LBRM in bits (TS 38.212 §5.4.2.1). The limited buffer always applies to PDSCH.
`nIdPdsch` is n_ID of TS 38.211 §7.3.1.1, already resolved.

A PDSCH of a multicast or broadcast service (DCI formats 4_0 to 4_2) stays in a common frequency resource, whose start and
size take the place of the bandwidth part's in every rule (TS 38.211 §4.4.6). So `BWPStart` and `BWPSize` of its PDU *are*
that resource, and nothing else about it is special to a generator. `bwpId` still names the bandwidth part around it, and the
PDU of its PDCCH has that part's numbers.

### Resource blocks

`pdschTransType` names the case of TS 38.211 §7.3.1.6 that maps virtual to physical blocks:

| Value | Virtual block 0 | Interleaver |
|---|---|---|
| `nonInterleavedOther` | bandwidth part's first | none |
| `nonInterleavedCommon` | CORESET's first | none |
| `interleavedOther` | bandwidth part's first | bandwidth part, bundles of `VRBtoPRBBundleSize` on the common grid |
| `interleavedCommon` | CORESET's first | `initialDlBwpSize` blocks, bundles of 2 on the common grid |
| `interleavedCoreset0` | CORESET's first | `initialDlBwpSize` blocks, bundles of 2 from CORESET#0's first block |

- `resourceAlloc: 1`: virtual blocks `rbStart` to `rbStart + rbSize − 1`.
- `resourceAlloc: 0`: `rbBitmap`, one character per group of `rbgSize` blocks. Groups sit on the common
  grid, so the first and last may be short (TS 38.214 §5.1.2.2.1). `rbStart` is 0 and `rbSize` is the
  number of blocks selected.

Data fills resource elements by subcarrier over *virtual* blocks in ascending order, then by symbol
(TS 38.211 §7.3.1.5). DMRS and PT-RS number the *physical* blocks in ascending order.

### DMRS

- `dlDmrsSymbPos` marks every DMRS symbol of the slot, both symbols of a double-symbol occasion
  included. `mappingType` and `dmrsTypeAPosition` are there to explain it. The first DMRS of a type B
  PDSCH that begins on a CORESET has already been moved past it, and the additional one left out where
  that leaves no room (TS 38.211 §7.4.1.1.2).
- `numFrontLoadDmrsSymbols` is 1 or 2, the symbols of each occasion. With 2, the marked symbols come in
  pairs and w_t alternates within each.
- Subcarrier 0 of the sequence is CRB 0's for `refPoint: 0`, and CORESET#0's first for `refPoint: 1`.
- n_SCID is `SCID`, and n_ID is `dlDmrsScramblingId` for 0 and `dlDmrsScramblingId1` for 1.
- With `lowPaprDmrs`, `dmrs-Downlink-r16` is configured: every CDM group has a sequence of its own, and group 1 uses the
  other n_SCID and its n_ID (TS 38.211 §7.4.1.1.1). PT-RS has the sequence of its own port.
- `dmrsPorts` bit *p* is antenna port 1000 + *p*. Layers take the ports in ascending order.
- DMRS is raised over data by 0, 3 or 4.77 dB for `numDmrsCdmGrpsNoData` 1, 2 or 3 (TS 38.214
  Table 4.1-1). `powerControlOffsetSSDb` is the data.

### Test bits

The test models of TS 38.141-1 have no coding: the bits of a PDSCH or a PDCCH come straight from a PN23 sequence, and
are then scrambled and modulated as usual. `pn23Start` in a PDSCH PDU or in a `dci` says so, and is the number of the
first bit in that sequence. `TBSize` is then 0 and `TX_Data` has no entry. A second codeword goes on where the first ends.

The sequence is that of ITU-T O.150 §5.6: o(t + 23) = o(t) ⊕ o(t + 5) with o(0) to o(22) all 1, and bit t is the
*inverse* of o(t), so it begins with 23 zeros. It repeats after 2²³ − 1 bits.

Each user has a sequence of its own, which starts anew in every frame and goes on from slot to slot (TS 38.141-1
§4.9.2.2). A user is an RNTI among PDSCHs, and all PDCCHs together are one. The editor counts the bits, so a generator
does not need the slots before.

### PT-RS

Present when `ptrs` is; the editor has already left it out where the PDSCH is too short for its time
density (TS 38.214 §5.1.6.3). `PTRSReOffset` 0 to 3 stands for `resourceElementOffset` 00 to 11.
`PTRSPortIndex` *p* is the DMRS port 1000 + *p* it goes with. `PTRSEpreRatioDb` is over the data of one
layer, already resolved from TS 38.214 Table 4.1-2.

### Resource elements to avoid

`rateMatchPatterns` lists everything the PDSCH is mapped around, one rectangle each: `rbSize` blocks
from `rbStart`, every `rbStep`-th of them, the subcarriers in `reMask`, the symbols in `symbPos`. No
data and no PT-RS goes there. A pattern over the PDSCH's own DMRS makes the block undecodable: a
generator must say so.

A CORESET is in it as a whole, unless its author says that nothing reserves it. Then a PDSCH only goes around the
PDCCH that schedules it (TS 38.214 §5.1.4.1).

Blocks that the author reserved (`config.rateMatchPatterns` of the waveform) are in it for the PDSCHs whose device was told
of them, in the slots where they are on, and if they are in a group only when the DCI turns that on. Then they come last,
an entry for each run of blocks.

The list is complete. A generator does not work out what else is in the slot. LTE's reference signals are in it
like anything else: an LTE carrier takes three to five patterns, because its resource blocks need not line up with
ours and are one subcarrier further on above its centre. The document has no other trace of LTE, which is not sent.

## CSI-RS

One PDU per resource and slot. A resource for tracking is two of them, both row 1, four symbols apart.
`CSIType` is `"NZP"`, `"TRS"` (generated alike) or `"ZP"`, which sends nothing: it is there for a reader,
and what it means for a PDSCH is already in that PDSCH's `rateMatchPatterns`.

- `Row` is the row of TS 38.211 Table 7.4.1.5.3-1. `CDMType` and `FreqDensity` repeat what goes with it.
- `FreqDomain` is the frequency allocation with b_0 *first*, unlike the clause, which writes it last. It
  has 4 bits for row 1, 12 for row 2, 3 for row 4 and 6 for the others.
- `SymbL0` and `SymbL1` are l_0 and l_1. `SymbL1` is 0 where the row does not use it.
- `"dot5-even"` and `"dot5-odd"` name *common* resource blocks (TS 38.214 §5.2.2.3.1). `StartRB` and
  `NrOfRBs` span all blocks, sent or not.
- `powerControlOffsetSSDb` is the energy of a resource element over that of an SSS one. The ports of a CDM
  group share it: each has 1/√L of the amplitude, for a group of L. `powerControlOffsetDb` is what a UE
  assumes about a PDSCH when it reports, and changes nothing in the signal.

## PRS

One PDU per resource and slot, in the terms of TS 38.211 §7.4.1.7.

- `symbPos` marks the symbols it is sent on: those from `StartSymbolIndex`, `NrOfSymbols` of them, less
  every symbol an SS/PBCH block uses. The comb still shifts on the symbols skipped.
- The sequence counts from `dl-PRS-PointA`, which is taken to be the carrier's Point A.
- A PRS never shares a resource element with a PDSCH: nothing tells a UE to expect that.

## PUSCH

### Content

`ulSchPresent` says whether there is a transport block. `TBSize`, `TX_Data`, the filler, `targetCodeRate` and
`nIdPusch` work as for a PDSCH, and PDSCHs and PUSCHs of a slot count `pduIndex` together. `tbsLbrm` is 0 where
the buffer is not limited (`rateMatching` left out, TS 38.212 §5.4.2.1).

`uci` holds the lengths of HARQ-ACK and both parts of CSI, 0 for one that is not there, and their bits, first
one first. The content is not interpreted. β offsets are the factors, not their indices, and `alphaScaling` is α.
With a payload of `null` the generator picks the bits: the first ones, most significant first, of the filler
of a transport block whose index is `pduIndex` + 10000 for HARQ-ACK, + 20000 for part 1 and + 30000 for
part 2.

Two more kinds of UCI come with fields of their own, which are only there if the PUSCH has them:

- `cgUciPayload` is the CG-UCI of a configured grant (TS 38.212 Table 6.3.2.1.3-1), always given, with
  `betaOffsetCgUci`. It goes in front of the PUSCH's own HARQ-ACK. If there is any, both have `betaOffsetHarqAck`.
- `otherHarqAckBitLength`, `otherHarqAckPayload` (filler: + 40000) and `betaOffsetOtherHarqAck` are for HARQ-ACK of the
  priority that the PUSCH does not have. `priorityIndex` is the PUSCH's own, and comes with them.

The PDU says what there is. Where it goes is for the generator to follow from TS 38.212 §6.3.2.7: with HARQ-ACK of
the other priority, the places of HARQ-ACK, CSI part 1 and CSI part 2 have

| PUSCH | HARQ-ACK's | CSI part 1's | CSI part 2's |
|---|---|---|---|
| priority 1, with CSI part 1 | CG-UCI and own HARQ-ACK | CSI part 1 | the other HARQ-ACK |
| priority 1, without | CG-UCI and own HARQ-ACK | the other HARQ-ACK | – |
| priority 0, with CG-UCI or own HARQ-ACK | the other HARQ-ACK | CG-UCI and own HARQ-ACK | CSI part 1 |
| priority 0, without | the other HARQ-ACK | CSI part 1 | CSI part 2 |

Each keeps its own β offset. A CSI part 2 that has no place is not in the PDU. Without a transport block, if there is
something in the second place and nothing in the third, what is in the first is padded to two bits with zeros,
even if it is nothing (§6.3.2.1.1). The lengths in the PDU are those before the padding.

A transport block can be sent several times or over several slots (TS 38.214 §6.1.2.1). Each transmission is a PDU
of its own, on the resources it really has:

- `numSlotsTBoMS` is N, the slots a transport block is sized for (1 if it is not spread), and `slotOfTBoMS` which of
  them this is, from 0. `TBSize` is the whole block's. Slot n goes on in the circular buffer after n·H coded bits
  that are no fillers, where H is what a slot without UCI holds (TS 38.212 §6.2.5). For UCI, the block has
  N times the coded bits (§6.3.2.4.1).
- `nominalElements` in `uci` is Σ M_sc,nominal^UCI(l) of repetition type B with a transport block: the elements UCI could
  use if the repetition had not been cut. It is 0 for every other PUSCH.
- `repeats` in `TX_Data` names the PUSCH that sent this transport block first, by `SFN`, `Slot` and `pduIndex`. Its filler
  is the content of this one too. `payloadHex` is already the same in both.

One case the specification leaves open, and every generator has to do it alike: UCI that is cut in two (TS 38.212
§6.3.1.2.1) on an odd number of coded bits leaves one over. It is 0, before scrambling.

### Resource blocks

As for a PDSCH, without interleaving. With `resourceAlloc: 2`, for interlaces (TS 38.214 §6.1.2.2.3), `rbgSize` is 1 and
`rbBitmap` has one character per block of the bandwidth part, in its numbering, for those the PUSCH is on: with
transform precoding the highest are already left out. `rbSize` is how many there are. With `frequencyHopping`, `NrOfSymbols / 2`, rounded down, symbols are
on the blocks from `rbStart` and the rest on those from `secondHopPRB` (TS 38.214 §6.3.1).

### DM-RS

`ulDmrsSymbPos`, `numFrontLoadDmrsSymbols`, `dmrsPorts` and the boost of `numDmrsCdmGrpsNoData` are as for a
PDSCH. Bit *p* of `dmrsPorts` is port *p* of TS 38.211 §6.4.1.1.

- Without transform precoding, n_ID is `ulDmrsScramblingId` for n_SCID (`SCID`) 0 and `ulDmrsScramblingId1` for 1,
  subcarrier 0 of the sequence is CRB 0's, and `lowPaprDmrs` (`dmrs-Uplink-r16`) means what it does for a PDSCH.
- With it, n_ID^RS is `puschIdentity`, `groupOrSequenceHopping` is `"neither"`, `"groupHopping"` or
  `"sequenceHopping"`, and the sequence starts on the PUSCH's first subcarrier (§6.4.1.1.1.2).
- With it and `lowPaprDmrs`, which then comes only with π/2-BPSK (`dmrs-UplinkTransformPrecoding-r16`), the sequences are
  those of type 2 (§5.2.3). n_ID^RS and the seed come from `SCID` and the two scrambling IDs, which are then the
  pi2BPSK-ScramblingIDs. PT-RS keeps `puschIdentity`.

### Layers and precoding

`tpmi` is the row of the codebook for `nrOfLayers` layers on `nrOfAntennaPorts` ports (TS 38.211 Tables 6.3.1.5-1 to
-7), used as printed: the tables already share the power among layers and leave some unused where a device
cannot send at full power from all ports. With `null` there is no codebook. Layer *i* then has antenna
port *i*, and 1/√ν of the amplitude, as in the downlink. DM-RS and PT-RS go through the same precoder.

### PT-RS

- `ptrs`, without transform precoding: one entry in `ports` per PT-RS port, with the DM-RS port it goes with.
  `PTRSEpreRatioDb` is over the data of one layer, resolved from TS 38.214 Table 6.2.3.1-3.
- `transformPtrs`, with it: groups and samples per group before the transform (TS 38.211 §6.4.1.2.2.2). Its scale
  is β' of TS 38.214 Table 6.2.3.2-2 and follows from the modulation.

## PUCCH

One PDU per device and format, TS 38.211 §6.3.2 and §6.4.1.3. A field that its format does not have is 0, false or
null, and means nothing. It is sent from antenna port 0. PUCCHs count in `pduIndex` with the PUSCHs and PDSCHs of
the slot.

- `prbSize` is the number of blocks the device sends on, not the number configured. The editor warns where TS 38.213
  §9.2.3 would have the device use fewer.
- `rbBitmap` is there for an interlaced PUCCH alone, formats 0 to 3 (TS 38.213 §9.2.1), with one character per block of
  the bandwidth part. `prbStart` is then 0. The interlace count M follows from `SubcarrierSpacing` (10 at 15 kHz, 5 at
  30), and block *q* of the bandwidth part has n_IRB = ⌊*q* / M⌋ (TS 38.211 §4.4.4.6).
- With `freqHopFlag`, `NrOfSymbols / 2`, rounded down, symbols are on the blocks from `prbStart` and the rest on those
  from `secondHopPRB`.
- `hoppingId` is n_ID of formats 0, 1, 3 and 4, for the sequence as for the cyclic shift. `groupHopFlag` and
  `sequenceHopFlag` stand for pucch-GroupHopping `enable` and `disable`, and never come together.
- `dataScramblingId` is n_ID of the data of formats 2, 3 and 4. `DmrsScramblingId` is n_ID^0 of the DM-RS of format 2,
  whose subcarrier 0 is CRB 0's.
- `lowPaprDmrs` comes only with formats 3 and 4 and π/2-BPSK (`dmrs-UplinkTransformPrecodingPUCCH-r16`). Their DM-RS are
  then sequences of type 2 without a cyclic shift, with `DmrsScramblingId` in the seed (§6.4.1.3.3.1).
- `PreDftOccLen` and `PreDftOccIdx` are N_SF and n of format 4, and of formats 2 and 3 where a code tells the devices on
  one interlace apart: n_0 and n of TS 38.211 §6.3.2.5.2A and §6.3.2.6.3. A length of 0 is no code. `TimeDomainOccIdx` is i of format 1.
- `powerControlOffsetSSDb` applies to data and DM-RS alike.

Control information:

- On formats 0 and 1, `SrBitLen` is 1 for a positive SR and 0 for none or a negative one. It is no bit, so
  `srPayload` is null. It changes the cyclic shift of format 0 (TS 38.213 Tables 9.2.5-1 and -2). On format 1 it only
  matters without HARQ-ACK, where d(0) is then that of a 0: with HARQ-ACK the resource says that there is an SR.
- On the other formats, SR has up to 4 bits. They go between HARQ-ACK and CSI part 1 (TS 38.212 §6.3.1.1.3).
- `maxCodeRate` is the rate itself, not its index. It shares the coded bits among two parts of CSI (TS 38.212 Table
  6.3.1.4.1-1) and has no other effect on the signal. A part 2 of one or two bits is padded to three with zeros.
- A PUCCH of priority 1 can carry HARQ-ACK of priority 0 too (TS 38.213 §9.2.5.3). On formats 0 and 1, `BitLenHarq` is
  then 2, and the first bit is the one of priority 1. On formats 2 to 4 `BitLenLowPriorityHarq` and
  `lowPriorityHarqPayload` are there, and only then. It is a codeword of its own, never padded, which shares the
  coded bits with HARQ-ACK and SR as CSI part 2 does (TS 38.212 Table 6.3.1.4.3-1). On format 2 it follows them, and on
  formats 3 and 4 it is multiplexed as CSI part 2 is (§6.3.1.6). There is no CSI then.
- A payload of `null` is filled as a PUSCH's is: + 10000 for HARQ-ACK, + 20000 for CSI part 1, + 30000 for CSI part 2,
  + 40000 for SR and + 50000 for HARQ-ACK of priority 0.
- What is left over when UCI is cut in two is 0, as on a PUSCH.

## SRS

TS 38.211 §6.4.1.4. An SRS counts in `pduIndex` with the other channels of its slot. It is sent from antenna
ports 1000 to 1000 + `numAntPorts` − 1, and the ports share its power, so each has 1/√`numAntPorts` of the
amplitude that `powerControlOffsetSSDb` gives.

- `timeStartPosition` is l_0, the first symbol counted from the start of the slot. It is not RRC's `startPosition`,
  which counts back from the end.
- `configIndex` is C_SRS, `bandwidthIndex` B_SRS, `frequencyHopping` b_hop, `frequencyPosition` n_RRC,
  `combSize` K_TC, `numRepetitions` R.
- `frequencyShift` is n_shift. It counts from common resource block 0 if the bandwidth part starts at or below
  common resource block n_shift, and from the start of the bandwidth part otherwise (§6.4.1.4.3).
- `freqScalingFactor` is P_F and `startRBIndex` k_F: only one of P_F parts of the bandwidth is sounded.
  `startRBHopping` moves that part from one round of hops to the next.
- `resourceType` is `periodic`, `semiPersistent` or `aperiodic`. The hop of the first two follows from the time
  since frame 0: they are sent when (slots per frame · `SFN` + `Slot` − `Toffset`) mod `Tsrs` = 0. An aperiodic
  SRS starts its hops anew in every slot, and has 0 for both.
- `forPositioning` says that SRS-PosResource configures it. Its comb offset then changes from symbol to symbol
  (Table 6.4.1.4.3-2), its `sequenceId` goes up to 65535, and it has one port, no hopping and no repetition.

## PRACH

One PDU is one preamble: TS 38.211 §6.3.3 for its sequence and §5.3.2 for its samples. **It is not on the resource
grid.** It has a subcarrier spacing and symbols of its own, may last for several slots, and adds to whatever the grid
gives. The phase of §5.4 does not apply to it.

The document lists only occasions that devices may use (TS 38.213 §8.1), each in the slot of the carrier in which its
prefix begins. A preamble can go on after the last slot of the document, where it is cut off.

- `prachResConfigIndex` is 1 for the preambles of RedCap devices that have random access settings of their own
  (`rach-ConfigCommon` of `initialUplinkBWP-RedCap`, TS 38.213 §17.1), and is not there for those of the cell's
  settings. Both kinds can be in one occasion, with different preambles, and are then two PDUs whose signals add.
- `prachFormat` is this occasion's, so never `"A1/B1"`. `prachSubcarrierSpacing` is Δf_RA in kHz, 1.25 and 5
  included, and `prachSequenceLength` L_RA.
- `prachStartSymbol` is *l* of §5.3.2 counted from the start of the **subframe**: of 15 kHz symbols for long
  preambles, and of the preamble's own for short ones, with a normal cyclic prefix. In FR2 the clause counts from a
  60 kHz slot, and the document has added the symbols before it. At 960 kHz it exceeds 255.
- `timeOccasion` and `numRa` are n_t and n_RA, to tell occasions apart. `prachStartSymbol` and `rbStart` contain them.
- `rbStart` is the first of the `rbSize` = N_RB^RA blocks of the carrier that the occasion takes. The sequence starts
  k̄ subcarriers of its own above that block's first one (Table 6.3.3.2-1).
- `rootSequenceIndex` is the logical one. `numCs` is zeroCorrelationZoneConfig, the row of Tables 6.3.3.1-5 to -7, and
  not N_CS. `restrictedSetConfig` is `"unrestricted"`, `"typeA"` or `"typeB"`. The 64 preambles are counted through
  the shifts of one root and then on to the next, and `preambleIndex` is the one that is sent.
- `powerControlOffsetSSDb` is the power **per Hz**, relative to the SSS. As its subcarriers are narrower, those of
  a preamble at 0 dB have amplitude √(Δf_RA / Δf), if one of the grid's has 1. The values a_k of §5.3.2 are taken
  to have a mean power of 1, that is y_u,v(n) / √L_RA.

## What the document assumes about RRC

A real cell would tell the UE these. The document has no field for them, so a receiver has to assume
the same.

- **Whole CORESETs are reserved.** The UE has a `RateMatchPattern` for every CORESET in the slot, so a
  C-RNTI grant is mapped around all of it, whatever DCIs it carries. Every other RNTI's PDSCH avoids the
  SSB alone, and SIB1 not even that (TS 38.214 §5.1.4). The validator refuses a document where one of
  them overlaps what it does not avoid.
- **Reserved blocks** without a list of devices were told to every device with a C-RNTI, and to the services of MBS in their
  own configuration. A CORESET among them goes before what is said above about CORESETs. The groups are the same for DCI
  formats 1_1 and 1_2 (`rateMatchPatternGroup1DCI-1-2` is `rateMatchPatternGroup1`).
- **Devices have other search spaces too.** The document only has those of the PDCCHs it sends. Above 15 kHz a device needs
  one in the first three symbols of a slot (TS 38.213 §10.1), so one whose PDCCHs are all later is taken to have another.
- **Every UE knows every CSI-RS.** A C-RNTI grant is mapped around all CSI-RS of the slot, except what TS
  38.214 §5.1.4.2 excludes: aperiodic CSI-RS and CSI-RS for mobility. Aperiodic zero-power CSI-RS counts
  when the DCI triggers it.
- **LTE's reference signals.** With LTE carriers in the cell configuration, a C-RNTI grant is mapped around their CRS
  (lte-CRS-ToMatchAround, or lte-CRS-PatternList1 if there are several) unless its UE is said not to know of them. The
  same configuration moves DM-RS (TS 38.211 §7.4.1.1.2), which `dlDmrsSymbPos` already has.
- **An authored CSI-RS or PRS is an occasion.** Period, offset, repetition and muting are not in the
  document; the slots that hold one are the slots it is sent in.
- **DCI fields follow from the grants.** A device was told what its grants in this document need, and no more, per
  RNTI, format and bandwidth part: both resource allocation types if it gets both, the VRB-to-PRB bit if any of its
  grants is interleaved, the hopping flag, the PT-RS port, a second codeword, as many zero-power sets, layers and
  SRS resources as the largest needs. Adding a grant can so change the payload of another one to the same device.
- **DCI fields that are fixed** (TS 38.212 §7.3.1): one cell, no supplementary uplink. In 1_1 and 0_1 HARQ process
  has 4 bits, or 5 if a grant uses a process above 15, DAI 2 (a dynamic HARQ-ACK codebook), TPC 2, PUCCH resource 3, HARQ timing 3, TCI 3, SRS request 2.
  Formats 1_2 and 0_2 have no DAI and no SRS request, a TCI field only if a grant uses it, and as many bits for the
  HARQ process and the redundancy version as their grants need. The rate matching indicator of 1_1, 1_2 and 4_2 has a bit for
  each group that the device has reserved blocks in, in the bandwidth part of its data. PRB bundling size, CBG and
  everything of Release 16 and 17 that these formats could have besides is absent, but for the priority indicator:
  0_1 and 0_2 have it if one of the device's PUSCHs has priority 1.
- **Codebook transmission** is with all codebooks (`fullyAndPartialAndNonCoherent`), maxRank that of the largest grant
  and no full-power mode. Without a codebook, there are as many SRS resources as the largest grant has layers.
- **Time allocation:** default table A, B or C if it has every time that a device's grants in one bandwidth part use, K0
  and K2 included. If not, RRC gave a list with exactly those times, in the order they come, and the field has
  ⌈log2(n)⌉ bits (4 in 0_0 and 1_0). Everything not for one device alone shares one list, except SIB1, which comes
  before any list and is always in a default table.
- **Repetitions of a PUSCH** are the transmissions that the document has. K (`numberOfRepetitions`) is the smallest value
  RRC can give that they are part of, and belongs to the row of the time allocation list, as do N and S and L of type B; S
  is where the first transmission starts. Hops from one transmission to the next set the hopping flag of the DCI. For a
  0_0 of the random access search space, K is in the first bits of the MCS field (TS 38.214 §6.1.4.1).
- **DCI sizes** are aligned as in TS 38.212 §7.3.1.0, for a device that looks for the formats this document sends it
  and for 1_0 in a common search space. A device that is configured for 1_1 looks for 0_1 too; if it is sent only one
  of them, the other is taken to add no size of its own.
- **Only the used DMRS configuration exists**, so the antenna-port field has the width TS 38.212
  Tables 7.3.1.2.2-1 to -4 give it alone.
- **TBS_LBRM** uses the largest bandwidth part that the device has in that link, and `maxMIMO-Layers` as authored (4 if left
  alone, and no more than a RedCap device can have).
- **Bandwidth parts are per device.** A device has every one of its link that was not given to others: the author can give
  one to normal devices, to RedCap devices or to single RNTIs. RedCap devices (TS 38.213 §17.1) have none that is wider than
  20 MHz in FR1 or 100 MHz in FR2, and `initialDownlinkBWP-RedCap` and `initialUplinkBWP-RedCap` in place of the cell's
  initial parts where the document has them. The bandwidth part indicator, every size that counts over an initial or
  active part, and TBS_LBRM come from the list of the device. `cellConfig.bwps` has the parts of all of them, so
  `isInitialBwp` can be true for two in a link. A channel that is not for one device counts as one for RedCap devices if
  only those have the bandwidth part it is in.
