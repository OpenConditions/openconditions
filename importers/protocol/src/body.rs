//! The bodies of an invocation, read as they arrive: length and digest
//! checked, their encoding undone, both sizes held to the limits.

use std::fmt;
use std::io::{self, BufRead, Read, Write};

use flate2::Compression;
use flate2::bufread::GzDecoder;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};

use crate::error::{Broken, Code, Fault, broken};
use crate::messages::{HostMessage, Input, Limits};
use crate::service::{Channel, Frame};
use crate::write;

/// How much of a decoded body is handed over at a time.
const STEP_BYTES: usize = 64 * 1024;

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
    limit: u64,
    hash: Sha256,
    bytes: u64,
    /// How much of the channel's payload has been read, and how much there is.
    at: usize,
    len: usize,
    ended: bool,
}

impl Body<'_, '_> {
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
                    if self.bytes > self.limit {
                        return Err(Fault::Input(format!(
                            "the input exceeds {} bytes",
                            self.limit
                        )));
                    }
                    self.hash.update(chunk);
                    self.len = chunk.len();
                }
                Frame::Message(HostMessage::Credit { bytes }) => self.channel.grant(bytes),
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
                        return Err(Fault::Input(format!(
                            "input {} is not the bytes the host names",
                            self.index
                        )));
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
    /// What the decoded bytes may still take.
    left: u64,
    limit: u64,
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
        limits: &Limits,
    ) -> Result<Document<'j, 'c>, Fault> {
        let body = Body {
            channel,
            input,
            index,
            limit: limits.input_bytes,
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
            left: limits.decoded_bytes,
            limit: limits.decoded_bytes,
            buffer,
        })
    }

    /// The next decoded bytes; none once the body has ended whole and checked.
    pub fn read(&mut self) -> Result<Option<&[u8]>, Fault> {
        let count = match &mut self.body {
            Encoded::Done => return Ok(None),
            Encoded::Identity(body) => {
                body.at = body.len;
                body.advance()?;
                body.len
            }
            Encoded::Gzip(_) => self.inflate()?,
        };
        if count == 0 {
            return Ok(None);
        }
        self.left = self.left.checked_sub(count as u64).ok_or_else(|| {
            Fault::Input(format!("the decoded input exceeds {} bytes", self.limit))
        })?;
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
