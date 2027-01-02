//! Serves a reader over the protocol until the host goes away: the handshake,
//! one invocation at a time, and exactly one terminal message for each.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::rc::Rc;

use sha2::{Digest, Sha256};

use crate::body::{self, Document, InputBudget};
use crate::contain::Containment;
use crate::error::{Broken, Code, Fault, broken};
use crate::frames::{self, HEADER_BYTES, Kind, MAX_CHUNK_BYTES};
use crate::messages::{Facts, HostMessage, Invoke, Mode, Operation, Use, host_message};
use crate::output::{Batch, Class};
use crate::{json, write};

/// The longest failure message a host accepts, in code points.
const MESSAGE_CHARS: usize = 4096;

/// A slot a reader serves. Lists are sorted as the artifact index sorts them.
pub struct Slot {
    pub key: &'static str,
    /// Whether it reads one document as it arrives.
    pub stream: bool,
    pub decoders: &'static [&'static str],
}

impl Slot {
    fn modes(&self) -> impl Iterator<Item = &'static str> {
        let stream = self.stream.then_some("stream");
        let reference = (!self.decoders.is_empty()).then_some("reference");
        stream.into_iter().chain(reference)
    }
}

/// One invocation as its reader sees it.
pub struct Call<'a> {
    pub slot: &'a str,
    pub feed: &'a json::Object,
    pub facts: &'a Facts,
}

/// Records left unread, by reason.
#[derive(Debug, Default)]
pub struct Skips(BTreeMap<&'static str, u64>);

impl Skips {
    pub fn add(&mut self, reason: &'static str, count: u64) {
        if count > 0 {
            *self.0.entry(reason).or_default() += count;
        }
    }
}

/// What a reader says of a whole document beside its records.
#[derive(Debug, Default)]
pub struct Outcome {
    pub skips: Skips,
    /// The roles of the tables that lack something the document names.
    pub reference_outdated: &'static [&'static str],
}

/// A reader package: what it serves and how it decodes.
pub trait Importer {
    /// A reference table as the reader joins against it.
    type Table;

    fn slots(&self) -> &'static [Slot];

    /// Compiles a reference document to bytes only this artifact reads back.
    fn compile(&self, decoder: &str, document: &mut Document) -> Result<Vec<u8>, Fault>;

    /// Reads back what `compile` wrote.
    fn open(&self, compiled: &[u8]) -> Result<Self::Table, String>;

    /// Decodes the document of a `stream` call and writes its records.
    fn stream(
        &self,
        call: &Call,
        table: Option<&Self::Table>,
        job: &mut Job,
    ) -> Result<Outcome, Fault>;
}

/// Frames in both directions, with the credit each is sent under.
pub struct Channel<'a> {
    input: &'a mut dyn Read,
    output: &'a mut dyn Write,
    pub(crate) payload: Vec<u8>,
    invocation: String,
    seq: u64,
    window: i64,
    /// What this side may still send.
    credit: i64,
    /// Input bytes taken in and not yet given back as credit.
    taken: i64,
}

pub(crate) enum Frame {
    /// A chunk, its bytes in the channel's payload.
    Chunk,
    Message(HostMessage),
    /// The host has gone.
    End,
}

