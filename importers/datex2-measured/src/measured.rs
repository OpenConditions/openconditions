//! Reads a DATEX II MeasuredDataPublication as it streams past: every site
//! measurement in turn, with only its values held until the site closes.
//!
//! Every indexed `measuredValue` (v1, v2) or `physicalQuantity` (v3) counts:
//! speeds, flow rates and occupancies, each a channel with the lane, vehicle
//! class and period the site table states for its index. A site's speed is the
//! mean of its speeds by the vehicles behind them, its volume the sum of the
//! flows of all vehicles, its occupancy a mean.

use oc_importer_protocol::service::Skips;

use crate::js::{leading_integer, number, trim};
use crate::names::{Name, local};
use crate::publication::{Namespaces, Vocabulary};
use crate::table::{ANY_VEHICLE, Channel, Key, Keys, Position, Property, Table, lat_lon_list};
use crate::xml::{Attributes, Handler};

/// Upper plausibility bound for a speed in km/h: at or above it is a sensor
/// or feed fault, never a vehicle.
const ABSURD_SPEED_KPH: f64 = 250.0;

/// The `BasicData` types whose values a reading carries.
const READ_BASIC_DATA: [&str; 4] = [
    "TrafficSpeed",
    "TrafficFlow",
    "TrafficConcentration",
    "TrafficStatus",
];

/// Countries that drive on the left, of those whose feeds number lanes. A
/// DATEX lane counted from the verge is then already counted from the left.
const LEFT_HAND_TRAFFIC: [&str; 10] = ["GB", "IE", "HK", "SG", "AU", "NZ", "JP", "IN", "ZA", "MY"];

/// Where in its measurement period a time lies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimePosition {
    Start,
    Middle,
    End,
}

/// A level of service.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Los {
    FreeFlow,
    Heavy,
    Queuing,
    Stationary,
    Blocked,
    Unknown,
}

impl Los {
    pub fn name(self) -> &'static str {
        match self {
            Los::FreeFlow => "free_flow",
            Los::Heavy => "heavy",
            Los::Queuing => "queuing",
            Los::Stationary => "stationary",
            Los::Blocked => "blocked",
            Los::Unknown => "unknown",
        }
    }

    /// Whether a site at this level is congested.
    pub fn is_congested(self) -> bool {
        matches!(self, Los::Queuing | Los::Stationary | Los::Blocked)
    }

    /// A DATEX traffic status token.
    fn of_status(status: &str) -> Los {
        match trim(&status.to_lowercase()) {
            "freeflow" | "free_flow" | "normaltraffic" => Los::FreeFlow,
            "heavy" | "heavy_traffic" | "slowtraffic" | "slow" => Los::Heavy,
            "queuing" | "congested" => Los::Queuing,
            "stationary" | "standstill" => Los::Stationary,
            "blocked" | "impossible" => Los::Blocked,
            _ => Los::Unknown,
        }
    }

    /// The level of a speed against its free flow.
    fn of_ratio(ratio: f64) -> Los {
        if ratio >= 0.85 {
            Los::FreeFlow
        } else if ratio >= 0.5 {
            Los::Heavy
        } else if ratio >= 0.15 {
            Los::Queuing
        } else {
            Los::Stationary
        }
    }
}

/// What the feed's definition says about its measurements.
#[derive(Debug, Default)]
pub struct Conventions {
    pub drives_left: bool,
    pub lanes_from_left: bool,
    pub time_position: Option<TimePosition>,
}

impl Conventions {
    pub fn drives_left(country: Option<&str>) -> bool {
        country.is_some_and(|country| LEFT_HAND_TRAFFIC.contains(&country))
    }

    /// A source lane as the model's index, counted from the left. None when the
    /// source counts from the verge and nobody says how many lanes there are.
    fn lane_index(&self, lane: f64, lane_count: Option<f64>) -> Option<f64> {
        if lane.fract() != 0.0 || lane < 1.0 {
            return None;
        }
        if self.lanes_from_left || self.drives_left {
            return Some(lane);
        }
        lane_count
            .filter(|count| lane <= *count)
            .map(|count| count + 1.0 - lane)
    }
}

/// A stream within a site.
#[derive(Clone, Copy, Debug)]
pub struct Spec {
    pub key: Key,
    pub property: Property,
    pub lane: Option<f64>,
    pub vehicle_class: Option<&'static str>,
}

