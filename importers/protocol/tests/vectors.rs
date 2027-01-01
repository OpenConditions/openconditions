//! Every byte vector the contract shares, read whole and split everywhere a
//! pipe may split it.

use std::io::Read;
use std::path::PathBuf;

use oc_importer_protocol::body::Document;
use oc_importer_protocol::contain::Containment;
use oc_importer_protocol::error::{Broken, Fault};
use oc_importer_protocol::frames::{self, Kind};
use oc_importer_protocol::host::{ChildMessage, Event, Exchange, Limits, child_message};
use oc_importer_protocol::instant::instant_ms;
use oc_importer_protocol::json::{self, Json, Object};
use oc_importer_protocol::messages::{HostMessage, Input, host_message};
use oc_importer_protocol::output::Class;
use oc_importer_protocol::service::{Call, Identity, Importer, Job, Skips, Slot, serve};

/// Hands out at most `size` bytes a time.
struct Split<'a>(&'a [u8], usize);

impl Read for Split<'_> {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        let count = self.1.min(into.len());
        self.0.read(&mut into[..count])
    }
}

fn directory() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/importer-contract/vectors")
}

fn member<'a>(object: &'a Object, name: &str) -> &'a Json {
    object
        .get(name)
        .unwrap_or_else(|| panic!("the index has no {name}"))
}

fn object(value: &Json) -> &Object {
    match value {
        Json::Object(object) => object,
        other => panic!("an object, not {other:?}"),
    }
}

fn list(value: &Json) -> &[Json] {
    match value {
        Json::List(items) => items,
        other => panic!("a list, not {other:?}"),
    }
}

fn texts(value: &Json) -> Vec<String> {
    let text = |item: &Json| match item {
        Json::Text(text) => text.clone(),
        other => panic!("text, not {other:?}"),
    };
    list(value).iter().map(text).collect()
}

fn number(base: &Object, own: Option<&Object>, name: &str) -> f64 {
    match own
        .and_then(|own| own.get(name))
        .unwrap_or_else(|| member(base, name))
    {
        Json::Number(value) => *value,
        other => panic!("a number, not {other:?}"),
    }
}

fn read(case: &Object, base: &Object, bytes: &[u8], size: usize) -> Result<Vec<Object>, Broken> {
    let layer = case.text("layer").expect("a layer");
    let own = case.get("exchange").map(object);
    let limits = object(member(base, "limits"));
    let mut exchange = Exchange::new(
        base.text("invocation").expect("an invocation"),
        list(member(base, "inputs"))
            .iter()
            .cloned()
            .map(Input::of)
            .collect(),
        texts(
            own.and_then(|own| own.get("classes"))
                .unwrap_or(member(base, "classes")),
        ),
        Limits {
            window: number(base, own, "windowBytes") as i64,
            output_bytes: number(limits, own, "outputBytes") as u64,
            records: number(limits, own, "records") as u64,
            artifact_bytes: number(limits, own, "artifactBytes") as u64,
        },
    );
    let mut input = Split(bytes, size);
    let mut payload = Vec::new();
    let mut found = Vec::new();
    while let Some(kind) = frames::read(&mut input, &mut payload)? {
        match (layer, kind) {
            ("frames", _) | ("host", Kind::Chunk) => {}
            ("host", Kind::Control) => {
                host_message(json::parse(&payload)?)?;
            }
            (_, Kind::Chunk) => exchange.chunk(&payload)?,
            (_, Kind::Control) => {
                let message = child_message(json::parse(&payload)?)?;
                match exchange.accept(message, payload.len())? {
                    Event::Records { records, .. } => found.extend(records),
                    // The host sends what was asked for, and settles what ended.
                    Event::Need(inputs) if case.text("inputs") != Some("never") => {
                        for input in inputs {
                            exchange.delivered(input)?;
                        }
                    }
                    Event::Done { .. } | Event::Failed { .. }
                        if case.text("settle") != Some("never") =>
                    {
                        exchange.settle()?;
                    }
                    _ => {}
                }
            }
        }
    }
    if layer == "child" {
        exchange.end()?;
    }
    Ok(found)
}

