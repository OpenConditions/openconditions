//! The host's side of an exchange, as the contract's own `Exchange` holds a
//! child's answer to the protocol. Tests run the shared vectors through it and
//! drive a reader with it; no shipped binary has it.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use sha2::{Digest, Sha256};

use crate::contract::CHILD_MESSAGE;
use crate::error::{Broken, Code, broken};
use crate::json::{self, Json, Object};
use crate::messages::{Fields, Input, credit};
use crate::write;

/// What a control payload counts for beside its length, in bytes, and the most
/// members a group may share: `WEIGHT` and `MAX_SHARED_MEMBERS` of the contract.
const CONTAINER: u64 = 64;
const SEPARATOR: u64 = 16;
const NAME: u64 = 256;
const SHARED: u64 = 16;
const MAX_SHARED_MEMBERS: usize = 64;

/// What a payload counts for, but for its member names, from its bytes alone.
fn weigh(payload: &[u8]) -> u64 {
    let count = |bytes: [u8; 2]| payload.iter().filter(|b| bytes.contains(b)).count() as u64;
    payload.len() as u64 + count(*b"{[") * CONTAINER + count(*b",:") * SEPARATOR
}

/// Notes every member name of a value.
fn note_names(value: &Json, names: &mut BTreeSet<String>) {
    match value {
        Json::List(items) => items.iter().for_each(|item| note_names(item, names)),
        Json::Object(Object(members)) => {
            for (name, held) in members {
                if !names.contains(name) {
                    names.insert(name.clone());
                }
                note_names(held, names);
            }
        }
        _ => {}
    }
}

pub struct Group {
    pub shared: Option<Object>,
    pub items: Vec<Object>,
}

pub enum ChildMessage {
    Ready {
        artifact: String,
    },
    Need {
        invocation: String,
        digests: Vec<String>,
    },
    Credit {
        invocation: String,
        bytes: i64,
    },
    Records {
        invocation: String,
        seq: u64,
        class: String,
        groups: Vec<Group>,
    },
    Artifact {
        invocation: String,
        seq: u64,
        name: String,
        digest: String,
        bytes: u64,
    },
    Done {
        invocation: String,
        seq: u64,
        counts: Counts,
        skips: Counts,
        state: bool,
    },
    Failed {
        invocation: String,
        seq: u64,
        stage: String,
        message: String,
    },
    Settled {
        invocation: String,
    },
}

pub type Counts = BTreeMap<String, u64>;

fn invalid(what: &str) -> Broken {
    broken(
        Code::InvalidMessage,
        format!("the message is not valid: {what}"),
    )
}

fn counts(object: Object) -> Counts {
    let count = |value: &Json| match value {
        Json::Number(n) => *n as u64,
        _ => 0,
    };
    object
        .0
        .iter()
        .map(|(name, value)| (name.clone(), count(value)))
        .collect()
}

fn group(value: Json) -> Group {
    let mut fields = Fields::of(value);
    let object = |value: Json| match value {
        Json::Object(object) => Some(object),
        _ => None,
    };
    Group {
        shared: fields.take("shared").and_then(object),
        items: fields
            .list("items")
            .into_iter()
            .filter_map(object)
            .collect(),
    }
}

/// A decoded control payload as a child's message.
pub fn child_message(value: Json) -> Result<ChildMessage, Broken> {
    CHILD_MESSAGE.hold(&value)?;
    let mut fields = Fields::of(value);
    let kind = fields.text("type");
    let invocation = fields.text("invocation");
    Ok(match kind.as_str() {
        "ready" => ChildMessage::Ready {
            artifact: fields.text("artifact"),
        },
        "need" => ChildMessage::Need {
            invocation,
            digests: fields
                .list("digests")
                .into_iter()
                .filter_map(|digest| match digest {
                    Json::Text(digest) => Some(digest),
                    _ => None,
                })
                .collect(),
        },
        "credit" => ChildMessage::Credit {
            invocation,
            bytes: credit(fields.count("bytes")),
        },
        "records" => ChildMessage::Records {
            invocation,
            seq: fields.count("seq"),
            class: fields.text("class"),
            groups: fields.list("groups").into_iter().map(group).collect(),
        },
        "artifact" => ChildMessage::Artifact {
            invocation,
            seq: fields.count("seq"),
            name: fields.text("name"),
            digest: fields.text("digest"),
            bytes: fields.count("bytes"),
        },
        "done" => ChildMessage::Done {
            invocation,
            seq: fields.count("seq"),
            counts: counts(fields.object("counts")),
            skips: counts(fields.object("skips")),
            state: fields.take("state").is_some(),
        },
        "failed" => ChildMessage::Failed {
            invocation,
            seq: fields.count("seq"),
            stage: fields.text("stage"),
            message: fields.text("message"),
        },
        _ => ChildMessage::Settled { invocation },
    })
}

/// The ceilings an exchange is held to.
#[derive(Clone, Copy)]
pub struct Limits {
    pub window: i64,
    pub output_bytes: u64,
    pub records: u64,
    pub artifact_bytes: u64,
}

