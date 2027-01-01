//! Holds a message to its schema. The schemas themselves are generated from the
//! contract (`contract.rs`); by hand there is only how each kind of check runs.

use crate::error::{Broken, Code, broken};
use crate::instant::{Fields, civil_ms, days_in};
use crate::json::Json;

/// What a value has to be.
pub enum Check {
    Any,
    Boolean,
    True,
    /// A number of at least so much.
    Number(f64),
    /// A whole number within two bounds.
    Integer(f64, f64),
    /// Text of a length in code points, as the contract counts it.
    Text(usize, usize),
    Form(Form),
    OneOf(&'static [&'static str]),
    Either(&'static [Check]),
    List(&'static Check, usize, usize),
    /// An object whose members somebody else looks at.
    Object,
    /// An object of any names that pass the first check, with values that pass the second.
    Map(&'static Check, &'static Check),
    /// An object of these members and no other, each with whether it has to be there.
    Members(&'static [(&'static str, bool, Check)]),
}

/// Text the contract describes by a pattern.
pub enum Form {
    Sha256,
    SlotKey,
    /// RFC 3339 with seconds and an offset.
    Instant,
    Date,
}

impl Form {
    fn holds(&self, text: &str) -> bool {
        match self {
            Form::Sha256 => {
                text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            }
            Form::SlotKey => is_slot_key(text),
            Form::Instant => is_instant(text),
            Form::Date => is_date(text),
        }
    }
}

impl Check {
    /// Refuses a value that is not what it has to be, naming the member at fault.
    pub fn hold(&self, value: &Json) -> Result<(), Broken> {
        self.fault(value).map_or(Ok(()), |at| {
            let at = if at.is_empty() { "its root" } else { &at };
            Err(broken(
                Code::InvalidMessage,
                format!("the message is not valid at {at}"),
            ))
        })
    }

    /// The path of what is not as it has to be; none when all of it is.
    fn fault(&self, value: &Json) -> Option<String> {
        let here = |holds: bool| (!holds).then(String::new);
        let below = |name: &str, fault: Option<String>| {
            fault.map(|at| match at.as_str() {
                "" => name.to_owned(),
                at => format!("{name}.{at}"),
            })
        };
        match (self, value) {
            (Check::Any, _)
            | (Check::Boolean, Json::Bool(_))
            | (Check::True, Json::Bool(true))
            | (Check::Object, Json::Object(_)) => None,
            (Check::Number(least), Json::Number(n)) => here(n >= least),
            (Check::Integer(least, most), Json::Number(n)) => {
                here(n.fract() == 0.0 && n >= least && n <= most)
            }
            (Check::Text(least, most), Json::Text(text)) => {
                here((least..=most).contains(&&text.chars().count()))
            }
            (Check::Form(form), Json::Text(text)) => here(form.holds(text)),
            (Check::OneOf(known), Json::Text(text)) => here(known.contains(&text.as_str())),
            (Check::Either(checks), _) => {
                here(checks.iter().any(|check| check.fault(value).is_none()))
            }
            (Check::List(item, least, most), Json::List(items)) => {
                if !(least..=most).contains(&&items.len()) {
                    return here(false);
                }
                items
                    .iter()
                    .enumerate()
                    .find_map(|(at, value)| below(&at.to_string(), item.fault(value)))
            }
            (Check::Map(name, held), Json::Object(object)) => {
                object.0.iter().find_map(|(key, value)| {
                    let named = name.fault(&Json::Text(key.clone()));
                    below(key, named.or_else(|| held.fault(value)))
                })
            }
            (Check::Members(members), Json::Object(object)) => {
                let stray = object
                    .0
                    .iter()
                    .find(|(key, _)| !members.iter().any(|(name, ..)| name == key));
                if let Some((key, _)) = stray {
                    return Some(key.clone());
                }
                members
                    .iter()
                    .find_map(|(name, needed, check)| match object.get(name) {
                        Some(value) => below(name, check.fault(value)),
                        None => needed.then(|| (*name).to_owned()),
                    })
            }
            _ => here(false),
        }
    }
}

/// `domain/format`, lower case.
fn is_slot_key(text: &str) -> bool {
    let word = |b: u8| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-');
    text.split_once('/').is_some_and(|(domain, format)| {
        domain
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_lowercase)
            && format.as_bytes().first().is_some_and(|b| *b != b'-')
            && domain.bytes().all(word)
            && format.bytes().all(word)
    })
}

/// `YYYY-MM-DD`, on a day the calendar has.
fn is_date(text: &str) -> bool {
    let mut f = Fields(text.as_bytes());
    let mut date = || {
        let year = f.digits(4)?;
        let month = f.eat(b'-').then(|| f.digits(2))??;
        let day = f.eat(b'-').then(|| f.digits(2))??;
        Some(f.0.is_empty() && (1..=days_in(year, month)).contains(&day))
    };
    date() == Some(true)
}

/// RFC 3339 as the contract's schema has it: capital letters, seconds and a
/// colon in the offset, on top of what every instant has to be.
fn is_instant(text: &str) -> bool {
    let b = text.as_bytes();
    let zoned = b.last() == Some(&b'Z')
        || (b.len().checked_sub(3)).is_some_and(|colon| b.get(colon) == Some(&b':'));
    b.get(10) == Some(&b'T')
        && b.get(16) == Some(&b':')
        && b.get(11..13) != Some(b"24")
        && zoned
        && civil_ms(text).is_some()
}
