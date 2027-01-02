//! Reads a DATEX II MeasurementSiteTablePublication, the registry a measured
//! document names its sites from: v1 and v2 `measurementSiteRecord`, v3
//! `measurementSite`. A line of positions places a site before a pair of end
//! points, and either before a display point. A site without any is left out.

use std::collections::HashMap;

use crate::js::{number, trim};
use crate::names::Name;
use crate::publication::Guard;
use crate::table::{
    self, Channel, Geometry, Key, Position, Property, Road, Site, Table, carriageway, lat_lon_list,
};
use crate::xml::{Attributes, Handler};

/// The leaf whose text is being taken.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Leaf {
    Latitude,
    Longitude,
    RoadNumber,
    Carriageway,
    Bearing,
    PosList,
    SiteName,
    Lanes,
    Equipment,
    Period,
    Lane,
    ValueType,
    VehicleType,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum End {
    First,
    Last,
}

/// A position whose parts arrive one by one, latitude and longitude.
#[derive(Default)]
struct Point {
    lat: Option<f64>,
    lon: Option<f64>,
}

impl Point {
    fn whole(&self) -> Option<Position> {
        Some([self.lon?, self.lat?])
    }
}

/// A bearing stated once, or alike every time.
#[derive(Clone, Copy, Default)]
enum Bearing {
    #[default]
    None,
    Stated(f64),
    Contradicted,
}

#[derive(Default)]
struct Record {
    id: Option<Box<str>>,
    version: Option<Box<str>>,
    road: Option<Road>,
    bearing: Bearing,
    display: Point,
    first: Point,
    last: Point,
    line: Vec<Position>,
    name: Option<Box<str>>,
    name_lang: Option<Box<str>>,
    lane_count: Option<f64>,
    equipment: Option<&'static str>,
    channels: Vec<(Key, Channel)>,
    /// Where each index stands in `channels`.
    places: HashMap<Key, usize>,
    /// The measured value whose characteristics are being read.
    characteristic: Option<(Key, Channel)>,
}

impl Record {
    fn geometry(&mut self) -> Option<Geometry> {
        if self.line.len() >= 2 {
            return Some(Geometry::Line(std::mem::take(&mut self.line)));
        }
        if let (Some(first), Some(last)) = (self.first.whole(), self.last.whole()) {
            return Some(Geometry::Line(vec![first, last]));
        }
        self.display.whole().map(Geometry::Point)
    }

    fn into_site(mut self) -> Option<(Box<str>, Site)> {
        let geometry = self.geometry()?;
        let mut site = Site::at(geometry);
        site.bearing = match (&site.geometry, self.bearing) {
            (Geometry::Point(_), Bearing::Stated(degrees)) => Some(degrees),
            _ => None,
        };
        site.road = self.road;
        site.version = self.version;
        site.name = self.name;
        site.name_lang = self.name_lang;
        site.lane_count = self.lane_count;
        site.equipment = self.equipment;
        site.channels = self.channels;
        Some((self.id?, site))
    }
}

/// The type of the publication a site table is.
const PUBLICATION: &str = "MeasurementSiteTablePublication";

#[derive(Default)]
pub struct SiteTable {
    table: Table,
    guard: Guard,
    record: Option<Record>,
    end: Option<End>,
    leaf: Option<Leaf>,
    name_lang: Option<Box<str>>,
    text: String,
}

impl SiteTable {
    /// The table of a document that was whole and well-formed; why it is none otherwise.
    pub fn into_table(self) -> Result<Table, String> {
        self.guard.finish(PUBLICATION)?;
        Ok(self.table)
    }

    fn take(&mut self, leaf: Leaf) {
        self.leaf = Some(leaf);
        self.text.clear();
    }

