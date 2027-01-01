//! Record batches as text, written once: a record is formatted straight into
//! the frame that carries it.

use crate::write;

/// The text a batch grows to before it is sent; a record is never split.
const BATCH_BYTES: usize = 512 * 1024;

/// The classes a record may be of, by the names the contract gives them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Class {
    Situations,
    Features,
    Observations,
}

impl Class {
    pub fn name(self) -> &'static str {
        match self {
            Class::Situations => "situations",
            Class::Features => "features",
            Class::Observations => "observations",
        }
    }
}

/// The groups of one batch, and the group open in it.
#[derive(Default)]
pub struct Batch {
    pub text: Vec<u8>,
    /// The members the open group's records share, as they are written.
    shared: Vec<u8>,
    open: bool,
    /// Records in the open group.
    items: usize,
}

impl Batch {
    /// Starts a group whose records all have the members `write` adds; they
    /// name none of those again.
    pub fn group(&mut self, write: impl FnOnce(&mut write::Members)) {
        self.close();
        self.shared.clear();
        write::object(&mut self.shared, write);
        self.open = true;
    }

    /// Adds a record to the open group; true once the batch is due to be sent.
    pub fn record(&mut self, write: impl FnOnce(&mut write::Members)) -> bool {
        debug_assert!(self.open, "a record belongs to a group");
        if self.items == 0 {
            if !self.text.is_empty() {
                self.text.push(b',');
            }
            self.text.extend_from_slice(b"{\"shared\":");
            self.text.extend_from_slice(&self.shared);
            self.text.extend_from_slice(b",\"items\":[");
        } else {
            self.text.push(b',');
        }
        write::object(&mut self.text, write);
        self.items += 1;
        self.text.len() >= BATCH_BYTES
    }

    /// Ends the open group in the text. A record after it starts it anew.
    pub fn close(&mut self) {
        if self.items > 0 {
            self.text.extend_from_slice(b"]}");
            self.items = 0;
        }
    }
}
