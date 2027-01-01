//! A streaming XML scanner with the well-formedness rules of the `saxes`
//! parser the other DATEX readers use: the first breach ends the document,
//! after every event that came before it. Prefixes are left to the handler. A
//! document type is refused, so no entity can be declared.
//!
//! It keeps the text of one token at a time, wherever the chunks fall.

use std::ops::Range;

use memchr::{memchr, memchr2, memchr3, memmem};

use crate::names::{Name, name_of};

/// The document is not one this reader takes; nothing after the breach is read.
#[derive(Debug, PartialEq, Eq)]
pub struct Malformed;

type Scan<T> = Result<T, Malformed>;

/// What a document's events are told to.
pub trait Handler {
    /// An element opened; `path` ends in its own name.
    fn open(&mut self, path: &[Name], attributes: &Attributes);
    /// Whether the text that follows is wanted at all.
    fn wants_text(&self) -> bool;
    /// Text or CDATA with entities and line ends resolved.
    fn text(&mut self, text: &str);
    /// An element closed; `path` still ends in its own name.
    fn close(&mut self, path: &[Name]);
}

struct Attribute {
    name: Range<usize>,
    value: Range<usize>,
    /// Whether `value` lies in the resolved text instead of the token.
    resolved: bool,
}

/// One element's own name and its attributes, all by their names as written.
pub struct Attributes<'a> {
    element: &'a str,
    token: &'a str,
    resolved: &'a str,
    list: &'a [Attribute],
}

impl<'a> Attributes<'a> {
    pub fn element(&self) -> &'a str {
        self.element
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'a str, &'a str)> + use<'a> {
        let (token, resolved) = (self.token, self.resolved);
        self.list.iter().map(move |a| {
            let from = if a.resolved { resolved } else { token };
            (&token[a.name.clone()], &from[a.value.clone()])
        })
    }

    pub fn get(&self, name: &str) -> Option<&'a str> {
        self.iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value)
    }
}

/// Bytes as text: what is not UTF-8 reads as U+FFFD and a byte order mark at
/// the start is dropped, as the WHATWG decoder does both.
#[derive(Default)]
pub struct Decoder {
    /// A sequence the last chunk broke off in.
    carried: Vec<u8>,
    started: bool,
}

impl Decoder {
    pub fn push(&mut self, bytes: &[u8], into: &mut String) {
        if self.carried.is_empty() {
            self.decode(bytes, into);
        } else {
            let mut joined = std::mem::take(&mut self.carried);
            joined.extend_from_slice(bytes);
            self.decode(&joined, into);
        }
    }

    pub fn finish(&mut self, into: &mut String) {
        if !std::mem::take(&mut self.carried).is_empty() {
            self.add("\u{fffd}", into);
        }
    }

    fn add(&mut self, text: &str, into: &mut String) {
        if text.is_empty() {
            return;
        }
        let first = !std::mem::replace(&mut self.started, true);
        into.push_str(if first {
            text.strip_prefix('\u{feff}').unwrap_or(text)
        } else {
            text
        });
    }

    fn decode(&mut self, mut bytes: &[u8], into: &mut String) {
        loop {
            let err = match std::str::from_utf8(bytes) {
                Ok(text) => return self.add(text, into),
                Err(err) => err,
            };
            let (valid, rest) = bytes.split_at(err.valid_up_to());
            // The first part is what `from_utf8` accepted.
            self.add(std::str::from_utf8(valid).unwrap_or_default(), into);
            let Some(length) = err.error_len() else {
                self.carried = rest.to_vec();
                return;
            };
            self.add("\u{fffd}", into);
            bytes = &rest[length..];
        }
    }
}

const fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n')
}

fn is_name_start(c: char) -> bool {
    matches!(c, 'a'..='z' | 'A'..='Z' | ':' | '_'
        | '\u{c0}'..='\u{d6}' | '\u{d8}'..='\u{f6}' | '\u{f8}'..='\u{2ff}'
        | '\u{370}'..='\u{37d}' | '\u{37f}'..='\u{1fff}' | '\u{200c}' | '\u{200d}'
        | '\u{2070}'..='\u{218f}' | '\u{2c00}'..='\u{2fef}' | '\u{3001}'..='\u{d7ff}'
        | '\u{f900}'..='\u{fdcf}' | '\u{fdf0}'..='\u{fffd}' | '\u{10000}'..='\u{effff}')
}

