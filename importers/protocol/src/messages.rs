//! What a host sends, read member by member as strictly as the contract's
//! schema: a member it does not define, an absent one it needs and a value
//! out of range are each refused.

use crate::error::{Broken, Code, broken};
use crate::frames::PROTOCOL_VERSION;
use crate::json::{Json, Object};

/// An object whose members are taken one by one; what is left over is refused.
pub struct Fields {
    members: Vec<(String, Json)>,
}

fn invalid(name: &str, expected: &str) -> Broken {
    broken(
        Code::InvalidMessage,
        format!("the message is not valid at {name}: {expected}"),
    )
}

impl Fields {
    pub fn of(value: Json, name: &str) -> Result<Fields, Broken> {
        match value {
            Json::Object(Object(members)) => Ok(Fields { members }),
            _ => Err(invalid(name, "an object is expected")),
        }
    }

    pub fn take(&mut self, name: &str) -> Option<Json> {
        let at = self.members.iter().position(|(key, _)| key == name)?;
        Some(self.members.swap_remove(at).1)
    }

    pub fn need(&mut self, name: &str) -> Result<Json, Broken> {
        self.take(name)
            .ok_or_else(|| invalid(name, "it is missing"))
    }

    pub fn finish(self) -> Result<(), Broken> {
        match self.members.first() {
            None => Ok(()),
            Some((name, _)) => Err(invalid(name, "it is not defined")),
        }
    }

    pub fn text(&mut self, name: &str) -> Result<String, Broken> {
        text(self.need(name)?, name)
    }

    /// Text of 1 to `max` UTF-16 units, as the schema counts them.
    pub fn short(&mut self, name: &str, max: usize) -> Result<String, Broken> {
        short(self.need(name)?, name, max)
    }

    pub fn literal(&mut self, name: &str, expected: &str) -> Result<(), Broken> {
        if self.text(name)? == expected {
            Ok(())
        } else {
            Err(invalid(name, "it is unknown"))
        }
    }

    pub fn digest(&mut self, name: &str) -> Result<String, Broken> {
        let value = self.text(name)?;
        let hex = |b: &u8| matches!(b, b'0'..=b'9' | b'a'..=b'f');
        if value.len() == 64 && value.as_bytes().iter().all(hex) {
            Ok(value)
        } else {
            Err(invalid(name, "a SHA-256 digest is expected"))
        }
    }

    pub fn instant(&mut self, name: &str) -> Result<String, Broken> {
        instant(self.need(name)?, name)
    }

    pub fn count(&mut self, name: &str) -> Result<u64, Broken> {
        count(self.need(name)?, name, 0)
    }

    pub fn positive(&mut self, name: &str) -> Result<u64, Broken> {
        count(self.need(name)?, name, 1)
    }

    pub fn list(&mut self, name: &str, max: usize) -> Result<Vec<Json>, Broken> {
        match self.need(name)? {
            Json::List(items) if items.len() <= max => Ok(items),
            _ => Err(invalid(name, "a list is expected")),
        }
    }

    /// An absent member as none; one that is there is held to `read`.
    pub fn optional<T>(
        &mut self,
        name: &str,
        read: impl FnOnce(Json, &str) -> Result<T, Broken>,
    ) -> Result<Option<T>, Broken> {
        self.take(name).map(|value| read(value, name)).transpose()
    }
}

pub fn text(value: Json, name: &str) -> Result<String, Broken> {
    match value {
        Json::Text(text) => Ok(text),
        _ => Err(invalid(name, "text is expected")),
    }
}

pub fn short(value: Json, name: &str, max: usize) -> Result<String, Broken> {
    let value = text(value, name)?;
    let units = value.encode_utf16().count();
    if units == 0 || units > max {
        return Err(invalid(name, "its length is out of range"));
    }
    Ok(value)
}

pub fn count(value: Json, name: &str, least: u64) -> Result<u64, Broken> {
    match value {
        // The JSON reader already refused what a double would round.
        Json::Number(n) if n.fract() == 0.0 && n >= least as f64 => Ok(n as u64),
        _ => Err(invalid(name, "a whole number in range is expected")),
    }
}

fn number(value: Json, name: &str) -> Result<f64, Broken> {
    match value {
        Json::Number(n) => Ok(n),
        _ => Err(invalid(name, "a number is expected")),
    }
}