/// One value of one stream.
#[derive(Clone, Copy, Debug)]
pub struct Value {
    pub key: Key,
    pub property: Property,
    pub value: f64,
    pub period_sec: Option<f64>,
    pub sample_count: Option<f64>,
}

/// What the document says about one site.
#[derive(Debug)]
pub struct Reading {
    pub site: Box<str>,
    /// The site's place in the table, when that has it.
    pub known: Option<usize>,
    /// The line the measurement itself is placed by, ahead of the table's.
    pub line: Option<Vec<Position>>,
    pub at: Option<Box<str>>,
    pub time_position: Option<TimePosition>,
    pub period_sec: Option<f64>,
    pub speed_kph: Option<f64>,
    pub sample_count: Option<f64>,
    pub los: Los,
    /// Whether `los` follows from the speeds instead of a stated status.
    pub los_derived: bool,
    pub free_flow_kph: Option<f64>,
    pub speed_ratio: Option<f64>,
    pub volume: Option<f64>,
    pub occupancy: Option<f64>,
    /// The site's streams, reporting or not, in [`Readings::specs`].
    pub specs: std::ops::Range<usize>,
    /// Their values, in [`Readings::values`].
    pub values: std::ops::Range<usize>,
}

/// The readings of one document, their parts side by side.
#[derive(Debug, Default)]
pub struct Readings {
    pub list: Vec<Reading>,
    pub specs: Vec<Spec>,
    pub values: Vec<Value>,
    /// The indexes the table does not have, numbered on from its own.
    keys: Keys,
}

impl Readings {
    /// An index as the document writes it.
    pub fn index<'a>(&'a self, key: Key, table: &'a Table) -> &'a str {
        let own = &table.keys.list;
        own.get(key as usize)
            .unwrap_or_else(|| &self.keys.list[key as usize - own.len()])
    }
}

/// The leaf whose text is being taken.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Leaf {
    Speed,
    /// The speed as `averageVehicleSpeed`'s own text, as DATEX v1 has it.
    DirectSpeed,
    FreeFlow,
    FlowRate,
    /// The rate as `vehicleFlow`'s own text, as DATEX v1 has it.
    DirectFlow,
    Occupancy,
    Period,
    TrafficStatus,
    TimeDefault,
    TimeValue,
    TimeMeaning,
    ObservationTime,
    DataError,
    PosList,
    SiteReference,
}

/// One indexed value of the open site.
struct Measured {
    key: Key,
    speed: Option<f64>,
    /// The vehicles behind the speed, when the feed counts them.
    count: Option<f64>,
    speed_error: bool,
    flow: Option<f64>,
    flow_error: bool,
    occupancy: Option<f64>,
    occupancy_error: bool,
    period_sec: Option<f64>,
    /// The streams the index carries, whether or not their value counts now.
    streams: Vec<Property>,
    /// Whether it is of a type the reading has no place for.
    unread: bool,
}

#[derive(Default)]
struct OpenSite {
    id: Option<Box<str>>,
    version: Option<Box<str>>,
    time_default: Option<Box<str>>,
    time_position: Option<TimePosition>,
    observed_at: Option<Box<str>>,
    traffic_status: Option<Box<str>>,
    free_flow_kph: Option<f64>,
    line: Vec<Position>,
    values: Vec<Measured>,
}

pub struct MeasuredData<'t> {
    table: &'t Table,
    conventions: Conventions,
    pub readings: Readings,
    pub skips: Skips,
    /// Whether the table lacks a site that only it could place, or has another revision.
    pub outdated: bool,
    /// Whether the document ever had the publication, however few records it held.
    pub saw_publication: bool,
    /// Its sites are of another vocabulary than DATEX II's. One may have no namespace at all.
    pub foreign: bool,
    namespaces: Namespaces,
    /// Its model version is one this reader was not written for: its sites are counted, not read.
    unsupported: bool,
    site: Option<OpenSite>,
    /// The value open, and the depth of the outer element that opened it.
    current: Option<usize>,
    current_depth: usize,
    ordinal: u32,
    leaf: Option<Leaf>,
    text: String,
    /// For each key, the last site with a value of it and where that stands.
    seen: Vec<(u64, usize)>,
    /// For each key, the last site the table declares it for and where that stands.
    declared: Vec<(u64, usize)>,
    /// The sites opened so far, which numbers them from 1.
    sites: u64,
    /// The sites that said something, whether or not it can be.
    said: usize,
}