fn is_name_char(c: char) -> bool {
    is_name_start(c)
        || matches!(c, '0'..='9' | '-' | '.' | '\u{b7}' | '\u{300}'..='\u{36f}'
            | '\u{203f}'..='\u{2040}')
}

/// The length of the name characters `text` starts with.
fn name_length(text: &str) -> usize {
    let plain = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.');
    let ascii = text.bytes().take_while(plain).count();
    match text.as_bytes().get(ascii) {
        Some(byte) if !byte.is_ascii() => {
            let rest = text[ascii..].chars().take_while(|c| is_name_char(*c));
            ascii + rest.map(char::len_utf8).sum::<usize>()
        }
        _ => ascii,
    }
}

/// How the version an XML declaration names reads characters and line ends.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Version {
    V10,
    /// Every other `1.n`, which also takes NEL and LS as line ends.
    V11,
}

impl Version {
    /// The place of the first character no document may have.
    fn disallowed(self, text: &str) -> Option<usize> {
        // One pass over bytes that rules out nearly every text before any is looked at.
        let v11 = self == Version::V11;
        let rare =
            |b: u8| (b < 0x20 && !is_space(b)) | (b == 0xef) | (v11 & (b == 0x7f || b == 0xc2));
        if !text.bytes().fold(false, |found, b| found | rare(b)) {
            return None;
        }
        text.char_indices()
            .find(|(_, c)| self.refuses(*c))
            .map(|(at, _)| at)
    }

    fn refuses(self, c: char) -> bool {
        match c {
            '\t' | '\n' => false,
            '\0'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => true,
            '\u{7f}'..='\u{9f}' => self == Version::V11,
            _ => false,
        }
    }

    /// Whether `c` ends a line other than as `\n`.
    fn ends_line(self, c: char) -> bool {
        c == '\r' || (self == Version::V11 && matches!(c, '\u{85}' | '\u{2028}'))
    }

    /// The character an entity stands for.
    fn entity(self, name: &str) -> Option<char> {
        let (digits, radix) = match name {
            "amp" => return Some('&'),
            "lt" => return Some('<'),
            "gt" => return Some('>'),
            "quot" => return Some('"'),
            "apos" => return Some('\''),
            _ => match name.strip_prefix("#x") {
                Some(digits) => (digits, 16),
                None => (name.strip_prefix('#')?, 10),
            },
        };
        if !digits.chars().all(|c| c.is_digit(radix)) {
            return None;
        }
        let code = u32::from_str_radix(digits, radix).ok()?;
        let least = if self == Version::V11 { 1 } else { 0x20 };
        let allowed = code >= least || matches!(code, 9 | 10 | 13);
        char::from_u32(code).filter(|c| allowed && !matches!(c, '\u{fffe}' | '\u{ffff}'))
    }

    /// Adds `raw` to `into` with its entities resolved.
    fn resolve(self, mut raw: &str, into: &mut String) -> Scan<()> {
        while let Some(at) = memchr(b'&', raw.as_bytes()) {
            into.push_str(&raw[..at]);
            let entity = &raw[at + 1..];
            let close = memchr(b';', entity.as_bytes()).ok_or(Malformed)?;
            into.push(self.entity(&entity[..close]).ok_or(Malformed)?);
            raw = &entity[close + 1..];
        }
        into.push_str(raw);
        Ok(())
    }
}

/// Text on its way into the scanner, every line end made `\n`.
struct Lines {
    version: Version,
    /// The last character was a carriage return, which one more may complete.
    returned: bool,
}

impl Lines {
    fn add(&mut self, text: &str, into: &mut String) {
        let ends = memchr(b'\r', text.as_bytes()).is_some()
            || (self.version == Version::V11 && text.contains(|c| self.version.ends_line(c)));
        if !ends && !self.returned {
            into.push_str(text);
            return;
        }
        for c in text.chars() {
            let completes = c == '\n' || (self.version == Version::V11 && c == '\u{85}');
            if std::mem::take(&mut self.returned) && completes {
                continue;
            }
            self.returned = c == '\r';
            into.push(if self.version.ends_line(c) { '\n' } else { c });
        }
    }
}

