//! The bodies of an invocation, read as they arrive: length and digest
//! checked, their encoding undone, both sizes held to the limits.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::fmt;
use std::io::{self, BufRead, Read, Write};

use flate2::Compression;
use flate2::bufread::GzDecoder;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};

use crate::error::{Broken, Code, Fault, broken};
use crate::messages::{HostMessage, Input, Invoke, Limits};
use crate::service::{Channel, Frame};
use crate::write;

/// How much of a decoded body is handed over at a time.
const STEP_BYTES: usize = 64 * 1024;

/// What the inputs of one invocation may still take, counted as the contract's
/// `InputBudget` counts it: every input it names, whether or not this process
/// still has it, and what it states of their sizes before any is asked for.
pub(crate) struct InputBudget {
    limits: Limits,
    sent: Cell<u64>,
    decoded: Cell<u64>,
    /// What each input has been counted for already, decoded.
    stated: Vec<Cell<u64>>,
}

impl InputBudget {
    pub(crate) fn of(invoke: &Invoke) -> Result<InputBudget, Fault> {
        let mut budget = InputBudget {
            limits: invoke.limits,
            sent: Cell::new(invoke.limits.input_bytes),
            decoded: Cell::new(invoke.limits.decoded_bytes),
            stated: Vec::with_capacity(invoke.inputs.len()),
        };
        let mut bodies = BTreeSet::new();
        for input in &invoke.inputs {
            let mut stated = 0;
            if let Some(held) = &input.held {
                if bodies.insert(held.digest.as_str()) {
                    budget.sent(held.bytes)?;
                }
                let plain = if input.gzip { 0 } else { held.bytes };
                stated = plain.max(held.decoded_bytes.unwrap_or(0));
                budget.take(stated)?;
            }
            budget.stated.push(Cell::new(stated));
        }
        Ok(budget)
    }

    /// Bytes of a stream, whose size nobody knew.
    fn sent(&self, bytes: u64) -> Result<(), Fault> {
        let limit = self.limits.input_bytes;
        spend(&self.sent, bytes)
            .ok_or_else(|| Fault::Input(format!("the inputs exceed {limit} bytes")))
    }

    /// Bytes an input decoded to, the ones it was stated with taken already.
    pub(crate) fn decoded(&self, input: usize, bytes: u64) -> Result<(), Fault> {
        let stated = self.stated[input].get();
        self.stated[input].set(stated.saturating_sub(bytes));
        self.take(bytes.saturating_sub(stated))
    }

    fn take(&self, bytes: u64) -> Result<(), Fault> {
        let limit = self.limits.decoded_bytes;
        spend(&self.decoded, bytes)
            .ok_or_else(|| Fault::Input(format!("the decoded inputs exceed {limit} bytes")))
    }
}

fn spend(left: &Cell<u64>, bytes: u64) -> Option<()> {
    left.set(left.get().checked_sub(bytes)?);
    Some(())
}

/// A fault on its way through a reader that knows only I/O errors.
#[derive(Debug)]
struct Carried(Fault);

impl fmt::Display for Carried {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the body could not be read")
    }
}

impl std::error::Error for Carried {}

/// The bytes of one input up to its `end`, as the host sends them.
struct Body<'j, 'c> {
    channel: &'j mut Channel<'c>,
    input: &'j Input,
    index: usize,
    budget: &'j InputBudget,
    hash: Sha256,
    bytes: u64,
    /// How much of the channel's payload has been read, and how much there is.
    at: usize,
    len: usize,
    ended: bool,
}

impl Body<'_, '_> {
    fn other_bytes(&self) -> Fault {
        Fault::Input(format!(
            "input {} is not the bytes the host names",
            self.index
        ))
    }

    /// Makes sure of unread bytes, unless the body has ended.
    fn advance(&mut self) -> Result<(), Fault> {
        while self.at == self.len && !self.ended {
            if self.len > 0 {
                let read = std::mem::take(&mut self.len);
                self.at = 0;
                self.channel.took(read)?;
            }
            match self.channel.next()? {
                Frame::Chunk => {
                    let chunk = &self.channel.payload;
                    self.bytes += chunk.len() as u64;
                    match &self.input.held {
                        // Counted whole beforehand, so it may not turn out to be more.
                        Some(held) if self.bytes > held.bytes => return Err(self.other_bytes()),
                        Some(_) => {}
                        None => self.budget.sent(chunk.len() as u64)?,
                    }
                    self.hash.update(chunk);
                    self.len = chunk.len();
                }
                Frame::Message(HostMessage::Credit { bytes, .. }) => self.channel.grant(bytes),
                Frame::Message(HostMessage::End {
                    invocation,
                    input,
                    digest,
                    bytes,
                }) => {
                    if input != self.index as u64 || invocation != self.channel.invocation() {
                        return Err(broken(Code::OutOfOrder, "the end of another input").into());
                    }
                    let own = write::hex(&std::mem::take(&mut self.hash).finalize());
                    let named = self
                        .input
                        .held
                        .as_ref()
                        .is_none_or(|held| held.digest == own && held.bytes == self.bytes);
                    if digest != own || bytes != self.bytes || !named {
                        return Err(self.other_bytes());
                    }
                    self.ended = true;
                }
                Frame::Message(_) => {
                    return Err(broken(Code::UnexpectedMessage, "a body was due").into());
                }
                Frame::End => {
                    return Err(broken(Code::TruncatedFrame, "the host left during a body").into());
                }
            }
        }
        Ok(())
    }
}

