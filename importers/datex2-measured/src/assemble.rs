//! Turns the readings of one poll into `measurement_site` features, their
//! `traffic.*` observations and the congestion derived from them. A site is
//! the feature; its lanes and vehicle classes are components with readings of
//! their own. A site read more than once is one feature with every line it
//! was placed by, and of equal observations the last one stands.

use std::collections::{HashMap, HashSet};

use oc_importer_protocol::error::Fault;
use oc_importer_protocol::output::Class;
use oc_importer_protocol::service::Job;
use oc_importer_protocol::write::{self, Members, hex};
use sha2::{Digest, Sha256};

use crate::js::{iso, zoned_instant};
use crate::measured::{Los, Reading, Readings, Spec, TimePosition};
use crate::table::{Geometry, Key, Position, Property, Site, Table};

const FORMAT: &str = "datex2-measured";
const LOS: &str = "traffic.los";
/// The longest record id, in bytes; a longer one is named by its digest.
const MAX_ID_BYTES: usize = 512;
/// How long derived congestion holds without a poll deriving it again.
const CONGESTION_LIFETIME_MS: f64 = 15.0 * 60.0 * 1000.0;

/// What a feed's records say about where they come from.
pub struct Source {
    pub id: String,
    pub attribution: String,
    pub license: Option<String>,
    pub license_url: Option<String>,
    pub access_mode: String,
    pub country: Option<String>,
}

/// The poll the readings belong to.
#[derive(Clone, Copy)]
pub struct Poll {
    /// When it fetched the document, in milliseconds since 1970.
    pub fetched_at: f64,
    pub cadence_sec: f64,
}

/// A raw publisher id as the local part of a record id: percent signs and line
/// breaks escaped, so an id stays one line and distinct from a digest.
fn local_id(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for c in id.chars() {
        match c {
            '%' => out.push_str("%25"),
            '\n' => out.push_str("%0A"),
            '\r' => out.push_str("%0D"),
            '\u{2028}' => out.push_str("%E2%80%A8"),
            '\u{2029}' => out.push_str("%E2%80%A9"),
            _ => out.push(c),
        }
    }
    out
}

fn record_id(class: &str, source: &str, native: &str) -> String {
    let id = format!("oc:{class}:{source}:{}", local_id(native));
    if id.len() <= MAX_ID_BYTES {
        return id;
    }
    format!(
        "oc:{class}:{source}:%sha256-{}",
        hex(&Sha256::digest(native))
    )
}

/// The key a feature's observations are identified by. A feature whose id has
/// the delimiter itself names its length first.
fn subject_key(feature: &str) -> String {
    if feature.contains('#') {
        format!("feature-v2:{}:{feature}", feature.len())
    } else {
        format!("feature:{feature}")
    }
}

/// The digest of the canonical JSON of what identifies an observation: its
/// series and the start of its time.
fn observation_digest(
    scratch: &mut Vec<u8>,
    subject: &str,
    property: &str,
    start: &str,
) -> [u8; 32] {
    scratch.clear();
    scratch.push(b'[');
    write::string(scratch, subject);
    scratch.push(b',');
    write::string(scratch, property);
    scratch.extend_from_slice(b",\"\",");
    write::string(scratch, start);
    scratch.extend_from_slice(b",null]");
    Sha256::digest(&scratch[..]).into()
}

fn write_position(out: &mut Vec<u8>, position: &Position) {
    write::list(out, position, |out, value| write::number(out, *value));
}

/// One line or point a site is placed by.
#[derive(Clone, Copy, PartialEq)]
enum Place<'a> {
    Point(&'a Position),
    Line(&'a [Position]),
}

impl<'a> Place<'a> {
    fn of(reading: &'a Reading, site: Option<&'a Site>) -> Place<'a> {
        match (&reading.line, site.map(|site| &site.geometry)) {
            (None, Some(Geometry::Point(point))) => Place::Point(point),
            (None, Some(Geometry::Line(line))) | (Some(line), _) => Place::Line(line),
            // The reader keeps no reading that has neither.
            (None, None) => Place::Line(&[]),
        }
    }

    fn write_coordinates(&self, out: &mut Vec<u8>) {
        match self {
            Place::Point(point) => write_position(out, point),
            Place::Line(line) => write::list(out, *line, write_position),
        }
    }

    fn write(&self, m: &mut Members) {
        let kind = match self {
            Place::Point(_) => "Point",
            Place::Line(_) => "LineString",
        };
        m.object("geometry", |m| {
            m.text("type", kind);
            self.write_coordinates(m.name("coordinates"));
        });
        m.text(
            "extent",
            if matches!(self, Place::Point(_)) {
                "point"
            } else {
                "linear"
            },
        );
    }
}

