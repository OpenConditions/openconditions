//! Reads the French national road counting-station reference, a CSV whose
//! stations have a start and an end in Lambert-93.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use crate::js::{number, trim};
use crate::table::{Geometry, Position, Site, Table};

/// Every data row lacks one of the header's columns, so cells are found from
/// the row's end: the lane count, two positions and a code nobody reads.
const LEAST_CELLS: usize = 6;

pub fn stations(text: &str) -> Table {
    let mut table = Table::default();
    let mut lines = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line));
    let header = lines.next().unwrap_or_default().to_lowercase();
    if !header.contains("code_pme") {
        return table;
    }
    let grid = Lambert93::new();
    for row in lines {
        let cells: Vec<&str> = row.split(';').collect();
        let id = trim(cells[0]);
        if cells.len() < LEAST_CELLS || id.is_empty() {
            continue;
        }
        let cell = |back: usize| Some(number(cells[cells.len() - back])).filter(|n| n.is_finite());
        let (Some(x1), Some(y1), Some(x2), Some(y2)) = (cell(5), cell(4), cell(3), cell(2)) else {
            continue;
        };
        let line = vec![grid.position(x1, y1), grid.position(x2, y2)];
        if !line.iter().flatten().all(|value| value.is_finite()) {
            continue;
        }
        let mut site = Site::at(Geometry::Line(line));
        // 0 lanes means that none are stated.
        site.lane_count = cell(6).filter(|lanes| lanes.fract() == 0.0 && *lanes > 0.0);
        table.set(id, site);
    }
    table
}

/// RGF93 / Lambert-93 (EPSG:2154): a Lambert conformal conic on GRS80, whose
/// datum needs no shift to WGS84. The steps and constants are proj4's.
struct Lambert93 {
    eccentricity: f64,
    cone: f64,
    scale: f64,
    apex: f64,
}

const SEMI_MAJOR: f64 = 6_378_137.0;
const FLATTENING: f64 = 1.0 / 298.257_222_101;
const FALSE_EASTING: f64 = 700_000.0;
const FALSE_NORTHING: f64 = 6_600_000.0;
const DEGREE: f64 = 0.017_453_292_519_943_295;
const DEGREES: f64 = 57.295_779_513_082_32;
/// Slightly beyond half a turn, so an angle at the antimeridian keeps its sign.
const HALF_TURN: f64 = PI + 1e-11;
/// Steps per degree a position is rounded to, so that the last bit of a
/// platform's trigonometry never makes another record of it.
const STEPS_PER_DEGREE: f64 = 1e7;

impl Lambert93 {
    fn new() -> Lambert93 {
        let minor = (1.0 - FLATTENING) * SEMI_MAJOR;
        let eccentricity =
            ((SEMI_MAJOR * SEMI_MAJOR - minor * minor) / (SEMI_MAJOR * SEMI_MAJOR)).sqrt();
        let parallel = |lat: f64| {
            let con = eccentricity * lat.sin();
            let m = lat.cos() / (1.0 - con * con).sqrt();
            let t = (0.5 * (FRAC_PI_2 - lat)).tan()
                / ((1.0 - con) / (1.0 + con)).powf(0.5 * eccentricity);
            (m, t)
        };
        let (m1, t1) = parallel(49.0 * DEGREE);
        let (m2, t2) = parallel(44.0 * DEGREE);
        let (_, t0) = parallel(46.5 * DEGREE);
        let cone = (m1 / m2).ln() / (t1 / t2).ln();
        let scale = m1 / (cone * t1.powf(cone));
        Lambert93 {
            eccentricity,
            cone,
            scale,
            apex: SEMI_MAJOR * scale * t0.powf(cone),
        }
    }

    /// `[lon, lat]` in degrees; not a number where the grid ends.
    fn position(&self, x: f64, y: f64) -> Position {
        let x = x - FALSE_EASTING;
        let y = self.apex - (y - FALSE_NORTHING);
        let radius = (x * x + y * y).sqrt();
        let theta = if radius == 0.0 { 0.0 } else { x.atan2(y) };
        let ts = (radius / (SEMI_MAJOR * self.scale)).powf(1.0 / self.cone);
        let mut lat = FRAC_PI_2 - 2.0 * ts.atan();
        let mut settled = false;
        for _ in 0..16 {
            let con = self.eccentricity * lat.sin();
            let ratio = ((1.0 - con) / (1.0 + con)).powf(0.5 * self.eccentricity);
            let step = FRAC_PI_2 - 2.0 * (ts * ratio).atan() - lat;
            lat += step;
            if step.abs() <= 1e-10 {
                settled = true;
                break;
            }
        }
        if !settled {
            return [f64::NAN; 2];
        }
        let mut lon = theta / self.cone + 3.0 * DEGREE;
        if lon.abs() > HALF_TURN {
            lon -= lon.signum() * TAU;
        }
        [lon, lat].map(|angle| {
            let steps = angle * DEGREES * STEPS_PER_DEGREE;
            (steps + 0.5).floor() / STEPS_PER_DEGREE
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &str = "code_pme;source;axe;nb_voies;x_deb;y_deb;x_fin;y_fin;code_traficolor";

    #[test]
    fn places_stations_from_the_end_of_their_rows() {
        let rows = "MUM76.h1;DIRNO;0;569981.6;6938140.0;568217.6;6935783.5;RO76\r\n\
                    NOGEO.h1;DIRN;2;;;;;\r\nA;B;2;700000;6600000;700000;6600000;X\r\n";
        let table = stations(&format!("{HEADER}\r\n{rows}"));
        assert_eq!(table.get("NOGEO.h1"), None);
        let site = table.site(table.get("A").expect("the station at the grid's origin"));
        assert_eq!(
            site.geometry,
            Geometry::Line(vec![[3.0, 46.5], [3.0, 46.5]])
        );
        assert_eq!(site.lane_count, Some(2.0));
        assert!(table.get("MUM76.h1").is_some());
    }

    #[test]
    fn has_no_station_without_the_header() {
        assert_eq!(stations(""), Table::default());
        assert_eq!(
            stations("code;x\nA;B;2;700000;6600000;700000;6600000;X"),
            Table::default()
        );
    }
}
