//! What a host sends. Every message is held to the contract's schema first
//! (`schema.rs`), so what is missing here was allowed to be.

use crate::contract::HOST_MESSAGE;
use crate::error::Broken;
use crate::json::{Json, Object};

/// The members of a message the schema has let through.
pub struct Fields(Object);

impl Fields {
    pub fn of(value: Json) -> Fields {
        match value {
            Json::Object(object) => Fields(object),
            _ => Fields(Object::default()),
        }
    }

    pub fn take(&mut self, name: &str) -> Option<Json> {
        let at = self.0.0.iter().position(|(key, _)| key == name)?;
        Some(self.0.0.swap_remove(at).1)
    }

    pub fn maybe_text(&mut self, name: &str) -> Option<String> {
        match self.take(name)? {
            Json::Text(text) => Some(text),
            _ => None,
        }
    }

    pub fn text(&mut self, name: &str) -> String {
        self.maybe_text(name).unwrap_or_default()
    }

    pub fn maybe_count(&mut self, name: &str) -> Option<u64> {
        match self.take(name)? {
            Json::Number(n) => Some(n as u64),
            _ => None,
        }
    }

    pub fn count(&mut self, name: &str) -> u64 {
        self.maybe_count(name).unwrap_or_default()
    }

    pub fn list(&mut self, name: &str) -> Vec<Json> {
        match self.take(name) {
            Some(Json::List(items)) => items,
            _ => Vec::new(),
        }
    }

    pub fn object(&mut self, name: &str) -> Object {
        match self.take(name) {
            Some(Json::Object(object)) => object,
            _ => Object::default(),
        }
    }

    fn fields(&mut self, name: &str) -> Fields {
        Fields(self.object(name))
    }
}

/// The public facts of one invocation a native reader is given; it is sent the
/// others where a slot declares them, which none does.
#[derive(Debug)]
pub struct Facts {
    pub fetched_at: String,
    pub cadence_sec: Option<u64>,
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
    /// Their size once decoded, where the host knows it.
    pub decoded_bytes: Option<u64>,
}

#[derive(Clone, Debug)]
pub struct Input {
    pub role: String,
    pub used_as: Use,
    pub gzip: bool,
    pub held: Option<Held>,
}

impl Input {
    pub fn of(value: Json) -> Input {
        let mut fields = Fields::of(value);
        let held = fields.text("delivery") == "held";
        Input {
            role: fields.text("role"),
            used_as: match fields.text("use").as_str() {
                "reference" => Use::Reference,
                "status-index" => Use::StatusIndex,
                "state" => Use::State,
                "progress" => Use::Progress,
                _ => Use::Payload,
            },
            gzip: fields.text("encoding") == "gzip",
            held: held.then(|| Held {
                digest: fields.text("digest"),
                bytes: fields.count("bytes"),
                decoded_bytes: fields.maybe_count("decodedBytes"),
            }),
        }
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

    fn of(name: &str) -> Mode {
        [Mode::Status, Mode::Cell, Mode::Stream, Mode::Reference]
            .into_iter()
            .find(|mode| mode.name() == name)
            .unwrap_or(Mode::Full)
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
        invocation: String,
        bytes: i64,
    },
    /// Nothing more of an invocation follows.
    Settle {
        invocation: String,
    },
}

/// A count of bytes, all of which are safe integers, as a balance.
pub fn credit(bytes: u64) -> i64 {
    i64::try_from(bytes).unwrap_or(i64::MAX)
}

/// A decoded control payload as a host's message.
pub fn host_message(value: Json) -> Result<HostMessage, Broken> {
    HOST_MESSAGE.hold(&value)?;
    let mut fields = Fields::of(value);
    Ok(match fields.text("type").as_str() {
        "hello" => HostMessage::Hello {
            artifact: fields.text("artifact"),
            window: credit(fields.fields("limits").count("windowBytes")),
        },
        "end" => HostMessage::End {
            invocation: fields.text("invocation"),
            input: fields.count("input"),
            digest: fields.text("digest"),
            bytes: fields.count("bytes"),
        },
        "credit" => HostMessage::Credit {
            invocation: fields.text("invocation"),
            bytes: credit(fields.count("bytes")),
        },
        "settle" => HostMessage::Settle {
            invocation: fields.text("invocation"),
        },
        _ => invoke(fields),
    })
}

fn invoke(mut fields: Fields) -> HostMessage {
    let operation = match fields.text("operation").as_str() {
        "auxiliary" => return HostMessage::Auxiliary,
        "plan" => Operation::Plan,
        _ => Operation::Decode {
            mode: Mode::of(&fields.text("mode")),
            decoder: fields.maybe_text("decoder"),
        },
    };
    let mut facts = fields.fields("facts");
    let mut limits = fields.fields("limits");
    HostMessage::Invoke(Box::new(Invoke {
        invocation: fields.text("invocation"),
        slot: fields.text("slot"),
        operation,
        feed: fields.object("feed"),
        facts: Facts {
            fetched_at: facts.text("fetchedAt"),
            cadence_sec: facts.maybe_count("cadenceSec"),
        },
        inputs: fields.list("inputs").into_iter().map(Input::of).collect(),
        limits: Limits {
            input_bytes: limits.count("inputBytes"),
            decoded_bytes: limits.count("decodedBytes"),
            output_bytes: limits.count("outputBytes"),
            records: limits.count("records"),
            artifact_bytes: limits.count("artifactBytes"),
        },
    }))
}