/// How far a document has come.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    /// Nothing read: only here may an XML declaration stand.
    Start,
    BeforeRoot,
    InRoot,
    AfterRoot,
}

/// A token read whole, or the wish for more text.
enum Token {
    Read,
    Partial,
}

pub struct Scanner<H> {
    pub handler: H,
    decoder: Decoder,
    /// What the decoder makes of a chunk, until its line ends are read.
    decoded: String,
    lines: Lines,
    text: String,
    /// Where the next token starts in `text`.
    at: usize,
    /// How much of `text` is known to have allowed characters only, and where the first other is.
    checked: usize,
    refused: Option<usize>,
    /// The length of `text` below which looking again for a token's end is no use.
    wait: usize,
    begun: bool,
    place: Place,
    path: Vec<Name>,
    /// The open elements' names as written, one after the other.
    written: String,
    starts: Vec<usize>,
    attributes: Vec<Attribute>,
    resolved: String,
    failed: bool,
}

impl<H: Handler> Scanner<H> {
    pub fn new(handler: H) -> Scanner<H> {
        Scanner {
            handler,
            decoder: Decoder::default(),
            decoded: String::new(),
            lines: Lines {
                version: Version::V10,
                returned: false,
            },
            text: String::new(),
            at: 0,
            checked: 0,
            refused: None,
            wait: 0,
            begun: false,
            place: Place::Start,
            path: Vec::new(),
            written: String::new(),
            starts: Vec::new(),
            attributes: Vec::new(),
            resolved: String::new(),
            failed: false,
        }
    }

    /// Takes the next bytes, which may end anywhere. After a breach the rest is ignored.
    pub fn write(&mut self, bytes: &[u8]) {
        if self.failed {
            return;
        }
        self.text.drain(..self.at);
        // A mark skipped at the start was never checked.
        self.checked = self.checked.saturating_sub(self.at);
        self.wait = self.wait.saturating_sub(self.at);
        self.at = 0;
        self.decoder.push(bytes, &mut self.decoded);
        self.failed = self.scan(false).is_err();
    }

    /// The document ended; an error when it was not one whole document.
    pub fn close(&mut self) -> Result<(), Malformed> {
        if !self.failed {
            self.decoder.finish(&mut self.decoded);
            self.failed = self.scan(true).is_err();
        }
        if self.failed || self.place != Place::AfterRoot {
            Err(Malformed)
        } else {
            Ok(())
        }
    }

    fn scan(&mut self, last: bool) -> Scan<()> {
        self.lines.add(&self.decoded, &mut self.text);
        self.decoded.clear();
        if self.text.len() < self.wait && !last {
            return Ok(());
        }
        if !self.begun && !self.text.is_empty() {
            self.begun = true;
            // The decoder dropped one mark already; the grammar allows one of its own.
            if self.text.starts_with('\u{feff}') {
                self.at = '\u{feff}'.len_utf8();
            }
        }
        while self.at < self.text.len() {
            if self.refused.is_none() {
                self.refused = self
                    .lines
                    .version
                    .disallowed(&self.text[self.checked..])
                    .map(|found| self.checked + found);
                self.checked = self.text.len();
            }
            let token = if self.text.as_bytes()[self.at] == b'<' {
                self.markup()?
            } else {
                self.characters(last)?
            };
            if matches!(token, Token::Partial) {
                if last || self.refused.is_some() {
                    return Err(Malformed);
                }
                // Looking again only once the token has doubled keeps a long one linear.
                self.wait = self.text.len() + (self.text.len() - self.at);
                return Ok(());
            }
        }
        self.wait = 0;
        Ok(())
    }

    /// Ends a token at `end`; refuses one with a character no document may have.
    fn take(&mut self, end: usize) -> Scan<()> {
        if self.refused.is_some_and(|refused| refused < end) {
            return Err(Malformed);
        }
        self.at = end;
        if self.place == Place::Start {
            self.place = Place::BeforeRoot;
        }
        Ok(())
    }