    /// Puts the text of the leaf that ended where it belongs.
    fn put(&mut self, leaf: Leaf, path: &[Name]) {
        let Some(record) = &mut self.record else {
            return;
        };
        let text = self.text.as_str();
        match leaf {
            Leaf::SiteName => {
                let name = trim(text);
                if !name.is_empty() && record.name.is_none() {
                    record.name = Some(name.into());
                    if self.name_lang.is_some() {
                        record.name_lang.clone_from(&self.name_lang);
                    }
                }
            }
            Leaf::Equipment => {
                if record.equipment.is_none() {
                    record.equipment = table::equipment(trim(text));
                }
            }
            Leaf::RoadNumber => {
                let reference = trim(text);
                if !reference.is_empty() {
                    record.road.get_or_insert_default().reference = Some(reference.into());
                }
            }
            Leaf::Carriageway => {
                if let Some(kind) = carriageway(trim(text)) {
                    record.road.get_or_insert_default().carriageway = Some(kind);
                }
            }
            Leaf::Bearing => {
                let degrees = number(text);
                let usable = (0.0..360.0).contains(&degrees);
                record.bearing = match record.bearing {
                    Bearing::None if usable => Bearing::Stated(degrees),
                    Bearing::Stated(known) if known == degrees => Bearing::Stated(degrees),
                    _ => Bearing::Contradicted,
                };
            }
            Leaf::Lanes => {
                let lanes = number(text);
                if lanes.fract() == 0.0 && lanes > 0.0 {
                    record.lane_count = Some(lanes);
                }
            }
            Leaf::PosList => record.line.extend(lat_lon_list(text)),
            Leaf::Period | Leaf::Lane | Leaf::ValueType | Leaf::VehicleType => {
                let Some((_, channel)) = &mut record.characteristic else {
                    return;
                };
                match leaf {
                    Leaf::Period => {
                        let seconds = number(text);
                        if seconds.is_finite() && seconds > 0.0 {
                            channel.period_sec = Some(seconds);
                        }
                    }
                    Leaf::Lane => channel.lane = lane_number(text).or(channel.lane),
                    Leaf::ValueType => {
                        channel.property = Property::of_value_type(text).or(channel.property);
                    }
                    _ => {
                        if channel.vehicle_class.is_none() {
                            channel.vehicle_class = table::vehicle_class(text);
                        }
                    }
                }
            }
            Leaf::Latitude | Leaf::Longitude => {
                let value = number(text);
                let shown = path.contains(&Name::LocationForDisplay)
                    || path.contains(&Name::PointCoordinates);
                let point = match self.end {
                    Some(End::First) => &mut record.first,
                    Some(End::Last) => &mut record.last,
                    None if shown => &mut record.display,
                    None => return,
                };
                if value.is_finite() {
                    let part = if leaf == Leaf::Latitude {
                        &mut point.lat
                    } else {
                        &mut point.lon
                    };
                    *part = Some(value);
                }
            }
        }
    }

    /// Which leaf an element of the open record is, if any.
    fn leaf_of(path: &[Name], indexed: bool) -> Option<Leaf> {
        let own = *path.last()?;
        let parent = path.len().checked_sub(2).map(|at| path[at]);
        let within = |name| path.contains(&name);
        let located = within(Name::MeasurementSiteLocation);
        match own {
            Name::Value if within(Name::MeasurementSiteName) => Some(Leaf::SiteName),
            Name::Value if within(Name::MeasurementEquipmentTypeUsed) => Some(Leaf::Equipment),
            Name::MeasurementSiteNumberOfLanes => Some(Leaf::Lanes),
            Name::Period if indexed => Some(Leaf::Period),
            Name::SpecificLane if indexed => Some(Leaf::Lane),
            Name::LaneNumber if indexed && within(Name::SpecificLane) => Some(Leaf::Lane),
            Name::SpecificMeasurementValueType if indexed => Some(Leaf::ValueType),
            Name::VehicleType if indexed && within(Name::SpecificVehicleCharacteristics) => {
                Some(Leaf::VehicleType)
            }
            Name::Bearing if located && parent == Some(Name::PointByCoordinates) => {
                Some(Leaf::Bearing)
            }
            Name::RoadNumber if located && parent == Some(Name::RoadInformation) => {
                Some(Leaf::RoadNumber)
            }
            Name::Carriageway if located && parent == Some(Name::Carriageway) => {
                Some(Leaf::Carriageway)
            }
            Name::PosList => Some(Leaf::PosList),
            Name::Latitude => Some(Leaf::Latitude),
            Name::Longitude => Some(Leaf::Longitude),
            _ => None,
        }
    }
}

/// A DATEX `laneN` as its number.
fn lane_number(text: &str) -> Option<f64> {
    let text = trim(text);
    let (word, digits) = text.split_at_checked(4)?;
    let lane = word.eq_ignore_ascii_case("lane") && !digits.is_empty();
    (lane && digits.bytes().all(|b| b.is_ascii_digit())).then(|| number(digits))
}