pub fn instant(value: Json, name: &str) -> Result<String, Broken> {
    let value = text(value, name)?;
    if is_instant(&value) {
        Ok(value)
    } else {
        Err(invalid(name, "an instant with an offset"))
    }
}

/// `YYYY-MM-DDThh:mm[:ss[.f]]` with `Z` or `±hh:mm`, on a day the calendar has.
fn is_instant(value: &str) -> bool {
    let b = value.as_bytes();
    let two = |at: usize| match (b.get(at), b.get(at + 1)) {
        (Some(x @ b'0'..=b'9'), Some(y @ b'0'..=b'9')) => Some((x - b'0') * 10 + (y - b'0')),
        _ => None,
    };
    let is = |at: usize, byte: u8| b.get(at) == Some(&byte);
    let (Some(century), Some(rest), Some(month), Some(day), Some(hour), Some(minute)) =
        (two(0), two(2), two(5), two(8), two(11), two(14))
    else {
        return false;
    };
    if !(is(4, b'-') && is(7, b'-') && is(10, b'T') && is(13, b':')) {
        return false;
    }
    let year = u32::from(century) * 100 + u32::from(rest);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    if !(1..=days).contains(&day) || hour > 23 || minute > 59 {
        return false;
    }
    let mut at = 16;
    if is(at, b':') {
        if two(at + 1).is_none_or(|second| second > 59) {
            return false;
        }
        at += 3;
        if is(at, b'.') {
            let digits = b[at + 1..]
                .iter()
                .take_while(|d| d.is_ascii_digit())
                .count();
            if digits == 0 {
                return false;
            }
            at += 1 + digits;
        }
    }
    match b.get(at) {
        Some(b'Z') => b.len() == at + 1,
        Some(b'+' | b'-') => {
            b.len() == at + 6
                && is(at + 3, b':')
                && two(at + 1).is_some_and(|h| h < 24)
                && two(at + 4).is_some_and(|m| m < 60)
        }
        _ => false,
    }
}

/// `domain/format`, lower case.
fn slot_key(value: String) -> Result<String, Broken> {
    let word = |b: &u8| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-');
    let valid = value.split_once('/').is_some_and(|(domain, format)| {
        let (d, f) = (domain.as_bytes(), format.as_bytes());
        d.first().is_some_and(u8::is_ascii_lowercase)
            && f.first().is_some_and(|b| *b != b'-')
            && d.iter().all(word)
            && f.iter().all(word)
    });
    if valid {
        Ok(value)
    } else {
        Err(invalid("slot", "a slot key is expected"))
    }
}

/// The public facts of one invocation a reader may be given.
#[derive(Debug)]
pub struct Facts {
    pub fetched_at: String,
    pub cadence_sec: Option<u64>,
}

impl Facts {
    fn read(value: Json, name: &str) -> Result<Facts, Broken> {
        let mut fields = Fields::of(value, name)?;
        let facts = Facts {
            fetched_at: fields.instant("fetchedAt")?,
            cadence_sec: fields.optional("cadenceSec", |v, n| count(v, n, 1))?,
        };
        // Checked and dropped: no native reader declares them.
        fields.optional("publicationExpiresAt", instant)?;
        fields.optional("cell", |value, name| {
            let mut cell = Fields::of(value, name)?;
            cell.short("id", 128)?;
            for side in ["west", "south", "east", "north"] {
                number(cell.need(side)?, side)?;
            }
            cell.finish()
        })?;
        fields.optional("payloadEvidence", |value, name| {
            for (role, payloads) in Fields::of(value, name)?.members {
                short(Json::Text(role), name, 64)?;
                let Json::List(payloads) = payloads else {
                    return Err(invalid(name, "a list is expected"));
                };
                for payload in payloads {
                    let mut payload = Fields::of(payload, name)?;
                    payload.text("url")?;
                    payload.digest("sha256")?;
                    payload.count("bytes")?;
                    payload.finish()?;
                }
            }
            Ok(())
        })?;
        fields.optional("retained", |value, name| match value {
            Json::List(ids) if ids.len() <= 65_536 => ids
                .into_iter()
                .try_for_each(|id| short(id, name, 256).map(drop)),
            _ => Err(invalid(name, "a list is expected")),
        })?;
        fields.optional("endpointUrls", |value, name| {
            for (role, url) in Fields::of(value, name)?.members {
                short(Json::Text(role), name, 64)?;
                text(url, name)?;
            }
            Ok(())
        })?;
        fields.finish()?;
        Ok(facts)
    }
}

