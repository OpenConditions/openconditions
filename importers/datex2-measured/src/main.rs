//! The importer of DATEX II measured traffic: sites with their speeds, flows
//! and occupancies, joined to the site table their publisher keeps apart.
//! `packages/roads/src/descriptor.ts` declares the slot it serves.

mod assemble;
mod france;
mod js;
mod measured;
mod names;
mod publication;
mod sites;
mod table;
mod xml;

use std::process::ExitCode;

use oc_importer_protocol::body::Document;
use oc_importer_protocol::error::Fault;
use oc_importer_protocol::json::Object;
use oc_importer_protocol::process;
use oc_importer_protocol::service::{Call, Importer, Job, Outcome, Slot};

use assemble::{Assembly, Poll, Source};
use measured::{Conventions, MeasuredData, TimePosition};
use sites::SiteTable;
use table::Table;
use xml::{Decoder, Scanner};

const SITES: &str = "datex2-sites";
const STATIONS: &str = "france-comptage-csv";

struct Measured;

/// What a feed's records name as their source; its credit is of the year of the poll.
fn source_of(feed: &Object, fetched_at: &str) -> Source {
    let text = |name| feed.text(name).map(str::to_owned);
    let filled = |name| text(name).filter(|value| !value.is_empty());
    let year = fetched_at
        .rsplit_once('-')
        .and_then(|(rest, _)| rest.rsplit_once('-'));
    let year = year.map_or("", |(year, _)| year.trim_start_matches(['+', '0']));
    Source {
        id: text("id").unwrap_or_default(),
        attribution: text("attribution")
            .unwrap_or_default()
            .replace("{year}", year),
        license: text("license"),
        license_url: filled("licenseUrl"),
        access_mode: filled("accessMode").unwrap_or_else(|| "bulk".into()),
        country: text("country"),
    }
}

fn conventions_of(feed: &Object) -> Conventions {
    Conventions {
        drives_left: Conventions::drives_left(feed.text("country")),
        lanes_from_left: feed.text("laneNumbering") == Some("left_first"),
        time_position: match feed.text("measurementTimePosition") {
            Some("start") => Some(TimePosition::Start),
            Some("middle") => Some(TimePosition::Middle),
            Some("end") => Some(TimePosition::End),
            _ => None,
        },
    }
}

impl Importer for Measured {
    type Table = Table;

    fn slots(&self) -> &'static [Slot] {
        &[Slot {
            key: "roads/datex2-measured",
            stream: true,
            decoders: &[SITES, STATIONS],
        }]
    }

    fn compile(&self, decoder: &str, document: &mut Document) -> Result<Vec<u8>, Fault> {
        let table = if decoder == STATIONS {
            let (mut decoder, mut text) = (Decoder::default(), String::new());
            while let Some(bytes) = document.read()? {
                decoder.push(bytes, &mut text);
            }
            decoder.finish(&mut text);
            france::stations(&text)
        } else {
            let mut scanner = Scanner::new(SiteTable::default());
            while let Some(bytes) = document.read()? {
                scanner.write(bytes);
            }
            // Part of a table would take the place of the whole one.
            if scanner.close().is_err() {
                return Err(Fault::Decode("the site table is not whole".into()));
            }
            scanner.handler.into_table().map_err(Fault::Decode)?
        };
        if table.is_empty() {
            return Err(Fault::Decode("the reference holds no site".into()));
        }
        Ok(table.encode())
    }

    fn open(&self, compiled: &[u8]) -> Result<Table, String> {
        Table::decode(compiled)
            .ok_or_else(|| "the site table is not one this importer wrote".into())
    }

    fn stream(&self, call: &Call, table: Option<&Table>, job: &mut Job) -> Result<Outcome, Fault> {
        let id = call.feed.text("id").unwrap_or_default();
        let Some(cadence) = call.facts.cadence_sec else {
            return Err(Fault::Decode(format!(
                "{id}: its readings need the cadence"
            )));
        };
        let fetched_at = js::zoned_instant(&call.facts.fetched_at)
            .ok_or_else(|| Fault::Decode("Invalid time value".into()))?;
        let empty = Table::default();
        let table = table.unwrap_or(&empty);

        let mut scanner = Scanner::new(MeasuredData::new(table, conventions_of(call.feed)));
        let mut document = job.document()?;
        while let Some(bytes) = document.read()? {
            scanner.write(bytes);
        }
        let whole = scanner.close().is_ok();
        let MeasuredData {
            readings,
            skips,
            outdated,
            saw_publication,
            foreign,
            ..
        } = scanner.handler;
        // A document that broke off or never had the publication, such as an
        // error page, is a failure and never "no readings".
        if !whole || !saw_publication || foreign {
            return Err(Fault::Decode(format!(
                "streaming parse failed for source {id} (partial/truncated document)"
            )));
        }
        let source = source_of(call.feed, &js::iso(fetched_at).unwrap_or_default());
        let poll = Poll {
            fetched_at,
            cadence_sec: cadence as f64,
        };
        Assembly {
            source: &source,
            poll,
            readings: &readings,
            table,
        }
        .write(job)?;
        Ok(Outcome {
            skips,
            reference_outdated: if outdated { &["sites"] } else { &[] },
        })
    }
}

fn main() -> ExitCode {
    process::main(&Measured)
}