impl BufRead for Body<'_, '_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        self.advance()
            .map_err(|fault| io::Error::other(Carried(fault)))?;
        Ok(&self.channel.payload[self.at..self.len])
    }

    fn consume(&mut self, amount: usize) {
        self.at = (self.at + amount).min(self.len);
    }
}

impl Read for Body<'_, '_> {
    fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
        let rest = self.fill_buf()?;
        let taken = rest.len().min(into.len());
        into[..taken].copy_from_slice(&rest[..taken]);
        self.consume(taken);
        Ok(taken)
    }
}

enum Encoded<'j, 'c> {
    Identity(Body<'j, 'c>),
    /// One member after another, as gzip files may be joined.
    Gzip(GzDecoder<Body<'j, 'c>>),
    /// Between two members.
    Done,
}

/// One input, decoded as it is read.
pub struct Document<'j, 'c> {
    body: Encoded<'j, 'c>,
    index: usize,
    budget: &'j InputBudget,
    /// Set once it was read to its end.
    whole: &'j Cell<bool>,
    buffer: Vec<u8>,
}

fn fault_of(err: io::Error) -> Fault {
    match err.downcast::<Carried>() {
        Ok(Carried(fault)) => fault,
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => {
            Fault::Input("unexpected end of file".into())
        }
        Err(err) => Fault::Input(format!("incorrect gzip data: {err}")),
    }
}

impl<'j, 'c> Document<'j, 'c> {
    pub(crate) fn open(
        channel: &'j mut Channel<'c>,
        input: &'j Input,
        index: usize,
        budget: &'j InputBudget,
        whole: &'j Cell<bool>,
    ) -> Result<Document<'j, 'c>, Fault> {
        let body = Body {
            channel,
            input,
            index,
            budget,
            hash: Sha256::new(),
            bytes: 0,
            at: 0,
            len: 0,
            ended: false,
        };
        let (body, buffer) = if input.gzip {
            (Encoded::Gzip(GzDecoder::new(body)), vec![0; STEP_BYTES])
        } else {
            (Encoded::Identity(body), Vec::new())
        };
        Ok(Document {
            body,
            index,
            budget,
            whole,
            buffer,
        })
    }

    /// The next decoded bytes; none once the body has ended whole and checked.
    pub fn read(&mut self) -> Result<Option<&[u8]>, Fault> {
        let count = match &mut self.body {
            Encoded::Done => 0,
            Encoded::Identity(body) => {
                body.at = body.len;
                body.advance()?;
                body.len
            }
            Encoded::Gzip(_) => self.inflate()?,
        };
        if count == 0 {
            self.whole.set(true);
            return Ok(None);
        }
        self.budget.decoded(self.index, count as u64)?;
        Ok(Some(match &self.body {
            Encoded::Identity(body) => &body.channel.payload[..count],
            _ => &self.buffer[..count],
        }))
    }

    /// Fills the buffer from the current member or the next one.
    fn inflate(&mut self) -> Result<usize, Fault> {
        loop {
            let Encoded::Gzip(member) = &mut self.body else {
                return Ok(0);
            };
            let count = member.read(&mut self.buffer).map_err(fault_of)?;
            if count > 0 {
                return Ok(count);
            }
            let Encoded::Gzip(member) = std::mem::replace(&mut self.body, Encoded::Done) else {
                return Ok(0);
            };
            let mut body = member.into_inner();
            // Bytes past a member are another one, unless they are padding.
            if body
                .fill_buf()
                .map_err(fault_of)?
                .first()
                .is_some_and(|byte| *byte != 0)
            {
                self.body = Encoded::Gzip(GzDecoder::new(body));
                continue;
            }
            while !body.ended {
                body.at = body.len;
                body.advance()?;
            }
        }
    }
}

/// Compressed for the host to keep; its bytes depend on `data` alone.
pub(crate) fn gzip(data: &[u8]) -> Result<Vec<u8>, Broken> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(data)?;
    Ok(encoder.finish()?)
}