impl<'a> Channel<'a> {
    pub fn new(input: &'a mut dyn Read, output: &'a mut dyn Write) -> Channel<'a> {
        Channel {
            input,
            output,
            payload: Vec::new(),
            invocation: String::new(),
            seq: 0,
            window: 0,
            credit: 0,
            taken: 0,
        }
    }

    pub(crate) fn next(&mut self) -> Result<Frame, Broken> {
        Ok(match frames::read(self.input, &mut self.payload)? {
            None => Frame::End,
            Some(Kind::Chunk) => Frame::Chunk,
            Some(Kind::Control) => Frame::Message(host_message(json::parse(&self.payload)?)?),
        })
    }

    pub(crate) fn invocation(&self) -> &str {
        &self.invocation
    }

    pub(crate) fn grant(&mut self, bytes: i64) {
        self.credit = self.credit.saturating_add(bytes);
    }

    /// Gives the host back the credit of the input taken in, half a window at a time.
    pub(crate) fn took(&mut self, bytes: usize) -> Result<(), Broken> {
        self.taken += bytes as i64;
        if self.taken < self.window / 2 {
            return Ok(());
        }
        let taken = std::mem::take(&mut self.taken);
        self.message(|m| {
            m.text("type", "credit")
                .count("bytes", taken.unsigned_abs());
        })
    }

    /// Writes one frame. `frame` starts with room for its header.
    fn send(&mut self, kind: Kind, frame: &mut [u8]) -> Result<(), Broken> {
        let header = frames::header(kind, frame.len() - HEADER_BYTES)?;
        frame[..HEADER_BYTES].copy_from_slice(&header);
        self.output.write_all(frame)?;
        self.output.flush()?;
        Ok(())
    }

    /// Sends a control message naming the invocation, beside what `write` adds.
    fn message(&mut self, write: impl FnOnce(&mut write::Members)) -> Result<(), Broken> {
        let mut frame = vec![0; HEADER_BYTES];
        let invocation = std::mem::take(&mut self.invocation);
        write::object(&mut frame, |m| {
            write(m);
            m.text("invocation", &invocation);
        });
        self.invocation = invocation;
        self.send(Kind::Control, &mut frame)
    }

    /// As [`Self::message`], numbered as the next result of the invocation.
    fn result(&mut self, write: impl FnOnce(&mut write::Members)) -> Result<(), Broken> {
        let seq = self.seq;
        self.message(|m| {
            write(m);
            m.count("seq", seq);
        })?;
        self.seq += 1;
        Ok(())
    }

    /// Waits until the host has granted some credit, then spends `bytes` of it.
    fn spend(&mut self, bytes: usize) -> Result<(), Broken> {
        while self.credit <= 0 {
            match self.next()? {
                Frame::Message(HostMessage::Credit { bytes, .. }) => self.grant(bytes),
                Frame::End => {
                    return Err(broken(
                        Code::MissingTerminal,
                        "the host left during a result",
                    ));
                }
                _ => return Err(broken(Code::UnexpectedMessage, "a credit was due")),
            }
        }
        self.credit -= bytes as i64;
        Ok(())
    }

    /// Ends the invocation its terminal message was sent of: drops what the host
    /// was still sending up to its `settle`, and answers that. False once the
    /// host has gone.
    fn settle(&mut self) -> Result<bool, Broken> {
        loop {
            let of = match self.next()? {
                Frame::End => return Ok(false),
                Frame::Chunk => continue,
                Frame::Message(HostMessage::Settle { invocation })
                    if invocation == self.invocation =>
                {
                    self.message(|m| {
                        m.text("type", "settled");
                    })?;
                    return Ok(true);
                }
                Frame::Message(
                    HostMessage::End { invocation, .. } | HostMessage::Credit { invocation, .. },
                ) => Some(invocation),
                Frame::Message(_) => None,
            };
            if of.as_ref() != Some(&self.invocation) {
                return Err(broken(
                    Code::UnexpectedMessage,
                    "the end of the invocation was due",
                ));
            }
        }
    }

    fn artifact(&mut self, name: &str, data: &[u8]) -> Result<(), Broken> {
        let mut frame = Vec::with_capacity(HEADER_BYTES + MAX_CHUNK_BYTES.min(data.len()));
        for chunk in data.chunks(MAX_CHUNK_BYTES) {
            self.spend(chunk.len())?;
            frame.clear();
            frame.resize(HEADER_BYTES, 0);
            frame.extend_from_slice(chunk);
            self.send(Kind::Chunk, &mut frame)?;
        }
        let digest = write::hex(&Sha256::digest(data));
        self.result(|m| {
            m.text("type", "artifact")
                .text("name", name)
                .text("digest", &digest);
            m.count("bytes", data.len() as u64);
        })
    }
}

/// The document of a call, then its records: one after the other.
pub struct Job<'j, 'c> {
    channel: &'j mut Channel<'c>,
    invoke: &'j Invoke,
    budget: &'j InputBudget,
    /// Whether the document was read to its end, which every result rests on.
    whole: Cell<bool>,
    main: Option<usize>,
    counts: Vec<(Class, u64)>,
}

