//! The site table a measured document is joined to, and the bytes the host
//! keeps it as between polls. Only the artifact that wrote those reads them.

use std::collections::HashMap;

/// A property a stream reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Property {
    Speed,
    Volume,
    Occupancy,
}

impl Property {
    const ALL: [Property; 3] = [Property::Speed, Property::Volume, Property::Occupancy];

    pub fn name(self) -> &'static str {
        match self {
            Property::Speed => "traffic.speed",
            Property::Volume => "traffic.volume",
            Property::Occupancy => "traffic.occupancy",
        }
    }

    pub fn unit(self) -> &'static str {
        match self {
            Property::Speed => "km/h",
            Property::Volume => "1/h",
            Property::Occupancy => "%",
        }
    }

    /// A DATEX measured value type as the property it reports.
    pub fn of_value_type(value: &str) -> Option<Property> {
        match crate::js::trim(value).to_lowercase().as_str() {
            "trafficspeed" => Some(Property::Speed),
            "trafficflow" => Some(Property::Volume),
            "trafficconcentration" => Some(Property::Occupancy),
            _ => None,
        }
    }
}

/// The class of a stream that counts every vehicle.
pub const ANY_VEHICLE: &str = "any";

/// DATEX vehicle types as model vehicle classes. A type the model has no class
/// for, and a length band, stay unclassified: such a stream is neither all
/// vehicles nor a class.
const VEHICLE_CLASSES: [(&str, &str); 14] = [
    ("anyvehicle", ANY_VEHICLE),
    ("car", "car"),
    ("van", "van"),
    ("lorry", "truck"),
    ("heavylorry", "hgv"),
    ("heavygoodsvehicle", "hgv"),
    ("articulatedvehicle", "hgv"),
    ("bus", "bus"),
    ("motorcycle", "motorcycle"),
    ("moped", "moped"),
    ("bicycle", "bicycle"),
    ("caravan", "caravan"),
    ("trailer", "trailer"),
    ("agriculturalvehicle", "agricultural"),
];

pub fn vehicle_class(value: &str) -> Option<&'static str> {
    let value = crate::js::trim(value).to_lowercase();
    VEHICLE_CLASSES
        .iter()
        .find(|(datex, _)| *datex == value)
        .map(|(_, class)| *class)
}

const CARRIAGEWAYS: [(&str, &str); 5] = [
    ("mainCarriageway", "main"),
    ("entrySlipRoad", "entry"),
    ("exitSlipRoad", "exit"),
    ("connectingCarriageway", "connector"),
    ("slipRoad", "ramp"),
];

pub fn carriageway(value: &str) -> Option<&'static str> {
    CARRIAGEWAYS
        .iter()
        .find(|(datex, _)| *datex == value)
        .map(|(_, kind)| *kind)
}

const EQUIPMENT: [&str; 6] = ["loop", "radar", "anpr", "bluetooth", "camera", "probe"];

/// A free-text equipment description, in whatever language the publisher
/// writes, as the technology it names.
pub fn equipment(description: &str) -> Option<&'static str> {
    let text = description.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
    let starts_word = |word: &str| {
        let inside = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
        text.match_indices(word)
            .any(|(at, _)| at == 0 || !inside(text.as_bytes()[at - 1]))
    };
    let kinds: [bool; 6] = [
        ["lus", "loop", "schleife", "induct", "induktion"]
            .into_iter()
            .any(starts_word),
        has(&["radar"]),
        has(&["anpr", "kenteken", "license plate", "numberplate"]),
        has(&["bluetooth", "wifi"]),
        has(&["camera", "video", "kamera"]),
        has(&["fcd", "probe", "floating"]),
    ];
    kinds
        .iter()
        .position(|found| *found)
        .map(|at| EQUIPMENT[at])
}

/// `[lon, lat]`.
pub type Position = [f64; 2];

#[derive(Clone, Debug, PartialEq)]
pub enum Geometry {
    Point(Position),
    Line(Vec<Position>),
}

