use std::fmt;

/// Why a byte stream or a message is refused. The names are the contract's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    OversizedFrame,
    UnknownFrameKind,
    EmptyFrame,
    TruncatedFrame,
    InvalidUtf8,
    InvalidJson,
    DuplicateKey,
    UnsafeNumber,
    InvalidMessage,
    WrongInvocation,
    OutOfOrder,
    UnexpectedMessage,
    AfterTerminal,
    IncompleteInput,
    MissingTerminal,
    OverCredit,
    LimitExceeded,
    DigestMismatch,
    CountMismatch,
}

impl Code {
    pub fn name(self) -> &'static str {
        match self {
            Code::OversizedFrame => "oversized_frame",
            Code::UnknownFrameKind => "unknown_frame_kind",
            Code::EmptyFrame => "empty_frame",
            Code::TruncatedFrame => "truncated_frame",
            Code::InvalidUtf8 => "invalid_utf8",
            Code::InvalidJson => "invalid_json",
            Code::DuplicateKey => "duplicate_key",
            Code::UnsafeNumber => "unsafe_number",
            Code::InvalidMessage => "invalid_message",
            Code::WrongInvocation => "wrong_invocation",
            Code::OutOfOrder => "out_of_order",
            Code::UnexpectedMessage => "unexpected_message",
            Code::AfterTerminal => "after_terminal",
            Code::IncompleteInput => "incomplete_input",
            Code::MissingTerminal => "missing_terminal",
            Code::OverCredit => "over_credit",
            Code::LimitExceeded => "limit_exceeded",
            Code::DigestMismatch => "digest_mismatch",
            Code::CountMismatch => "count_mismatch",
        }
    }
}

/// One side broke the protocol, or its stream did.
#[derive(Debug)]
pub enum Broken {
    Protocol(Code, String),
    Io(std::io::Error),
}

impl Broken {
    pub fn code(&self) -> Option<Code> {
        match self {
            Broken::Protocol(code, _) => Some(*code),
            Broken::Io(_) => None,
        }
    }
}

impl fmt::Display for Broken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Broken::Protocol(code, message) => write!(f, "{}: {message}", code.name()),
            Broken::Io(err) => write!(f, "{err}"),
        }
    }
}

impl From<std::io::Error> for Broken {
    fn from(err: std::io::Error) -> Self {
        Broken::Io(err)
    }
}

/// A protocol breach with its message.
pub fn broken(code: Code, message: impl Into<String>) -> Broken {
    Broken::Protocol(code, message.into())
}

/// Why an invocation ends without a result. The first two are answers, after
/// which the child serves on; the last ends it.
#[derive(Debug)]
pub enum Fault {
    /// A body could not be read.
    Input(String),
    /// No records could be made of the bodies.
    Decode(String),
    /// The host broke the protocol or went away.
    Broken(Broken),
}

impl From<Broken> for Fault {
    fn from(err: Broken) -> Self {
        Fault::Broken(err)
    }
}

impl From<std::io::Error> for Fault {
    fn from(err: std::io::Error) -> Self {
        Fault::Broken(Broken::Io(err))
    }
}