impl<'c> Job<'_, 'c> {
    pub fn document(&mut self) -> Result<Document<'_, 'c>, Fault> {
        let main = self
            .main
            .ok_or_else(|| Fault::Input("no document to read".into()))?;
        Document::open(
            self.channel,
            &self.invoke.inputs[main],
            main,
            self.budget,
            &self.whole,
        )
    }

    /// The records written, by class; a fault where part of the document was left unread.
    fn finish(self) -> Result<Vec<(Class, u64)>, Fault> {
        if self.whole.get() {
            return Ok(self.counts);
        }
        Err(Fault::Input("the document was not read to its end".into()))
    }

    /// Writes the records of one class as `write` adds them to the batches.
    pub fn records(&mut self, class: Class) -> Records<'_, 'c> {
        Records {
            channel: self.channel,
            counts: &mut self.counts,
            class,
            count: 0,
            batch: Batch::default(),
        }
    }
}

/// The records of one class on their way out. [`Records::finish`] sends the last.
pub struct Records<'j, 'c> {
    channel: &'j mut Channel<'c>,
    counts: &'j mut Vec<(Class, u64)>,
    class: Class,
    count: u64,
    batch: Batch,
}

impl Records<'_, '_> {
    /// Starts a group whose records all have the members `write` adds.
    pub fn group(&mut self, write: impl FnOnce(&mut write::Members)) {
        self.batch.group(write);
    }

