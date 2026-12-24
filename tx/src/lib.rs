//! The geniq signal generator: a waveform document in, artifacts out, one slot at a time.
//!
//! The document's `fapi` section is the input; `docs/design/fapi-projection.md` says what it means.
//! Two independent oracles check this crate: ocudu, through the Python backend, and the reference
//! implementation in `backend/src/geniq_reference`, written from the specification alone.

pub mod cell;
pub mod compression;
mod coreset0_tables;
pub mod crc;
pub mod csi_rs;
pub mod dmrs;
pub mod document;
pub mod fapi;
pub mod fields;
pub mod fronthaul;
pub mod generator;
pub mod gold;
pub mod grid;
pub mod hops;
pub mod ldpc;
#[path = "../../rx/src/ldpc_tables.rs"]
#[allow(dead_code)]
mod ldpc_tables;
pub mod low_papr;
mod low_papr_tables;
pub mod modulation;
pub mod off_grid;
pub mod ofdm;
pub mod pdcch;
pub mod pdsch;
pub mod pn23;
pub mod polar;
pub mod prach;
pub mod precoders;
pub mod prs;
pub mod pucch;
pub mod pusch;
#[path = "../../rx/src/polar_tables.rs"]
#[allow(dead_code)]
mod polar_tables;
pub mod session;
pub mod sha256;
pub mod srs;
pub mod ssb;
pub mod time;
pub mod uci;
pub mod wasm;
