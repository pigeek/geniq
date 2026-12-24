//! Reading the backend's time-domain IQ artifact: a raw interleaved-complex
//! sample file plus a JSON sidecar.
//!
//! This is the mirror image of `backend/src/geniq_backend/generate/iq.py`.
//! The sample file carries no header — the sidecar (`<file>.iq.json`) says the
//! sample rate, numerology, DFT size and, crucially, the byte offset of every
//! generated slot so a consumer can seek to one. See `IqSidecar`.

use num_complex::Complex32;
use serde::Deserialize;
use std::fs;
use std::path::Path;

/// One generated slot's placement in the sample stream, from the sidecar.
///
/// `slot_in_subframe` is the value ocudu's OFDM (de)modulator indexes by — the
/// slot within the *subframe*, not the frame (see the note in `iq.py`). The
/// upper-PHY sequence generators want `slot` (within the frame) instead.
#[derive(Debug, Clone, Deserialize)]
pub struct SlotOffset {
    pub sfn: u32,
    pub slot: u32,
    #[serde(rename = "absoluteSlot")]
    pub absolute_slot: u32,
    pub direction: String,
    #[serde(rename = "sampleOffset")]
    pub sample_offset: usize,
    #[serde(rename = "sampleCount")]
    pub sample_count: usize,
    #[serde(rename = "slotInSubframe")]
    pub slot_in_subframe: u32,
}

/// The parsed `<file>.iq.json` sidecar. Only the fields the decoder needs are
/// pulled out; the rest of the JSON is ignored.
#[derive(Debug, Clone, Deserialize)]
pub struct IqSidecar {
    pub dtype: String,
    #[serde(rename = "sampleRateHz")]
    pub sample_rate_hz: f64,
    #[serde(rename = "centreFrequencyHz")]
    pub centre_frequency_hz: f64,
    pub mu: u32,
    #[serde(rename = "carrierBandwidthRb")]
    pub carrier_bandwidth_rb: u32,
    #[serde(rename = "dftSize")]
    pub dft_size: usize,
    #[serde(rename = "cyclicPrefix")]
    pub cyclic_prefix: String,
    #[serde(default)]
    pub slots: Vec<SlotOffset>,
    /// Present only for `int16` captures — the peak-normalisation factor that
    /// was applied on write and must be undone on read.
    #[serde(rename = "int16Scale", default)]
    pub int16_scale: Option<f64>,
    /// The scale ocudu's modulator applied after its inverse DFT. Since ocudu
    /// emits int16 the generator sets it below 1 for headroom; read_iq undoes
    /// it, so `OfdmDemod`'s 1/N_DFT returns the grid at its transmitted
    /// amplitude whatever the capture's level. Absent (older captures) = 1.
    #[serde(rename = "modulatorScale", default)]
    pub modulator_scale: Option<f64>,
    /// Receive antennas. 1 = SISO; >1 = MIMO, samples stored antenna-major.
    #[serde(rename = "nofRx", default = "one")]
    pub nof_rx: usize,
}

fn one() -> usize {
    1
}

/// Baseband samples plus everything needed to interpret them.
#[derive(Debug, Clone)]
pub struct IqWaveform {
    pub samples: Vec<Complex32>,
    pub meta: IqSidecar,
}

impl IqWaveform {
    /// Subcarrier spacing in kHz for this numerology.
    pub fn scs_khz(&self) -> u32 {
        15 * (1 << self.meta.mu)
    }

    /// The samples belonging to one generated slot, by its position in the
    /// sidecar's `slots` array (receive antenna 0).
    pub fn slot_samples(&self, idx: usize) -> &[Complex32] {
        self.slot_samples_ant(idx, 0)
    }

    /// The samples of one slot on one receive antenna. The stream is stored
    /// antenna-major: antenna `a` occupies `[a·per, (a+1)·per)` of `samples`,
    /// where `per` is the per-antenna length, and slot `idx` sits at its offset
    /// within that.
    pub fn slot_samples_ant(&self, idx: usize, ant: usize) -> &[Complex32] {
        let per = self.samples.len() / self.meta.nof_rx.max(1);
        let s = &self.meta.slots[idx];
        let base = ant * per + s.sample_offset;
        &self.samples[base..base + s.sample_count]
    }
}

/// Read a written IQ artifact, undoing any int16 scaling, given the path to the
/// raw sample file (the sidecar is `<path>.json`).
pub fn read_iq(path: impl AsRef<Path>) -> Result<IqWaveform, String> {
    let path = path.as_ref();
    let sidecar_path = {
        let mut s = path.as_os_str().to_owned();
        s.push(".json");
        std::path::PathBuf::from(s)
    };
    let sidecar_text = fs::read_to_string(&sidecar_path).map_err(|e| {
        format!(
            "no sidecar at {}: {e}. Raw samples alone do not say their sample rate.",
            sidecar_path.display()
        )
    })?;
    let meta: IqSidecar =
        serde_json::from_str(&sidecar_text).map_err(|e| format!("bad sidecar JSON: {e}"))?;

    let bytes = fs::read(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let samples = match meta.dtype.as_str() {
        "complex64" => bytes_to_complex64(&bytes)?,
        "complex128" => bytes_to_complex128(&bytes)?,
        "int16" => {
            let scale = meta
                .int16_scale
                .ok_or("int16 capture is missing int16Scale in its sidecar")?;
            bytes_to_int16(&bytes, scale)?
        }
        other => return Err(format!("unsupported IQ dtype '{other}'")),
    };

    let samples = match meta.modulator_scale {
        Some(s) if !(s.is_finite() && s > 0.0) => {
            return Err(format!("sidecar modulatorScale {s} is not a positive number"))
        }
        Some(s) if s != 1.0 => {
            let inv = (1.0 / s) as f32;
            samples.into_iter().map(|x| x * inv).collect()
        }
        _ => samples,
    };

    Ok(IqWaveform { samples, meta })
}

fn bytes_to_complex64(bytes: &[u8]) -> Result<Vec<Complex32>, String> {
    if bytes.len() % 8 != 0 {
        return Err("complex64 file length is not a multiple of 8 bytes".into());
    }
    let mut out = Vec::with_capacity(bytes.len() / 8);
    for chunk in bytes.chunks_exact(8) {
        let re = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let im = f32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
        out.push(Complex32::new(re, im));
    }
    Ok(out)
}

fn bytes_to_complex128(bytes: &[u8]) -> Result<Vec<Complex32>, String> {
    if bytes.len() % 16 != 0 {
        return Err("complex128 file length is not a multiple of 16 bytes".into());
    }
    let mut out = Vec::with_capacity(bytes.len() / 16);
    for chunk in bytes.chunks_exact(16) {
        let re = f64::from_le_bytes(chunk[0..8].try_into().unwrap());
        let im = f64::from_le_bytes(chunk[8..16].try_into().unwrap());
        out.push(Complex32::new(re as f32, im as f32));
    }
    Ok(out)
}

fn bytes_to_int16(bytes: &[u8], scale: f64) -> Result<Vec<Complex32>, String> {
    if bytes.len() % 4 != 0 {
        return Err("int16 file length is not a multiple of 4 bytes".into());
    }
    let inv = 1.0 / scale as f32;
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        let re = i16::from_le_bytes([chunk[0], chunk[1]]) as f32 * inv;
        let im = i16::from_le_bytes([chunk[2], chunk[3]]) as f32 * inv;
        out.push(Complex32::new(re, im));
    }
    Ok(out)
}
