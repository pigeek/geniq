# geniq

**A 5G NR signal generator that runs in your browser: https://geniq.021forge.com**

Design a 5G NR signal slot by slot on a resource grid, and generate it as files: an O-RAN fronthaul capture, IQ samples or
FAPI messages. There is nothing to install and no server behind it. The editor and the generator both run on your computer,
and what you design is not uploaded. The site counts its visits, without cookies; a copy that you build yourself does not.

![The editor with one slot of a 40 MHz cell](docs/images/editor.png)

geniq is work in progress. It needs a desktop or laptop. Chrome and Edge write straight to a folder, Firefox and Safari hand the
files over as downloads.

## What it does

| | |
|---|---|
| **Carrier** | FDD and TDD, FR1 and FR2, 15 to 960 kHz subcarrier spacing, bandwidth parts |
| **Downlink** | SSB, SIB1 and other system information, PDCCH with its DCI, PDSCH, CSI-RS, PRS |
| **Uplink** | PUSCH, PUCCH, SRS, PRACH |
| **Modulation and layers** | up to 1024QAM, up to 8 layers |
| **Devices** | RedCap devices next to normal ones, several devices on the same blocks (MU-MIMO), multicast and broadcast |
| **Sharing the band** | shared spectrum, reserved blocks, going around the reference signals of an LTE carrier |
| **Ready-made signals** | the ten FR1 test models of TS 38.141-1 and four downlink reference channels of TS 38.101-1, for any FR1 carrier |
| **Checks** | errors and warnings while you edit |

It writes any of three outputs:

| Output | What it is |
|---|---|
| **Fronthaul capture** (`.pcap`) | O-RAN split 7.2x, control and user plane over eCPRI, with a choice of nine compression settings |
| **IQ samples** (`.iq`) | baseband samples, one file for each antenna port and link, each with a description in JSON |
| **FAPI messages** (`.fapi`) | the messages of each slot. Fields and structure follow FAPI, but the encoding is geniq's own, not the SCF 222 wire format |

Files are written as they are made, so they can be larger than your memory.

## How to use it

1. **Start** with a new waveform, a standard signal, one you saved in this browser, or a file.
2. **Place channels.** On the left is what the whole waveform has (SSB, system information, PRACH, …) and what can be added to the selected
   slot. In the middle is the slot's resource grid: draw a channel, drag it or its edges. On the right are the slot's contents and
   the parameters of the selected channel. Scroll to zoom in, down to single resource elements.
3. **Check.** The chip at the top lists errors and warnings. Click one to go to its channel.
4. **Generate**, and choose the outputs.

**Save** keeps a waveform in this browser. **Export** writes it to a JSON file that others can import.

## How the signal is checked

A receiver written by the same people as the transmitter can repeat their mistakes. So the generator is held against three
things:

- **[ocudu](https://gitlab.com/ocudu/ocudu)**, an open-source 5G base station in C++. The generator matches it bit for bit
  wherever ocudu can make the same signal, and ocudu's receiver reads the uplink.
- **A reference of our own** in plain Python (`backend/src/geniq_reference`), written from the specification and sharing no code
  with the generator. It covers what ocudu does not.
- **A receiver of our own** in Rust (`rx/`). It is told the timing, subcarrier spacing, bandwidth and cell identity, and finds
  the downlink's channels and devices by itself.

**The specification decides what geniq supports.** Where that means leaving ocudu behind, the difference is in
[ocudu-deviations.md](docs/conformance/ocudu-deviations.md) with its clause and a test. What is still missing is in
[known-gaps.md](docs/conformance/known-gaps.md).

All of this is checked in software. geniq is not a certified signal source, and it does not measure EVM, PAPR or emission masks.

## Run it yourself

With [Node.js](https://nodejs.org) 24 and [Rust](https://rustup.rs):

```bash
npm install
npm run dev       # → http://localhost:5173
npm run build     # the static site, in dist/
```

Or with Docker alone:

```bash
docker build -t geniq . && docker run -d -p 5173:80 geniq
```

## The code

| | |
|---|---|
| `src/` | The app, in TypeScript and React. `src/domain/` has the rules of the specification, without any user interface |
| `tx/` | The generator, in Rust. The browser runs it as WebAssembly |
| `rx/` | The receiver, in Rust |
| `backend/` | The test bench, in Python: ocudu, the reference, and the tests that hold the generator to them. The app does not use it |
| `docs/` | How it works, and how it relates to the specification and to ocudu |

[docs/development.md](docs/development.md) explains how it fits together, how to run the tests, and the rules the project
follows.

## Licence

[MIT](LICENSE). The LDPC and polar tables in `rx/src/` are generated from ocudu's source and stay under
[its licence](third_party/LICENSE.ocudu), BSD-3-Clause-Open-MPI. `third_party/ocudu` is a link to ocudu itself, which only the
tests need.