/// What a body is to the decode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Use {
    Payload,
    Reference,
    StatusIndex,
    State,
    Progress,
}

/// The bytes of an input the host holds whole; a stream names them once sent.
#[derive(Clone, Debug)]
pub struct Held {
    pub digest: String,
    pub bytes: u64,
}

#[derive(Clone, Debug)]
pub struct Input {
    pub role: String,
    pub used_as: Use,
    pub gzip: bool,
    pub held: Option<Held>,
}

impl Input {
    fn read(value: Json) -> Result<Input, Broken> {
        let mut fields = Fields::of(value, "inputs")?;
        let role = fields.short("role", 64)?;
        let used_as = match fields.text("use")?.as_str() {
            "payload" => Use::Payload,
            "reference" => Use::Reference,
            "status-index" => Use::StatusIndex,
            "state" => Use::State,
            "progress" => Use::Progress,
            _ => return Err(invalid("use", "it is unknown")),
        };
        fields.optional("decoder", |v, n| short(v, n, 64))?;
        let gzip = match fields.text("encoding")?.as_str() {
            "identity" => false,
            "gzip" => true,
            _ => return Err(invalid("encoding", "it is unknown")),
        };
        fields.optional("url", text)?;
        fields.optional("fetchedAt", instant)?;
        let held = match fields.text("delivery")?.as_str() {
            "held" => {
                let held = Held {
                    digest: fields.digest("digest")?,
                    bytes: fields.count("bytes")?,
                };
                fields.optional("decodedBytes", |v, n| count(v, n, 0))?;
                Some(held)
            }
            "stream" => None,
            _ => return Err(invalid("delivery", "it is unknown")),
        };
        fields.finish()?;
        Ok(Input {
            role,
            used_as,
            gzip,
            held,
        })
    }
}

/// The ceilings of one invocation.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub input_bytes: u64,
    pub decoded_bytes: u64,
    pub output_bytes: u64,
    pub records: u64,
    pub artifact_bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Full,
    Status,
    Cell,
    Stream,
    Reference,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Mode::Full => "full",
            Mode::Status => "status",
            Mode::Cell => "cell",
            Mode::Stream => "stream",
            Mode::Reference => "reference",
        }
    }

    fn read(name: &str) -> Result<Mode, Broken> {
        [
            Mode::Full,
            Mode::Status,
            Mode::Cell,
            Mode::Stream,
            Mode::Reference,
        ]
        .into_iter()
        .find(|mode| mode.name() == name)
        .ok_or_else(|| invalid("mode", "it is unknown"))
    }
}

#[derive(Debug)]
pub enum Operation {
    Decode { mode: Mode, decoder: Option<String> },
    Plan,
}

#[derive(Debug)]
pub struct Invoke {
    pub invocation: String,
    pub slot: String,
    pub operation: Operation,
    /// The feed's public definition.
    pub feed: Object,
    pub facts: Facts,
    pub inputs: Vec<Input>,
    pub limits: Limits,
}

#[derive(Debug)]
pub enum HostMessage {
    Hello {
        artifact: String,
        window: i64,
    },
    Invoke(Box<Invoke>),
    /// An operation over one body that belongs to no slot. No native importer
    /// declares any, so nothing of it is kept.
    Auxiliary,
    End {
        invocation: String,
        input: u64,
        digest: String,
        bytes: u64,
    },
    Credit {
        bytes: i64,
    },
}

/// A decoded control payload as a host's message.
pub fn host_message(value: Json) -> Result<HostMessage, Broken> {
    let mut fields = Fields::of(value, "its root")?;
    let message = match fields.text("type")?.as_str() {
        "hello" => hello(&mut fields)?,
        "invoke" => invoke(&mut fields)?,
        "end" => HostMessage::End {
            invocation: fields.short("invocation", 64)?,
            input: fields.count("input")?,
            digest: fields.digest("digest")?,
            bytes: fields.count("bytes")?,
        },
        "credit" => {
            fields.short("invocation", 64)?;
            HostMessage::Credit {
                bytes: credit(fields.positive("bytes")?),
            }
        }
        _ => return Err(invalid("type", "it is unknown")),
    };
    fields.finish()?;
    Ok(message)
}

