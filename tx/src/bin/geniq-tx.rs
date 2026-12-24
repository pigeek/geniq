//! Native front end. The tests that compare this generator with its two oracles use it, and it does on
//! a command line what the web page does.

use serde_json::Value;
use geniq_tx::document::Document;
use geniq_tx::generator::Link;
use geniq_tx::session::{Chunk, Options, Session};
use std::fs::File;
use std::io::Write;
use std::path::Path;

const USAGE: &str = "usage:
  geniq-tx generate DOCUMENT DIRECTORY [OPTIONS]   write the artifacts OPTIONS asks for
  geniq-tx grid DOCUMENT FILE [OPTIONS]            write the downlink's grid of every slot as float32 pairs
  geniq-tx uplink-grid DOCUMENT FILE [OPTIONS]     the same of the uplink
  geniq-tx blocks DOCUMENT FILE [OPTIONS]          the 4 x 240 elements of every SSB that is not on that grid
OPTIONS is a JSON object: name, seed, fapi, fronthaul, iq, sampleFormat, phaseCompensation, eaxcId, vlanId,
iqWidth, mtu.";

fn failed(what: impl std::fmt::Display) -> impl Fn(std::io::Error) -> String {
    move |reason| format!("{what}: {reason}")
}

fn generate(mut session: Session, directory: &Path) -> Result<(), String> {
    std::fs::create_dir_all(directory).map_err(failed(directory.display()))?;
    let mut files = Vec::new();
    for name in session.files() {
        files.push(File::create(directory.join(&name)).map_err(failed(name))?);
    }
    let mut append = |chunks: Vec<Chunk>| {
        chunks.iter().try_for_each(|chunk| files[chunk.file].write_all(&chunk.bytes)).map_err(failed("writing"))
    };
    append(session.begin()?)?;
    for index in 0..session.generator.slot_count() {
        let output = session.slot(index)?;
        output.warnings.iter().for_each(|warning| eprintln!("warning: {warning}"));
        append(session.write(output))?;
    }
    append(session.end()?)
}

fn grid(session: Session, link: Link, path: &Path) -> Result<(), String> {
    let which = session.generator.links().position(|l| l == link).ok_or("the document sends nothing on that link")?;
    let mut file = std::io::BufWriter::new(File::create(path).map_err(failed(path.display()))?);
    for index in 0..session.generator.slot_count() {
        let slot = session.generator.slot(index)?;
        slot.warnings.iter().for_each(|warning| eprintln!("warning: {warning}"));
        let bytes: Vec<u8> = slot.grids[which].data().iter().flat_map(|v| [v.re, v.im]).flat_map(f32::to_le_bytes).collect();
        file.write_all(&bytes).map_err(failed("writing"))?;
    }
    file.flush().map_err(failed("writing"))
}

fn blocks(session: Session, path: &Path) -> Result<(), String> {
    let elements = session.generator.blocks().iter().flat_map(|block| block.elements().concat());
    let bytes: Vec<u8> = elements.flat_map(|v| [v.re, v.im]).flat_map(f32::to_le_bytes).collect();
    std::fs::write(path, bytes).map_err(failed(path.display()))
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [command, document, output, rest @ ..] = args.as_slice() else {
        return Err(USAGE.into());
    };
    let options: Value = match rest.first() {
        Some(text) => serde_json::from_str(text).map_err(|e| format!("OPTIONS: {e}"))?,
        None => Value::Null,
    };
    let text = std::fs::read_to_string(document).map_err(failed(document))?;
    let document = Document::parse(&text).map_err(|e| format!("{document}: {e}"))?;
    let session = Session::new(document, Options::parse(&options)?)?;
    session.generator.cell.warnings.iter().for_each(|warning| eprintln!("warning: {warning}"));
    match command.as_str() {
        "generate" => generate(session, Path::new(output)),
        "grid" => grid(session, Link::Down, Path::new(output)),
        "uplink-grid" => grid(session, Link::Up, Path::new(output)),
        "blocks" => blocks(session, Path::new(output)),
        _ => Err(USAGE.into()),
    }
}

fn main() {
    if let Err(reason) = run() {
        eprintln!("geniq-tx: {reason}");
        std::process::exit(2);
    }
}
