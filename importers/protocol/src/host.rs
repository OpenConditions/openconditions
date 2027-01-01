//! The host's side of an exchange, as the contract's own `Exchange` holds a
//! child's answer to the protocol. Tests run the shared vectors through it and
//! drive a reader with it; no shipped binary has it.

use std::collections::{BTreeMap, BTreeSet};

use sha2::{Digest, Sha256};

use crate::error::{Broken, Code, broken};
use crate::json::{self, Json, Object};
use crate::messages::{self, Fields, credit, short, text};
use crate::write;

const CLASSES: [&str; 6] = [
    "situations",
    "features",
    "observations",
    "offers",
    "revisions",
    "items",
];
const MODES: [&str; 5] = ["full", "status", "cell", "stream", "reference"];
const CAPABILITIES: [&str; 6] = [
    "status",
    "stream",
    "reference",
    "plan",
    "state",
    "auxiliary",
];
const ARTIFACTS: [&str; 4] = ["status-index", "reference", "state", "progress"];
const REASONS: [&str; 5] = [
    "no_geometry",
    "unknown_type",
    "malformed",
    "unsupported_version",
    "unknown_value",
];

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
}

pub type Counts = BTreeMap<String, u64>;

fn invalid(what: &str) -> Broken {
    broken(
        Code::InvalidMessage,
        format!("the message is not valid: {what}"),
    )
}

fn one_of(value: Json, name: &str, known: &[&str]) -> Result<String, Broken> {
    let value = text(value, name)?;
    if known.contains(&value.as_str()) {
        Ok(value)
    } else {
        Err(invalid(name))
    }
}

fn all_of(fields: &mut Fields, name: &str, known: &[&str]) -> Result<Vec<String>, Broken> {
    let items = fields.list(name, usize::MAX)?;
    items
        .into_iter()
        .map(|item| one_of(item, name, known))
        .collect()
}

fn members(value: Json, name: &str) -> Result<Object, Broken> {
    match value {
        Json::Object(object) => Ok(object),
        _ => Err(invalid(name)),
    }
}

fn counts(value: Json, name: &str, known: &[&str]) -> Result<Counts, Broken> {
    let read = |(key, value): (String, Json)| {
        if !known.contains(&key.as_str()) {
            return Err(invalid(name));
        }
        Ok((key, messages::count(value, name, 1)?))
    };
    members(value, name)?.0.into_iter().map(read).collect()
}

/// A decoded control payload as a child's message.
pub fn child_message(value: Json) -> Result<ChildMessage, Broken> {
    let mut fields = Fields::of(value, "its root")?;
    let kind = fields.text("type")?;
    if kind == "ready" {
        return ready(fields);
    }
    let invocation = fields.short("invocation", 64)?;
    let message = match kind.as_str() {
        "need" => {
            let digests = fields.list("digests", usize::MAX)?;
            let digests = digests.into_iter().map(|d| text(d, "digests"));
            ChildMessage::Need {
                invocation,
                digests: digests.collect::<Result<_, _>>()?,
            }
        }
        "credit" => ChildMessage::Credit {
            invocation,
            bytes: credit(fields.positive("bytes")?),
        },
        "records" => {
            let seq = fields.count("seq")?;
            let class = one_of(fields.need("class")?, "class", &CLASSES)?;
            let groups = fields.list("groups", usize::MAX)?;
            let groups = groups.into_iter().map(group).collect::<Result<_, _>>()?;
            ChildMessage::Records {
                invocation,
                seq,
                class,
                groups,
            }
        }
        "artifact" => ChildMessage::Artifact {
            invocation,
            seq: fields.count("seq")?,
            name: one_of(fields.need("name")?, "name", &ARTIFACTS)?,
            digest: fields.digest("digest")?,
            bytes: fields.positive("bytes")?,
        },
        "done" => {
            let seq = fields.count("seq")?;
            members(fields.need("facts")?, "facts")?;
            let records = counts(fields.need("counts")?, "counts", &CLASSES)?;
            let skips = counts(fields.need("skips")?, "skips", &REASONS)?;
            fields.optional("inspection", members)?;
            let state = fields.optional("state", members)?.is_some();
            fields.optional("plan", plan)?;
            ChildMessage::Done {
                invocation,
                seq,
                counts: records,
                skips,
                state,
            }
        }
        "failed" => {
            let seq = fields.count("seq")?;
            let stage = one_of(fields.need("stage")?, "stage", &["input", "decode"])?;
            let message = fields.text("message")?;
            if message.encode_utf16().count() > 4096 {
                return Err(invalid("message"));
            }
            if fields
                .take("referenceOutdated")
                .is_some_and(|v| !matches!(v, Json::List(_)))
            {
                return Err(invalid("referenceOutdated"));
            }
            ChildMessage::Failed {
                invocation,
                seq,
                stage,
                message,
            }
        }
        _ => return Err(invalid("type")),
    };
    fields.finish()?;
    Ok(message)
}

/// The next requests, the end of them, or why the answers cannot be used.
fn plan(value: Json, name: &str) -> Result<(), Broken> {
    let mut step = Fields::of(value, name)?;
    if let Some(finish) = step.take("finish") {
        if finish != Json::Bool(true) {
            return Err(invalid("finish"));
        }
    } else if let Some(reason) = step.take("refuse") {
        short(reason, "refuse", 4096)?;
    } else {
        let operations = step.list("operations", 1024)?;
        if operations.is_empty() {
            return Err(invalid("operations"));
        }
        for operation in operations {
            let mut operation = Fields::of(operation, "operations")?;
            operation.short("operation", 64)?;
            messages::arguments(operation.need("arguments")?)?;
            operation.finish()?;
        }
    }
    step.optional("read", |value, name| {
        let Json::List(answers) = value else {
            return Err(invalid(name));
        };
        for answer in answers {
            let mut answer = Fields::of(answer, name)?;
            answer.count("receipt")?;
            answer.optional("id", |v, n| short(v, n, 1024))?;
            answer.optional("publishedAt", messages::instant)?;
            answer.optional("expiresAt", messages::instant)?;
            answer.finish()?;
        }
        Ok(())
    })?;
    step.finish()
}

