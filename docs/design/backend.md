# The test bench — Design

`backend/` is not part of the app. The browser generates with `tx/`, and this is what `tx/` is checked with: a second generator
for the same document, on ocudu's physical layer, and the verifiers that read the files back. Goal: **spec-accurate where the
spec is reachable, explicit where it is not.**

## Concept

The editor authors a waveform and *derives* a FAPI-shaped projection from it. The backend
turns that projection into files. Nothing in between re-derives anything.

```
editor (TypeScript)                       backend (Python + ocudu)

  waveform          ──derive──▶  fapi ─────────────────────────────▶  <stem>.fapi
  (authored,                     (per-slot PDUs, SSB/SI/PRACH             │
   lossless)                      occasions expanded to SFN+slot)         │
                                        │                                 │
                                        └─▶ GridGenerator ─▶ grids ──┬──▶ <stem>.pcap
                                            (ocudu processors)       └──▶ <stem>.iq
                                                                          + .iq.json
```

One document in, three artifacts out, each with a verifier that reads it back.

## Why the backend consumes `fapi`

The `fapi` section is not a convenience copy of the waveform — it is the *expansion*.
SSB candidate positions (TS 38.213 §4.1), SI occasions and windows (§13, TS 38.331
§5.2.2.3.2) and PRACH occasions (TS 38.211 §6.3.3) arrive as concrete PDUs stamped with
an explicit SFN and slot. Reading `waveform` instead would mean reimplementing that
occasion math in Python — a second implementation of the hardest arithmetic in the
project, and a second chance to get it wrong.

Note the deliberate asymmetry with the TypeScript importer, which does the opposite:

| | reads | ignores | because |
|---|---|---|---|
| editor import | `waveform` | `fapi` | trusting derived data would let a hand-edited file put the editor in a state it could not have authored |
| backend | `fapi` | `waveform`'s scheduling | re-deriving is exactly what the section exists to avoid |

Both treat `waveform` as the source of truth; they sit on opposite sides of the derivation.
A test asserts that re-deriving reproduces `fapi` exactly, so the cache cannot drift.

**One exception, stated rather than hidden.** `GridGenerator._resolve_mib_config` reaches
into `waveform.si.sib1` for the CORESET#0 / SearchSpace#0 parameters, because the
projection carries the *scheduled* SIB1 PDUs but not the resolved §13 parameters the MIB's
`pdcch-ConfigSIB1` has to encode. Those are solved back into a table index
(`generate/mib.py`), and an unreachable combination is reported as a warning rather than
approximated to a nearby index — a MIB pointing at a CORESET the PDCCH does not occupy
gives a signal that measures correctly and decodes nowhere.

## The three artifacts

| Artifact | Built from | Verified by | Expected residual |
|---|---|---|---|
| `<stem>.fapi` | the projection, directly | decode and compare field for field | exact, no tolerance |
| `<stem>.pcap` | the resource grids | ocudu's own OFH decoders, grid vs grid | BFP-9 quantisation, ≈ −48 dB |
| `<stem>.iq` (+ `.iq.json`) | the same resource grids | OFDM demodulation back to the grid; separately, a blind UE-side receiver | exact at the bf16 grid (int16 samples, ≈ −80 dB) |

The grids are generated **once** per run and handed to both the pcap and the IQ path.
That is not only a speed argument: the two artifacts are meant to describe the same
signal, and two independent generation passes are two chances for them to differ.

The IQ artifact's arithmetic check demodulates each slot and compares it against the grid
it came from, which localises a fault to a slot. The interesting check is the other one:
a blind UE-side receiver, which is given the samples and nothing else, and has to acquire,
read the MIB and find SIB1 over an impaired channel.

The sidecar is not optional. Raw samples do not say their own sample rate, and a guessed
sample rate produces a plausible-looking and entirely wrong analysis; burying a header in
the samples instead would break every instrument and SDR tool that reads a raw file.

## What the FAPI artifact is, precisely

A documented, versioned binary encoding. Little-endian throughout:

```
0   8  magic "GENQFAPI"
8   2  format version major
10  2  format version minor
12  4  schema digest — sha256 of the field table's signature, first 4 bytes
16  4  payload length
20  n  the projection, per fapi/schema.py
```

Its fields come from the projection and its widths follow ocudu's `fapi::` structs, so the
mapping to a real FAPI implementation is 1:1. The digest is what makes the file safe to
hand around: a decoder built against a different field table refuses it outright instead
of walking off the end of a struct and reporting plausible nonsense. Round-tripping is
exact — `decode(encode(x)) == canonicalize(x)` with no tolerances, preserving even whether
a number was written `20` or `20.0`; the single normalisation is that hex payloads come
back lowercase.

**It is not SCF 222.10 packed wire format.** Those field tables were not available to this
project. A codec that claimed to be SCF while guessing field offsets and packed enum
values would be worse than one that is honest about its own framing: it would produce
files that look interoperable, fail against a real L1 in ways nobody can attribute, and
quietly teach everyone downstream the wrong offsets. Swapping in true SCF packing later is
a change behind the same interface — same projection, same verifier, different `wire`
layer.

## Where the C++/Python boundary sits

**ocudu is a git submodule** at `third_party/ocudu`, pinned to one commit (see
`third_party/README.md`). The bindings live in `backend/ocudu_py` and link against it as an
ordinary CMake dependency. ocudu's own files are never changed.

The rule for what goes in C++: **ocudu already implements the 3GPP procedure correctly.** Where it
does not, [ocudu-deviations.md](../conformance/ocudu-deviations.md) records the difference.

