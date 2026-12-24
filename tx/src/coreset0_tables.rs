//! TS 38.213 Tables 13-1 to 13-12A.
//!
//! Written out from ocudu's copy (`pdcch_type0_css_coreset_config.cpp`), except for FR2-2 and shared spectrum,
//! which ocudu does not have. The reference implementation has its own, taken from the specification text, and a test compares
//! the MIBs the two lead to.

/// Multiplexing pattern, resource blocks, symbols, and offset in resource blocks. For the negative
/// offsets, the value is the one that applies when k_SSB is 0; it is one less otherwise.
pub type Coreset0 = (u8, u16, u8, i16);

/// Table 13-1A. {15, 15} kHz with shared spectrum channel access in FR1.
pub const TABLE_13_1A: &[Coreset0] = &[
    (1, 96, 1, 10), (1, 96, 1, 12), (1, 96, 1, 14), (1, 96, 1, 16), (1, 96, 2, 10), (1, 96, 2, 12), (1, 96, 2, 14),
    (1, 96, 2, 16),
];

/// Table 13-4A. {30, 30} kHz with shared spectrum channel access in FR1.
pub const TABLE_13_4A: &[Coreset0] = &[
    (1, 48, 1, 0), (1, 48, 1, 1), (1, 48, 1, 2), (1, 48, 1, 3), (1, 48, 2, 0), (1, 48, 2, 1), (1, 48, 2, 2),
    (1, 48, 2, 3),
];

/// Table 13-1. {SS/PBCH block, PDCCH} SCS is {15, 15} kHz and minimum channel bandwidth 5 MHz or 10 MHz.
pub const TABLE_13_1: &[Coreset0] = &[
    (1, 24, 2, 0), (1, 24, 2, 2), (1, 24, 2, 4), (1, 24, 3, 0), (1, 24, 3, 2), (1, 24, 3, 4), (1, 48, 1, 12),
    (1, 48, 1, 16), (1, 48, 2, 12), (1, 48, 2, 16), (1, 48, 3, 12), (1, 48, 3, 16), (1, 96, 1, 38), (1, 96, 2, 38),
    (1, 96, 3, 38),
];

/// Table 13-2. {SS/PBCH block, PDCCH} SCS is {15, 30} kHz and minimum channel bandwidth 5 MHz or 10 MHz.
pub const TABLE_13_2: &[Coreset0] = &[
    (1, 24, 2, 5), (1, 24, 2, 6), (1, 24, 2, 7), (1, 24, 2, 8), (1, 24, 3, 5), (1, 24, 3, 6), (1, 24, 3, 7),
    (1, 24, 3, 8), (1, 48, 1, 18), (1, 48, 1, 20), (1, 48, 2, 18), (1, 48, 2, 20), (1, 48, 3, 18), (1, 48, 3, 20),
];

/// Table 13-3. {SS/PBCH block, PDCCH} SCS is {30, 15} kHz and minimum channel bandwidth 5 MHz or 10 MHz.
pub const TABLE_13_3: &[Coreset0] = &[
    (1, 48, 1, 2), (1, 48, 1, 6), (1, 48, 2, 2), (1, 48, 2, 6), (1, 48, 3, 2), (1, 48, 3, 6), (1, 96, 1, 28),
    (1, 96, 2, 28), (1, 96, 3, 28),
];

/// Table 13-4. {SS/PBCH block, PDCCH} SCS is {30, 30} kHz and minimum channel bandwidth 5 MHz or 10 MHz.
pub const TABLE_13_4: &[Coreset0] = &[
    (1, 24, 2, 0), (1, 24, 2, 1), (1, 24, 2, 2), (1, 24, 2, 3), (1, 24, 2, 4), (1, 24, 3, 0), (1, 24, 3, 1),
    (1, 24, 3, 2), (1, 24, 3, 3), (1, 24, 3, 4), (1, 48, 1, 12), (1, 48, 1, 14), (1, 48, 1, 16), (1, 48, 2, 12),
    (1, 48, 2, 14), (1, 48, 2, 16),
];

/// Table 13-5. {SS/PBCH block, PDCCH} SCS is {30, 15} kHz and minimum channel bandwidth 40 MHz.
pub const TABLE_13_5: &[Coreset0] = &[
    (1, 48, 1, 4), (1, 48, 2, 4), (1, 48, 3, 4), (1, 96, 1, 0), (1, 96, 1, 56), (1, 96, 2, 0), (1, 96, 2, 56),
    (1, 96, 3, 0), (1, 96, 3, 56),
];

