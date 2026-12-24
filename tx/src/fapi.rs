//! The binary FAPI artifact, byte for byte what `backend/src/geniq_backend/fapi` writes.
//!
//! The field tables live in the backend's `schema.py`. It describes its whole layout in one string,
//! which is also what the artifact's header digests, so this encoder reads that string (kept in
//! `fapi.signature`; a backend test compares it) instead of repeating the tables.

use crate::sha256;
use serde_json::Value;

const SIGNATURE: &str = include_str!("fapi.signature");

enum Type {
    Unsigned(u32),
    Signed(u32),
    Number,
    Bool,
    Text,
    Bits,
    Hex,
    List(Box<Type>),
    Map(Box<Type>),
    Struct(String, Vec<Field>),
    /// Discriminated by `pduType`.
    Union(String, Vec<(String, Type)>),
}

struct Field {
    name: String,
    optional: bool,
    nullable: bool,
    kind: Type,
}

/// Recursive descent over `Name{field?!:type,…}`, `Name<tag:type,…>`, `vec<type>`, `map<str,type>`.
struct Parser<'a>(&'a str);

impl<'a> Parser<'a> {
    fn name(&mut self) -> &'a str {
        let end = self.0.find(|c: char| !c.is_alphanumeric() && c != '_' && c != '-').unwrap_or(self.0.len());
        let (name, rest) = self.0.split_at(end);
        self.0 = rest;
        name
    }

    fn take(&mut self, token: &str) -> bool {
        let rest = self.0.strip_prefix(token);
        self.0 = rest.unwrap_or(self.0);
        rest.is_some()
    }

    fn members<T>(&mut self, close: &str, mut member: impl FnMut(&mut Self) -> T) -> Vec<T> {
        let mut out = Vec::new();
        while !self.take(close) {
            out.push(member(self));
            self.take(",");
        }
        out
    }

    fn field(&mut self) -> Field {
        let name = self.name().to_string();
        let (optional, nullable) = (self.take("?"), self.take("!"));
        self.take(":");
        Field { name, optional, nullable, kind: self.kind() }
    }

    fn kind(&mut self) -> Type {
        let name = self.name();
        match name {
            "u8" => Type::Unsigned(8),
            "u16" => Type::Unsigned(16),
            "u32" => Type::Unsigned(32),
            "i16" => Type::Signed(16),
            "i32" => Type::Signed(32),
            "num" => Type::Number,
            "bool" => Type::Bool,
            "str" => Type::Text,
            "bits" => Type::Bits,
            "hex" => Type::Hex,
            "vec" | "map" => {
                self.take("<");
                self.take("str,");
                let inner = Box::new(self.kind());
                self.take(">");
                if name == "vec" { Type::List(inner) } else { Type::Map(inner) }
            }
            _ if self.take("{") => Type::Struct(name.into(), self.members("}", Parser::field)),
            _ => {
                self.take("<");
                let variant = |p: &mut Self| {
                    let tag = p.name().to_string();
                    p.take(":");
                    (tag, p.kind())
                };
                Type::Union(name.into(), self.members(">", variant))
            }
        }
    }
}

type Result<T> = std::result::Result<T, String>;

fn count(out: &mut Vec<u8>, n: usize) -> Result<()> {
    let n = u16::try_from(n).map_err(|_| format!("{n} items do not fit in 16 bits"))?;
    out.extend(n.to_le_bytes());
    Ok(())
}

