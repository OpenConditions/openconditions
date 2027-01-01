//! The child's side of the importer protocol: frames, strict JSON, messages,
//! the service loop and the containment a reader runs under. The contract is
//! `packages/importer-contract`; its byte vectors hold both sides to it.

pub mod body;
pub mod contain;
pub mod error;
pub mod frames;
#[cfg(feature = "host")]
pub mod host;
pub mod json;
pub mod messages;
pub mod output;
pub mod process;
pub mod service;
pub mod write;