    /// Text up to the next markup.
    fn characters(&mut self, last: bool) -> Scan<Token> {
        let start = self.at;
        let end = match memchr(b'<', &self.text.as_bytes()[start..]) {
            Some(length) => start + length,
            // White space outside the root is taken as it comes; nothing else may be there.
            None if last || self.place != Place::InRoot => self.text.len(),
            None => return Ok(Token::Partial),
        };
        self.take(end)?;
        let raw = &self.text[start..end];
        if self.place != Place::InRoot {
            let blank = raw.bytes().all(is_space);
            return if blank {
                Ok(Token::Read)
            } else {
                Err(Malformed)
            };
        }
        let marks = memchr2(b'&', b'>', raw.as_bytes()).is_some();
        if marks && memmem::find(raw.as_bytes(), b"]]>").is_some() {
            return Err(Malformed);
        }
        let wanted = self.handler.wants_text();
        if marks {
            self.resolved.clear();
            self.lines.version.resolve(raw, &mut self.resolved)?;
        }
        if wanted {
            self.handler.text(if marks { &self.resolved } else { raw });
        }
        Ok(Token::Read)
    }

    fn markup(&mut self) -> Scan<Token> {
        let rest = &self.text[self.at..];
        match rest.as_bytes().get(1) {
            None => Ok(Token::Partial),
            Some(b'/') => self.closing(),
            Some(b'!') => self.declared(),
            Some(b'?') => self.instruction(),
            Some(_) => self.opening(),
        }
    }

    /// `<!--…-->` or `<![CDATA[…]]>`; a document type and anything else is refused.
    fn declared(&mut self) -> Scan<Token> {
        const COMMENT: &str = "<!--";
        const CDATA: &str = "<![CDATA[";
        let rest = &self.text[self.at..];
        if let Some(body) = rest.strip_prefix(COMMENT) {
            let Some(dashes) = memmem::find(body.as_bytes(), b"--") else {
                return Ok(Token::Partial);
            };
            let end = self.at + COMMENT.len() + dashes + 2;
            return match self.text.as_bytes().get(end) {
                None => Ok(Token::Partial),
                Some(b'>') => self.take(end + 1).map(|()| Token::Read),
                Some(_) => Err(Malformed),
            };
        }
        if let Some(body) = rest.strip_prefix(CDATA) {
            if self.place != Place::InRoot {
                return Err(Malformed);
            }
            let Some(length) = memmem::find(body.as_bytes(), b"]]>") else {
                return Ok(Token::Partial);
            };
            let start = self.at + CDATA.len();
            self.take(start + length + 3)?;
            if self.handler.wants_text() {
                self.handler.text(&self.text[start..start + length]);
            }
            return Ok(Token::Read);
        }
        if COMMENT.starts_with(rest) || CDATA.starts_with(rest) {
            Ok(Token::Partial)
        } else {
            Err(Malformed)
        }
    }

    /// `<?…?>`: the XML declaration, or an instruction nobody reads.
    fn instruction(&mut self) -> Scan<Token> {
        let body = &self.text[self.at + 2..];
        let Some(length) = memmem::find(body.as_bytes(), b"?>") else {
            return Ok(Token::Partial);
        };
        let body = &body[..length];
        let target = &body[..name_length(body)];
        let after = body.as_bytes().get(target.len());
        if !target.starts_with(is_name_start) || after.is_some_and(|b| !is_space(*b) && *b != b'?')
        {
            return Err(Malformed);
        }
        let version = if target == "xml" {
            if self.place != Place::Start {
                return Err(Malformed);
            }
            Some(declaration(&body[target.len()..]).ok_or(Malformed)?)
        } else if target.eq_ignore_ascii_case("xml") {
            return Err(Malformed);
        } else {
            None
        };
        let end = self.at + 2 + length + 2;
        self.take(end)?;
        if let Some(version) = version {
            self.lines.version = version;
            // What was read ahead is read again as this version has it.
            let ahead = self.text.split_off(end);
            let returned = std::mem::take(&mut self.lines.returned);
            self.lines.add(&ahead, &mut self.text);
            self.lines.returned = returned;
            self.checked = end;
            self.refused = None;
        }
        Ok(Token::Read)
    }

    fn closing(&mut self) -> Scan<Token> {
        let rest = &self.text[self.at + 2..];
        let Some(length) = memchr(b'>', rest.as_bytes()) else {
            return Ok(Token::Partial);
        };
        let written = &rest[..length];
        let name = name_length(written);
        if name == 0 || !written.as_bytes()[name..].iter().all(|b| is_space(*b)) {
            return Err(Malformed);
        }
        let start = self.at + 2;
        self.take(start + length + 1)?;
        if self.path.is_empty() {
            return Err(Malformed);
        }
        // The innermost element ends whatever the tag names, and only then is that held against it.
        let matches = self.innermost() == &self.text[start..start + name];
        self.pop();
        if matches {
            Ok(Token::Read)
        } else {
            Err(Malformed)
        }
    }