impl Type {
    fn encode(&self, out: &mut Vec<u8>, value: &Value) -> Result<()> {
        let wrong = |what: &str| format!("{value} is not {what}");
        match self {
            Type::Unsigned(bits) | Type::Signed(bits) => {
                let signed = matches!(self, Type::Signed(_));
                let number = value.as_i64().or_else(|| value.as_f64().filter(|v| v.fract() == 0.0).map(|v| v as i64));
                let number = number.ok_or_else(|| wrong("a whole number"))?;
                let (low, high) = if signed { (-(1i64 << (bits - 1)), 1i64 << (bits - 1)) } else { (0, 1i64 << bits) };
                if !(low..high).contains(&number) {
                    return Err(format!("{number} does not fit in {bits} bits"));
                }
                out.extend(&number.to_le_bytes()[..*bits as usize / 8]);
            }
            Type::Number => match (value.as_i64(), value.as_f64()) {
                (Some(whole), _) => {
                    out.push(0);
                    out.extend(whole.to_le_bytes());
                }
                (None, Some(real)) => {
                    out.push(1);
                    out.extend(real.to_le_bytes());
                }
                _ => return Err(wrong("a number")),
            },
            Type::Bool => out.push(u8::from(value.as_bool().ok_or_else(|| wrong("true or false"))?)),
            Type::Text => {
                let text = value.as_str().ok_or_else(|| wrong("text"))?;
                count(out, text.len())?;
                out.extend(text.as_bytes());
            }
            Type::Bits => {
                let text = value.as_str().filter(|t| t.bytes().all(|b| b == b'0' || b == b'1'));
                let text = text.ok_or_else(|| wrong("a bitmap"))?;
                count(out, text.len())?;
                out.extend(text.as_bytes().chunks(8).map(|c| c.iter().enumerate().fold(0, |b, (i, bit)| b | (bit - b'0') << (7 - i))));
            }
            Type::Hex => {
                let text = value.as_str().ok_or_else(|| wrong("hexadecimal"))?;
                let bytes = crate::generator::from_hex(text).ok_or_else(|| wrong("hexadecimal"))?;
                out.extend((bytes.len() as u32).to_le_bytes());
                out.extend(bytes);
            }
            Type::List(inner) => {
                let items = value.as_array().ok_or_else(|| wrong("a list"))?;
                count(out, items.len())?;
                items.iter().try_for_each(|item| inner.encode(out, item))?;
            }
            Type::Map(inner) => {
                let entries = value.as_object().ok_or_else(|| wrong("an object"))?;
                count(out, entries.len())?;
                for (key, item) in entries {
                    Type::Text.encode(out, &Value::from(key.as_str()))?;
                    inner.encode(out, item)?;
                }
            }
            Type::Struct(name, fields) => {
                let object = value.as_object().ok_or_else(|| wrong(name))?;
                if let Some(unknown) = object.keys().find(|k| fields.iter().all(|f| f.name != **k)) {
                    return Err(format!("{name} has a field this version does not know: {unknown}"));
                }
                for field in fields {
                    let item = object.get(&field.name);
                    if field.optional {
                        out.push(u8::from(item.is_some()));
                    }
                    let Some(item) = item else {
                        if field.optional {
                            continue;
                        }
                        return Err(format!("{name} is missing {}", field.name));
                    };
                    if field.nullable {
                        out.push(u8::from(!item.is_null()));
                        if item.is_null() {
                            continue;
                        }
                    }
                    field.kind.encode(out, item).map_err(|reason| format!("{name}.{}: {reason}", field.name))?;
                }
            }
            Type::Union(name, variants) => {
                let tag = value.get("pduType").and_then(Value::as_str).unwrap_or("");
                let variant = variants.iter().find(|(known, _)| known == tag);
                let (_, kind) = variant.ok_or_else(|| format!("{name}: unknown pduType `{tag}`"))?;
                Type::Text.encode(out, &Value::from(tag))?;
                kind.encode(out, value)?;
            }
        }
        Ok(())
    }
}

/// The document's `fapi` section as a binary artifact.
pub fn encode(projection: &Value) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    Parser(SIGNATURE).kind().encode(&mut body, projection)?;
    let mut out = b"GENQFAPI".to_vec();
    out.extend(1u16.to_le_bytes()); // format version
    out.extend(0u16.to_le_bytes());
    out.extend(&sha256::digest(SIGNATURE.as_bytes())[..4]);
    out.extend((body.len() as u32).to_le_bytes());
    out.extend(body);
    Ok(out)
}