impl Handler for SiteTable {
    fn open(&mut self, path: &[Name], attributes: &Attributes) {
        let Some(&own) = path.last() else { return };
        let is_record = matches!(own, Name::MeasurementSiteRecord | Name::MeasurementSite);
        self.guard.open(path, attributes, PUBLICATION, is_record);
        if is_record {
            let mut record = Record {
                id: attributes.get("id").map(Into::into),
                ..Default::default()
            };
            if own == Name::MeasurementSite {
                let version = attributes
                    .get("version")
                    .map(trim)
                    .filter(|v| !v.is_empty());
                let Some(version) = version else {
                    // V3's indexed metadata is usable only with a verifiable revision.
                    self.record = None;
                    return;
                };
                record.version = Some(version.into());
            }
            self.record = Some(record);
            self.end = None;
            self.leaf = None;
            return;
        }
        let Some(record) = &mut self.record else {
            return;
        };
        if own == Name::MeasurementSpecificCharacteristics {
            if let Some(index) = attributes.get("index") {
                record.characteristic = Some((self.table.keys.add(index), Channel::default()));
            }
            return;
        }
        let indexed = record.characteristic.is_some();
        if let Some(leaf) = Self::leaf_of(path, indexed) {
            if leaf == Leaf::SiteName {
                self.name_lang = attributes.get("lang").map(Into::into);
            }
            self.take(leaf);
        } else if own == Name::LinearCoordinatesStartPoint {
            self.end = Some(End::First);
        } else if own == Name::LinearCoordinatesEndPoint {
            self.end = Some(End::Last);
        }
    }

    fn wants_text(&self) -> bool {
        self.leaf.is_some()
    }

    fn text(&mut self, text: &str) {
        self.text.push_str(text);
    }

    fn close(&mut self, path: &[Name]) {
        self.guard.close(path);
        let Some(&own) = path.last() else { return };
        if own == Name::MeasurementSpecificCharacteristics {
            // The outer element carries the index; the inner one of the same name closes first.
            let inner = path.len() > 1 && path[path.len() - 2] == own;
            if let (false, Some(record)) = (inner, &mut self.record)
                && let Some((index, channel)) = record.characteristic.take()
            {
                match record.places.get(&index) {
                    Some(at) => record.channels[*at].1 = channel,
                    None => {
                        record.places.insert(index, record.channels.len());
                        record.channels.push((index, channel));
                    }
                }
            }
        } else if let Some(leaf) = self.leaf.take() {
            self.put(leaf, path);
        }
        match own {
            Name::LinearCoordinatesStartPoint | Name::LinearCoordinatesEndPoint => self.end = None,
            Name::MeasurementSiteRecord | Name::MeasurementSite => {
                let Some(record) = self.record.take() else {
                    return;
                };
                if let Some((id, site)) = record.into_site() {
                    self.table.set(&id, site);
                }
                self.end = None;
                self.leaf = None;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use oc_importer_protocol::json::{self, Json};

    use super::*;
    use crate::xml::Scanner;

    /// The sites of a document; none where it is no reference.
    fn sites(document: &[u8], size: usize) -> Option<Vec<String>> {
        let mut scanner = Scanner::new(SiteTable::default());
        document.chunks(size).for_each(|part| scanner.write(part));
        scanner.close().ok()?;
        let table = scanner.handler.into_table().ok()?;
        let named = ["a", "b", "c"].into_iter();
        let found = named
            .filter(|id| table.get(id).is_some())
            .map(str::to_owned);
        (!table.is_empty()).then(|| found.collect())
    }

    #[test]
    fn takes_and_refuses_the_references_the_other_reader_does() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/roads/src/__tests__/fixtures/datex-references/cases.json"
        );
        let cases = json::parse(&std::fs::read(path).expect("the cases")).expect("JSON");
        let Json::List(cases) = cases else {
            panic!("a list of cases");
        };
        assert!(cases.len() > 20, "the cases are gone");
        for case in &cases {
            let Json::Object(case) = case else {
                panic!("a case is an object");
            };
            let about = case.text("about").expect("what it is");
            let document = case.text("document").expect("a document").as_bytes();
            let expected = match case.get("sites") {
                Some(Json::List(ids)) => Some(ids.iter().map(|id| match id {
                    Json::Text(id) => id.clone(),
                    _ => panic!("an id is text"),
                })),
                _ => None,
            };
            let expected = expected.map(Iterator::collect::<Vec<_>>);
            for size in [document.len().max(1), 1, 7] {
                assert_eq!(sites(document, size), expected, "{about}");
            }
        }
    }
}
