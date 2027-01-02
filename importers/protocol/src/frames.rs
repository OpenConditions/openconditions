//! Length-prefixed frames: a big-endian `u32` payload length, a kind byte, the
//! payload.

use std::io::{ErrorKind, Read};

use crate::error::{Broken, Code, broken};

/// The version both sides name in the handshake.
pub const PROTOCOL_VERSION: u64 = 1;
pub const MAX_CONTROL_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_CHUNK_BYTES: usize = 1024 * 1024;
/// The credit each side starts an invocation with, in payload bytes.
pub const WINDOW_BYTES: i64 = 8 * 1024 * 1024;
pub const HEADER_BYTES: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A JSON message.
    Control,
    /// Raw bytes of the body being sent.
    Chunk,
}

/// Reads a header; `length` is trusted for nothing before this accepts it.
fn check(kind: u8, length: usize) -> Result<Kind, Broken> {
    let (kind, limit) = match kind {
        1 => (Kind::Control, MAX_CONTROL_BYTES),
        2 => (Kind::Chunk, MAX_CHUNK_BYTES),
        _ => {
            return Err(broken(
                Code::UnknownFrameKind,
                format!("frame kind {kind} is unknown"),
            ));
        }
    };
    if length == 0 {
        return Err(broken(
            Code::EmptyFrame,
            "a frame carries at least one byte",
        ));
    }
    if length > limit {
        return Err(broken(
            Code::OversizedFrame,
            format!("a frame of {length} bytes exceeds {limit}"),
        ));
    }
    Ok(kind)
}

/// The header of a frame of `length` payload bytes; refuses what the reader would.
pub fn header(kind: Kind, length: usize) -> Result<[u8; HEADER_BYTES], Broken> {
    let byte = match kind {
        Kind::Control => 1,
        Kind::Chunk => 2,
    };
    check(byte, length)?;
    // The limits are far below u32::MAX.
    let [a, b, c, d] = (length as u32).to_be_bytes();
    Ok([a, b, c, d, byte])
}

/// Reads until `into` is full; the number of bytes read before the stream ended.
fn fill(input: &mut dyn Read, into: &mut [u8]) -> Result<usize, Broken> {
    let mut at = 0;
    while at < into.len() {
        match input.read(&mut into[at..]) {
            Ok(0) => break,
            Ok(n) => at += n,
            Err(err) if err.kind() == ErrorKind::Interrupted => {}
            Err(err) => return Err(err.into()),
        }
    }
    Ok(at)
}

/// The next frame, its payload in `payload`; none once the stream ended between two.
pub fn read(input: &mut dyn Read, payload: &mut Vec<u8>) -> Result<Option<Kind>, Broken> {
    let mut head = [0; HEADER_BYTES];
    let truncated = || broken(Code::TruncatedFrame, "the stream ended inside a frame");
    match fill(input, &mut head)? {
        0 => return Ok(None),
        HEADER_BYTES => {}
        _ => return Err(truncated()),
    }
    let [a, b, c, d, kind] = head;
    let length = u32::from_be_bytes([a, b, c, d]) as usize;
    let kind = check(kind, length)?;
    payload.resize(length, 0);
    if fill(input, payload)? < length {
        return Err(truncated());
    }
    Ok(Some(kind))
}