fn plausible_speed(value: f64) -> Option<f64> {
    (0.0..ABSURD_SPEED_KPH).contains(&value).then_some(value)
}

fn not_negative(value: f64) -> Option<f64> {
    (value.is_finite() && value >= 0.0).then_some(value)
}

fn positive(value: f64) -> Option<f64> {
    (value.is_finite() && value > 0.0).then_some(value)
}

/// Whether a value of this property can be one.
fn plausible(property: Property, value: f64) -> bool {
    match property {
        Property::Speed => plausible_speed(value).is_some(),
        Property::Volume => not_negative(value).is_some(),
        Property::Occupancy => (0.0..=100.0).contains(&value),
    }
}

impl<'t> MeasuredData<'t> {
    pub fn new(table: &'t Table, conventions: Conventions) -> MeasuredData<'t> {
        MeasuredData {
            table,
            conventions,
            readings: Readings::default(),
            skips: Skips::default(),
            outdated: false,
            saw_publication: false,
            foreign: false,
            namespaces: Namespaces::default(),
            unsupported: false,
            site: None,
            current: None,
            current_depth: 0,
            ordinal: 0,
            leaf: None,
            text: String::new(),
            seen: vec![(0, 0); table.keys.list.len()],
            declared: vec![(0, 0); table.keys.list.len()],
            sites: 0,
            said: 0,
        }
    }

    fn take(&mut self, leaf: Leaf) {
        self.leaf = Some(leaf);
        self.text.clear();
    }

    /// The open site's value of an index; a repeated index is the same value.
    fn value_of(&mut self, index: &str) -> usize {
        let key = self.table.keys.get(index).unwrap_or_else(|| {
            let own = self.table.keys.list.len() as Key;
            own + self.readings.keys.add(index)
        });
        if self.seen.len() <= key as usize {
            self.seen.resize(key as usize + 1, (0, 0));
        }
        let values = &mut self.site.get_or_insert_default().values;
        let seen = &mut self.seen[key as usize];
        if seen.0 != self.sites {
            *seen = (self.sites, values.len());
            values.push(Measured {
                key,
                speed: None,
                count: None,
                speed_error: false,
                flow: None,
                flow_error: false,
                occupancy: None,
                occupancy_error: false,
                period_sec: None,
                streams: Vec::new(),
                unread: false,
            });
        }
        seen.1
    }

    fn open_value(&mut self) -> Option<&mut Measured> {
        self.site.as_mut()?.values.get_mut(self.current?)
    }

    /// Notes that the open value carries a stream of `property`.
    fn carries(&mut self, property: Property) {
        if let Some(value) = self.open_value()
            && !value.streams.contains(&property)
        {
            value.streams.push(property);
        }
    }

    /// One site closed: a reading, or the reason there is none.
    fn finish(&mut self, site: OpenSite) {
        if self.unsupported {
            self.skips.add("unsupported_version", 1);
            return;
        }
        let known = site.id.as_deref().and_then(|id| self.table.get(id));
        let meta = known.map(|at| self.table.site(at));
        // V3 keeps the table version at "latest" and revises single sites. An
        // index can change meaning between revisions, so a site the table holds
        // in another revision has no place.
        let stale = meta.is_some_and(|m| m.version.is_some() && m.version != site.version);
        let line = (site.line.len() >= 2).then_some(site.line);
        if stale || (line.is_none() && meta.is_none()) {
            self.skips.add("no_geometry", 1);
            self.outdated |= site.id.is_some() && !self.table.is_empty();
            return;
        }
        let (first_spec, first_value) = (self.readings.specs.len(), self.readings.values.len());
        let channels = meta.map_or(&[][..], |meta| &meta.channels);
        for (at, (key, _)) in channels.iter().enumerate() {
            self.declared[*key as usize] = (self.sites, at);
        }
        let declared_of = |key: Key| match self.declared.get(key as usize) {
            Some((site, at)) if *site == self.sites => Some(&channels[*at].1),
            _ => None,
        };
        let lane_count = meta.and_then(|meta| meta.lane_count);
        let spec = |key, declared: Option<&Channel>, property| {
            let declared = declared.copied().unwrap_or_default();
            Spec {
                key,
                property: declared.property.unwrap_or(property),
                lane: declared
                    .lane
                    .and_then(|n| self.conventions.lane_index(n, lane_count)),
                vehicle_class: declared.vehicle_class,
            }
        };
        let (mut speeds, mut flows, mut occupancies) = (Speeds::default(), Vec::new(), Vec::new());
        let mut period = Period::None;
        let mut value_specs = Vec::new();
        let mut stated_values = 0;
        for value in &site.values {
            let declared = declared_of(value.key);
            let period_sec = declared
                .and_then(|channel| channel.period_sec)
                .or(value.period_sec);
            let mut add = |property, amount, sample_count| {
                let spec = spec(value.key, declared, property);
                stated_values += 1;
                // The table can call a value something it cannot be.
                if plausible(spec.property, amount) {
                    self.readings.values.push(Value {
                        key: value.key,
                        property: spec.property,
                        value: amount,
                        period_sec,
                        sample_count,
                    });
                    value_specs.push(spec);
                }
                period = period.with(period_sec);
                spec
            };
            // A stated count of none is no vehicle this interval; an absent one says nothing.
            if let Some(speed) = value.speed
                && !value.speed_error
                && value.count.is_none_or(|count| count > 0.0)
            {
                let spec = add(Property::Speed, speed, value.count);
                speeds.add(speed, value.count, spec.vehicle_class == Some(ANY_VEHICLE));
            }
            if let Some(flow) = value.flow
                && !value.flow_error
            {
                let spec = add(Property::Volume, flow, None);
                flows.push((flow, spec.vehicle_class));
            }
            if let Some(occupancy) = value.occupancy
                && !value.occupancy_error
            {
                add(Property::Occupancy, occupancy, None);
                occupancies.push(occupancy);
            }
        }

        for (key, channel) in channels {
            if let Some(property) = channel.property {
                self.readings
                    .specs
                    .push(spec(*key, Some(channel), property));
            }
        }
        // A site of one stream says it all itself. Otherwise every stream the
        // document carries is a channel, also one without a value now: the
        // site stays the same feature from poll to poll.
        let keep = self.readings.specs.len() > first_spec || site.values.len() > 1;
        if keep {
            for value in &site.values {
                let declared = declared_of(value.key);
                let streams = value.streams.iter();
                let specs = streams.map(|property| spec(value.key, declared, *property));
                self.readings.specs.extend(specs);
            }
            self.readings.specs.extend(value_specs);
        } else {
            self.readings.values.truncate(first_value);
        }

        let status = site.traffic_status.as_deref();
        let stated = status.map_or(Los::Unknown, Los::of_status);
        // What was averaged or added up can be a glitch although no part of it was
        // one. It says nothing of the site, nor does what it would be compared with.
        let (speed, volume, occupancy) =
            (speeds.of_site(), volume_of_site(&flows), mean(&occupancies));
        let said = speed.is_some()
            || stated != Los::Unknown
            || volume.is_some()
            || occupancy.is_some()
            || (keep && stated_values > 0);
        let kept = speed.filter(|(speed, _)| plausible(Property::Speed, *speed));
        let speed_kph = kept.map(|(speed, _)| speed);
        let free_flow_kph = site
            .free_flow_kph
            .and_then(plausible_speed)
            .filter(|_| speed.is_some() == kept.is_some());
        let speed_ratio = match (speed_kph, free_flow_kph) {
            (Some(speed), Some(free_flow)) => Some(speed / free_flow),
            _ => None,
        };
        let los_derived = stated == Los::Unknown && speed_ratio.is_some();
        let time_position = match site.time_default {
            Some(_) => site.time_position.or(self.conventions.time_position),
            None => None,
        };
        let position = self.said;
        self.said += usize::from(said);
        let reading = Reading {
            site: site
                .id
                .unwrap_or_else(|| format!("site-{}", position + 1).into()),
            known,
            line,
            at: site.time_default.or(site.observed_at),
            time_position,
            period_sec: match period {
                Period::One(period) => period,
                _ => None,
            },
            speed_kph,
            sample_count: kept.and_then(|(_, count)| count),
            los: speed_ratio
                .filter(|_| los_derived)
                .map_or(stated, Los::of_ratio),
            los_derived,
            free_flow_kph,
            speed_ratio,
            volume: volume.filter(|volume| plausible(Property::Volume, *volume)),
            occupancy: occupancy.filter(|share| plausible(Property::Occupancy, *share)),
            specs: first_spec..self.readings.specs.len(),
            values: first_value..self.readings.values.len(),
        };
        let unread = site.values.iter().filter(|value| value.unread).count() as u64;
        let unread_status = status.is_some_and(|status| {
            stated == Los::Unknown && trim(&status.to_lowercase()) != "unknown"
        });
        let says_something = reading.speed_kph.is_some()
            || reading.los != Los::Unknown
            || reading.volume.is_some()
            || reading.occupancy.is_some()
            || !reading.values.is_empty();
        if said {
            self.skips
                .add("unknown_value", unread + u64::from(unread_status));
        }
        if says_something {
            self.readings.list.push(reading);
            return;
        }
        self.readings.specs.truncate(first_spec);
        self.readings.values.truncate(first_value);
        if unread > 0 && !said {
            self.skips.add("unknown_type", 1);
        } else if said || unread_status {
            self.skips.add("malformed", 1);
        }
    }

    /// Puts the text of the element that closed where it belongs.
    fn put(&mut self, own: Name, path: &[Name]) {
        let leaf = self.leaf;
        let parent = path.len().checked_sub(2).map(|at| path[at]);
        match own {
            Name::Speed => {
                let value = number(&self.text);
                if leaf == Some(Leaf::Speed) {
                    // A negative speed stands for none. A genuine 0 is kept:
                    // the count of its vehicles decides whether it says anything.
                    if let Some(open) = self.open_value() {
                        open.speed = plausible_speed(value);
                    }
                } else if leaf == Some(Leaf::FreeFlow)
                    && let Some(site) = &mut self.site
                {
                    site.free_flow_kph = site.free_flow_kph.or(positive(value));
                }
                self.leaf = None;
            }
            Name::AverageVehicleSpeed => {
                let value = number(&self.text);
                if leaf == Some(Leaf::DirectSpeed) {
                    if let Some(open) = self.open_value()
                        && open.speed.is_none()
                    {
                        open.speed = plausible_speed(value);
                    }
                    self.leaf = None;
                }
            }
            Name::VehicleFlowRate => {
                let value = number(&self.text);
                if let (Some(rate), Some(open)) = (not_negative(value), self.open_value()) {
                    open.flow = Some(rate);
                }
                self.leaf = None;
            }
            Name::VehicleFlow => {
                let value = number(&self.text);
                if leaf == Some(Leaf::DirectFlow) {
                    if let Some(open) = self.open_value() {
                        open.flow = open.flow.or(not_negative(value));
                    }
                    self.leaf = None;
                }
            }
            Name::Percentage => {
                let value = number(&self.text);
                if leaf == Some(Leaf::Occupancy)
                    && (0.0..=100.0).contains(&value)
                    && let Some(open) = self.open_value()
                {
                    open.occupancy = Some(value);
                }
                self.leaf = None;
            }
            Name::MeasurementOrCalculationPeriod => {
                let value = number(&self.text);
                if let (Some(period), Some(open)) = (positive(value), self.open_value()) {
                    open.period_sec = Some(period);
                }
                self.leaf = None;
            }
            Name::DataError => {
                if matches!(trim(&self.text), "true" | "1")
                    && let Some(open) = self.open_value()
                {
                    match parent {
                        Some(Name::VehicleFlow) => open.flow_error = true,
                        Some(Name::Occupancy) => open.occupancy_error = true,
                        Some(Name::AverageVehicleSpeed) => open.speed_error = true,
                        _ => {}
                    }
                }
                self.leaf = None;
            }
            _ => self.put_site(own, leaf),
        }
    }

    /// As [`Self::put`], for what belongs to the site and not to one value.
    fn put_site(&mut self, own: Name, leaf: Option<Leaf>) {
        let Some(site) = &mut self.site else { return };
        let text = trim(&self.text);
        match own {
            Name::MeasurementSiteReference if leaf == Some(Leaf::SiteReference) => {
                if site.id.is_none() && !text.is_empty() {
                    site.id = Some(text.into());
                }
            }
            Name::TrafficStatus | Name::TrafficStatusValue => {
                if site.traffic_status.is_none() && !text.is_empty() {
                    site.traffic_status = Some(text.into());
                }
            }
            Name::MeasurementTimeDefault | Name::TimeValue
                if matches!(leaf, Some(Leaf::TimeDefault | Leaf::TimeValue)) =>
            {
                site.time_default = Some(text.into());
            }
            Name::TimeMeaning if leaf == Some(Leaf::TimeMeaning) => {
                site.time_position = match text {
                    "beginTime" => Some(TimePosition::Start),
                    "middleTime" => Some(TimePosition::Middle),
                    "endTime" => Some(TimePosition::End),
                    _ => None,
                };
            }
            Name::ObservationTime => site.observed_at = Some(text.into()),
            Name::PosList => site.line.extend(lat_lon_list(&self.text)),
            _ => return,
        }
        self.leaf = None;
    }
}

/// The periods of a site's values: one they agree on, or none to speak of.
#[derive(Clone, Copy)]
enum Period {
    None,
    One(Option<f64>),
    Several,
}

impl Period {
    fn with(self, period: Option<f64>) -> Period {
        match self {
            Period::None => Period::One(period),
            Period::One(known) if known == period => self,
            _ => Period::Several,
        }
    }
}

/// The speed streams of a site, all of them and those that count every vehicle.
#[derive(Default)]
struct Speeds {
    every: Vec<(f64, Option<f64>)>,
    any_vehicle: Vec<(f64, Option<f64>)>,
}

impl Speeds {
    fn add(&mut self, speed: f64, count: Option<f64>, any_vehicle: bool) {
        self.every.push((speed, count));
        if any_vehicle {
            self.any_vehicle.push((speed, count));
        }
    }

