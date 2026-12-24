# The fronthaul capture

Both generators write an O-RAN split 7.2x capture: the C-plane and U-plane messages an O-DU sends to
an O-RU, over eCPRI and Ethernet, with the time each one leaves. This page records the choices the
specification leaves open. Clauses are those of O-RAN.WG4.CUS as published in ETSI TS 103 859 V7.0.2, and those of
compression V17.1.0, which has two methods more.

The Python backend builds every message with ocudu; the Rust generator (`tx/src/fronthaul.rs`) builds
them itself. For the same downlink they write the same file, byte for byte, once Rust is told to round
like ocudu (`likeOcudu`). `backend/tests/test_rust_generator.py` checks that. Only Rust writes an uplink:
what an O-RU would send back if it received exactly that signal.

## Flows

- The O-DU sends the C-plane of both directions and the downlink's samples. The O-RU sends the uplink's samples,
  so their MAC addresses are the other way round.
- Each port of a link is one eAxC: port *p* has the configured identifier plus *p*, which counts in the
  RU_Port_ID bits (§5.1.3.1.6). Layer *i* is on port *i*. The M-plane sets how many bits RU_Port_ID has;
  a CSI-RS of 32 ports needs 5.
- The eCPRI sequence ID counts messages per sender, eAxC and plane, modulo 256. It is the first octet of the
  field; the second is the E bit and a subsequence ID of 0 (§5.1.3.1.7). No message is fragmented.

## Sections

Only what is transmitted is announced and sent.

- Per slot and port, the occupied resource blocks are cut into rectangles: a run of blocks that is the
  same on the next symbol continues its section. A rectangle is one section of type 1.
- `sectionId` is the rectangle's place in the slot's list, ordered by first symbol and then by block, so
  it is unique in the slot (§7.4.1.2.1). Uplink sections are numbered from 2048, because an eAxC may
  have both links in one slot, and a downlink never reaches that number.
- `numPrbc` and `numPrbu` have 8 bits. The full carrier is written as 0, "all"; any other run is cut
  every 255 blocks.
- One C-plane message carries all sections that start on a symbol, and one U-plane message all samples
  of a symbol. `reMask` covers the whole block and `beamId` is 0.
- A message longer than the MTU (9000 octets of Ethernet payload unless set) is continued in another one,
  cut between resource blocks.
- An empty symbol, slot or port sends nothing.

## Compression

All nine methods of `udCompMeth` (§8.3.3.13) can be chosen, with 1 to 16 bits for each I and Q; µ-law needs 3.

- Before compression a sample is an integer of 16 bits, ±32767 for ±1, or of as many bits as are sent if there is
  no compression. Annex A gives examples of algorithms, and geniq does what they do. Halves are rounded away from
  zero by block scaling and µ-law. A value that rounding takes past the largest one stays there.
- **Without `udCompHdr`** the receiver is configured to know the method and the bits. With it, every section of the
  U-plane says them, and the C-plane asks the same of the uplink. The downlink's C-plane has 0 there (§7.5.2.10).
- **Modulation compression** (Annex A.5) sends constellation points in the U-plane and their scale in the C-plane, in
  section extension 4, or 5 where a block has elements of several powers or constellations. The generator records
  both for each element as it writes it. The scale has 11 bits, and nothing else is lost.
  - A section then has blocks of the same bits, elements and scales, so there are more of them. With PT-RS in every
    second block each block is one. An eAxC has 2048 for the downlink of a slot; if that is not enough, geniq
    says so.
  - Its bits are those of the largest constellation: 1 for QPSK, 2 for 16QAM and BPSK, up to 5 for 1024QAM. As they
    change from section to section, `udCompHdr` is always there.
  - `reMask` has the elements in use. The others are sent as 0.
  - It is for the downlink only. The uplink and PRACH have block floating point instead.
- **Only used elements**: those that are exactly 0 are left out, and a mask says which (Annex A.6). `udCompLen` is
  there, and counts the octets of the section's blocks. With masks in the section's header, one is for every other
  block, so a section is cited again where neither fits.

## PRACH

A preamble is asked for and sent apart from the grid, by a C-plane message of section type 3 (§4.3.2, §7.4.2) and
U-plane messages in its own numerology.

- PRACH has an eAxC of its own: `prachEaxcId`, or else the one after those of the ports. With 4 ports that is 4, as it is
  in ocudu.
- Preambles of RedCap devices with random access settings of their own (`prachResConfigIndex` 1) are in the eAxC after
  that, because they can have another numerology. An occasion that both kinds of device use is asked for once, in the
  first of the two, and its elements are the sum of what is sent there.