/// The period `at` lies in, at its start, middle or end, as JSON with the
/// instants it starts and ends at; `at` alone when there is no period.
struct Time {
    json: Vec<u8>,
    start: String,
    end: String,
}

impl Time {
    fn of(at: f64, period: Option<f64>, position: TimePosition) -> Result<Time, Fault> {
        let instant = |ms: f64| iso(ms).ok_or_else(|| Fault::Decode("Invalid time value".into()));
        let mut json = Vec::new();
        let Some(period) = period else {
            let at = instant(at)?;
            write::object(&mut json, |m| {
                m.text("instant", &at);
            });
            return Ok(Time {
                json,
                start: at.clone(),
                end: at,
            });
        };
        let before = period
            * match position {
                TimePosition::Start => 0.0,
                TimePosition::Middle => 0.5,
                TimePosition::End => 1.0,
            };
        let start = instant(at + -before * 1000.0)?;
        let end = instant(at + (period - before) * 1000.0)?;
        write::object(&mut json, |m| {
            m.text("start", &start).text("end", &end);
        });
        Ok(Time { json, start, end })
    }
}

/// The times of one reading by their periods, each written once.
struct Times {
    at: f64,
    position: TimePosition,
    list: Vec<(Option<f64>, Time)>,
}

impl Times {
    /// The time of every value, when they all have the same.
    fn only(&self) -> Option<&Time> {
        match self.list.as_slice() {
            [(_, time)] => Some(time),
            _ => None,
        }
    }

    /// The place in `list` of the time over `period`.
    fn over(&mut self, period: Option<f64>) -> Result<usize, Fault> {
        if let Some(at) = self.list.iter().position(|(known, _)| *known == period) {
            return Ok(at);
        }
        self.list
            .push((period, Time::of(self.at, period, self.position)?));
        Ok(self.list.len() - 1)
    }
}

/// What an observation of a reading is about.
#[derive(Clone, Copy)]
enum Subject {
    Site(Property),
    Los,
    /// One of the reading's values.
    Stream(usize),
}

/// One site of the poll: its readings, in their order.
struct Station<'a> {
    readings: Vec<usize>,
    places: Vec<Place<'a>>,
    specs: Vec<Spec>,
}

struct Stations<'a> {
    list: Vec<Station<'a>>,
    /// The station of each reading.
    of: Vec<usize>,
}

/// JSON every record of the poll repeats, written once.
struct Common {
    fetched_at: String,
    freshness: Vec<u8>,
    /// Provenance before and after the native record id.
    provenance: [Vec<u8>; 2],
    attribution: Vec<u8>,
}

impl Common {
    fn of(source: &Source, fetched_at: String) -> Common {
        let mut freshness = Vec::new();
        write::object(&mut freshness, |m| {
            m.text("fetchedAt", &fetched_at);
        });
        let mut attribution = Vec::new();
        write::object(&mut attribution, |m| {
            m.text("provider", &source.attribution);
            if let Some(license) = &source.license {
                m.text("license", license);
            }
            if let Some(url) = &source.license_url {
                m.text("licenseUrl", url);
            }
        });
        let mut head = Vec::new();
        write::object(&mut head, |m| {
            m.text("origin", "feed").text("sourceId", &source.id);
            m.text("sourceFormat", FORMAT)
                .text("accessMode", &source.access_mode);
            m.name("recordId");
        });
        // The object is closed after the id instead.
        head.pop();
        let mut tail = b",\"attribution\":".to_vec();
        tail.extend_from_slice(&attribution);
        tail.extend_from_slice(b",\"privacy\":{\"class\":\"authoritative\"}}");
        Common {
            fetched_at,
            freshness,
            provenance: [head, tail],
            attribution,
        }
    }

    fn write_provenance(&self, m: &mut Members, record: &str) {
        let out = m.name("provenance");
        out.extend_from_slice(&self.provenance[0]);
        write::string(out, record);
        out.extend_from_slice(&self.provenance[1]);
    }
}

