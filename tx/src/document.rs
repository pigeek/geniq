//! The waveform document, with its slots left as text until their turn comes.
//!
//! A parsed slot takes several times the memory of its text, and in a browser every worker holds the
//! whole document, so parsing it all would cost more than the signal being made.

use crate::fields::{Fields, Result};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

type Sections<'a> = BTreeMap<String, &'a RawValue>;

pub struct Document {
    /// `schemaVersion`, `waveform.si`, and `fapi` without its slots.
    pub head: Value,
    slots: Vec<Box<RawValue>>,
}

fn read<'a, T: serde::Deserialize<'a>>(text: &'a str, what: &str) -> Result<T> {
    serde_json::from_str(text).map_err(|e| format!("{what} cannot be read: {e}"))
}

impl Document {
    pub fn parse(text: &str) -> Result<Self> {
        let sections: Sections = read(text, "the document")?;
        let mut head = Map::new();
        if let Some(version) = sections.get("schemaVersion") {
            head.insert("schemaVersion".into(), read(version.get(), "`schemaVersion`")?);
        }
        if let Some(waveform) = sections.get("waveform") {
            let waveform: Sections = read(waveform.get(), "`waveform`")?;
            let si = waveform.get("si").map(|si| read::<Value>(si.get(), "`waveform.si`")).transpose()?;
            head.insert("waveform".into(), Value::Object(si.map(|si| ("si".to_string(), si)).into_iter().collect()));
        }
        let mut slots = Vec::new();
        if let Some(fapi) = sections.get("fapi") {
            let mut fapi: Sections = read(fapi.get(), "`fapi`")?;
            if let Some(list) = fapi.remove("slots") {
                slots = read(list.get(), "`fapi.slots`")?;
            }
            let rest = fapi.into_iter().map(|(name, value)| Ok((name, read(value.get(), "`fapi`")?)));
            head.insert("fapi".into(), Value::Object(rest.collect::<Result<_>>()?));
        }
        Ok(Document { head: Value::Object(head), slots })
    }

    pub fn slot_count(&self) -> usize {
        self.slots.len()
    }

    pub fn slot(&self, index: usize) -> Result<Value> {
        read(self.slots[index].get(), &format!("slot {index} of `fapi.slots`"))
    }

    /// The whole `fapi` section.
    pub fn projection(&self) -> Result<Value> {
        let mut fapi = self.head.get_field("fapi")?.clone();
        fapi["slots"] = (0..self.slots.len()).map(|index| self.slot(index)).collect::<Result<_>>()?;
        Ok(fapi)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_document_is_whole_again_when_its_parts_are_read() {
        let fapi = json!({"cellConfig": {"mu": 1}, "slots": [{"SFN": 0, "Slot": 3}, {"SFN": 1, "Slot": 0}]});
        let text = json!({"schemaVersion": "2.0", "waveform": {"si": {"sib1": 5}, "slots": [1]}, "fapi": fapi});
        let document = Document::parse(&text.to_string()).unwrap();
        assert_eq!(document.projection().unwrap(), fapi);
        assert_eq!(document.slot(1).unwrap()["SFN"], 1);
        assert_eq!(document.head.pointer("/waveform/si/sib1"), Some(&json!(5)));
        assert_eq!(document.head.pointer("/waveform/slots"), None);
    }

    #[test]
    fn what_cannot_be_read_is_named() {
        let reason = |text: &str| Document::parse(text).err().unwrap();
        assert!(reason("{").starts_with("the document cannot be read"));
        assert!(reason(r#"{"fapi": {"slots": 4}}"#).starts_with("`fapi.slots` cannot be read"));
    }
}