    /// Adds a record to the open group.
    pub fn record(&mut self, write: impl FnOnce(&mut write::Members)) -> Result<(), Fault> {
        self.count += 1;
        if self.batch.record(write) {
            self.send()?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<(), Fault> {
        self.send()?;
        if self.count > 0 {
            self.counts.push((self.class, self.count));
        }
        Ok(())
    }

    fn send(&mut self) -> Result<(), Broken> {
        self.batch.close();
        if self.batch.text.is_empty() {
            return Ok(());
        }
        let mut frame = vec![0; HEADER_BYTES];
        let (channel, class) = (&mut *self.channel, self.class);
        frame.reserve(self.batch.text.len() + 128);
        write::object(&mut frame, |m| {
            m.text("type", "records")
                .text("invocation", &channel.invocation);
            m.count("seq", channel.seq).text("class", class.name());
            let groups = m.name("groups");
            groups.push(b'[');
            groups.extend_from_slice(&self.batch.text);
            groups.push(b']');
        });
        self.batch.text.clear();
        channel.spend(frame.len() - HEADER_BYTES)?;
        channel.send(Kind::Control, &mut frame)?;
        channel.seq += 1;
        Ok(())
    }
}

/// Tables decoded before, by the digest of their compiled bytes, the least
/// recently used first. Losing one costs the host a resend.
struct Tables<T> {
    held: Vec<(String, Rc<T>, usize)>,
    limit: usize,
}

impl<T> Tables<T> {
    /// A table with the bytes it was decoded from.
    fn get(&mut self, digest: &str) -> Option<(Rc<T>, usize)> {
        let at = self.held.iter().position(|(key, ..)| key == digest)?;
        let entry = self.held.remove(at);
        let found = (Rc::clone(&entry.1), entry.2);
        self.held.push(entry);
        Some(found)
    }

    fn add(&mut self, digest: &str, table: Rc<T>, bytes: usize) {
        self.held.push((digest.to_owned(), table, bytes));
        let mut total: usize = self.held.iter().map(|(.., bytes)| bytes).sum();
        while total > self.limit && self.held.len() > 1 {
            total -= self.held.remove(0).2;
        }
    }
}

/// What the running process knows about itself.
pub struct Identity {
    /// The digest of the file it runs from, as it read it itself.
    pub artifact: String,
    pub containment: Containment,
    /// How many compiled bytes of tables it keeps between invocations.
    pub table_bytes: usize,
}

/// Serves `importer` until the host closes the input. An error is a breach of
/// the protocol, after which the process has no known state and must end.
pub fn serve<I: Importer>(
    importer: &I,
    identity: &Identity,
    input: &mut dyn Read,
    output: &mut dyn Write,
) -> Result<(), Broken> {
    let mut channel = Channel::new(input, output);
    let unexpected = |what: &str| broken(Code::UnexpectedMessage, what);
    let window = match channel.next()? {
        Frame::End => return Ok(()),
        Frame::Message(HostMessage::Hello { artifact, window }) => {
            if artifact != identity.artifact {
                return Err(unexpected("the host expects another artifact"));
            }
            window
        }
        _ => return Err(unexpected("a handshake was due")),
    };
    ready(&mut channel, importer.slots(), identity)?;
    let mut tables = Tables {
        held: Vec::new(),
        limit: identity.table_bytes,
    };
    loop {
        match channel.next()? {
            Frame::End => return Ok(()),
            Frame::Message(HostMessage::Invoke(invoke)) => {
                channel.invocation.clone_from(&invoke.invocation);
                channel.seq = 0;
                channel.window = window;
                channel.credit = window;
                channel.taken = 0;
                run(importer, &mut channel, &mut tables, &invoke)?;
                if !channel.settle()? {
                    return Ok(());
                }
            }
            Frame::Message(HostMessage::Auxiliary) => {
                return Err(unexpected("this importer has no auxiliary operation"));
            }
            Frame::Chunk | Frame::Message(_) => return Err(unexpected("an invocation was due")),
        }
    }
}

fn ready(channel: &mut Channel, slots: &[Slot], identity: &Identity) -> Result<(), Broken> {
    let mut frame = vec![0; HEADER_BYTES];
    let text = |out: &mut Vec<u8>, name: &'static str| write::string(out, name);
    let any = |mode| slots.iter().any(|slot| slot.modes().any(|m| m == mode));
    write::object(&mut frame, |m| {
        m.text("type", "ready")
            .count("protocol", frames::PROTOCOL_VERSION);
        m.text("artifact", &identity.artifact);
        m.list(
            "capabilities",
            ["stream", "reference"].into_iter().filter(|c| any(*c)),
            text,
        );
        m.list("slots", slots, |out, slot| {
            write::object(out, |m| {
                m.text("slot", slot.key);
                m.list("modes", slot.modes(), text);
                m.list("decoders", slot.decoders.iter().copied(), text);
                m.raw("plan", b"false");
            });
        });
        m.object("containment", |m| {
            m.raw("noNewPrivileges", b"true").raw("seccomp", b"true");
            m.count("landlock", u64::from(identity.containment.landlock));
        });
    });
    channel.send(Kind::Control, &mut frame)
}

/// Runs one invocation to its terminal message.
fn run<I: Importer>(
    importer: &I,
    channel: &mut Channel,
    tables: &mut Tables<I::Table>,
    invoke: &Invoke,
) -> Result<(), Broken> {
    let (stage, message) = match decode(importer, channel, tables, invoke) {
        Ok(()) => return Ok(()),
        Err(Fault::Broken(err)) => return Err(err),
        Err(Fault::Input(message)) => ("input", message),
        Err(Fault::Decode(message)) => ("decode", message),
    };
    let message: String = message.chars().take(MESSAGE_CHARS).collect();
    channel.result(|m| {
        m.text("type", "failed")
            .text("stage", stage)
            .text("message", &message);
    })
}

fn decode<I: Importer>(
    importer: &I,
    channel: &mut Channel,
    tables: &mut Tables<I::Table>,
    invoke: &Invoke,
) -> Result<(), Fault> {
    let Invoke { slot, inputs, .. } = invoke;
    let served = importer.slots().iter().find(|s| s.key == slot);
    let served = served.ok_or_else(|| Fault::Decode(format!("this importer has no {slot}")))?;
    let Operation::Decode { mode, decoder } = &invoke.operation else {
        return Err(Fault::Decode(format!("{slot} has no plan")));
    };
    let main = inputs
        .iter()
        .position(|input| input.used_as == Use::Payload);
    let budget = InputBudget::of(invoke)?;
    match mode {
        Mode::Reference => {
            let decoder = decoder.as_deref().unwrap_or_default();
            if !served.decoders.contains(&decoder) {
                return Err(Fault::Decode(format!("{slot} has no decoder {decoder}")));
            }
            need(channel, invoke, &[], main)?;
            let mut job = Job {
                channel,
                invoke,
                budget: &budget,
                whole: Cell::new(false),
                main,
                counts: Vec::new(),
            };
            let compiled = importer.compile(decoder, &mut job.document()?)?;
            job.finish()?;
            channel.artifact("reference", &body::gzip(&compiled)?)?;
            done(channel, &[], &Outcome::default())?;
        }
        Mode::Stream if served.stream => {
            let mut table = None;
            let mut wanted = Vec::new();
            for (index, input) in inputs.iter().enumerate() {
                match (input.used_as, &input.held) {
                    (Use::Reference, Some(held)) => match tables.get(&held.digest) {
                        // It takes as much as where it is decoded anew.
                        Some((kept, bytes)) => {
                            budget.decoded(index, bytes as u64)?;
                            table = Some(kept);
                        }
                        None => wanted.push(index),
                    },
                    (Use::Reference, None) => {
                        return Err(Fault::Input("a compiled input is held".into()));
                    }
                    _ => {}
                }
            }
            need(channel, invoke, &wanted, main)?;
            for index in wanted {
                table = Some(open(importer, channel, tables, invoke, index, &budget)?);
            }
            let call = Call {
                slot,
                feed: &invoke.feed,
                facts: &invoke.facts,
            };
            let mut job = Job {
                channel,
                invoke,
                budget: &budget,
                whole: Cell::new(false),
                main,
                counts: Vec::new(),
            };
            let outcome = importer.stream(&call, table.as_deref(), &mut job)?;
            let counts = job.finish()?;
            done(channel, &counts, &outcome)?;
        }
        _ => {
            return Err(Fault::Decode(format!(
                "{slot} has no {} decode",
                mode.name()
            )));
        }
    }
    Ok(())
}

/// Asks for the held bodies this side lacks, the document last.
fn need(
    channel: &mut Channel,
    invoke: &Invoke,
    wanted: &[usize],
    main: Option<usize>,
) -> Result<(), Broken> {
    let digests = wanted
        .iter()
        .copied()
        .chain(main)
        .filter_map(|index| invoke.inputs[index].held.as_ref())
        .map(|held| held.digest.as_str());
    channel.message(|m| {
        m.text("type", "need")
            .list("digests", digests, write::string);
    })
}

/// Reads a compiled table the host sends and keeps it for later invocations.
fn open<I: Importer>(
    importer: &I,
    channel: &mut Channel,
    tables: &mut Tables<I::Table>,
    invoke: &Invoke,
    index: usize,
    budget: &InputBudget,
) -> Result<Rc<I::Table>, Fault> {
    let input = &invoke.inputs[index];
    let mut compiled = Vec::new();
    let whole = Cell::new(false);
    let mut document = Document::open(channel, input, index, budget, &whole)?;
    while let Some(chunk) = document.read()? {
        compiled.extend_from_slice(chunk);
    }
    let table = Rc::new(importer.open(&compiled).map_err(Fault::Input)?);
    if let Some(held) = &input.held {
        tables.add(&held.digest, Rc::clone(&table), compiled.len());
    }
    Ok(table)
}

fn done(channel: &mut Channel, counts: &[(Class, u64)], outcome: &Outcome) -> Result<(), Broken> {
    channel.result(|m| {
        m.text("type", "done").object("facts", |m| {
            let roles = outcome.reference_outdated;
            if !roles.is_empty() {
                m.list("referenceOutdated", roles, |out, role| {
                    write::string(out, role)
                });
            }
        });
        m.object("counts", |m| {
            for (class, count) in counts {
                m.count(class.name(), *count);
            }
        });
        m.object("skips", |m| {
            for (reason, count) in &outcome.skips.0 {
                m.count(reason, *count);
            }
        });
    })
}