    /// The mean by the vehicles behind each speed when every stream counts
    /// them, else the best supported stream. Streams of all vehicles stand for
    /// the site when it has any.
    fn of_site(&self) -> Option<(f64, Option<f64>)> {
        let used = if self.any_vehicle.is_empty() {
            &self.every
        } else {
            &self.any_vehicle
        };
        let counted: Option<Vec<(f64, f64)>> = used
            .iter()
            .map(|(speed, count)| Some((*speed, (*count)?)))
            .collect();
        if let Some(counted) = counted.filter(|counted| !counted.is_empty()) {
            let vehicles = counted.iter().fold(0.0, |sum, (_, count)| sum + count);
            let total = counted
                .iter()
                .fold(0.0, |sum, (speed, count)| sum + speed * count);
            return Some((total / vehicles, Some(vehicles)));
        }
        let support = |stream: &(f64, Option<f64>)| stream.1.unwrap_or(1.0);
        let best = used.iter().copied().reduce(|best, stream| {
            if support(&stream) > support(&best) {
                stream
            } else {
                best
            }
        });
        best.map(|(speed, _)| (speed, None))
    }
}

/// The sum of the flows of all vehicles, or of every class when none counts
/// them all, or the one flow there is. None when they cannot be told apart.
fn volume_of_site(flows: &[(f64, Option<&'static str>)]) -> Option<f64> {
    let any = |class: Option<&str>| class == Some(ANY_VEHICLE);
    let sum = |flows: &mut dyn Iterator<Item = f64>| flows.fold(0.0, |sum, rate| sum + rate);
    if flows.iter().any(|(_, class)| any(*class)) {
        return Some(sum(&mut flows
            .iter()
            .filter(|(_, class)| any(*class))
            .map(|(rate, _)| *rate)));
    }
    match flows {
        [] => None,
        [(rate, _)] => Some(*rate),
        _ if flows.iter().all(|(_, class)| class.is_some()) => {
            Some(sum(&mut flows.iter().map(|(rate, _)| *rate)))
        }
        _ => None,
    }
}

fn mean(values: &[f64]) -> Option<f64> {
    let sum = values.iter().fold(0.0, |sum, value| sum + value);
    (!values.is_empty()).then(|| sum / values.len() as f64)
}

impl Handler for MeasuredData<'_> {
    fn open(&mut self, path: &[Name], attributes: &Attributes) {
        let Some(&own) = path.last() else { return };
        self.namespaces.open(path.len(), attributes);
        if self.site.is_none()
            && let Some(version) = attributes.get("modelBaseVersion")
            && !matches!(leading_integer(version), Some(1..=3))
        {
            self.unsupported = true;
        }
        if own == Name::SiteMeasurements {
            self.saw_publication = true;
            self.foreign |= self.namespaces.of(attributes.element()) == Vocabulary::Foreign;
            self.site = Some(OpenSite::default());
            self.sites += 1;
            self.current = None;
            self.ordinal = 0;
            self.leaf = None;
            self.text.clear();
            return;
        }
        let Some(site) = &mut self.site else { return };
        // Only a v1 or v2 measurementTimeDefault is the time itself. One with
        // children (v3) has it in timeValue, beside a timeMeaning and a period.
        if self.leaf == Some(Leaf::TimeDefault) {
            self.leaf = None;
            self.text.clear();
        }
        let parent = path.len().checked_sub(2).map(|at| path[at]);
        match own {
            Name::MeasurementSiteReference => {
                // Some v1 feeds carry the id as text instead of an attribute.
                if let Some(version) = attributes.get("version") {
                    site.version = Some(version.into());
                }
                match attributes.get("id") {
                    Some(id) => {
                        site.id.get_or_insert_with(|| id.into());
                    }
                    None => self.take(Leaf::SiteReference),
                }
            }
            Name::MeasuredValue | Name::PhysicalQuantity => {
                if let Some(index) = attributes.get("index") {
                    self.current = Some(self.value_of(index));
                    self.current_depth = path.len();
                } else if self.current.is_none() {
                    self.ordinal += 1;
                    self.current = Some(self.value_of(&self.ordinal.to_string()));
                    self.current_depth = path.len();
                }
            }
            Name::BasicData | Name::BasicDataValue => {
                let typed = attributes
                    .iter()
                    .find(|(n, _)| *n != "type" && local(n) == "type");
                if typed.is_some_and(|(_, kind)| !READ_BASIC_DATA.contains(&local(kind)))
                    && let Some(value) = self.open_value()
                {
                    value.unread = true;
                }
            }
            Name::AverageVehicleSpeed => {
                if self.current.is_none() {
                    return;
                }
                self.carries(Property::Speed);
                let count = attributes.get("numberOfInputValuesUsed").map(number);
                if let Some(value) = self.open_value() {
                    value.count = count.map(|n| if n.is_nan() { 0.0 } else { n });
                    value.speed = None;
                    value.speed_error = false;
                }
                self.take(Leaf::DirectSpeed);
            }
            Name::Speed if parent == Some(Name::AverageVehicleSpeed) => self.take(Leaf::Speed),
            Name::Speed if parent == Some(Name::FreeFlowSpeed) => self.take(Leaf::FreeFlow),
            Name::VehicleFlow => {
                self.carries(Property::Volume);
                self.take(Leaf::DirectFlow);
            }
            Name::VehicleFlowRate => self.take(Leaf::FlowRate),
            Name::Occupancy => {
                if let Some(value) = self.open_value() {
                    value.occupancy = None;
                    value.occupancy_error = false;
                }
            }
            Name::Percentage if parent == Some(Name::Occupancy) => {
                self.carries(Property::Occupancy);
                self.take(Leaf::Occupancy);
            }
            Name::MeasurementOrCalculationPeriod => self.take(Leaf::Period),
            Name::DataError => self.take(Leaf::DataError),
            Name::TrafficStatus | Name::TrafficStatusValue => self.take(Leaf::TrafficStatus),
            Name::MeasurementTimeDefault => {
                site.time_default = Some("".into());
                site.time_position = None;
                self.take(Leaf::TimeDefault);
            }
            // The time of a single value has both as well.
            Name::TimeValue if parent == Some(Name::MeasurementTimeDefault) => {
                self.take(Leaf::TimeValue);
            }
            Name::TimeMeaning if parent == Some(Name::MeasurementTimeDefault) => {
                self.take(Leaf::TimeMeaning);
            }
            Name::ObservationTime => self.take(Leaf::ObservationTime),
            Name::PosList => self.take(Leaf::PosList),
            _ => {}
        }
    }

    fn wants_text(&self) -> bool {
        self.leaf.is_some()
    }

    fn text(&mut self, text: &str) {
        self.text.push_str(text);
    }

    fn close(&mut self, path: &[Name]) {
        self.namespaces.close(path.len());
        let Some(&own) = path.last() else { return };
        match own {
            Name::MeasuredValue | Name::PhysicalQuantity => {
                if path.len() == self.current_depth {
                    self.current = None;
                    self.current_depth = 0;
                }
            }
            Name::SiteMeasurements => {
                if let Some(site) = self.site.take() {
                    self.finish(site);
                }
                self.current = None;
                self.leaf = None;
            }
            _ if self.site.is_some() => self.put(own, path),
            _ => {}
        }
    }
}