    fn innermost(&self) -> &str {
        self.starts
            .last()
            .map_or("", |start| &self.written[*start..])
    }

    fn pop(&mut self) {
        self.handler.close(&self.path);
        self.path.pop();
        self.written.truncate(self.starts.pop().unwrap_or(0));
        if self.path.is_empty() {
            self.place = Place::AfterRoot;
        }
    }

    fn opening(&mut self) -> Scan<Token> {
        let token = &self.text[self.at..];
        let bytes = token.as_bytes();
        if !token[1..].starts_with(is_name_start) || self.place == Place::AfterRoot {
            return Err(Malformed);
        }
        self.attributes.clear();
        self.resolved.clear();
        let name = 1..1 + name_length(&token[1..]);
        let mut at = name.end;
        let mut separated = false;
        let empty = loop {
            while bytes.get(at).is_some_and(|b| is_space(*b)) {
                at += 1;
                separated = true;
            }
            match bytes.get(at) {
                None => return Ok(Token::Partial),
                Some(b'>') => {
                    at += 1;
                    break false;
                }
                Some(b'/') => match bytes.get(at + 1) {
                    None => return Ok(Token::Partial),
                    Some(b'>') => {
                        at += 2;
                        break true;
                    }
                    Some(_) => return Err(Malformed),
                },
                Some(_) if !separated || !token[at..].starts_with(is_name_start) => {
                    return Err(Malformed);
                }
                Some(_) => {}
            }
            let own = at..at + name_length(&token[at..]);
            at = own.end;
            let skip = |at: usize| at + bytes[at..].iter().take_while(|b| is_space(**b)).count();
            at = skip(at);
            match bytes.get(at) {
                None => return Ok(Token::Partial),
                Some(b'=') => at = skip(at + 1),
                Some(_) => return Err(Malformed),
            }
            let quote = match bytes.get(at) {
                None => return Ok(Token::Partial),
                Some(quote @ (b'"' | b'\'')) => *quote,
                Some(_) => return Err(Malformed),
            };
            let start = at + 1;
            let Some(length) = memchr2(quote, b'<', &bytes[start..]) else {
                return Ok(Token::Partial);
            };
            let end = start + length;
            if bytes[end] == b'<' {
                return Err(Malformed);
            }
            let raw = &token[start..end];
            let plain = memchr3(b'&', b'\n', b'\t', raw.as_bytes()).is_none();
            let value = if plain {
                start..end
            } else {
                let from = self.resolved.len();
                let spaced = raw.replace(['\t', '\n'], " ");
                self.lines.version.resolve(&spaced, &mut self.resolved)?;
                from..self.resolved.len()
            };
            let same = |a: &Attribute| token[a.name.clone()] == token[own.clone()];
            if self.attributes.iter().any(same) {
                return Err(Malformed);
            }
            self.attributes.push(Attribute {
                name: own,
                value,
                resolved: !plain,
            });
            at = end + 1;
            separated = false;
        };
        let start = self.at;
        self.take(start + at)?;
        self.place = Place::InRoot;
        let token = &self.text[start..start + at];
        let written = &token[name];
        let local = memchr(b':', written.as_bytes()).map_or(written, |colon| &written[colon + 1..]);
        self.path.push(name_of(local));
        self.starts.push(self.written.len());
        self.written.push_str(written);
        let attributes = Attributes {
            element: written,
            token,
            resolved: &self.resolved,
            list: &self.attributes,
        };
        self.handler.open(&self.path, &attributes);
        if empty {
            self.pop();
        }
        Ok(Token::Read)
    }
}