fn ready(mut fields: Fields) -> Result<ChildMessage, Broken> {
    if fields.count("protocol")? != crate::frames::PROTOCOL_VERSION {
        return Err(invalid("protocol"));
    }
    let artifact = fields.digest("artifact")?;
    all_of(&mut fields, "capabilities", &CAPABILITIES)?;
    for slot in fields.list("slots", usize::MAX)? {
        let mut slot = Fields::of(slot, "slots")?;
        slot.text("slot")?;
        all_of(&mut slot, "modes", &MODES)?;
        for decoder in slot.list("decoders", usize::MAX)? {
            short(decoder, "decoders", 64)?;
        }
        if !matches!(slot.need("plan")?, Json::Bool(_)) {
            return Err(invalid("plan"));
        }
        slot.optional("state", |value, name| {
            let mut state = Fields::of(value, name)?;
            state.positive("version")?;
            let reads = state.list("reads", usize::MAX)?;
            if reads.is_empty() {
                return Err(invalid("reads"));
            }
            for version in reads {
                messages::count(version, "reads", 1)?;
            }
            state.finish()
        })?;
        slot.finish()?;
    }
    fields.optional("auxiliary", |value, name| match value {
        Json::List(keys) if !keys.is_empty() => keys
            .into_iter()
            .try_for_each(|key| text(key, name).map(drop)),
        _ => Err(invalid(name)),
    })?;
    fields.optional("containment", |value, name| {
        let mut containment = Fields::of(value, name)?;
        for part in ["noNewPrivileges", "seccomp"] {
            if containment.need(part)? != Json::Bool(true) {
                return Err(invalid(part));
            }
        }
        containment.count("landlock")?;
        containment.finish()
    })?;
    fields.finish()?;
    Ok(ChildMessage::Ready { artifact })
}

fn group(value: Json) -> Result<Group, Broken> {
    let mut fields = Fields::of(value, "groups")?;
    let shared = fields.optional("shared", members)?;
    let items = fields.list("items", usize::MAX)?;
    if items.is_empty() {
        return Err(invalid("items"));
    }
    let items = items
        .into_iter()
        .map(|item| members(item, "items"))
        .collect::<Result<_, _>>()?;
    fields.finish()?;
    Ok(Group { shared, items })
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
    Need(Vec<String>),
    Credit(i64),
    Records { class: String, records: Vec<Object> },
    Done { counts: Counts, skips: Counts },
    Failed { stage: String, message: String },
}

/// Holds one invocation's answer to the protocol.
pub struct Exchange {
    invocation: String,
    held: BTreeSet<String>,
    classes: BTreeSet<String>,
    limits: Limits,
    credit: i64,
    seq: u64,
    needed: bool,
    terminal: bool,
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
        held: impl IntoIterator<Item = String>,
        classes: impl IntoIterator<Item = String>,
        limits: Limits,
    ) -> Exchange {
        Exchange {
            invocation: invocation.into(),
            held: held.into_iter().collect(),
            classes: classes.into_iter().collect(),
            credit: limits.window,
            limits,
            seq: 0,
            needed: false,
            terminal: false,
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
            | ChildMessage::Failed { invocation, .. } => invocation,
        };
        self.still_open()?;
        if *invocation != self.invocation {
            return Err(broken(
                Code::WrongInvocation,
                "an answer to another invocation",
            ));
        }
        match message {
            ChildMessage::Ready { .. } => Ok(Event::None),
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
                self.settle(&counts, state)?;
                Ok(Event::Done { counts, skips })
            }
            ChildMessage::Failed {
                seq,
                stage,
                message,
                ..
            } => {
                self.next(seq)?;
                self.terminal = true;
                Ok(Event::Failed { stage, message })
            }
        }
    }

    /// The child's stream ended.
    pub fn end(&self) -> Result<(), Broken> {
        if self.terminal {
            return Ok(());
        }
        Err(broken(
            Code::MissingTerminal,
            "the child ended without a result",
        ))
    }

    fn still_open(&self) -> Result<(), Broken> {
        if self.terminal {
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
        if self.needed {
            return Err(broken(Code::UnexpectedMessage, "a second need"));
        }
        self.needed = true;
        let distinct: BTreeSet<&String> = digests.iter().collect();
        if distinct.len() != digests.len() || !distinct.iter().all(|d| self.held.contains(*d)) {
            return Err(invalid("a need of bytes twice, or of none the host holds"));
        }
        Ok(Event::Need(digests))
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

    fn settle(&mut self, counts: &Counts, state: bool) -> Result<(), Broken> {
        if !self.needed || !self.open.is_empty() {
            return Err(broken(Code::UnexpectedMessage, "a result out of its place"));
        }
        if *counts != self.counts {
            return Err(broken(Code::CountMismatch, "not the records that arrived"));
        }
        if state != self.artifacts.contains_key("state") {
            return Err(invalid("a state without its bytes, or the reverse"));
        }
        self.terminal = true;
        Ok(())
    }
}
