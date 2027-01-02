import { expect } from "vitest";
import { point, silentOn } from "../select.js";
import type { SlotFacts } from "./index.js";

const en = (text: string) => [{ lang: "en", text }];
const declared = (label: string, declaredRaw: string) => ({
  severity: { label, source: "declared", declaredRaw },
});

/** The reading of a fire seen at this place, which a thermal anomaly is told by. */
const fireAt = (lon: number, lat: number) => {
  const select = (draft: Record<string, unknown>) => {
    const location = draft["location"] as { geometry?: { coordinates?: unknown } } | undefined;
    return JSON.stringify(location?.geometry?.coordinates) === JSON.stringify([lon, lat]);
  };
  select.toString = () => `fire at ${lon}, ${lat}`;
  return select;
};
const megawatts = (value: number) => ({ type: "quantity", value, unit: "MW" });

const NWS = "us-nws-alerts:urn:oid:2.49.0.1.840.0";

export const facts: SlotFacts = {
  "hazards/jma-xml": [
    {
      // +36.2+142.2-10000/ and Mj 5.9.
      record: "jp-jma-quakes:20261109135259",
      expect: {
        type: "earthquake",
        location: point(142.2, 36.2),
        validity: { start: "2026-11-09T13:52:00+09:00" },
        details: {
          magnitude: { value: 5.9, scale: "Mj" },
          depth: { value: 10000, unit: "m" },
          jma: { family: "VXSE52" },
        },
      },
    },
    {
      record: "jp-jma-quakes:20261109140157",
      expect: {
        location: point(141.7, 36.3),
        details: {
          magnitude: { value: 4.5 },
          depth: { value: 40000, unit: "m" },
          jma: { intensity: "1" },
        },
      },
    },
  ],
  "hazards/geonet": [
    {
      record: "nz-geonet-quakes:2026p837394",
      expect: {
        location: point(176.9921112060547, -38.02727127075195),
        validity: { status: "ended", start: "2026-11-06T20:03:41.541356Z" },
        details: {
          name: en("5 km south of Whakatane"),
          magnitude: { value: 2.1407037605271118, scale: "MLv" },
          depth: { value: 3969.5246219635, unit: "m" },
        },
      },
    },
  ],
  "hazards/nsw-rfs": [
    {
      // At the incident's point: the polygon RFS gives beside it is no footprint.
      record: "au-nsw-rfs-alerts:684655",
      expect: {
        type: "fire",
        subtype: "wildfire",
        location: { ...point(149.284033, -31.2829810009999), fuzziness: "extent_unknown" },
        ...declared("moderate", "Moderate"),
        validity: {
          status: "active",
          start: "2026-11-07T20:51:00+11:00",
          end: "2026-11-09T04:12:40+11:00",
        },
      },
    },
    {
      // A bush fire whose alert level is "Not Applicable".
      record: "au-nsw-rfs-alerts:684312",
      expect: declared("minor", "Minor"),
    },
  ],
  "hazards/cap": [
    {
      // Two areas in two languages; the third, Western Lake Ontario, is over.
      record: "ca-eccc-alerts:urn:oid:2.49.0.1.124.1129882422.2026",
      expect: {
        type: "thunderstorm",
        subtype: "squall",
        location: {
          geometry: { type: "MultiPolygon", coordinates: [expect.anything(), expect.anything()] },
          fuzziness: "exact",
          areaDescription: [
            { lang: "en-CA", text: "Eastern Lake Ontario; Kingston to Prescott" },
            { lang: "fr-CA", text: "lac Ontario Est; Kingston à Prescott" },
          ],
        },
        ...declared("moderate", "Moderate"),
        validity: { status: "active", end: "2026-10-08T22:58:31-00:00" },
      },
    },
    {
      record: "ca-eccc-alerts:urn:oid:2.49.0.1.124.1129882422.2026#2",
      expect: {
        location: {
          geometry: { type: "Polygon" },
          areaDescription: [{ text: "Western Lake Ontario" }, { text: "lac Ontario Ouest" }],
        },
        validity: {
          status: "ended",
          end: "2026-10-08T20:59:31-00:00",
          endedReason: "source_ended",
        },
      },
    },
  ],
  "hazards/nws": [
    {
      record: `${NWS}.92a6a97344b063a5eb661929f4f0d9d23699668a.001.1`,
      expect: {
        type: "flood",
        subtype: "flash",
        ...declared("major", "Severe"),
        location: { geometry: { type: "Polygon" }, geometryOrigin: "source" },
        validity: { start: "2026-10-08T10:21:00-10:00", end: "2026-10-08T13:15:00-10:00" },
        groupId: "VTEC:PHFO.FF.W.0055:2026",
      },
    },
    {
      // Issued again by 05:15, and in force until `ends`. One of its nine zones is held.
      record: `${NWS}.a273c7190a0a5a2d8a5c453d4cdae9049a16ae28.001.1`,
      expect: {
        temporality: "forecast",
        location: { geometryOrigin: "derived", fuzziness: "extent_unknown" },
        validity: { end: "2026-10-10T20:00:00-04:00" },
      },
    },
    {
      record: `${NWS}.a3d2bee0d4bf148bc17102b75cce7c72775dab84.002.1`,
      expect: {
        relations: [
          {
            relation: "update_of",
            ref: { id: `oc:situation:${NWS}.90d2cd9ab9db07e57853ce8f68153f65459db1bd.001.1` },
          },
        ],
      },
    },
    {
      // Severity, certainty and urgency all "Unknown", and a county whose shape is not held.
      record: `${NWS}.8c84ea8eb3b6eabb337ba839a0526eeac1b8115b.001.1`,
      expect: {
        type: "air_quality",
        certainty: "unknown",
        severity: { label: "unknown", declaredRaw: "Unknown" },
        location: { geometry: null, admin: { geocodes: [{ code: "004013" }, { code: "AZC013" }] } },
      },
    },
  ],
  "hazards/meteoalarm": [
    {
      record: "eu-meteoalarm-alerts:2.49.0.0.250.0.FR.20260930160340.051042",
      expect: {
        type: "flood",
        subtype: "rain",
        ...declared("critical", "Extreme"),
        headline: [
          { lang: "fr-FR", text: "Vigilance rouge pluie-inondation" },
          { lang: "en-GB", text: "Extreme rain-flood warning" },
        ],
        location: {
          geometry: null,
          admin: { geocodes: [{ code: "FR812" }, { code: "FR813" }] },
        },
        validity: { end: "2026-10-01T00:00:00+02:00" },
      },
    },
    {
      // An update of response type AllClear.
      record: "eu-meteoalarm-alerts:2.49.0.0.250.0.FR.20260930220503.605042",
      expect: { validity: { status: "ended", endedReason: "source_ended" } },
    },
    {
      // No `effective`: in force from when it was sent, for a wind that starts at eight.
      record: "eu-meteoalarm-alerts:2.49.0.1.578.0.20260928074040.066",
      expect: {
        type: "wind",
        temporality: "forecast",
        location: { geometry: { type: "Polygon" }, admin: { country: "NO" } },
        validity: { start: "2026-09-28T07:40:48+00:00", end: "2026-09-28T15:00:00+00:00" },
        details: { cap: { onset: "2026-09-28T08:00:00+00:00" } },
        provenance: { attribution: { publisher: { name: expect.stringContaining("Norw") } } },
      },
    },
  ],
  "hazards/firms": [
    {
      // `acq_time` 0001 is a minute past midnight, UTC.
      record: fireAt(12.35023, -0.64101),
      expect: {
        result: megawatts(0.69),
        phenomenonTime: { instant: "2026-10-07T00:01:00Z" },
        quality: { supplierCode: "nominal" },
        extras: { satellite: "N21", daynight: "night" },
      },
    },
    { record: fireAt(11.91726, -0.77691), expect: { result: megawatts(3.69) } },
  ],
  "hazards/slstr-frp": [
    {
      // The columns are latitude first. Class 2 of 0 to 2, at 91.4 per cent.
      record: fireAt(40.476057, 24.03023),
      expect: {
        result: { ...megawatts(8.16383), accuracy: 0.838197 },
        phenomenonTime: { instant: "2026-10-16T19:11:26Z" },
        quality: { supplierCode: "high", confidence: expect.closeTo(0.914, 6) },
      },
    },
    {
      // 27 MW that the scheme itself puts no confidence in.
      record: fireAt(46.046592, 31.760731),
      expect: {
        result: megawatts(27.048823),
        quality: { supplierCode: "low", confidence: 0 },
      },
    },
  ],
  "hazards/wfigs": [
    {
      // 102,003.46 acres, mapped on 2 August and 82 per cent contained.
      record: "us-nifc-fires:1CDF5E5A-F22E-4352-A582-C2A47663B93D",
      expect: {
        subtype: "wildfire_perimeter",
        planned: false,
        location: { geometry: { type: "MultiPolygon" }, admin: { subdivision: "US-CO" } },
        validity: { status: "active", start: "2026-06-29T12:04:46Z" },
        details: {
          name: en("Aspen Acres"),
          areaHa: expect.closeTo(41279.34, 1),
          containmentPct: 82,
          perimeterAt: "2026-08-02T05:30:00Z",
        },
      },
    },
    {
      // Category RX, 17.58 acres.
      record: "us-nifc-fires:B4D2CA1F-461C-4CDA-A854-5AEDD8B20E13",
      expect: {
        subtype: "prescribed_burn",
        planned: true,
        details: { areaHa: expect.closeTo(7.11, 2) },
      },
    },
    {
      // An incident without a perimeter.
      record: "us-nifc-fires:C2664A2A-3464-4719-BA12-2AB8224829A4",
      expect: {
        location: point(-81.633058709669, 26.150282549932),
        details: { containmentPct: 100, areaHa: expect.closeTo(701.32, 1) },
      },
    },
  ],
  "hazards/effis": [
    {
      record: "eu-effis-fires:785074",
      expect: {
        subtype: "burned_area",
        location: {
          geometry: { type: "Polygon" },
          admin: { country: "PT", municipality: "Anjos e Vilar do Chão" },
        },
        validity: { status: "unknown", start: "2026-09-23T20:00:00Z" },
        details: { areaHa: 1 },
      },
    },
  ],
  "hazards/hms": [
    {
      // "2026273 1500": the 273rd day of 2026 is 30 September.
      record: "us-noaa-hms-smoke:2026273-73",
      expect: {
        type: "smoke",
        location: { geometry: { type: "Polygon" } },
        validity: { start: "2026-09-30T15:00:00Z" },
        details: {
          density: "heavy",
          detection: {
            satellite: "GOES-EAST",
            start: "2026-09-30T15:00:00Z",
            end: "2026-09-30T17:00:00Z",
          },
        },
      },
    },
  ],
  "hazards/usgs": [
    {
      // 3.37 km above sea level.
      record: "usgs-quakes:uu80158811",
      expect: {
        location: point(-111.416333333333, 38.9881666666667),
        validity: { status: "ended", start: "2026-10-08T15:00:22.300Z" },
        details: {
          magnitude: { value: 1.34, scale: "md" },
          depth: { value: -3370, unit: "m" },
          reviewed: true,
        },
      },
    },
    {
      // The Alaskan id is preferred now; the event was us6000u10t before.
      record: "usgs-quakes:aka2026typggm",
      expect: {
        externalIds: [{ id: "us6000u10t" }, { id: "aka2026typggm" }],
        details: { depth: { value: 55600, unit: "m" }, reviewed: false },
      },
    },
    {
      record: "usgs-quakes:us6000ty43",
      expect: { details: { tsunamiFlag: true } },
    },
    {
      record: "usgs-quakes:us6000u0xi",
      expect: {
        ...declared("minor", "green"),
        details: { mmi: 7.654, cdi: 7, feltReports: 5, tsunamiFlag: false },
      },
    },
  ],
  "hazards/eonet": [
    {
      // Its last of four dated points, and 54 square nautical miles.
      record: "nasa-eonet-events:EONET_6288",
      expect: {
        type: "sea_ice",
        location: point(-38.41, -56.49),
        validity: { status: "active", start: "2022-10-21T00:00:00Z" },
        details: { areaHa: expect.closeTo(18521.46, 0) },
      },
    },
    {
      // Never closed, and not seen for longer than an iceberg's thirty days.
      record: "nasa-eonet-events:EONET_20822",
      expect: { validity: { status: "ended", end: "2026-08-22T00:00:00Z" } },
    },
  ],
  "hazards/gdacs": [
    {
      record: "gdacs-events:TC1001335",
      expect: {
        type: "tropical_cyclone",
        ...declared("major", "Orange"),
        location: { geometry: { type: "MultiPolygon" } },
        details: { name: en("SIMON-26"), maxWind: { value: 213, unit: "km/h" } },
      },
    },
    {
      // `iscurrent` false.
      record: "gdacs-events:FL1104213",
      expect: {
        validity: { status: "ended", start: "2026-10-03T01:00:00Z", end: "2026-10-05T01:00:00Z" },
        details: { deaths: 0, displaced: 20 },
      },
    },
    {
      record: "gdacs-events:FL1104203",
      expect: {
        location: { geometry: { coordinates: [expect.anything(), expect.anything()] } },
        details: { deaths: 2 },
      },
    },
    { record: "gdacs-events:FL1104203", expect: { details: silentOn("displaced") } },
    {
      // 1,759,971 km².
      record: "gdacs-events:DR1018332",
      expect: {
        location: point(13.696, 48.764),
        validity: { status: "active", start: "2025-12-21T00:00:00Z" },
        details: { areaHa: 175997100 },
      },
    },
  ],
};