/// A count of bytes, all of which are safe integers, as a balance.
pub fn credit(bytes: u64) -> i64 {
    i64::try_from(bytes).unwrap_or(i64::MAX)
}

fn hello(fields: &mut Fields) -> Result<HostMessage, Broken> {
    if fields.count("protocol")? != PROTOCOL_VERSION {
        return Err(invalid("protocol", "the version is unknown"));
    }
    let artifact = fields.digest("artifact")?;
    let mut limits = Fields::of(fields.need("limits")?, "limits")?;
    limits.positive("controlBytes")?;
    limits.positive("chunkBytes")?;
    let window = credit(limits.positive("windowBytes")?);
    limits.finish()?;
    Ok(HostMessage::Hello { artifact, window })
}

fn invoke(fields: &mut Fields) -> Result<HostMessage, Broken> {
    let invocation = fields.short("invocation", 64)?;
    let operation = fields.text("operation")?;
    let inputs = fields.list("inputs", 65_536)?;
    let inputs = inputs
        .into_iter()
        .map(Input::read)
        .collect::<Result<Vec<_>, _>>()?;
    let mut limits = Fields::of(fields.need("limits")?, "limits")?;
    let ceilings = Limits {
        input_bytes: limits.positive("inputBytes")?,
        decoded_bytes: limits.positive("decodedBytes")?,
        output_bytes: limits.positive("outputBytes")?,
        records: limits.positive("records")?,
        artifact_bytes: limits.positive("artifactBytes")?,
    };
    limits.finish()?;
    fields.instant("deadline")?;
    if operation == "auxiliary" {
        slot_key(fields.text("auxiliary")?)?;
        arguments(fields.need("arguments")?)?;
        if inputs.len() != 1 {
            return Err(invalid("inputs", "one body is expected"));
        }
        return Ok(HostMessage::Auxiliary);
    }
    let slot = slot_key(fields.text("slot")?)?;
    let feed = match fields.need("feed")? {
        Json::Object(feed) => feed,
        _ => return Err(invalid("feed", "an object is expected")),
    };
    let facts = Facts::read(fields.need("facts")?, "facts")?;
    fields.optional("state", |value, name| {
        let mut state = Fields::of(value, name)?;
        state.positive("version")?;
        state.text("revision")?;
        state.instant("asOf")?;
        state.finish()
    })?;
    let operation = match operation.as_str() {
        "decode" => {
            for role in fields.list("roles", 256)? {
                short(role, "roles", 64)?;
            }
            fields.optional("receipts", receipts)?;
            Operation::Decode {
                mode: Mode::read(&fields.text("mode")?)?,
                decoder: fields.optional("decoder", |v, n| short(v, n, 64))?,
            }
        }
        "plan" => {
            receipts(fields.need("receipts")?, "receipts")?;
            Operation::Plan
        }
        _ => return Err(invalid("operation", "it is unknown")),
    };
    Ok(HostMessage::Invoke(Box::new(Invoke {
        invocation,
        slot,
        operation,
        feed,
        facts,
        inputs,
        limits: ceilings,
    })))
}

/// Checks receipts; no native reader plans, so none is kept.
fn receipts(value: Json, name: &str) -> Result<(), Broken> {
    match value {
        Json::List(items) if items.len() <= 65_536 => items.into_iter().try_for_each(receipt),
        _ => Err(invalid(name, "a list is expected")),
    }
}

/// The arguments of an operation: text and whole numbers, by name.
pub fn arguments(value: Json) -> Result<(), Broken> {
    for (_, argument) in Fields::of(value, "arguments")?.members {
        match argument {
            Json::Text(_) => {}
            Json::Number(n) if n.fract() == 0.0 => {}
            _ => return Err(invalid("arguments", "text or a whole number is expected")),
        }
    }
    Ok(())
}

fn receipt(value: Json) -> Result<(), Broken> {
    let mut receipt = Fields::of(value, "receipts")?;
    receipt.short("operation", 64)?;
    arguments(receipt.need("arguments")?)?;
    if !(100..=599).contains(&receipt.count("status")?) {
        return Err(invalid("status", "it is out of range"));
    }
    receipt.optional("input", |v, n| count(v, n, 0))?;
    receipt.instant("fetchedAt")?;
    receipt.finish()
}