/// What the table says about one measured stream of a site.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Channel {
    /// The lane as the source numbers it.
    pub lane: Option<f64>,
    pub vehicle_class: Option<&'static str>,
    pub period_sec: Option<f64>,
    pub property: Option<Property>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Road {
    pub reference: Option<Box<str>>,
    pub carriageway: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Site {
    pub geometry: Geometry,
    pub road: Option<Road>,
    pub bearing: Option<f64>,
    /// The revision indexed measurements must name.
    pub version: Option<Box<str>>,
    pub name: Option<Box<str>>,
    pub name_lang: Option<Box<str>>,
    pub lane_count: Option<f64>,
    pub equipment: Option<&'static str>,
    /// By the index of the measured value, in the table's order.
    pub channels: Vec<(Key, Channel)>,
}

impl Site {
    pub fn at(geometry: Geometry) -> Site {
        Site {
            geometry,
            road: None,
            bearing: None,
            version: None,
            name: None,
            name_lang: None,
            lane_count: None,
            equipment: None,
            channels: Vec::new(),
        }
    }
}

/// A measured value's index, as a place in [`Keys`].
pub type Key = u32;

/// The indexes the sites of a table use, each held once.
#[derive(Debug, Default, PartialEq)]
pub struct Keys {
    pub list: Vec<Box<str>>,
    places: HashMap<Box<str>, Key>,
}

impl Keys {
    pub fn get(&self, index: &str) -> Option<Key> {
        self.places.get(index).copied()
    }

    pub fn add(&mut self, index: &str) -> Key {
        if let Some(key) = self.get(index) {
            return key;
        }
        let key = self.list.len() as Key;
        self.places.insert(index.into(), key);
        self.list.push(index.into());
        key
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct Table {
    pub keys: Keys,
    sites: Vec<(Box<str>, Site)>,
    places: HashMap<Box<str>, usize>,
}

impl Table {
    pub fn is_empty(&self) -> bool {
        self.sites.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<usize> {
        self.places.get(id).copied()
    }

    pub fn site(&self, at: usize) -> &Site {
        &self.sites[at].1
    }

    /// Adds a site; a later one of the same id replaces it.
    pub fn set(&mut self, id: &str, site: Site) {
        match self.places.get(id) {
            Some(at) => self.sites[*at].1 = site,
            None => {
                self.places.insert(id.into(), self.sites.len());
                self.sites.push((id.into(), site));
            }
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Encoder::default();
        // Sites repeat a few combinations of lane, class, period and property.
        let mut known: HashMap<[Option<u64>; 4], usize> = HashMap::new();
        out.length(self.keys.list.len());
        self.keys.list.iter().for_each(|key| out.text(key));
        out.length(self.sites.len());
        for (id, site) in &self.sites {
            out.text(id);
            match &site.geometry {
                Geometry::Point(point) => {
                    out.length(0);
                    out.position(point);
                }
                Geometry::Line(line) => {
                    out.length(line.len());
                    line.iter().for_each(|point| out.position(point));
                }
            }
            out.optional(site.road.as_ref(), |out, road| {
                out.optional(road.reference.as_deref(), Encoder::text);
                out.optional(road.carriageway, Encoder::text);
            });
            out.optional(site.bearing, Encoder::number);
            out.optional(site.version.as_deref(), Encoder::text);
            out.optional(site.name.as_deref(), Encoder::text);
            out.optional(site.name_lang.as_deref(), Encoder::text);
            out.optional(site.lane_count, Encoder::number);
            out.optional(site.equipment, Encoder::text);
            out.length(site.channels.len());
            for (key, channel) in &site.channels {
                out.length(*key as usize);
                let class = |name| VEHICLE_CLASSES.iter().position(|(_, class)| *class == name);
                let combination = [
                    channel.lane.map(f64::to_bits),
                    channel.vehicle_class.and_then(class).map(|at| at as u64),
                    channel.period_sec.map(f64::to_bits),
                    channel.property.map(|property| property as u64),
                ];
                let next = known.len();
                let at = *known.entry(combination).or_insert(next);
                out.length(at);
                if at == next {
                    for part in combination {
                        out.optional(part, |out, bits| out.0.extend(bits.to_le_bytes()));
                    }
                }
            }
        }
        out.0
    }

    pub fn decode(bytes: &[u8]) -> Option<Table> {
        let mut from = Reader(bytes);
        let mut table = Table::default();
        let mut known: Vec<Channel> = Vec::new();
        for _ in 0..from.length()? {
            table.keys.add(from.text()?);
        }
        for _ in 0..from.length()? {
            let id = from.text()?;
            let geometry = match from.length()? {
                0 => Geometry::Point(from.position()?),
                count => {
                    Geometry::Line((0..count).map(|_| from.position()).collect::<Option<_>>()?)
                }
            };
            let mut site = Site::at(geometry);
            site.road = from.optional(|from| {
                Some(Road {
                    reference: from.optional(|from| Some(from.text()?.into()))?,
                    carriageway: from.optional(|from| {
                        let kind = from.text()?;
                        CARRIAGEWAYS
                            .iter()
                            .map(|(_, known)| *known)
                            .find(|known| *known == kind)
                    })?,
                })
            })?;
            site.bearing = from.optional(Reader::number)?;
            site.version = from.optional(|from| Some(from.text()?.into()))?;
            site.name = from.optional(|from| Some(from.text()?.into()))?;
            site.name_lang = from.optional(|from| Some(from.text()?.into()))?;
            site.lane_count = from.optional(Reader::number)?;
            site.equipment = from.optional(|from| {
                let kind = from.text()?;
                EQUIPMENT.into_iter().find(|known| *known == kind)
            })?;
            for _ in 0..from.length()? {
                let key = from.length()?;
                table.keys.list.get(key)?;
                let at = from.length()?;
                if at == known.len() {
                    let mut part = || from.optional(|from| Some(u64::from_le_bytes(from.eight()?)));
                    let (lane, class, period, property) = (part()?, part()?, part()?, part()?);
                    let class = class.map(|at| VEHICLE_CLASSES.get(at as usize));
                    let property = property.map(|at| Property::ALL.get(at as usize));
                    known.push(Channel {
                        lane: lane.map(f64::from_bits),
                        vehicle_class: match class {
                            None => None,
                            Some(class) => Some(class?.1),
                        },
                        period_sec: period.map(f64::from_bits),
                        property: match property {
                            None => None,
                            Some(property) => Some(*property?),
                        },
                    });
                }
                site.channels.push((key as Key, *known.get(at)?));
            }
            table.set(id, site);
        }
        from.0.is_empty().then_some(table)
    }
}

#[derive(Default)]
struct Encoder(Vec<u8>);

impl Encoder {
    fn length(&mut self, mut length: usize) {
        while length > 0x7f {
            self.0.push((length & 0x7f) as u8 | 0x80);
            length >>= 7;
        }
        self.0.push(length as u8);
    }

    fn text(&mut self, text: &str) {
        self.length(text.len());
        self.0.extend_from_slice(text.as_bytes());
    }

    fn number(&mut self, value: f64) {
        self.0.extend(value.to_le_bytes());
    }

    fn position(&mut self, position: &Position) {
        position.iter().for_each(|value| self.number(*value));
    }

    fn optional<T>(&mut self, value: Option<T>, write: impl FnOnce(&mut Encoder, T)) {
        self.0.push(u8::from(value.is_some()));
        if let Some(value) = value {
            write(self, value);
        }
    }
}

/// Reads what [`Encoder`] wrote; none once anything is not as it writes it.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(count)?;
        self.0 = rest;
        Some(taken)
    }

    fn eight(&mut self) -> Option<[u8; 8]> {
        self.take(8)?.try_into().ok()
    }

    fn length(&mut self) -> Option<usize> {
        let mut length = 0;
        for shift in (0..usize::BITS - 7).step_by(7) {
            let byte = *self.take(1)?.first()?;
            length |= usize::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Some(length);
            }
        }
        None
    }

    fn text(&mut self) -> Option<&'a str> {
        let length = self.length()?;
        std::str::from_utf8(self.take(length)?).ok()
    }

    fn number(&mut self) -> Option<f64> {
        self.eight().map(f64::from_le_bytes)
    }

    fn position(&mut self) -> Option<Position> {
        Some([self.number()?, self.number()?])
    }

    fn optional<T>(&mut self, read: impl FnOnce(&mut Self) -> Option<T>) -> Option<Option<T>> {
        match self.take(1)?.first()? {
            0 => Some(None),
            1 => read(self).map(Some),
            _ => None,
        }
    }
}

/// `lat lon` pairs as positions; a pair that is not two finite numbers is left out.
pub fn lat_lon_list(text: &str) -> impl Iterator<Item = Position> {
    let mut numbers = crate::js::trim(text)
        .split(crate::js::is_space)
        .filter(|part| !part.is_empty())
        .map(crate::js::number);
    std::iter::from_fn(move || Some([numbers.next()?, numbers.next()?]))
        .filter(|[lat, lon]| lat.is_finite() && lon.is_finite())
        .map(|[lat, lon]| [lon, lat])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> Table {
        let channel = Channel {
            lane: Some(2.0),
            vehicle_class: Some("hgv"),
            period_sec: Some(60.0),
            property: Some(Property::Volume),
        };
        let mut table = Table::default();
        let mut full = Site::at(Geometry::Point([5.1, 52.0]));
        full.road = Some(Road {
            reference: Some("A2".into()),
            carriageway: Some("exit"),
        });
        full.bearing = Some(12.5);
        full.version = Some("3".into());
        full.name = Some("Zürich".into());
        full.name_lang = Some("de".into());
        full.lane_count = Some(3.0);
        full.equipment = Some("loop");
        let [one, two, other] = ["1", "2", "x"].map(|index| table.keys.add(index));
        full.channels = vec![(one, channel), (two, Channel::default()), (other, channel)];
        table.set("a", full);
        table.set("b", Site::at(Geometry::Line(vec![[1.0, 2.0], [3.0, 4.0]])));
        table
    }

    #[test]
    fn reads_back_what_it_writes() {
        assert_eq!(Table::decode(&table().encode()), Some(table()));
    }

    #[test]
    fn refuses_bytes_cut_anywhere() {
        let bytes = table().encode();
        assert!((0..bytes.len()).all(|end| Table::decode(&bytes[..end]).is_none()));
        assert!(Table::decode(&[bytes, vec![0]].concat()).is_none());
    }

    #[test]
    fn names_equipment_by_whole_words_where_they_need_it() {
        assert_eq!(equipment("Induktionsschleife"), Some("loop"));
        assert_eq!(equipment("closed loop"), Some("loop"));
        assert_eq!(equipment("plus"), None);
        assert_eq!(equipment("Videokamera"), Some("camera"));
    }
}