#[test]
fn accepts_and_refuses_every_shared_vector() {
    let index = std::fs::read(directory().join("index.json")).expect("the vector index");
    let index = json::parse(&index).expect("the index is JSON");
    let base = object(member(object(&index), "exchange"));
    let cases = list(member(object(&index), "cases"));
    assert!(cases.len() >= 40, "the index lost its cases");
    for case in cases.iter().map(object) {
        if case.text("layer") == Some("serve") {
            continue;
        }
        let name = case.text("name").expect("a name");
        let bytes = std::fs::read(directory().join(case.text("file").expect("a file")));
        let bytes = bytes.expect("the vector's bytes");
        for size in [bytes.len().max(1), 1, 7] {
            let code = match read(case, base, &bytes, size) {
                Ok(_) => None,
                Err(err) => Some(err.code().expect("a protocol error").name()),
            };
            assert_eq!(code, case.text("error"), "{name} in steps of {size}");
        }
    }
}

#[test]
fn puts_shared_members_back_on_each_record() {
    let index = std::fs::read(directory().join("index.json")).expect("the vector index");
    let index = json::parse(&index).expect("the index is JSON");
    let base = object(member(object(&index), "exchange"));
    let cases = list(member(object(&index), "cases")).iter().map(object);
    let case = cases
        .into_iter()
        .find(|c| c.text("name") == Some("child-full"))
        .expect("the case");
    let bytes = std::fs::read(directory().join("child-full.bin")).expect("the vector's bytes");
    let records = read(case, base, &bytes, bytes.len()).expect("an accepted answer");
    assert_eq!(records[1].text("name"), Some("Zürich 充電"));
    assert_eq!(records[0].get("location"), records[1].get("location"));
    assert!(records[0].get("location").is_some());
}

/// The reader the `serve` cases are sent to; the contract's `PROBE` says what it does.
struct Probe;

impl Importer for Probe {
    type Table = Vec<u8>;

    fn slots(&self) -> &'static [Slot] {
        &[Slot {
            key: "probe/sizes",
            stream: true,
            decoders: &["bytes"],
        }]
    }

    fn compile(&self, _: &str, document: &mut Document) -> Result<Vec<u8>, Fault> {
        let mut all = Vec::new();
        while let Some(bytes) = document.read()? {
            all.extend_from_slice(bytes);
        }
        Ok(all)
    }

    fn open(&self, compiled: &[u8]) -> Result<Vec<u8>, String> {
        Ok(compiled.to_vec())
    }

    fn stream(&self, _: &Call, _: Option<&Vec<u8>>, job: &mut Job) -> Result<Skips, Fault> {
        let mut bytes = 0;
        let mut document = job.document()?;
        while let Some(part) = document.read()? {
            bytes += part.len() as u64;
        }
        let mut records = job.records(Class::Features);
        records.group(|_| {});
        records.record(|m| {
            m.count("bytes", bytes);
        })?;
        records.finish()?;
        Ok(Skips::default())
    }
}

/// What the service answers to everything a host sends: a record's bytes, or a failed stage.
fn served(bytes: &[u8], size: usize) -> (Option<&'static str>, Vec<Object>) {
    let mut payload = Vec::new();
    frames::read(&mut &*bytes, &mut payload).expect("a first frame");
    let hello = json::parse(&payload).and_then(host_message);
    let Ok(HostMessage::Hello { artifact, .. }) = hello else {
        panic!("a transcript starts with a handshake");
    };
    let identity = Identity {
        artifact,
        containment: Containment { landlock: 0 },
        table_bytes: 1024,
    };
    let mut output = Vec::new();
    let end = serve(&Probe, &identity, &mut Split(bytes, size), &mut output);
    let error = end
        .err()
        .map(|err| err.code().expect("a protocol error").name());
    let mut outcomes = Vec::new();
    let mut record = None;
    let mut answers = &output[..];
    while let Some(kind) = frames::read(&mut answers, &mut payload).expect("whole frames") {
        if kind == Kind::Chunk {
            continue;
        }
        let message = child_message(json::parse(&payload).expect("JSON"));
        match message.expect("a message of the contract") {
            ChildMessage::Records { groups, .. } => record = groups[0].items.first().cloned(),
            ChildMessage::Done { .. } => outcomes.extend(record.take()),
            ChildMessage::Failed { stage, .. } => {
                outcomes.push(Object(vec![("failed".into(), Json::Text(stage))]));
            }
            _ => {}
        }
    }
    (error, outcomes)
}

