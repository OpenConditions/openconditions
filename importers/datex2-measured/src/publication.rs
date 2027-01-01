//! Holds a document to the publication its reader was written for, by the
//! rules of the TypeScript readers (`packages/roads/src/datex-document.ts`).

use crate::names::{Name, local};
use crate::xml::Attributes;

/// Whether a namespace is that of a DATEX II model the reader was written for.
fn is_datex(uri: &str) -> bool {
    let rest = uri
        .strip_prefix("http://")
        .or_else(|| uri.strip_prefix("https://"));
    let version = rest.and_then(|rest| rest.strip_prefix("datex2.eu/schema/"));
    version.is_some_and(|version| {
        let mut bytes = version.bytes();
        matches!(bytes.next(), Some(b'1'..=b'3'))
            && matches!(bytes.next(), None | Some(b'.' | b'_' | b'/'))
    })
}

struct Binding {
    prefix: Box<str>,
    uri: Box<str>,
    depth: usize,
}

/// Where the name of an element lies.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Vocabulary {
    Datex,
    Foreign,
    /// It is in no namespace, or its prefix is not declared.
    None,
}

/// Which namespace each prefix stands for, as elements open and close.
#[derive(Default)]
pub struct Namespaces(Vec<Binding>);

impl Namespaces {
    /// An element opened at `depth`: the vocabulary its name belongs to.
    pub fn open(&mut self, depth: usize, attributes: &Attributes) {
        for (name, uri) in attributes.iter() {
            let prefix = match name.strip_prefix("xmlns") {
                Some("") => "",
                Some(rest) if rest.starts_with(':') => &rest[1..],
                _ => continue,
            };
            self.0.push(Binding {
                prefix: prefix.into(),
                uri: uri.into(),
                depth,
            });
        }
    }

    pub fn of(&self, written: &str) -> Vocabulary {
        let prefix = written.split_once(':').map_or("", |(prefix, _)| prefix);
        let bound = self.0.iter().rfind(|b| &*b.prefix == prefix);
        match bound.map(|b| &*b.uri) {
            None | Some("") => Vocabulary::None,
            Some(uri) if is_datex(uri) => Vocabulary::Datex,
            Some(_) => Vocabulary::Foreign,
        }
    }

    /// The element at `depth` closed.
    pub fn close(&mut self, depth: usize) {
        while self.0.last().is_some_and(|b| b.depth == depth) {
            self.0.pop();
        }
    }
}

/// A reference replaces the one accepted before it, and every later reading is
/// placed by it. So another publication or vocabulary must not pass for a
/// table of fewer sites.
#[derive(Default)]
pub struct Guard {
    namespaces: Namespaces,
    /// The depth of the publication that is open.
    within: Option<usize>,
    seen: bool,
    fault: Option<String>,
}

impl Guard {
    /// An element opened. `expected` is the type of the publication, `is_record`
    /// whether the element is one of its records.
    pub fn open(
        &mut self,
        path: &[Name],
        attributes: &Attributes,
        expected: &str,
        is_record: bool,
    ) {
        let depth = path.len();
        self.namespaces.open(depth, attributes);
        let publication = self.within.is_none()
            && matches!(path.last(), Some(Name::Payload | Name::PayloadPublication));
        if !publication && !is_record {
            return;
        }
        let written = attributes.element();
        if self.namespaces.of(written) != Vocabulary::Datex {
            self.refuse(format!("a {} of no namespace of DATEX II", local(written)));
        } else if publication {
            let stated = attributes
                .iter()
                .find(|(name, _)| *name != "type" && local(name) == "type");
            if stated.is_some_and(|(_, kind)| local(kind) == expected) {
                self.within = Some(depth);
                self.seen = true;
            } else {
                self.refuse(format!("a publication that is no {expected}"));
            }
        } else if self.within.is_none() {
            self.refuse(format!("a {} outside a publication", local(written)));
        }
    }

    pub fn close(&mut self, path: &[Name]) {
        if self.within == Some(path.len()) {
            self.within = None;
        }
        self.namespaces.close(path.len());
    }

    fn refuse(&mut self, why: String) {
        self.fault.get_or_insert(why);
    }

    /// The document ended: why it is not the one expected, if so.
    pub fn finish(self, expected: &str) -> Result<(), String> {
        match self.fault {
            Some(why) => Err(why),
            None if self.seen => Ok(()),
            None => Err(format!("the document has no {expected}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_namespaces_of_the_versions_it_reads() {
        for uri in [
            "http://datex2.eu/schema/1_0/1_0",
            "http://datex2.eu/schema/2/2_0",
            "http://datex2.eu/schema/2_0RC2/2_0",
            "https://datex2.eu/schema/3/roadTrafficData",
            "http://datex2.eu/schema/3",
        ] {
            assert!(is_datex(uri), "{uri}");
        }
        for uri in [
            "urn:wrong",
            "http://datex2.eu/schema/4/common",
            "http://datex2.eu/schema/30/common",
            "http://datex2.eu.example.org/schema/3/common",
            "http://example.org/http://datex2.eu/schema/3/common",
            "HTTP://datex2.eu/schema/3/common",
            "http://datex2.eu/schema/",
        ] {
            assert!(!is_datex(uri), "{uri}");
        }
    }
}
