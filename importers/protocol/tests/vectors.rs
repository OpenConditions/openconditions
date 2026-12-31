//! Every byte vector the contract shares, read whole and split everywhere a
//! pipe may split it.

use std::io::Read;
use std::path::PathBuf;

use oc_importer_protocol::error::Broken;
use oc_importer_protocol::frames::{self, Kind};
use oc_importer_protocol::host::{Event, Exchange, Limits, child_message};
use oc_importer_protocol::json::{self, Json, Object};
use oc_importer_protocol::messages::host_message;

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
        texts(member(base, "held")),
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
                if let Event::Records { records, .. } = exchange.accept(message, payload.len())? {
                    found.extend(records);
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