/// Reads what follows `<?xml` up to `?>`; none when it is no declaration.
fn declaration(mut text: &str) -> Option<Version> {
    let space = [' ', '\t', '\n'];
    let mut expected: &[&str] = &["version"];
    let mut version = None;
    loop {
        let trimmed = text.trim_start_matches(space);
        if trimmed.is_empty() {
            return version;
        }
        // A pair is set off from the one before it.
        if trimmed.len() == text.len() || trimmed.contains('?') {
            return None;
        }
        let (name, rest) = trimmed.split_once('=')?;
        let name = name.trim_end_matches(space);
        if !expected.contains(&name) {
            return None;
        }
        let rest = rest.trim_start_matches(space);
        let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        let (value, rest) = rest[1..].split_once(quote)?;
        match name {
            "version" => {
                let minor = value.strip_prefix("1.")?;
                if minor.is_empty() || !minor.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                version = Some(if value == "1.0" {
                    Version::V10
                } else {
                    Version::V11
                });
                expected = &["encoding", "standalone"];
            }
            "encoding" => {
                let word = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
                if !value.starts_with(|c: char| c.is_ascii_alphabetic()) || !value.bytes().all(word)
                {
                    return None;
                }
                expected = &["standalone"];
            }
            _ => {
                if !matches!(value, "yes" | "no") {
                    return None;
                }
                expected = &[];
            }
        }
        text = rest;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes down every event.
    #[derive(Default)]
    struct Log(String);

    impl Handler for Log {
        fn open(&mut self, path: &[Name], attributes: &Attributes) {
            self.0 += &format!("<{}", path.len());
            attributes
                .iter()
                .for_each(|(name, value)| self.0 += &format!(" {name}={value:?}"));
            self.0.push('>');
        }

        fn wants_text(&self) -> bool {
            true
        }

        fn text(&mut self, text: &str) {
            self.0 += text;
        }

        fn close(&mut self, path: &[Name]) {
            self.0 += &format!("</{}>", path.len());
        }
    }

    fn read(chunks: &[&[u8]]) -> (String, bool) {
        let mut scanner = Scanner::new(Log::default());
        chunks.iter().for_each(|chunk| scanner.write(chunk));
        let whole = scanner.close().is_ok();
        (scanner.handler.0, whole)
    }

    /// Reads `document` whole, byte by byte and in every two parts: all the same.
    fn events(document: &[u8]) -> (String, bool) {
        let whole = read(&[document]);
        let bytes: Vec<&[u8]> = document.chunks(1).collect();
        assert_eq!(read(&bytes), whole, "byte by byte");
        for at in 0..document.len() {
            let (first, second) = document.split_at(at);
            assert_eq!(read(&[first, second]), whole, "split at {at}");
        }
        whole
    }

    #[test]
    fn reads_a_document_wherever_it_is_split() {
        let document = "\u{feff}\u{feff}<?xml version='1.0'?>\r\n<!-- a - b --><p:a xmlns:p=\"u\" \
                        b = 'x&amp;\r\n&#10;y'><![CDATA[<&]]]]>\r\r\n&#x1F600;é<b/></p:a >\n<?end?>";
        let expected = "<1 xmlns:p=\"u\" b=\"x& \\ny\"><&]]\n\n\u{1f600}é<2></2></1>".to_owned();
        assert_eq!(events(document.as_bytes()), (expected, true));
    }

    #[test]
    fn reads_what_is_not_utf_8_as_replacements() {
        assert_eq!(
            events(b"<a>\xff\xe2\x82</a>"),
            ("<1>\u{fffd}\u{fffd}</1>".to_owned(), true)
        );
    }

    #[test]
    fn keeps_the_events_before_a_breach() {
        assert_eq!(events(b"<a><b></c></a>"), ("<1><2></2>".to_owned(), false));
        assert_eq!(events(b"<a></a><b/>"), ("<1></1>".to_owned(), false));
        assert_eq!(events(b"<!DOCTYPE a><a/>"), (String::new(), false));
        assert_eq!(events(b"<a b='1' b='2'/>"), (String::new(), false));
        assert_eq!(events(b"<a>&#1;</a>"), ("<1>".to_owned(), false));
        assert_eq!(events(b"<a>x\x01</a>"), ("<1>".to_owned(), false));
    }

    #[test]
    fn takes_the_line_ends_and_characters_of_the_version_named() {
        let read = |version: &str| {
            events(format!("<?xml version='{version}'?><a>\u{85}\u{2028}&#1;</a>").as_bytes())
        };
        assert_eq!(read("1.1"), ("<1>\n\n\u{1}</1>".to_owned(), true));
        assert_eq!(read("1.0"), ("<1>".to_owned(), false));
    }
}
