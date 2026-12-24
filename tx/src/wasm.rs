//! The generator behind a C interface, which is what a WebAssembly module exports.
//!
//! The page copies a request into memory from [`geniq_alloc`], calls, and reads the reply at the
//! pointer it gets back. A reply is `[ok: u32][length: u32][bytes]`; when `ok` is 0 the bytes are the
//! error message. Replies live until the next call on the same thread, which in a web worker is the
//! only one there is. Doing this by hand saves a code generator and its runtime for six functions.

use crate::document::Document;
use crate::fronthaul::Frame;
use crate::session::{Chunk, Options, Session, SlotOutput};
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::BTreeMap;

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

type Outcome = Result<Vec<u8>, String>;

fn reply(outcome: Outcome) -> *const u8 {
    let (ok, bytes) = match outcome {
        Ok(bytes) => (1u32, bytes),
        Err(reason) => (0, reason.into_bytes()),
    };
    REPLY.with_borrow_mut(|reply| {
        reply.clear();
        reply.extend(ok.to_le_bytes());
        reply.extend((bytes.len() as u32).to_le_bytes());
        reply.extend(bytes);
        reply.as_ptr()
    })
}

fn with_session(action: impl FnOnce(&mut Session) -> Outcome) -> *const u8 {
    reply(SESSION.with_borrow_mut(|session| action(session.as_mut().ok_or("no session is open")?)))
}

fn put(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend((bytes.len() as u32).to_le_bytes());
    out.extend(bytes);
}

/// `[count]` then `[file][length][bytes]` for each chunk.
fn pack_chunks(chunks: Vec<Chunk>) -> Vec<u8> {
    let mut out = (chunks.len() as u32).to_le_bytes().to_vec();
    for chunk in chunks {
        out.extend((chunk.file as u32).to_le_bytes());
        put(&mut out, &chunk.bytes);
    }
    out
}

/// A slot's output on its way from the worker that made it to the one that writes.
fn pack_slot(output: &SlotOutput) -> Vec<u8> {
    let mut out = (output.warnings.len() as u32).to_le_bytes().to_vec();
    output.warnings.iter().for_each(|w| put(&mut out, w.as_bytes()));
    out.extend((output.samples.len() as u32).to_le_bytes());
    output.samples.iter().for_each(|s| put(&mut out, s));
    out.extend((output.frames.len() as u32).to_le_bytes());
    for frame in &output.frames {
        out.extend(frame.time_ns.to_le_bytes());
        put(&mut out, &frame.bytes);
    }
    out
}

/// Reads what [`pack_slot`] wrote; None where it is cut short.
struct Unpacker<'a>(&'a [u8]);

impl Unpacker<'_> {
    fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(*head)
    }

    fn word(&mut self) -> Option<usize> {
        Some(u32::from_le_bytes(self.array()?) as usize)
    }

    fn block(&mut self) -> Option<Vec<u8>> {
        let length = self.word()?;
        let (head, rest) = self.0.split_at_checked(length)?;
        self.0 = rest;
        Some(head.to_vec())
    }

    fn list<T>(&mut self, mut item: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        (0..self.word()?).map(|_| item(self)).collect()
    }
}

fn unpack_slot(bytes: &[u8]) -> Option<SlotOutput> {
    let mut from = Unpacker(bytes);
    let warnings = from.list(|f| String::from_utf8(f.block()?).ok())?;
    let samples = from.list(Unpacker::block)?;
    let frames = from.list(|f| Some(Frame { time_ns: u64::from_le_bytes(f.array()?), bytes: f.block()? }))?;
    Some(SlotOutput { frames, samples, warnings })
}

fn open(request: &[u8]) -> Outcome {
    let request: BTreeMap<&str, &RawValue> = serde_json::from_slice(request).map_err(|e| format!("not a request: {e}"))?;
    let part = |name: &str| request.get(name).map(|text| text.get()).ok_or(format!("the request has no {name}"));
    let options: Value = serde_json::from_str(part("options")?).map_err(|e| format!("the options cannot be read: {e}"))?;
    let session = Session::new(Document::parse(part("document")?)?, Options::parse(&options)?)?;
    let about = json!({
        "slots": session.generator.slot_count(),
        "ports": (0..session.generator.links().len()).map(|index| session.generator.ports(index)).sum::<usize>(),
        "prachEaxcId": session.prach_eaxc(),
        "redCapPrachEaxcId": session.redcap_prach_eaxc(),
        "ssbEaxcId": session.ssb_eaxc(),
        "files": session.files(),
        "sampleBytes": session.total_sample_bytes(),
        "warnings": session.generator.cell.warnings,
    });
    SESSION.set(Some(session));
    Ok(about.to_string().into_bytes())
}

/// # Safety
/// `pointer` must come from [`geniq_alloc`] with the same `length`, and is given up here.
unsafe fn take(pointer: *mut u8, length: usize) -> Vec<u8> {
    unsafe { Vec::from_raw_parts(pointer, length, length) }
}

/// Memory for a request of `length` bytes.
#[no_mangle]
pub extern "C" fn geniq_alloc(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
}

/// Open a session from `{"document": …, "options": …}`. Replies with what it will produce, as JSON.
///
/// # Safety
/// See [`take`].
#[no_mangle]
pub unsafe extern "C" fn geniq_open(pointer: *mut u8, length: usize) -> *const u8 {
    reply(open(&unsafe { take(pointer, length) }))
}

/// Chunks that come before the first slot.
#[no_mangle]
pub extern "C" fn geniq_begin() -> *const u8 {
    with_session(|session| session.begin().map(pack_chunks))
}

/// Generate one slot. The reply is for [`geniq_write`], on this or another instance.
#[no_mangle]
pub extern "C" fn geniq_slot(index: usize) -> *const u8 {
    with_session(|session| session.slot(index).map(|output| pack_slot(&output)))
}

/// Accept the next slot in order. Replies with the chunks that can be written now.
///
/// # Safety
/// See [`take`].
#[no_mangle]
pub unsafe extern "C" fn geniq_write(pointer: *mut u8, length: usize) -> *const u8 {
    let output = unpack_slot(&unsafe { take(pointer, length) });
    with_session(|session| Ok(pack_chunks(session.write(output.ok_or("a slot arrived damaged")?))))
}

/// Chunks that come after the last slot. The session stays open until the next one.
#[no_mangle]
pub extern "C" fn geniq_end() -> *const u8 {
    with_session(|session| session.end().map(pack_chunks))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slot_survives_the_trip_between_workers() {
        let output = SlotOutput {
            warnings: vec!["one".into(), String::new()],
            samples: vec![vec![1, 2, 3], vec![]],
            frames: vec![Frame { time_ns: 1 << 40, bytes: vec![9; 100] }, Frame { time_ns: 7, bytes: vec![] }],
        };
        let packed = pack_slot(&output);
        let back = unpack_slot(&packed).unwrap();
        assert_eq!((back.warnings, back.samples, back.frames), (output.warnings, output.samples, output.frames));
        assert!(unpack_slot(&packed[..packed.len() - 1]).is_none());
    }
}
