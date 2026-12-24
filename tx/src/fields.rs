//! Reading the projection's PDUs. A missing or mistyped field is an error that names it.

use serde_json::Value;

pub type Result<T> = std::result::Result<T, String>;

pub trait Fields {
    fn get_field(&self, name: &str) -> Result<&Value>;

    fn number(&self, name: &str) -> Result<f64> {
        self.get_field(name)?.as_f64().ok_or_else(|| format!("`{name}` is not a number"))
    }

    fn unsigned(&self, name: &str) -> Result<usize> {
        let value = self.number(name)?;
        // JavaScript writes whole numbers without a fraction, but a hand-edited 4.0 means 4 as well.
        if value < 0.0 || value.fract() != 0.0 || value > u32::MAX as f64 {
            return Err(format!("`{name}` is {value}, not a whole number from 0"));
        }
        Ok(value as usize)
    }

    fn text(&self, name: &str) -> Result<&str> {
        self.get_field(name)?.as_str().ok_or_else(|| format!("`{name}` is not text"))
    }

    /// A string of `0` and `1`, first character first.
    fn bitmap(&self, name: &str) -> Result<Vec<u8>> {
        let bit = |c| match c {
            '0' => Ok(0),
            '1' => Ok(1),
            _ => Err(format!("`{name}` is not a bitmap")),
        };
        self.text(name)?.chars().map(bit).collect()
    }

    fn list(&self, name: &str) -> Result<&Vec<Value>> {
        self.get_field(name)?.as_array().ok_or_else(|| format!("`{name}` is not a list"))
    }

    fn optional(&self, name: &str) -> Option<&Value>;
}

impl Fields for Value {
    fn get_field(&self, name: &str) -> Result<&Value> {
        self.get(name).ok_or_else(|| format!("`{name}` is missing"))
    }

    fn optional(&self, name: &str) -> Option<&Value> {
        self.get(name).filter(|v| !v.is_null())
    }
}