pub enum Event {
    None,
    /// The inputs to send now, by their places and in this order.
    Need(Vec<usize>),
    Credit(i64),
    Records {
        class: String,
        records: Vec<Object>,
    },
    Done {
        counts: Counts,
        skips: Counts,
    },
    Failed {
        stage: String,
        message: String,
    },
    Settled,
}

/// Where an invocation stands; the contract's `Exchange` says what each allows.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Asked,
    Fed,
    Ended,
    Settling,
    Settled,
}

/// Holds one invocation's answer to the protocol.
pub struct Exchange {
    invocation: String,
    inputs: Vec<Input>,
    classes: BTreeSet<String>,
    limits: Limits,
    phase: Phase,
    /// The inputs still to be sent whole, the next one first.
    due: VecDeque<usize>,
    credit: i64,
    seq: u64,
    /// What was taken in so far, as the limit counts it.
    weight: u64,
    names: BTreeSet<String>,
    records: u64,
    counts: Counts,
    open: Vec<u8>,
    pub artifacts: BTreeMap<String, Vec<u8>>,
}

impl Exchange {
    pub fn new(
        invocation: &str,
        inputs: Vec<Input>,
        classes: impl IntoIterator<Item = String>,
        limits: Limits,
    ) -> Exchange {
        Exchange {
            invocation: invocation.into(),
            inputs,
            classes: classes.into_iter().collect(),
            credit: limits.window,
            limits,
            phase: Phase::Asked,
            due: VecDeque::new(),
            seq: 0,
            weight: 0,
            names: BTreeSet::new(),
            records: 0,
            counts: Counts::new(),
            open: Vec::new(),
            artifacts: BTreeMap::new(),
        }
    }

    /// Lets the child send `bytes` more.
    pub fn grant(&mut self, bytes: i64) {
        self.credit += bytes;
    }

    /// The host has sent the `end` of an input.
    pub fn delivered(&mut self, input: usize) -> Result<(), Broken> {
        if self.due.pop_front() != Some(input) {
            return Err(broken(Code::OutOfOrder, "the end of an input out of turn"));
        }
        Ok(())
    }

    /// The host has sent `settle`.
    pub fn settle(&mut self) -> Result<(), Broken> {
        if self.phase != Phase::Ended {
            return Err(broken(Code::UnexpectedMessage, "a settle before the end"));
        }
        self.phase = Phase::Settling;
        Ok(())
    }

    pub fn chunk(&mut self, payload: &[u8]) -> Result<(), Broken> {
        self.still_open()?;
        self.spend(payload.len())?;
        self.open.extend_from_slice(payload);
        if self.open.len() as u64 > self.limits.artifact_bytes {
            return Err(broken(Code::LimitExceeded, "an artifact is too large"));
        }
        Ok(())
    }

    /// One control frame. What it would take of the host's memory is counted
    /// from its bytes, and refused, before anything is made of them.
    pub fn accept(&mut self, payload: &[u8]) -> Result<Event, Broken> {
        self.hold(weigh(payload))?;
        let value = json::parse(payload)?;
        let known = self.names.len();
        note_names(&value, &mut self.names);
        let message = child_message(value)?;
        self.hold((self.names.len() - known) as u64 * NAME)?;
        self.take(message, payload.len())
    }

    fn hold(&mut self, weight: u64) -> Result<(), Broken> {
        self.weight += weight;
        if self.weight > self.limits.output_bytes {
            return Err(broken(Code::LimitExceeded, "the answer is too large"));
        }
        Ok(())
    }

    fn take(&mut self, message: ChildMessage, bytes: usize) -> Result<Event, Broken> {
        let invocation = match &message {
            ChildMessage::Ready { .. } => {
                return Err(broken(Code::UnexpectedMessage, "a second handshake"));
            }
            ChildMessage::Need { invocation, .. }
            | ChildMessage::Credit { invocation, .. }
            | ChildMessage::Records { invocation, .. }
            | ChildMessage::Artifact { invocation, .. }
            | ChildMessage::Done { invocation, .. }
            | ChildMessage::Failed { invocation, .. }
            | ChildMessage::Settled { invocation } => invocation,
        };
        if !matches!(message, ChildMessage::Settled { .. }) {
            self.still_open()?;
        }
        if *invocation != self.invocation {
            return Err(broken(
                Code::WrongInvocation,
                "an answer to another invocation",
            ));
        }
        match message {
            ChildMessage::Ready { .. } => Ok(Event::None),
            ChildMessage::Settled { .. } => {
                if self.phase != Phase::Settling {
                    return Err(broken(Code::UnexpectedMessage, "settled unasked"));
                }
                self.phase = Phase::Settled;
                Ok(Event::Settled)
            }
            ChildMessage::Need { digests, .. } => self.need(digests),
            ChildMessage::Credit { bytes, .. } => Ok(Event::Credit(bytes)),
            ChildMessage::Records {
                seq, class, groups, ..
            } => {
                self.next(seq)?;
                self.spend(bytes)?;
                self.batch(class, groups)
            }
            ChildMessage::Artifact {
                seq,
                name,
                digest,
                bytes,
                ..
            } => {
                self.next(seq)?;
                if self.artifacts.contains_key(&name) {
                    return Err(broken(
                        Code::UnexpectedMessage,
                        "a second artifact of one name",
                    ));
                }
                let data = std::mem::take(&mut self.open);
                if data.len() as u64 != bytes || write::hex(&Sha256::digest(&data)) != digest {
                    return Err(broken(Code::DigestMismatch, "not the bytes that arrived"));
                }
                self.artifacts.insert(name, data);
                Ok(Event::None)
            }
            ChildMessage::Done {
                seq,
                counts,
                skips,
                state,
                ..
            } => {
                self.next(seq)?;
                self.finish(&counts, state)?;
                Ok(Event::Done { counts, skips })
            }
            ChildMessage::Failed {
                seq,
                stage,
                message,
                ..
            } => {
                self.next(seq)?;
                self.phase = Phase::Ended;
                Ok(Event::Failed { stage, message })
            }
        }
    }

