//! geniq-rx: a pure-Rust blind ("brute-force") PDCCH/PDSCH decoder for 5G NR.
//!
//! The goal is a receiver that, given only time-domain IQ, recovers DCIs (and
//! the RNTIs they are scrambled with) and the PDSCH transport blocks they
//! schedule — without being told the RNTI or the search-space configuration.
//! That is what passive ISAC sensing needs: consume other cells' PDSCH.
//!
//! Every stage is validated against ground truth produced by the Python/ocudu
//! backend (see `backend/` and the reference-dump harness), because ocudu is
//! the spec-accurate transmitter these decoders must invert.

pub mod acquire;
pub mod crc;
pub mod dci;
pub mod detector;
pub mod energy;
pub mod gold;
pub mod iq;
pub mod ldpc;
pub mod ldpc_tables;
pub mod mimo;
pub mod mib;
pub mod ofdm;
pub mod pdcch;
pub mod pdsch;
pub mod polar;
pub mod qam;
pub mod polar_tables;
pub mod refvec;
pub mod rntidb;
pub mod scheduler;
pub mod sensor;
pub mod sib;
pub mod ssb;