#[test]
fn serves_every_shared_transcript_as_the_node_service_does() {
    let index = std::fs::read(directory().join("index.json")).expect("the vector index");
    let index = json::parse(&index).expect("the index is JSON");
    let cases = list(member(object(&index), "cases")).iter().map(object);
    let cases: Vec<_> = cases
        .filter(|case| case.text("layer") == Some("serve"))
        .collect();
    assert!(cases.len() >= 12, "the index lost its transcripts");
    for case in cases {
        let name = case.text("name").expect("a name");
        let bytes = std::fs::read(directory().join(case.text("file").expect("a file")));
        let bytes = bytes.expect("the vector's bytes");
        let outcomes: Vec<Object> = case.get("outcomes").map_or_else(Vec::new, |outcomes| {
            list(outcomes).iter().map(object).cloned().collect()
        });
        for size in [bytes.len(), 1, 7] {
            assert_eq!(
                served(&bytes, size),
                (case.text("error"), outcomes.clone()),
                "{name} in steps of {size}"
            );
        }
    }
}

/// A value with the one at `path` replaced, or taken out where there is none.
fn changed(value: &Json, path: &[Json], new: Option<&Json>) -> Json {
    let Some((step, rest)) = path.split_first() else {
        return new.cloned().expect("a value to put in place");
    };
    let mut value = value.clone();
    match (&mut value, step) {
        (Json::Object(object), Json::Text(name)) => {
            let at = object.0.iter().position(|(key, _)| key == name);
            match (at, rest.is_empty(), new) {
                (Some(at), true, None) => drop(object.0.remove(at)),
                (Some(at), ..) => object.0[at].1 = changed(&object.0[at].1, rest, new),
                (None, _, new) => object
                    .0
                    .push((name.clone(), new.cloned().expect("a new member"))),
            }
        }
        (Json::List(items), Json::Number(at)) => {
            let at = *at as usize;
            items[at] = changed(&items[at], rest, new);
        }
        _ => panic!("no such place"),
    }
    value
}

#[test]
fn takes_and_refuses_the_same_messages_as_the_contract() {
    let corpus = std::fs::read(directory().join("messages.json")).expect("the corpus");
    let corpus = json::parse(&corpus).expect("the corpus is JSON");
    let corpus = object(&corpus);
    let messages: Vec<&Object> = list(member(corpus, "messages"))
        .iter()
        .map(object)
        .collect();
    let changes = list(member(corpus, "changes"));
    assert!(changes.len() > 1000, "the corpus lost its changes");
    let mut differing = Vec::new();
    for change in changes.iter().map(object) {
        let Json::Number(of) = member(change, "of") else {
            panic!("no message");
        };
        let base = messages[*of as usize];
        let path = list(member(change, "at"));
        let filled = match change.get("fill") {
            Some(Json::Number(length)) => Some(Json::Text("x".repeat(*length as usize))),
            _ => change.get("to").cloned(),
        };
        let message = changed(member(base, "message"), path, filled.as_ref());
        let accepted = if base.text("from") == Some("host") {
            host_message(message).is_ok()
        } else {
            child_message(message).is_ok()
        };
        if Json::Bool(accepted) != *member(change, "valid") {
            differing.push(format!("{} {:?}", of, change));
        }
    }
    assert!(differing.is_empty(), "{}", differing.join("\n"));
}

#[test]
fn reads_every_instant_as_the_contract_does() {
    let instants = std::fs::read(directory().join("instants.json")).expect("the instants");
    let instants = json::parse(&instants).expect("the instants are JSON");
    assert!(
        list(&instants).len() > 400,
        "the vectors lost their instants"
    );
    for case in list(&instants).iter().map(object) {
        let text = case.text("text").expect("a text");
        // What is written in the vector is itself an instant of the plainest kind.
        let at = case
            .text("at")
            .map(|at| instant_ms(at).expect("an instant"));
        assert_eq!(instant_ms(text), at, "{text}");
    }
}
