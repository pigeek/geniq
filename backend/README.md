# The test bench

Holds the generator in `tx/` to [ocudu](../third_party/README.md) and to a reference written from the specification. The app does
not use any of this.

It is a second generator for the same waveform document, on ocudu's physical layer, and it reads each file back to check
that it says what the document says:

| Artifact | Produced from | Verified by |
|---|---|---|
| `fapi` | the document's derived projection | decoding it and comparing field for field |
| `pcap` | the resource grid | decoding with ocudu's OFH decoders, comparing grids |
| `iq` | the resource grid | a blind UE receiver over an impaired channel |

The spec-critical DSP is ocudu's, reached through a thin `ocudu_py` extension.
Orchestration, artifact framing and the receiver are Python — the rule for putting
something in C++ is that ocudu already implements the 3GPP procedure correctly and
reimplementing it in numpy would be a second chance to get it wrong.
`src/geniq_reference` does reimplement it, on purpose: it is the check on everything
ocudu does not cover.

## Input

The editor's exported JSON, whose `fapi` section carries per-slot DL_TTI /
UL_TTI / TX_Data PDUs with SSB, SIB and PRACH occasions **already expanded** to
concrete SFN and slot numbers. That expansion is why the backend never
reimplements TS 38.213 §4.1 or §13. See `src/domain/serialize.ts`.

Regenerate the committed test documents after changing the projection:

```bash
npm run fixtures     # from the repository root
```

## Using it

One command writes the artifacts, another reads them back. After the setup below:

```bash
geniq() { PYTHONPATH="$PWD/src:$PWD/build/ext" "$PWD/.venv/bin/python" -m geniq_backend.cli "$@"; }
```

```
geniq generate <document.json> [--out DIR] [--fapi] [--pcap] [--iq] [--all]
                                [--seed N] [--iq-dtype complex64|int16]
geniq verify   <document.json> [--fapi PATH] [--pcap PATH] [--iq PATH] [--seed N]
```

With no artifact flag, `generate` writes all three, named after the document.
`verify` re-derives from the document and checks whatever it finds; without an
explicit path it looks in the working directory, and an artifact that was never
generated is skipped rather than failed.

```console
$ geniq generate tests/fixtures/fdd-qpsk.json --out out
tests/fixtures/fdd-qpsk.json: FDD, QPSK — 10 slots over 1 frame(s), 52 RB @ 15 kHz (mu=0)
  fapi  out/fdd-qpsk.fapi  13.1 KiB  10 slots, 1 frame(s)
  pcap  out/fdd-qpsk.pcap  185.5 KiB  160 packets over 10 slots
  iq    out/fdd-qpsk.iq  1.2 MiB  153600 samples (complex64), 10.000 ms @ 15.360 MHz
        out/fdd-qpsk.iq.json  2.2 KiB  sample rate, slot offsets, warnings

$ geniq verify tests/fixtures/fdd-qpsk.json --fapi out/fdd-qpsk.fapi --pcap out/fdd-qpsk.pcap --iq out/fdd-qpsk.iq
tests/fixtures/fdd-qpsk.json: FDD, QPSK — 10 slots over 1 frame(s), 52 RB @ 15 kHz (mu=0)
  fapi  out/fdd-qpsk.fapi  OK    projection reproduced exactly (10 slots)
  pcap  out/fdd-qpsk.pcap  OK    140 symbols over 10 slots, 20 C-plane, max EVM -46.0 dB
  iq    out/fdd-qpsk.iq  OK    10 slots demodulated, 153600 samples, 10.000 ms, max EVM -inf dB
3 artifact(s) checked, 0 failed
```

Exit codes are part of the interface: **0** success, **1** verification failed —
an artifact does not match the document — and **2** the command line or the
document could not be used. The split is what lets a build step tell "the
generator has a bug" from "you pointed me at the wrong file".

`--seed` fills in transport blocks the document leaves unspecified
(`payloadHex: null`), deriving them from `(seed, SFN, slot, pduIndex)` so a
regenerated artifact is byte-identical. It appears on `verify` too and **must
match**: verification re-derives the signal, and a different seed makes every
slot legitimately disagree.

Warnings — a channel the backend does not yet emit, a MIB no UE could follow —
go to stderr and are never truncated. See `docs/design/backend.md` for what the
artifacts are and what the backend does not do yet.

## Setup

It needs Linux, [Rust](https://rustup.rs) for the generator it tests, and these packages (names of Ubuntu and Debian). ocudu's
build needs the first two rows, and the tests read every capture with `tcpdump`:

```bash
sudo apt-get install -y cmake make gcc g++ pkg-config \
    libfftw3-dev libmbedtls-dev libsctp-dev libyaml-cpp-dev libgtest-dev \
    tcpdump
```

Then, from `backend/`, with [uv](https://docs.astral.sh/uv/):

```bash
git submodule update --init          # ocudu
uv venv --python /usr/bin/python3 .venv
uv pip install --python .venv/bin/python -r requirements.txt
cmake -S . -B build/ext -DPython_EXECUTABLE="$PWD/.venv/bin/python" \
    -Dpybind11_DIR="$(.venv/bin/python -m pybind11 --cmakedir)"
cmake --build build/ext --parallel
```

This builds the parts of ocudu that the tests use, which takes a few minutes the first time.

> **Use a system Python (3.10 or later), not conda's.** The extension is compiled by the system
> GCC and needs its `libstdc++`; conda ships an older one and the import fails
> with `GLIBCXX_3.4.30 not found`.

`npm run check`, from the root of the repository, builds what changed and runs the tests if the signal can have changed.
To run them yourself, from `backend/`:

```bash
.venv/bin/python -m pytest tests -n auto
```

Every test runs or fails. None is skipped: without the extension or `tcpdump` the run stops and says what is missing.

## Layout

```
src/geniq_backend/
    document.py     reading and validating the waveform document
    fapi/           the binary FAPI artifact: wire primitives, field tables, codec
    generate/       from the document to resource grids and samples, with ocudu
    ofh/  pcap/     the fronthaul capture, and reading it back
    channel/        frequency and timing offset, noise, fading
    receiver/       a receiver that is not told what was sent
src/geniq_reference/  the reference, written from the specification
ocudu_py/           the pybind11 extension
tests/fixtures/     waveform documents, generated by the real TypeScript serializer
```

## What the FAPI artifact is

A documented, versioned binary encoding whose fields come from the projection
and whose widths follow ocudu's `fapi::` structs. Its header carries a digest of
the field table, so an artifact written against a different schema is refused
rather than misparsed.

It is **not** SCF 222.10 packed wire format. Those field tables are not
available to this project, and a codec that claimed to be SCF while guessing
offsets would be worse than one that is honest about its own framing. Swapping
in true SCF packing later is a change behind the same interface.