| | |
|---|---|
| ocudu (C++) | LDPC and polar coding, scrambling, modulation, DMRS generation and placement, PBCH, the OFDM modulator/demodulator, O-RAN C-plane/U-plane message building and parsing, eCPRI framing, block floating point compression, band tables |
| geniq (Python) | reading the document, routing projection fields to processors, transport block choice, MIB assembly, which fronthaul messages a slot needs and when they were transmitted, Ethernet/pcap framing, artifact framing, the channel model, the receiver, the CLI |

In the generator, reimplementing any of the left-hand column in numpy would be a second
chance to get the spec wrong. The reference implementation (`src/geniq_reference`) does it on purpose,
as an independent check. Writing any of the right-hand column in C++ would put orchestration behind a
compile step for no accuracy gained.

## The command line

```
geniq generate <document.json> [--out DIR] [--fapi] [--pcap] [--iq] [--all]
                                [--seed N] [--iq-dtype complex64|int16]
geniq verify   <document.json> [--fapi PATH] [--pcap PATH] [--iq PATH] [--seed N]
```

Exit codes are interface, so a build step can branch on them: `0` success, `1`
verification failed, `2` the command line or the document could not be used. The 1/2 split
is what distinguishes "the generator has a bug" from "you pointed me at the wrong file".

`--seed` fills in transport blocks the document leaves unspecified (`payloadHex: null`).
The bytes are derived from `(seed, SFN, slot, pduIndex)` by SHA-256 rather than drawn from
an RNG, so one slot's payload cannot depend on how many slots were generated before it.
It appears on `verify` as well, and must match: verification re-derives the signal, and a
different seed makes every slot legitimately disagree.

## Known gaps

**Channels the generator does not emit.** It generates the whole downlink. ocudu has no uplink transmitter
(OD-004), so uplink channels are left out with a warning per slot; the Rust generator is the one that sends them.
These and the other places where the signal falls short of the specification
are listed in [known-gaps.md](../conformance/known-gaps.md).

Layer *i* is transmitted on port *i*; there is no precoding across ports. What the fronthaul capture
holds, and why, is in [fronthaul.md](fronthaul.md).

**What the blind receivers follow.** The Python one and `rx/` read DCI formats 1_0 and 1_1 whose PDSCH is in the same
slot at a time of default table A (SIB1's own tables apart). They have no RRC, so they cannot know a list of times,
a slot offset or the compact formats; tests that need those compare the signal with a second generator instead.

**No downlink U-plane decoder in ocudu.** Its U-plane builder always stamps
`dataDirection = downlink` (a DU only transmits downlink user plane) and its decoder always
demands uplink (a DU only receives uplink); nothing in the tree decodes a downlink U-plane
message, because its RU emulator reads the direction from configuration rather than from
the octet. So verifying a downlink capture means clearing that one bit on a copy before
handing the message to ocudu's parser — `decode_uplane(..., force_uplink=True)`, with the
true direction reported back separately. O-RAN WG4 §6.3.2 puts `dataDirection` in the top
bit of octet 0, and a test pins that position against ocudu's own builder, so a future
release that moves the field fails loudly instead of parsing garbage.

**No fronthaul round trip is bit-exact.** ocudu returns decoded IQ as `cbf16_t` — a brain
float with an 8-bit mantissa — so roughly 2⁻⁸ of relative error is the floor for *any*
message read back through this API, regardless of the compression setting. This is why
capture verification is an EVM comparison rather than an equality assertion: with BFP-9 the
compression dominates (measured ≈ −48 dB) and with compression off the sample type does
(better than −50 dB, but never zero). A framing or ordering defect is orders of magnitude
larger than either, so the check still fails loudly for the things it is meant to catch.

**Transport configuration is not exposed.** The CLI generates and verifies with
`OfhConfig`'s defaults (BFP-9, one VLAN, eAxC from 0). A capture built with different
compression can be verified through the library but not through `geniq verify`.

**The receiver's channel estimator is least squares, unsmoothed.** Every downlink decode
path — PBCH, PDCCH, PDSCH — estimates the channel the same way: divide the received DM-RS by
the known reference (rendered by ocudu's own processor for the hypothesised cell), then
interpolate the comb-spaced pilots linearly onto the data resource elements — across
frequency, and across DM-RS symbols in time for PDSCH — and zero-force equalise. It is a
genuine estimate, not an assumed-perfect one, and it is what carries decoding through carrier
frequency offset, timing offset and TDL fading. But it does no denoising: no MMSE, no
averaging over the coherence bandwidth. That is the dominant cost in the receiver's link
budget: `test_the_channel_estimator_and_not_the_code_sets_the_noise_floor` shows QPSK failing
at 1 dB with the real (noisy) pilots, then decoding at the same SNR the moment the pilots are
replaced with noiseless ones — everything else identical. So the working points the suite
records (QPSK passing with margin around 7 dB) are set by the estimator, not the LDPC code;
the observed gap to a perfect estimate is several dB. The test pins that *attribution* — it
is the estimator to improve, not the decoder — rather than a precise decibel figure. MMSE /
pilot averaging is the obvious improvement and is deliberately not done. The receiver
also has **no spatial processing**: it reads several layers only when each arrives on a receive
port of its own. Separating layers that arrive mixed is the Rust receiver's job (`rx/`).

**Not signal analysis.** EVM against a demodulated reference, PAPR, spectrum masks and ACLR
are measurements of a generated waveform, not of a configuration. `domain/validate.ts`
deliberately stops at configuration validity, and nothing here claims to measure a signal.