- One C-plane message for each occasion in time, with a section for each in frequency. `sectionId` is
  4032 + 8·n_t + n_RA, above any of the uplink's, in case both are given the same eAxC.
- `cpLength` is 0. Then `timeOffset` is where the first repetition starts, after the prefix, and `slotId` and
  `startSymbolId` name the last symbol to start by then. All count in the preamble's numerology, or 15 kHz if
  that is less. For a long prefix that can be a later symbol, or even slot, than the one the preamble begins in.
- `numPrbc` counts blocks of the preamble's subcarriers: all that the occasion takes, not only those with its
  sequence. The first element is the first guard tone (§7.4.4.3). `freqOffset` is the distance from the carrier's
  centre to it, in half subcarriers of the preamble.
- `frameStructure` has the smallest transform that holds the sequence. The radio may use another (§7.4.4.13).
- `numSymbol` is the number of repetitions, and the U-plane's `symbolId` counts them from `startSymbolId` on.
- The C-plane leaves 500 µs before the symbol it names. Each repetition is sent when it is over.
- An element is `10^(ratio/20)` times the uplink's gain, as an element of the grid with the same power per Hz.

## An SS/PBCH block on subcarriers of its own

A block with another spacing than the carrier's, or between two of its subcarriers, is sent apart from the grid, by
C-plane messages of section type 3 (§7.4.2) and U-plane messages in its own numerology.

- It has eAxCs of its own, one for each port: `ssbEaxcId` plus the port, or else those after PRACH's. A radio that takes
  no mixed numerology on one eAxC needs them (§5.1.3.1.6).
- With such blocks at several frequencies, as for RedCap devices, each frequency has as many more, one after the other:
  first those of the cell's own SSB, then the others from the lowest up. One whose elements are the carrier's is in the
  grid and has none.
- `slotId` and `startSymbolId` count in the block's numerology. In case E some blocks are in two slots of 240 kHz, and
  then in two messages.
- `freqOffset` is the distance from the carrier's centre to the block's first subcarrier, in half subcarriers of its own
  (§7.4.5.11). `startPrbc` counts from there, and there are 20 blocks.
- `timeOffset` says the same as `startSymbolId`: from the start of the slot to the start of that symbol's prefix
  (§7.4.4.12). `cpLength` is the prefix (§7.4.4.14). Both are in units of 1/30.72 MHz.
- `frameStructure` has a transform of 256, the smallest that holds the block. The radio may use another.
- `sectionId` is 128 times the block's first symbol in the slot, plus its place in the list. Compression, gain and the
  500 µs are those of the grid.

## Time

A U-plane message leaves when its symbol starts, by TS 38.211 §5.3.1, rounded down to a nanosecond. A
C-plane message leaves 500 µs before the first symbol it describes. The file starts at time 0 with the
C-plane of a slot that starts at frame 0, so all symbols are 500 µs later than their place in the frame.
Frames keep counting where the SFN starts again. This is how an O-DU with no transport delay would send;
a real O-RU's reception window (§4.4) depends on its own profile.

Uplink samples leave once their symbol is over. A real O-RU needs some time more, which its profile says too.

## Level

Compression takes samples in ±1. One gain, `min(1, 0.95 / peak)`, applies to every
slot and port of a link, so that their relative power is kept. With modulation compression the magnitude of an element
has to stay within 1, and the peak counts √2 times. The peak follows from the configured powers and
constellations, not from the samples: a generator that streams has to know the gain before it has seen
the last slot. Uplink channels that meet on a port count together. PRACH counts by itself, as nothing is added to it here. With transform precoding samples are nearly Gaussian, and the peak is taken to be 5.5σ, or what the
constellation can add up to if that is less: beyond it a value of I or Q is clipped, about once in 10⁷. The gain is not
in the capture. A real deployment agrees the reference level over the
M-plane, and a reader of the file gets it from `configured_gain` or from the document.

## What is not here

- Carriers, preambles and SS/PBCH blocks at 480 and 960 kHz. The codes of `frameStructure` end at 240 kHz (§7.4.4.13), and those
  of the newest edition, V17.1.0, do too. geniq gives samples and FAPI for them, and says why there is no
  capture.
- An SS/PBCH block a quarter of a subcarrier off, as `freqOffset` counts halves. Only one of 240 kHz on a carrier of
  60 kHz can be.
- Beamforming weights, and section extensions other than 4 and 5.