/// Table 13-6. {SS/PBCH block, PDCCH} SCS is {30, 30} kHz and minimum channel bandwidth 40 MHz.
pub const TABLE_13_6: &[Coreset0] = &[
    (1, 24, 2, 0), (1, 24, 2, 4), (1, 24, 3, 0), (1, 24, 3, 4), (1, 48, 1, 0), (1, 48, 1, 28), (1, 48, 2, 0),
    (1, 48, 2, 28), (1, 48, 3, 0), (1, 48, 3, 28),
];

/// Table 13-7. {SS/PBCH block, PDCCH} SCS is {120, 60} kHz
pub const TABLE_13_7: &[Coreset0] = &[
    (1, 48, 1, 0), (1, 48, 1, 8), (1, 48, 2, 0), (1, 48, 2, 8), (1, 48, 3, 0), (1, 48, 3, 8), (1, 96, 1, 28),
    (1, 96, 2, 28), (2, 48, 1, -41), (2, 48, 1, 49), (2, 96, 1, -41), (2, 96, 1, 97),
];

/// Table 13-8. {SS/PBCH block, PDCCH} SCS is {120, 120} kHz
pub const TABLE_13_8: &[Coreset0] = &[
    (1, 24, 2, 0), (1, 24, 2, 4), (1, 48, 1, 14), (1, 48, 2, 14), (3, 24, 2, -20), (3, 24, 2, 24), (3, 48, 2, -20),
    (3, 48, 2, 48),
];

/// Table 13-9. {SS/PBCH block, PDCCH} SCS is {240, 60} kHz
pub const TABLE_13_9: &[Coreset0] = &[
    (1, 96, 1, 0), (1, 96, 1, 16), (1, 96, 2, 0), (1, 96, 2, 16),
];

/// Table 13-10. {SS/PBCH block, PDCCH} SCS is {240, 120} kHz
pub const TABLE_13_10: &[Coreset0] = &[
    (1, 48, 1, 0), (1, 48, 1, 8), (1, 48, 2, 0), (1, 48, 2, 8), (2, 24, 1, -41), (2, 24, 1, 25), (2, 48, 1, -41),
    (2, 48, 1, 49),
];

/// Table 13-10A. {SS/PBCH block, PDCCH} SCS is {120, 120}, {480, 480} or {960, 960} kHz in FR2-2.
pub const TABLE_13_10A: &[Coreset0] = &[
    (1, 24, 2, 0), (1, 24, 2, 4), (1, 48, 1, 0), (1, 48, 1, 14), (1, 48, 1, 28), (1, 48, 2, 0), (1, 48, 2, 14),
    (1, 48, 2, 28), (1, 96, 1, 0), (1, 96, 1, 76), (1, 96, 2, 0), (1, 96, 2, 76), (3, 24, 2, -20), (3, 24, 2, 24),
    (3, 48, 2, -20), (3, 48, 2, 48),
];

/// Parameter O, parameter M, and the first symbol for an odd SS/PBCH block index. Where M is 1/2, two search
/// space sets share a slot, and the first symbol is 0 for an even index. Elsewhere it is the same for both.
pub type SearchSpace0 = (f64, f64, u8);

/// Stands in a first symbol for N_symb^CORESET, the length of the CORESET.
pub const N_SYMB: u8 = u8::MAX;

/// Table 13-11, multiplexing pattern 1 in FR1.
pub const TABLE_13_11: &[SearchSpace0] = &[
    (0.0, 1.0, 0), (0.0, 0.5, N_SYMB), (2.0, 1.0, 0), (2.0, 0.5, N_SYMB), (5.0, 1.0, 0), (5.0, 0.5, N_SYMB),
    (7.0, 1.0, 0), (7.0, 0.5, N_SYMB), (0.0, 2.0, 0), (5.0, 2.0, 0), (0.0, 1.0, 1), (0.0, 1.0, 2), (2.0, 1.0, 1),
    (2.0, 1.0, 2), (5.0, 1.0, 1), (5.0, 1.0, 2),
];

/// Tables 13-12 and 13-12A, multiplexing pattern 1 in FR2. They differ in X alone, which is 2.5 in the first,
/// 1.25 at 480 kHz and 0.625 at 960 kHz.
pub fn fr2_search_spaces(x: f64) -> [SearchSpace0; 14] {
    [
        (0.0, 1.0, 0), (0.0, 0.5, 7), (x, 1.0, 0), (x, 0.5, 7), (5.0, 1.0, 0), (5.0, 0.5, 7), (0.0, 0.5, N_SYMB),
        (x, 0.5, N_SYMB), (5.0, 0.5, N_SYMB), (5.0 + x, 1.0, 0), (5.0 + x, 0.5, 7), (5.0 + x, 0.5, N_SYMB),
        (0.0, 2.0, 0), (5.0, 2.0, 0),
    ]
}
