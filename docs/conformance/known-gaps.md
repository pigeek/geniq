# What the specification defines and geniq does not do yet

These are our gaps, not ocudu's. Where ocudu cannot help check the work, the entry points to
[ocudu-deviations.md](ocudu-deviations.md). The list holds what has been found so far; it is not the
result of a full audit against the specification.

**How it shows today** matters most. *Silent* means geniq produces a plausible signal that is not
what was asked for, with no warning. Those come first. Numbers are never reused; fixed gaps move to
the table at the end.

## Silent

None known.

## Refused or reported

| ID | What is missing | How it shows today |
|---|---|---|
| GAP-53 | Channels in a bandwidth part with another subcarrier spacing or cyclic prefix than the carrier's (TS 38.211 §4.4.5: a carrier has a resource grid for each). Such a part can be set up, and counts in the DCIs of the devices that have it | An error where a channel is in one |
| GAP-54 | The contents of SIB2 and later are not written, so what a device learns there about other cells, warnings, positioning, the MCCH (SIB20) or TRS for idle devices (SIB17) has to be given as bytes (TS 38.331 §6.3.1) | The dialog asks for hex. Without any, test bits are sent |

## Fixed

| ID | What it was | What checks it now |
|---|---|---|
| GAP-01 | SIB1 used the wrong interleaving when CORESET#0 started on an odd resource block | `test_pdsch_mapping.py`, `test_sib1.py`, and `rx/` reading SIB1 blind |
| GAP-02 | The "Antenna ports" setting was ignored | `test_pdsch_mapping.py`, `dmrs.test.ts` |
| GAP-03 | PT-RS was left out without a warning | `test_pdsch_mapping.py`; ocudu's own limits are OD-002 and OD-009 |
| GAP-04 | A VRB-to-PRB bundle size of 4 was ignored | `test_pdsch_mapping.py`, `vrb.test.ts` |
| GAP-05 | The rate-matching buffer limit was a constant | `grant.test.ts`, `test_pdsch_mapping.py` |
| GAP-06 | The test fixtures contained no SIB1 | `scripts/export-fixtures.ts` refuses a fixture the validator rejects; `test_sib1.py` |
| GAP-07 | PDSCH mapping type B was "not built yet" | `dmrs.test.ts`, `occupancy.test.ts` (waiting for a CORESET), `pdsch-dmrs` against ocudu |
| GAP-08 | So was double-symbol PDSCH DMRS | `pdsch-dmrs` against ocudu, and both types through `rx/` in `test_tx_to_rx.py` |
| GAP-09 | DMRS type 2 was not received by `rx/` | `test_tx_to_rx.py` with `beyond-ocudu/pdsch`; ocudu's refusal stays OD-001 |
| GAP-10 | `rx/` could not receive two codewords | `test_tx_to_rx.py`, 5 to 8 layers through an 8x8 channel |
| GAP-11 | CSI-RS and PRS were left out of the signal, and PDSCH was not mapped around CSI-RS | `reference-signals` against ocudu, `beyond-ocudu/csi-rs` and `beyond-ocudu/prs` against the reference, `test_reference_signals.py`, `referenceSignals.test.ts` |
| GAP-12 | PRACH was left out of the signal | `test_prach.py`: samples against the reference and ocudu's demodulator and detector, the capture against the samples; `prach.test.ts` |
| GAP-13 | 480 and 960 kHz were not offered, and neither were most bandwidths of FR2 | `test_fr2_2.py`, `nr.test.ts`, `ssb.test.ts`, `si.test.ts`; ocudu's limits are OD-003 and OD-036 |
| GAP-14 | The fronthaul had block floating point only | `test_fronthaul_compression.py`; ocudu has two of the nine methods: OD-005 |
| GAP-15 | 1024QAM was not offered | `scheduling.test.ts` for the MCS table |
| GAP-16 | Downlink resource allocation type 0 was not offered | `vrb.test.ts` |
| GAP-17 | `geniq generate` reported an ocudu refusal as a crash | `test_cli.py` |
| GAP-18 | An SS/PBCH block could not have subcarriers of its own: another spacing, or an odd k_SSB at 30 kHz | `test_ssb_grids.py`: elements against ocudu and the reference, samples and capture against the reference; `ssb.test.ts`, `validate.test.ts`; ocudu's limits are OD-037 |
| GAP-19 | The fronthaul capture and the IQ file carried one transmit port | `test_ofh.py`, `test_cli.py` |
| GAP-20 | The editor did not check start symbol and length against the time allocation tables | `validate.test.ts` |
| GAP-21 | A PDSCH could not be mapped around the reference signals of an LTE carrier | `test_lte_crs.py`: the patterns against TS 36.211 in the reference; `lte-crs` against ocudu, `beyond-ocudu/lte-crs` against the reference; `lteCrs.test.ts`. ocudu's limits are OD-016 and OD-017 |
| GAP-22 | Two PDSCHs or PUSCHs on the same resource blocks were reported as a collision | `sharing.test.ts`; `mu-mimo` against ocudu, which gets a grid for each further device, `beyond-ocudu/mu-mimo` and `uplink/mu-mimo` against the reference; `rx/` separates the devices behind a mixing channel in `test_tx_to_rx.py` |
| GAP-23 | DCI formats other than 1_0 and 1_1 were not built, so nothing scheduled a PUSCH | `test_dci_payloads.py` against ocudu's packer; `dci.test.ts` bit by bit for what it does not have (OD-039) and for the size alignment (OD-038) |
| GAP-24 | SIB1 could not be sent beside its SSB (multiplexing patterns 2 and 3), and SI and paging always used time allocation table A | `coreset0.test.ts` for the tables and every beam's slots and symbols; `sib1-beside-ssb` against ocudu, `beyond-ocudu/sib1-beside-ssb` and two in `ssb/` against the reference |
| GAP-25 | Flexible symbols were closed to both links, a period could not have two patterns, and uplink slots came before flexible ones instead of last | `nr.test.ts`, `constraints.test.ts`, `validate.test.ts` |
| GAP-27 | The resource-element view drew PT-RS from a simplified pattern | `reMap.test.ts` |
| GAP-28 | eCPRI sequence numbers were in the wrong octet, so a radio saw them stand still | `test_ofh.py`, which reads the octets itself |
| GAP-26 | Low-PAPR DMRS sequences of Release 16 were missing: one for each CDM group, and those for π/2-BPSK on PUSCH and PUCCH | `pdsch-low-papr` against ocudu, for the one case it can be made to do (OD-040); `beyond-ocudu/low-papr` and `uplink/low-papr` against the reference; `low_papr.rs`; `pusch.test.ts`, `pucch.test.ts` |
| GAP-29 | PUSCH of Release 16 and 17 was missing: repetition type B, transport blocks over several slots (OD-041), interlaces (OD-042), UCI of configured grants and of two priorities (OD-043) | `uplink/repetitions`, `shared-spectrum/` and `uplink/uci-priorities*` against the reference, and random channels; ocudu decodes the PUSCHs of two priorities when told in its own terms; `pusch.test.ts`, `repetition.test.ts` |
| GAP-30 | PUCCH had neither interlaces (OD-042) nor UCI of two priorities (OD-043) | the same documents against the reference; `pucch.test.ts` |
| GAP-31 | PRACH with 571 or 1151 elements could not have several occasions in frequency, one in each RB set of shared spectrum | `test_prach.py` with `shared-spectrum/`: samples against the reference, and the requests of the capture worked out by hand; `prach.test.ts`, `rbSets.test.ts` |
| GAP-32 | With SIB1 of two beams in one slot, the MIB said that there is no SIB1 | `test_rust_generator.py`, `test_reference.py` and `test_reference_control.py` for every row of the tables; `si.test.ts` |
| GAP-33 | A PDCCH could only schedule a PDSCH of its own slot | `grants.test.ts`, `validate.test.ts`, and `uplink/grants` with K0 and K2 above 0 through both generators |
| GAP-37 | On a PUSCH without UL-SCH, HARQ-ACK of one bit next to CSI part 1 was not padded to two bits, and the elements kept for it when there is none stayed 0 (TS 38.212 §6.3.2.1.1). Both generators had the same mistake, and the contract called the case open | `pusch.test.ts`; `uplink/pusch` and random PUSCHs against the reference and ocudu, which decodes them when told of two bits |
| GAP-35 | SS/PBCH blocks of shared spectrum were sent as in licensed spectrum: no 10 or 20 candidates that share a few indices (`ssb-PositionQCL`), and no CORESET#0 from Tables 13-1A and 13-4A. `rx/` did not expect the longer DCIs either | `test_rust_generator.py` for every candidate against the reference, `beyond-ocudu/ssb-shared-*`; `rx/` reads the MIB and SIB1 of both in `test_tx_to_rx.py`; `ssb.test.ts`. ocudu's limits are OD-045 |
| GAP-38 | `rx/` took the DM-RS of a PBCH from the half frame, which is right with 4 SSBs and wrong with 8 or 64, so it could not read most of those (TS 38.211 §7.4.1.4.1) | `test_tx_to_rx.py`, all eight SSBs in either half of a frame |
| GAP-36 | An uplink channel of shared spectrum could not begin early, its DCIs always said that it does not, and above 52.6 GHz they had no field for the channel access | `channelAccess.test.ts`, `test_cp_extension.py`, `test_fr2_2.py`; ocudu has none of it (OD-046) |
| GAP-34 | DCI formats 4_0 to 4_2, which schedule multicast and broadcast services, and 3_0 and 3_1, which schedule a sidelink, were not offered | `mbs.test.ts` bit by bit; `mbs` and `group-dcis` through both generators and the reference (OD-039). The grants of a sidelink are written out, because a base station does not send what they schedule |
| GAP-39 | The presets carried the names of standard test signals without being them: "TM2" had a boosted block over a full carrier, "TM3.2" was 16QAM everywhere, six of the ten test models were missing, all had coded data, and "FRC A3-1" and the like are names of uplink channels | `presets.test.ts` against the tables of TS 38.141-1 §4.9.2 and TS 38.101-1 Annex A.3; `test_test_models.py`, which reads the test bits from the grid; `beyond-ocudu/nr-fr1-tm*` and `dl-rmc-*` through both generators. ocudu has no test bits (OD-047) |
| GAP-40 | A PDSCH always went around a whole CORESET. Without a rate-match pattern for that it goes around the PDCCH that schedules it only (TS 38.214 §5.1.4.1) | `unreserved-coreset` against ocudu and the reference |
| GAP-42 | Every device was taken to have every bandwidth part of the waveform. With devices that have different ones, DCI formats 0_1 and 1_1 could have a bandwidth part indicator of the wrong length, 0_0 and 1_0 the wrong size, and TBS_LBRM was too large. It showed nowhere | `redcap.test.ts`; `test_redcap.py`, where ocudu packs the same DCIs from what each device was configured with; `redcap` and `uplink/redcap` through both generators and the reference. ocudu has no such cell: OD-048 |
| GAP-41 | A CSI-RS could not reach the end of a bandwidth part whose width is no multiple of four, such as 273 (TS 38.214 §5.2.2.3.1), so a tracking CSI-RS over all of it was refused | `referenceSignals.test.ts`, `fr2-2/960khz`, `dl-rmc-*` |
| GAP-43 | A bandwidth part of RedCap devices could have no SSB of its own (`NonCellDefiningSSB`, TS 38.213 §17.1). A carrier had one SSB in frequency | `redcap.test.ts`; `redcap-ssb` and `redcap-ssb-fr2` against ocudu, `beyond-ocudu/redcap-ssb` and `ssb/redcap-between` against the reference; the MIB is read back in `test_tx_to_rx.py`. OD-049 |
| GAP-44 | RedCap devices could have no random access settings of their own (`rach-ConfigCommon` of `initialUplinkBWP-RedCap`, TS 38.213 §17.1). There was one PRACH, counted from the cell's initial uplink bandwidth part | `redcap.test.ts`; `prach/redcap` and `prach/redcap-shared` against the reference; in `test_prach.py`, ocudu detects both preambles of a shared occasion |
| GAP-49 | Two PDCCHs of one CORESET with `precoderGranularity` "allContiguousRBs" were refused, although DM-RS there belongs to both (TS 38.211 §7.4.1.3.2) | `coresets.test.ts`; `beyond-ocudu/shared-coreset` through `tx/`, the reference and `rx/` |
| GAP-50 | Nothing was said about a PDCCH in a slot or on a symbol where its own search space is not monitored (TS 38.213 §10.1) | `coresets.test.ts` |
| GAP-48 | No PDCCH but those of system information could be in CORESET#0, where paging and random access responses often are. In a CORESET of its own on the same blocks, DM-RS and the interleaved VRB mapping count from other blocks (TS 38.211 §7.4.1.3.2, §7.3.1.6) | `coresets.test.ts`; `coreset-0` against ocudu and the reference; in `test_sib1.py`, a receiver that has only the MIB finds and decodes both |
| GAP-51 | A PDCCH could begin on the first three symbols of a slot only. A CORESET can begin wherever it ends within the slot (`monitoringSymbolsWithinSlot`, TS 38.213 §10.1) | `constraints.test.ts`, `coresets.test.ts`; `late-pdcchs` against ocudu and the reference |
| GAP-47 | Every device was taken to be able to send and receive at once in FDD, which some RedCap devices are not (half duplex, TS 38.213 §17.2), and nothing was said where one was given both | `turnaround.test.ts`. The signal is the same |
| GAP-52 | The time a device needs between receiving and sending left out that it sends N_TA,offset earlier than the cell counts (TS 38.211 §4.3.1). One symbol passed at 60 and 120 kHz where it takes two, and one was asked for before receiving where it takes none. From one slot to the next nothing was checked | `nr.test.ts`, `turnaround.test.ts` |
| GAP-46 | There were no rate-match patterns but for CORESETs (`RateMatchPattern`, TS 38.214 §5.1.4.1). Data of normal devices could not go around an SSB for RedCap devices, and no data around a PRS or what another device gets | `rateMatch.test.ts`; `reserved-blocks` against ocudu, `tx/` and the reference; `test_redcap.py` for the DCI field |
| GAP-45 | An SSB for RedCap devices was refused in shared spectrum. It has the places, the window and the `ssb-PositionQCL` of the cell's, and says 31 in all of `ssb-SubcarrierOffset` (TS 38.211 §7.4.3.1) | `redcap.test.ts`; `redcap-ssb-shared` against the reference and `rx/`, `redcap-ssb-shared-fr2-2` against ocudu |
| GAP-55 | SIB1 had to be given as bytes, so by default it was test bits that no device can read, and nothing in it followed the waveform: random access, search spaces, paging, or what is different for RedCap devices (TS 38.331 §6.2.2) | `asn1.test.ts` and `sib1.test.ts` against X.691 and TS 38.331; `test_sib1_contents.py`, where ocudu reads every one; `sib1` against ocudu and the reference; `test_tx_to_rx.py` from the samples |
| GAP-56 | Nothing compared the bytes of SIB1 and SI messages with their transport block, or refused them above QPSK (TS 38.214 §5.1.3.1). The generator stopped at the first one that was too long | `sib1.test.ts` |