    /// The child's stream ended.
    pub fn end(&self) -> Result<(), Broken> {
        if self.phase == Phase::Settled {
            return Ok(());
        }
        Err(broken(
            Code::MissingTerminal,
            "the child ended before the invocation did",
        ))
    }

    fn still_open(&self) -> Result<(), Broken> {
        if !matches!(self.phase, Phase::Asked | Phase::Fed) {
            return Err(broken(Code::AfterTerminal, "something after the result"));
        }
        Ok(())
    }

    fn next(&mut self, seq: u64) -> Result<(), Broken> {
        if seq != self.seq {
            return Err(broken(
                Code::OutOfOrder,
                format!("result {seq}, not {}", self.seq),
            ));
        }
        self.seq += 1;
        Ok(())
    }

    fn spend(&mut self, bytes: usize) -> Result<(), Broken> {
        if self.credit <= 0 {
            return Err(broken(Code::OverCredit, "sent beyond its credit"));
        }
        self.credit -= bytes as i64;
        Ok(())
    }

    fn need(&mut self, digests: Vec<String>) -> Result<Event, Broken> {
        if self.phase != Phase::Asked {
            return Err(broken(Code::UnexpectedMessage, "a second need"));
        }
        self.phase = Phase::Fed;
        let distinct: BTreeSet<&String> = digests.iter().collect();
        let held = |digest: &String| {
            let named = |input: &Input| input.held.as_ref().is_some_and(|h| h.digest == *digest);
            self.inputs.iter().position(named)
        };
        let wanted: Option<Vec<usize>> = digests.iter().map(held).collect();
        let Some(mut due) = wanted.filter(|_| distinct.len() == digests.len()) else {
            return Err(invalid("a need of bytes twice, or of none the host holds"));
        };
        let streams = self.inputs.iter().enumerate();
        due.extend(streams.filter(|(_, i)| i.held.is_none()).map(|(at, _)| at));
        self.due = due.iter().copied().collect();
        Ok(Event::Need(due))
    }

    fn batch(&mut self, class: String, groups: Vec<Group>) -> Result<Event, Broken> {
        if !self.open.is_empty() {
            return Err(broken(
                Code::UnexpectedMessage,
                "records inside an artifact",
            ));
        }
        if !self.classes.contains(&class) {
            return Err(invalid("a class the slot does not return"));
        }
        let count = groups.iter().map(|group| group.items.len()).sum::<usize>();
        self.records += count as u64;
        if self.records > self.limits.records {
            return Err(broken(Code::LimitExceeded, "too many records"));
        }
        let mut records = Vec::with_capacity(count);
        for Group { shared, items } in groups {
            let shared = shared.unwrap_or_default();
            if shared.0.len() > MAX_SHARED_MEMBERS {
                return Err(invalid("a group shares more members than a record has"));
            }
            self.hold((shared.0.len() * items.len()) as u64 * SHARED)?;
            for item in items {
                if shared.0.iter().any(|(name, _)| item.get(name).is_some()) {
                    return Err(broken(Code::DuplicateKey, "a shared member named again"));
                }
                records.push(Object(shared.0.iter().cloned().chain(item.0).collect()));
            }
        }
        *self.counts.entry(class.clone()).or_default() += count as u64;
        Ok(Event::Records { class, records })
    }

    fn finish(&mut self, counts: &Counts, state: bool) -> Result<(), Broken> {
        if self.phase == Phase::Asked || !self.open.is_empty() {
            return Err(broken(Code::UnexpectedMessage, "a result out of its place"));
        }
        if !self.due.is_empty() {
            return Err(broken(
                Code::IncompleteInput,
                "a result before its inputs were sent whole",
            ));
        }
        if *counts != self.counts {
            return Err(broken(Code::CountMismatch, "not the records that arrived"));
        }
        if state != self.artifacts.contains_key("state") {
            return Err(invalid("a state without its bytes, or the reverse"));
        }
        self.phase = Phase::Ended;
        Ok(())
    }
}