pub struct Assembly<'a> {
    pub source: &'a Source,
    pub poll: Poll,
    pub readings: &'a Readings,
    pub table: &'a Table,
}

impl<'a> Assembly<'a> {
    fn site(&self, reading: &Reading) -> Option<&'a Site> {
        reading.known.map(|at| self.table.site(at))
    }

    /// The readings by site, in the order the sites first appear.
    fn stations(&self) -> Stations<'a> {
        let mut stations = Stations {
            list: Vec::new(),
            of: Vec::new(),
        };
        let mut known: HashMap<&str, usize> = HashMap::with_capacity(self.readings.list.len());
        let mut streams: HashSet<(usize, Key)> = HashSet::new();
        for (index, reading) in self.readings.list.iter().enumerate() {
            let at = *known.entry(&reading.site).or_insert(stations.list.len());
            if at == stations.list.len() {
                stations.list.push(Station {
                    readings: vec![],
                    places: vec![],
                    specs: vec![],
                });
            }
            stations.of.push(at);
            let station = &mut stations.list[at];
            station.readings.push(index);
            let place = Place::of(reading, self.site(reading));
            if !station.places.contains(&place) {
                station.places.push(place);
            }
            for spec in &self.readings.specs[reading.specs.clone()] {
                if streams.insert((at, spec.key)) {
                    station.specs.push(*spec);
                }
            }
        }
        stations
    }

    /// Writes every record of the poll.
    pub fn write(&self, job: &mut Job) -> Result<(), Fault> {
        let fetched_at =
            iso(self.poll.fetched_at).ok_or_else(|| Fault::Decode("Invalid time value".into()))?;
        let common = Common::of(self.source, fetched_at);
        let stations = self.stations();

        let mut out = job.records(Class::Features);
        out.group(|m| {
            m.text("class", "feature").text("kind", "measurement_site");
            m.text("type", "traffic").text("temporality", "static");
            m.text("lifecycle", "operational")
                .raw("freshness", &common.freshness);
        });
        for station in &stations.list {
            out.record(|m| self.write_feature(m, station, &common))?;
        }
        out.finish()?;

        self.write_observations(job, &stations, &common)?;

        let mut out = job.records(Class::Situations);
        out.group(|m| self.write_congestion_group(m));
        for (at, reading) in self.readings.list.iter().enumerate() {
            if !reading.los.is_congested() {
                continue;
            }
            let mut times = self.times(reading);
            let end = times.over(reading.period_sec)?;
            let end = times.list[end].1.end.clone();
            let station = &stations.list[stations.of[at]];
            out.record(|m| self.write_congestion(m, reading, &end, station, &common))?;
        }
        out.finish()
    }

    /// The times of a reading's values. One the source does not date in a zone
    /// is dated by the poll, which comes after its period.
    fn times(&self, reading: &Reading) -> Times {
        let (at, position) = match reading.at.as_deref().and_then(zoned_instant) {
            Some(at) => (at, reading.time_position.unwrap_or(TimePosition::End)),
            None => {
                let step = self.poll.cadence_sec.max(1.0) * 1000.0;
                (
                    (self.poll.fetched_at / step).floor() * step,
                    TimePosition::End,
                )
            }
        };
        Times {
            at,
            position,
            list: Vec::new(),
        }
    }

    fn write_direction(m: &mut Members, bearing: f64) {
        m.object("direction", |m| {
            m.text("basis", "bearing")
                .text("value", "unknown")
                .number("bearingDeg", bearing);
        });
    }

    /// The bearing of a site placed by its point in the table.
    fn bearing(&self, reading: &Reading) -> Option<f64> {
        let site = self.site(reading)?;
        let point = reading.line.is_none() && matches!(site.geometry, Geometry::Point(_));
        site.bearing.filter(|_| point)
    }

    fn write_location(&self, m: &mut Members, station: &Station) {
        let first = &self.readings.list[station.readings[0]];
        m.object("location", |m| {
            // Its lines where it has any, else the first of its points.
            let is_line = |place: &&Place| matches!(place, Place::Line(_));
            let lines: Vec<&Place> = station.places.iter().filter(is_line).collect();
            match lines.as_slice() {
                [] => station.places[0].write(m),
                [line] => line.write(m),
                lines => {
                    m.object("geometry", |m| {
                        m.text("type", "MultiLineString");
                        m.list("coordinates", lines.iter(), |out, line| {
                            line.write_coordinates(out)
                        });
                    });
                    m.text("extent", "linear");
                }
            }
            m.text("geometryOrigin", "site_table")
                .text("fuzziness", "exact");
            if let Some(bearing) = self.bearing(first) {
                Self::write_direction(m, bearing);
            }
            if let Some(road) = self.site(first).and_then(|site| site.road.as_ref()) {
                m.list("roads", [road], |out, road| {
                    write::object(out, |m| {
                        if let Some(reference) = &road.reference {
                            m.text("ref", reference);
                        }
                        if let Some(kind) = road.carriageway {
                            m.text("carriageway", kind);
                        }
                    });
                });
            }
        });
    }

    fn write_feature(&self, m: &mut Members, station: &Station, common: &Common) {
        let first = &self.readings.list[station.readings[0]];
        let site = self.site(first);
        m.text("id", &record_id("feature", &self.source.id, &first.site));
        if let Some(name) = site.and_then(|site| site.name.as_deref()) {
            let lang = site
                .and_then(|site| site.name_lang.as_deref())
                .unwrap_or("und");
            m.list("name", [name], |out, name| {
                write::object(out, |m| {
                    m.text("lang", lang).text("text", name);
                });
            });
        }
        self.write_location(m, station);
        common.write_provenance(m, &first.site);
        if !station.specs.is_empty() {
            m.list("components", &station.specs, |out, spec| {
                self.write_component(out, spec)
            });
        }
        m.object("details", |m| {
            m.text("kind", "measurement_site").count("v", 1);
            if let Some(equipment) = site.and_then(|site| site.equipment) {
                m.text("equipment", equipment);
            }
            if let Some(lanes) = site.and_then(|site| site.lane_count) {
                m.number("laneCount", lanes);
            }
            let properties = [Property::Speed, Property::Volume, Property::Occupancy];
            let names = properties.into_iter().map(Property::name).chain([LOS]);
            m.list("measuredProperties", names, write::string);
        });
    }

    fn write_component(&self, out: &mut Vec<u8>, spec: &Spec) {
        let index = self.readings.index(spec.key, self.table);
        write::object(out, |m| {
            m.text("key", index).text("kind", "sensor_channel");
            m.object("details", |m| {
                m.text("kind", "sensor_channel").count("v", 1);
                if !index.is_empty() && index.bytes().all(|b| b.is_ascii_digit()) {
                    m.number("index", crate::js::number(index));
                }
                if let Some(lane) = spec.lane {
                    m.object("lane", |m| {
                        m.number("index", lane);
                    });
                }
                if let Some(class) = spec.vehicle_class {
                    m.text("vehicleClass", class);
                }
                m.text("property", spec.property.name());
            });
        });
    }

    /// What a reading says, in the order its observations are made.
    fn subjects(reading: &Reading) -> impl Iterator<Item = Subject> {
        let site = |property, value: Option<f64>| value.map(|_| Subject::Site(property));
        let stated = reading.los != Los::Unknown && !reading.los_derived;
        site(Property::Speed, reading.speed_kph)
            .into_iter()
            .chain(site(Property::Volume, reading.volume))
            .chain(site(Property::Occupancy, reading.occupancy))
            .chain(stated.then_some(Subject::Los))
            .chain(reading.values.clone().map(Subject::Stream))
    }

    fn write_observations(
        &self,
        job: &mut Job,
        stations: &Stations,
        common: &Common,
    ) -> Result<(), Fault> {
        // Observations stand in the order of the readings, and only a site read
        // more than once can have one that repeats another reading's.
        let mut later: HashMap<[u8; 32], (usize, Subject)> = HashMap::new();
        let mut scratch = Vec::new();
        for station in stations
            .list
            .iter()
            .filter(|station| station.readings.len() > 1)
        {
            for at in &station.readings {
                let reading = &self.readings.list[*at];
                for said in self.said(reading, &mut self.times(reading), &mut scratch)? {
                    later.insert(said.digest, (*at, said.subject));
                }
            }
        }

        let mut out = job.records(Class::Observations);
        for (at, reading) in self.readings.list.iter().enumerate() {
            let station = &stations.list[stations.of[at]];
            let mut times = self.times(reading);
            let mut said = self.said(reading, &mut times, &mut scratch)?;
            let repeated = station.readings.len() > 1;
            if repeated {
                // The first place of each stands, with what was said last.
                said.retain(|said| later.contains_key(&said.digest));
            }
            if said.is_empty() {
                continue;
            }
            let shared = if repeated { None } else { times.only() };
            out.group(|m| {
                m.text("class", "observation").text("kind", "observation");
                m.text("temporality", "live");
                self.write_location(m, station);
                m.raw("freshness", &common.freshness);
                if let Some(time) = shared {
                    m.raw("phenomenonTime", &time.json);
                }
            });
            for said in said {
                let last = if repeated {
                    later.remove(&said.digest)
                } else {
                    None
                };
                let (from, subject) = last.unwrap_or((at, said.subject));
                let from = &self.readings.list[from];
                let mut own = self.times(from);
                let time = if repeated {
                    let time = own.over(self.period_of(from, subject))?;
                    &own.list[time].1
                } else {
                    &times.list[said.time].1
                };
                out.record(|m| {
                    let id = format!("oc:observation:{}:{}", self.source.id, hex(&said.digest));
                    m.text("id", &id);
                    if shared.is_none() {
                        m.raw("phenomenonTime", &time.json);
                    }
                    self.write_observation(m, from, subject, common);
                })?;
            }
        }
        out.finish()
    }

    fn period_of(&self, reading: &Reading, subject: Subject) -> Option<f64> {
        let own = match subject {
            Subject::Stream(at) => self.readings.values[at].period_sec,
            _ => None,
        };
        own.or(reading.period_sec)
    }

    /// The observations of one reading by their digests. Of two that are the
    /// same the later stands, in the place of the earlier.
    fn said(
        &self,
        reading: &Reading,
        times: &mut Times,
        scratch: &mut Vec<u8>,
    ) -> Result<Vec<Said>, Fault> {
        let site = subject_key(&record_id("feature", &self.source.id, &reading.site));
        let mut said: Vec<Said> = Vec::new();
        for subject in Self::subjects(reading) {
            let time = times.over(self.period_of(reading, subject))?;
            let start = &times.list[time].1.start;
            let (key, property) = match subject {
                Subject::Site(property) => (None, property.name()),
                Subject::Los => (None, LOS),
                Subject::Stream(at) => {
                    let value = &self.readings.values[at];
                    (Some(value.key), value.property.name())
                }
            };
            let digest = match key {
                None => observation_digest(scratch, &site, property, start),
                Some(key) => {
                    let index = self.readings.index(key, self.table);
                    let component = format!("{site}#{index}");
                    observation_digest(scratch, &component, property, start)
                }
            };
            // Only values of one index can be the same, and those stand together.
            let same = said
                .iter_mut()
                .rev()
                .take_while(|known| known.key == key && key.is_some());
            match same.into_iter().find(|known| known.digest == digest) {
                Some(known) => (known.subject, known.time) = (subject, time),
                None => said.push(Said {
                    digest,
                    key,
                    subject,
                    time,
                }),
            }
        }
        Ok(said)
    }

    fn write_observation(
        &self,
        m: &mut Members,
        reading: &Reading,
        subject: Subject,
        common: &Common,
    ) {
        let feature = record_id("feature", &self.source.id, &reading.site);
        let quantity = |m: &mut Members, property: Property, value: f64| {
            m.text("property", property.name());
            m.object("result", |m| {
                m.text("type", "quantity")
                    .number("value", value)
                    .text("unit", property.unit());
            });
            m.text("aggregation", "mean");
        };
        let sampled = |m: &mut Members, count: Option<f64>| {
            if let Some(count) = count {
                m.object("quality", |m| {
                    m.number("sampleCount", count);
                });
            }
        };
        let component = match subject {
            Subject::Stream(at) => Some(
                self.readings
                    .index(self.readings.values[at].key, self.table),
            ),
            _ => None,
        };
        match component {
            Some(index) => common.write_provenance(m, &format!("{}/{index}", reading.site)),
            None => common.write_provenance(m, &reading.site),
        }
        m.object("subject", |m| {
            m.text("kind", "feature").text("featureId", &feature);
            if let Some(index) = component {
                m.text("componentKey", index);
            }
        });
        match subject {
            Subject::Stream(at) => {
                let value = &self.readings.values[at];
                quantity(m, value.property, value.value);
                sampled(m, value.sample_count);
            }
            Subject::Los => {
                m.text("property", LOS).object("result", |m| {
                    m.text("type", "category").text("value", reading.los.name());
                    m.text("vocabulary", "los");
                });
                m.text("aggregation", "instantaneous");
            }
            Subject::Site(property) => {
                let value = match property {
                    Property::Speed => reading.speed_kph,
                    Property::Volume => reading.volume,
                    Property::Occupancy => reading.occupancy,
                };
                quantity(m, property, value.unwrap_or(f64::NAN));
                if property != Property::Speed {
                    return;
                }
                sampled(m, reading.sample_count);
                if let Some(free_flow) = reading.free_flow_kph {
                    m.object("baseline", |m| {
                        m.object("freeFlow", |m| {
                            m.number("value", free_flow).text("unit", "km/h");
                        });
                        m.text("source", "native");
                        if let Some(ratio) = reading.speed_ratio {
                            m.number("ratio", ratio);
                        }
                        if reading.los_derived {
                            m.text("los", reading.los.name());
                        }
                    });
                }
            }
        }
    }

    fn write_congestion_group(&self, m: &mut Members) {
        m.text("class", "situation")
            .text("kind", "congestion")
            .text("type", "congestion");
        m.text("temporality", "live")
            .raw("planned", b"false")
            .text("certainty", "unknown");
        m.object("severity", |m| {
            m.text("label", "moderate").text("source", "derived");
        });
        m.raw("effects", b"[]");
    }

    /// The congestion a reading says there is, at its place and until its end.
    fn write_congestion(
        &self,
        m: &mut Members,
        reading: &Reading,
        at: &str,
        station: &Station,
        common: &Common,
    ) {
        let native = format!("{}:congestion", reading.site);
        let subtype =
            matches!(reading.los, Los::Queuing | Los::Stationary).then(|| reading.los.name());
        let feature = record_id("feature", &self.source.id, &reading.site);
        let site = |m: &mut Members| {
            m.text("class", "feature").text("id", &feature);
        };
        m.text("id", &record_id("situation", &self.source.id, &native));
        if let Some(subtype) = subtype {
            m.text("subtype", subtype);
        }
        m.object("validity", |m| {
            m.text("status", "active");
            // A year of more than four digits is no instant the model takes.
            if at.starts_with(|c: char| c.is_ascii_digit()) {
                m.text("start", at);
            }
        });
        m.object("details", |m| {
            m.text("kind", "congestion").count("v", 1);
            m.text("los", reading.los.name());
            m.object("derivedFrom", site);
            if reading.free_flow_kph.is_some() {
                m.text("freeFlowSource", "native");
            }
        });
        m.list("externalIds", [&native], |out, native| {
            write::object(out, |m| {
                m.text("scheme", "datex:record").text("id", native);
            });
        });
        m.object("location", |m| {
            Place::of(reading, self.site(reading)).write(m);
            m.text("geometryOrigin", "source")
                .text("fuzziness", "exact");
            if let Some(country) = &self.source.country {
                m.object("admin", |m| {
                    m.text("country", country);
                });
            }
            // The situations of a site read twice are one record, with one direction.
            let congested = station.readings.iter().map(|at| &self.readings.list[*at]);
            let congested = congested.filter(|reading| reading.los.is_congested());
            if let Some(bearing) = congested
                .filter_map(|reading| self.bearing(reading))
                .next_back()
            {
                Self::write_direction(m, bearing);
            }
        });
        m.object("provenance", |m| {
            m.text("origin", "derived")
                .text("sourceId", &self.source.id);
            m.text("sourceFormat", FORMAT)
                .text("accessMode", &self.source.access_mode);
            m.text("recordId", &native);
            m.object("derivedFrom", |m| {
                m.list("records", [()], |out, ()| write::object(out, site));
                m.text("method", "los_threshold").text("version", "1");
            });
            m.raw("attribution", &common.attribution);
            m.raw("privacy", b"{\"class\":\"authoritative\"}");
        });
        m.object("freshness", |m| {
            m.text("fetchedAt", &common.fetched_at);
            let until = self.poll.fetched_at + CONGESTION_LIFETIME_MS;
            m.text("expiresAt", &iso(until).unwrap_or_default());
        });
    }
}

/// One observation of a reading, before it is written.
struct Said {
    digest: [u8; 32],
    key: Option<Key>,
    subject: Subject,
    /// The place of its time among the reading's.
    time: usize,
}
