import type { RecordDraft } from "@openconditions/ingest-framework";
import type { SlotFacts } from "./index.js";

type At = Record<string, unknown>;

/** The record the publisher's own text, name or reference stands in. */
const naming =
  (text: string) =>
  (draft: RecordDraft): boolean =>
    JSON.stringify([draft["headline"], draft["name"]]).includes(text);

/** GDDKiA gives its reports no id: one is told by its road and kilometre. */
const atKilometre =
  (ref: string, from: number) =>
  ({ location }: RecordDraft): boolean => {
    const linear = (location as At)["linear"] as At;
    return linear["ref"] === ref && linear["from"] === from;
  };

/** The reading of a property at a site, or at one of its channels. */
const reading =
  (site: string, property: string, componentKey?: string) =>
  (draft: RecordDraft): boolean => {
    const subject = draft["subject"] as At | undefined;
    return (
      draft["property"] === property &&
      String(subject?.["featureId"]).endsWith(`:${site}`) &&
      subject?.["componentKey"] === componentKey
    );
  };

const MPH = 1.609344;

export const facts: SlotFacts = {
  "roads/sevas": [
    {
      // Sign 265 with 2,5: nothing higher than 2.5 m.
      record: "segment-5855081",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "Max-Planck-Straße",
        "effects.0": { kind: "dimension_limit", dimension: "height" },
        "effects.0.value": { value: 2.5, unit: "m" },
      },
    },
    {
      // Sign 253 from 20:00 to 08:00 without a day: lorries, and not said on which.
      record: "segment-5855083",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "Unterm Werth",
        "effects.0": { kind: "access", mode: "prohibited", normalization: "partial" },
        "effects.0.applicability.include.0.class": "truck",
        "effects.0.issues.0.code": "unsupported_schedule",
        "effects.0.issues.0.sourceText": /"zeit1_von":"20:00","zeit1_bis":"08:00"/,
      },
    },
    {
      // fahrtri 2: against the line.
      record: "segment-5855281",
      expect: {
        "location.roads.0.name.0.text": "Weststraße",
        "location.direction": { value: "negative" },
      },
    },
  ],
  "roads/caltrans-cms": [
    {
      record: naming("31 - Sour Grass Road - N/B Corning"),
      expect: { "location.geometry.coordinates": [-122.1999, 39.848918], kind: "vms" },
    },
    {
      record: (draft) => JSON.stringify(draft["result"] ?? "").includes("SLOW FOR WORKERS"),
      expect: {
        "location.geometry.coordinates": [-122.1999, 39.848918],
        "result.value.workingStatus": "in_service",
        "result.value.messages.0.text.0.lines.0.0.text": "MOVE OVER OR",
        "result.value.messages.0.text.0.lines.2.0.text": "ITS THE LAW",
      },
    },
  ],
  "roads/caltrans-lcs": [
    {
      // Every lane of an off-ramp, 05:10 to 08:00 in California.
      record: "T1AA-0001-2026-07-31-05:10:00",
      expect: {
        closed: true,
        "effects.0.scope": "ramp",
        "location.roads.0": { ref: "US-101", carriageway: "exit" },
        "location.direction.compass": "N",
        "validity.start": "2026-07-31T12:10:00.000Z",
        "validity.end": "2026-07-31T15:00:00.000Z",
        inEffectAt: ["2026-07-31T14:00:00Z"],
        notInEffectAt: ["2026-07-31T12:00:00Z", "2026-07-31T15:30:00Z"],
      },
    },
  ],
  "roads/datex2": [
    {
      // A damaged bridge, reported without an end and without a closure.
      record: "HC_SIT_1",
      expect: {
        closed: false,
        subtype: "infrastructure_damage",
        "headline.0": { lang: "hr", text: "Oštećenje kolnika na mostu" },
        "validity.start": "2026-07-30T08:45:00Z",
        "validity.end": null,
        "location.geometry.coordinates": [14.4422, 45.3271],
      },
    },
    { record: "HC_SIT_2", expect: { closed: false, subtype: "rockfall" } },
  ],
  "roads/open511": [
    {
      // "Until Sat Nov 7 at 11:45 PM PST": the interval is written in UTC.
      record: "DBC-81533",
      expect: {
        closed: false,
        "location.roads.0": { from: "Exit 26", to: "Exit 20", kmFrom: 20.63 },
        "location.roads.0.name.0.text": "Highway 99",
        "location.direction.compass": "S",
        "validity.start": "2025-09-17T07:00:00.000Z",
        "validity.end": "2026-11-08T07:45:00.000Z",
      },
    },
    {
      // "Starting Sun Aug 2 at 8:00 PM PDT until Mon Aug 3", one lane in both directions.
      record: "DBC-90606",
      expect: {
        closed: false,
        "location.direction.value": "both",
        inEffectAt: ["2026-08-03T03:30:00Z", "2026-08-04T06:30:00Z"],
        notInEffectAt: ["2026-08-03T02:30:00Z", "2026-08-04T07:30:00Z"],
      },
    },
    {
      // "From 8:45 AM to 11:00 AM PST on Wednesday", and no reference on the road.
      record: "DBC-71712",
      expect: {
        "location.roads.0.name.0.text": "Upper Arrow Lake Ferry",
        "location.roads.0.kmFrom": null,
        "location.direction": null,
        inEffectAt: ["2026-06-17T16:00:00Z"],
        notInEffectAt: ["2026-06-17T19:00:00Z", "2026-06-18T16:00:00Z"],
      },
    },
  ],
  "roads/wzdx": [
    {
      record: "1:8fed746d-8f4f-4e0c-8d9b-fa4db7c3c2d8",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "I-80",
        "location.roads.0": { milepostFrom: 139.9, milepostTo: 138.5 },
        "location.direction.compass": "W",
        "validity.start": "2010-01-02T08:00:00Z",
        "validity.end": "2010-03-31T23:00:00Z",
        "effects.0": {
          kind: "lane_restriction",
          vehicleImpact: "some_lanes_closed",
          lanesClosed: 2,
          lanesTotal: 3,
        },
        "effects.1.limit": { value: 88.5, unit: "km/h" },
        // 16 feet and 156000 pounds, to the millimetre and to ten grams.
        "effects.2.value.value": 4.877,
        "effects.3.value.value": 70_760.41,
      },
    },
    {
      record: "1:af2e3f51-611f-4ce0-9282-2f28ca68e62f",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "I-80",
        "location.roads.1.name.0.text": "I-35",
        "location.direction.compass": "N",
      },
    },
  ],
  "roads/geojson": [
    {
      // "SH 1 Stafford Road Off-ramp Northbound ", impact "Road Closed".
      record: "571371",
      expect: {
        closed: true,
        "effects.0.scope": "ramp",
        "location.roads.0.name.0.text": "SH 1",
        "location.roads.0.carriageway": "exit",
        "location.direction.compass": "N",
        // 1798218000000, 06:00 on 26 December in New Zealand.
        "validity.start": "2026-12-25T17:00:00.000Z",
        // Its `endDate` of 10 January is a plan.
        "validity.end": null,
      },
    },
    {
      // Works to come, at a place without a direction, impact "Caution".
      record: "570951",
      expect: {
        closed: false,
        kind: "roadworks",
        "location.roads.0.name.0.text": "SH 15",
        "location.direction": null,
        "validity.start": "2027-01-05T18:00:00.000Z",
        "validity.end": null,
      },
    },
    {
      // "SH26 is closed between East Ridge Grove and Te Ara Hou Village", along the road.
      record: "541001",
      expect: {
        closed: true,
        kind: "roadworks",
        "effects.0.scope": "road",
        "location.geometry.type": "MultiLineString",
        "location.roads.0.name.0.text": "SH 26",
        "location.direction": null,
        // 1771548540000, 13:49 on 20 February in New Zealand.
        "validity.start": "2026-02-20T00:49:00.000Z",
        // Its `expectedResolution` of May 2026 is over, and NZTA still lists it as active.
        "validity.end": null,
      },
    },
    {
      // A slip "until further notice", without an `endDate`.
      record: "558239",
      expect: {
        closed: false,
        subtype: "landslide",
        "validity.start": "2026-08-16T06:51:00.000Z",
        "validity.end": null,
      },
    },
  ],
  "roads/cars": [
    {
      // "I-87 southbound: Road closed", on a link that runs north.
      record: "TEST-1002",
      expect: {
        closed: true,
        "location.roads.0.name.0.text": "I-87",
        "location.direction.compass": "S",
        "validity.start": "2026-10-08T22:53:20.000Z",
        "validity.end": "2026-10-25T03:46:40.000Z",
      },
    },
    {
      // Monday to Friday, 09:00 to 16:00 in New York.
      record: "TEST-1001",
      expect: {
        closed: false,
        "location.direction.value": "both",
        inEffectAt: ["2026-10-19T13:30:00Z", "2026-10-23T19:30:00Z"],
        notInEffectAt: ["2026-10-19T12:30:00Z", "2026-10-19T20:30:00Z", "2026-10-24T15:00:00Z"],
      },
    },
    {
      // "1 right lane of 3 lanes is closed."
      record: "TEST-1003",
      expect: {
        closed: false,
        "location.direction.compass": "E",
        "effects.0": { kind: "lane_restriction", lanesTotal: 3, lanesClosed: 1 },
        "effects.0.lanes.2.status": "closed",
      },
    },
  ],
  "roads/ibi511": [
    {
      // Updated on 2026-07-23, past its planned end, and still listed.
      record: "395",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "400",
        "location.direction": null,
        "validity.start": "2022-05-11T04:00:00.000Z",
        "validity.end": null,
        "validity.estimatedEnd": "2026-06-30T04:00:00.000Z",
        inEffectAt: ["2026-08-01T12:00:00Z"],
      },
    },
    {
      record: "2",
      expect: { closed: true, "location.geometry.coordinates": [-79.38, 43.65] },
    },
  ],
  "roads/ibi511-conditions": [
    {
      record: naming("From Highway 17 to Pukaskwa Park"),
      expect: {
        closed: false,
        kind: "road_condition",
        "location.roads.0.name.0.text": "627",
        "headline.0.text": /^Snow Covered/,
        "provenance.sourceUpdatedAt": "2026-05-25T17:17:05.000Z",
      },
    },
  ],
  "roads/lta": [
    {
      record: naming("Accident on PIE"),
      expect: {
        closed: false,
        type: "accident",
        "location.geometry.coordinates": [103.84, 1.3201],
        // The message names a day without a year.
        "validity.start": null,
      },
    },
    { record: naming("Breakdown on AYE"), expect: { closed: false, type: "breakdown" } },
  ],
  "roads/gddkia": [
    {
      // "kier. Gdańsk", ogr_szerokosc 3.0, droga_zamknieta false.
      record: atKilometre("A1", 144.312),
      expect: {
        closed: false,
        "location.roads.0.ref": "A1",
        "location.direction.text": "Gdańsk",
        "location.linear.reportedLengthM": 7588,
        "validity.start": "2026-03-28T23:01:00.000Z",
        "validity.end": "2026-07-05T21:59:00.000Z",
        "effects.0": { kind: "dimension_limit", dimension: "width" },
        "effects.0.value": { value: 3, unit: "m" },
      },
    },
    {
      record: atKilometre("A1", 416),
      expect: {
        closed: false,
        "effects.0.limit": { value: 80, unit: "km/h" },
        "effects.1.value": { value: 3.8, unit: "m" },
      },
    },
  ],
  "roads/flatjson": [
    {
      // Written at 01:24:40 in Bangkok.
      record: "957414",
      expect: {
        closed: false,
        type: "accident",
        "location.geometry.coordinates": [100.34330070019, 13.705368332483],
        "provenance.sourceUpdatedAt": "2026-06-25T18:24:40.000Z",
      },
    },
    {
      // The car of 957411 "was moved": a record of its own beside it.
      record: "957413",
      expect: { closed: false, "description.0.text": /moved out/ },
    },
  ],
  "roads/trafikverket": [
    {
      // "bruttovikt 8 ton", suspended.
      record: "SE_STA_TRISSID_1_9000003",
      expect: {
        closed: false,
        "location.roads.0.ref": "Väg 331",
        "validity.status": "suspended",
        "validity.start": "2026-03-19T23:00:00.000Z",
        "effects.0": { kind: "dimension_limit", dimension: "gross_weight" },
        "effects.0.value": { value: 8000, unit: "kg" },
      },
    },
    {
      // Both directions of a ferry line, 06:00 to 12:00 in Sweden.
      record: "SE_STA_TRISSID_1_9000001",
      expect: {
        closed: false,
        "location.direction.value": "both",
        "validity.start": "2026-10-14T04:00:00.000Z",
        "validity.end": "2026-10-14T10:00:00.000Z",
      },
    },
  ],
  "roads/autobahn": [
    {
      // "Vollsperrung", since 20.06.2026 10:00 in Germany.
      record: "EVA--vi-blk.2026-06-22_10-00-00-000.de1",
      expect: {
        closed: true,
        "location.roads.0.ref": "A5",
        "location.direction.text": "Frankfurt -> Kassel",
        "validity.start": "2026-06-20T08:00:00.000Z",
      },
    },
    {
      // Standing traffic, 18 minutes lost.
      record: "INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0",
      expect: {
        closed: false,
        kind: "congestion",
        "validity.start": "2026-06-22T18:23:00.000Z",
        "effects.0.delay": { value: 1080, unit: "s" },
      },
    },
  ],
  "roads/digitraffic": [
    {
      // One lane closed towards Naantali, 5 m wide at most, 60 km/h.
      record: "GUID50470575",
      expect: {
        closed: false,
        "location.direction.text": "Naantali",
        "validity.start": "2026-09-10T21:00:00.000Z",
        "validity.end": "2026-09-18T20:59:59.999Z",
        "effects.0.vehicleImpact": "some_lanes_closed",
        "effects.1.limit": { value: 60, unit: "km/h" },
        "details.phases.0.effects.0": { kind: "dimension_limit", dimension: "width" },
        "details.phases.0.effects.0.value": { value: 5, unit: "m" },
      },
    },
    {
      record: "GUID50468844",
      expect: {
        closed: false,
        "location.direction.value": "both",
        "effects.0.limit": { value: 50, unit: "km/h" },
        "details.phases.0.effects.0.value": { value: 5.5, unit: "m" },
      },
    },
  ],
  "roads/ohgo-events": [
    {
      record: "OH-CON-1002",
      expect: {
        closed: true,
        "location.roads.0.name.0.text": "I-90",
        "location.direction.compass": "W",
        "effects.0.direction.compass": "W",
        "validity.start": "2026-09-05T02:00:00.000Z",
        "validity.end": "2026-09-08T10:00:00.000Z",
      },
    },
    {
      // "Some Lanes Closed"
      record: "OH-CON-1001",
      expect: {
        closed: false,
        "location.direction.compass": "E",
        "effects.0.vehicleImpact": "some_lanes_closed",
      },
    },
  ],
  "roads/vic-disruptions": [
    {
      // Four nights from Monday, 21:00 for eight hours in Melbourne, two lanes, 40 km/h.
      record: "PLN-90001",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "Monash Freeway",
        "location.direction.text": "Inbound",
        "effects.0.lanesClosed": 2,
        "effects.1.limit": { value: 40, unit: "km/h" },
        inEffectAt: ["2026-08-03T12:00:00Z", "2026-08-03T18:30:00Z", "2026-08-06T12:00:00Z"],
        notInEffectAt: ["2026-08-03T10:00:00Z", "2026-08-04T02:00:00Z", "2026-08-07T12:00:00Z"],
      },
    },
    {
      record: "PLN-90002",
      expect: {
        "location.roads.0.name.0.text": "St Kilda Road",
        "validity.start": "2026-10-11T19:00:00.000Z",
        "validity.end": "2026-10-12T04:00:00.000Z",
      },
    },
  ],
  "roads/wa-webeoc": [
    {
      // "Road open with caution"
      record: "f1c24059-4f96-4afb-9e2a-2a09e601d56f",
      expect: {
        closed: false,
        kind: "road_condition",
        "location.roads.0.name.0.text": "Geraldton Mt Magnet Rd",
      },
    },
    {
      // Open, with its slow lane closed in prose alone.
      record: "a97583f8-8ac0-4067-af1f-5cb928ab1786",
      expect: {
        closed: false,
        "location.roads.0.name.0.text": "Great Northern Hwy",
        "description.0.text": /Slow Lane Closed/,
      },
    },
  ],
  "roads/cifs": [
    {
      // ROAD_CLOSED, from midnight on 1 March 2027 in Germany.
      record: "80747046-80747048-80747051-80747216-sperrung.001",
      expect: {
        closed: true,
        "location.roads.0.name.0.text": "B311 Krauchenwies-Mengen",
        "location.direction.value": "both",
        "validity.start": "2027-02-28T23:00:00.000Z",
        "validity.end": "2027-12-03T22:59:00.000Z",
        notInEffectAt: ["2026-12-01T12:00:00Z"],
      },
    },
    {
      // ONE_DIRECTION: the way the line runs.
      record: "105025184-105025186-105025189-105025193.001",
      expect: {
        closed: false,
        kind: "roadworks",
        "location.direction": { value: "positive", basis: "geometry" },
      },
    },
  ],
  "roads/datex2-measured": [
    {
      record: "PZH01_MST_0065_00",
      expect: {
        "name.0.text": "N211 hmp 6.5 Re",
        "location.geometry.coordinates": [4.536069, 52.0235558],
        "details.laneCount": 2,
      },
    },
    {
      // 1260 and 840 vehicles an hour on its two lanes; the long vehicles are among them.
      record: reading("PZH01_MST_0065_00", "traffic.volume"),
      expect: { result: { value: 2100, unit: "1/h" } },
    },
    {
      // 17 vehicles at 64 and one at 51; the lane without any says nothing.
      record: reading("PZH01_MST_0065_00", "traffic.speed"),
      expect: {
        "result.value": (17 * 64 + 51) / 18,
        "result.unit": "km/h",
        "phenomenonTime.start": "2026-06-24T10:09:00.000Z",
      },
    },
  ],
  "roads/datex2-elaborated": [
    {
      record: reading("fs.MQ_555.050_AB_SW_R_1", "traffic.speed"),
      expect: {
        result: { value: 92, unit: "km/h" },
        "location.geometry.coordinates": [7.545113, 51.474907],
        "phenomenonTime.instant": "2026-07-27T00:02:30.880Z",
      },
    },
  ],
  "roads/fintraffic-tms": [
    {
      // The moving five minutes of direction 1, not the fixed hour beside them.
      record: reading("23001-1", "traffic.volume"),
      expect: {
        result: { value: 840, unit: "1/h" },
        "location.geometry.coordinates": [24.9, 60.2],
      },
    },
    {
      record: reading("23001-2", "traffic.speed"),
      expect: {
        result: { value: 42, unit: "km/h" },
        phenomenonTime: { start: "2026-03-04T14:25:00.000Z", end: "2026-03-04T14:30:00.000Z" },
      },
    },
  ],
  "roads/webtris": [
    {
      // 30 mph in the day's last period, not the 60 of the one before.
      record: reading("5607", "traffic.speed"),
      expect: { "result.value": 30 * MPH, "location.geometry.coordinates": [-1.5, 52.4] },
    },
    {
      // 1500 vehicles in a quarter of an hour.
      record: reading("5607", "traffic.volume"),
      expect: { result: { value: 6000, unit: "1/h" } },
    },
  ],
  "roads/nyc-dot": [
    {
      // 31.06 mph at 14:30 in New York.
      record: reading("4616240", "traffic.speed"),
      expect: {
        "result.value": 31.06 * MPH,
        "result.unit": "km/h",
        "phenomenonTime.instant": "2026-03-04T19:30:00.000Z",
      },
    },
  ],
  "roads/ohgo": [
    {
      // 20 mph where 65 is normal, eastbound.
      record: reading("d1", "traffic.speed"),
      expect: {
        "result.value": 20 * MPH,
        "baseline.freeFlow.value": 65 * MPH,
        "location.direction.compass": "E",
        "phenomenonTime.instant": "2026-03-04T14:30:00.000Z",
      },
    },
    { record: "d1:congestion", expect: { closed: false, kind: "congestion" } },
  ],
  "roads/trafikverket-flow": [
    {
      record: reading("TMS-1", "traffic.speed"),
      expect: {
        result: { value: 92, unit: "km/h" },
        "location.geometry.coordinates": [18.06, 59.33],
      },
    },
    {
      record: reading("TMS-3", "traffic.volume"),
      expect: { result: { value: 100, unit: "1/h" } },
    },
  ],
  "roads/bonn": [
    {
      // 12 km/h at 17:10 in Bonn, which the city marks as UTC.
      record: reading("144", "traffic.speed"),
      expect: {
        result: { value: 12, unit: "km/h" },
        "phenomenonTime.instant": "2026-07-10T15:10:00.000Z",
      },
    },
    {
      // "stockender Verkehr"
      record: "144:congestion",
      expect: { closed: false, kind: "congestion" },
    },
  ],
  "roads/informo": [
    {
      record: reading("9841", "traffic.occupancy"),
      expect: { result: { value: 35, unit: "%" } },
    },
    {
      record: reading("9841", "traffic.volume"),
      expect: { result: { value: 840, unit: "1/h" } },
    },
    {
      // nivelServicio 3.
      record: "9841:congestion",
      expect: { closed: false, kind: "congestion" },
    },
  ],
  "roads/lta-speedbands": [
    {
      // Band 3, 21 to 29 km/h.
      record: reading("103000000", "traffic.speed"),
      expect: {
        result: { value: 25, unit: "km/h" },
        "location.geometry.coordinates": [
          [103.8515, 1.322],
          [103.853, 1.3225],
        ],
      },
    },
    { record: "103000000", expect: { "name.0.text": "KENT ROAD" } },
  ],
  "roads/miv": [
    {
      // 30 and 120 vehicles in its minute, 16:21 by Belgium's winter clock.
      record: reading("4970", "traffic.volume"),
      expect: {
        result: { value: 9000, unit: "1/h" },
        "location.geometry.coordinates": [4.4842054, 50.9828171],
        "phenomenonTime.start": "2026-07-10T15:21:00.000Z",
      },
    },
    {
      record: reading("4970", "traffic.occupancy"),
      expect: { result: { value: 12, unit: "%" } },
    },
  ],
  "roads/fdt": [
    {
      record: reading("39983", "traffic.speed"),
      expect: {
        result: { value: 54.5, unit: "km/h" },
        "location.geometry.coordinates": [7.6225, 45.0507],
      },
    },
    {
      record: reading("39983", "traffic.volume"),
      expect: { result: { value: 360, unit: "1/h" } },
    },
    { record: "39983", expect: { "name.0.text": "Corso Allamano(TO)" } },
  ],
  "roads/hk-td": [
    {
      // Three at 100 and one at 60, 01:55 in Hong Kong; the broken lane is left out.
      record: reading("AID01101", "traffic.speed"),
      expect: {
        result: { value: 90, unit: "km/h" },
        "location.direction.compass": "SE",
        "phenomenonTime.start": "2026-09-19T17:55:00.000Z",
      },
    },
    {
      // Four in thirty seconds.
      record: reading("AID01101", "traffic.volume"),
      expect: { result: { value: 480, unit: "1/h" } },
    },
    { record: "AID01101", expect: { "name.0.text": "Aberdeen Praya Road" } },
  ],
  "roads/geojson-flow": [
    {
      // 12:49 in France.
      record: reading("10273_D", "traffic.speed"),
      expect: {
        result: { value: 83, unit: "km/h" },
        "phenomenonTime.instant": "2026-07-29T10:49:00.000Z",
      },
    },
    { record: reading("10273_D", "traffic.los"), expect: { "result.value": "free_flow" } },
  ],
  "roads/bcn-trams": [
    {
      // State 2 at 13:15:57 in Barcelona.
      record: reading("1", "traffic.los"),
      expect: {
        "result.value": "free_flow",
        "phenomenonTime.instant": "2026-07-29T11:15:57.000Z",
      },
    },
    {
      // State 5, congestion; 6 is the one that closes.
      record: "2:congestion",
      expect: { closed: false, kind: "congestion" },
    },
    { record: "1", expect: { "name.0.text": "Diagonal (Ronda de Dalt a Doctor Marañón)" } },
  ],
  "roads/digitraffic-traffic-measurement": [
    {
      record: reading("DT_FLOW_STATIONARY", "traffic.speed"),
      expect: {
        result: { value: 3.5, unit: "km/h" },
        "baseline.freeFlow.value": 80,
        "phenomenonTime.instant": "2026-06-24T09:55:00.000Z",
      },
    },
    { record: "DT_FLOW_STATIONARY:congestion", expect: { closed: false, kind: "congestion" } },
  ],
  "roads/datex2-travel-times": [
    {
      record: reading("ABM01_1084_1086", "traffic.travel_time"),
      expect: {
        result: { value: 25.521532, unit: "s" },
        "measurement.expected.value": 34.17289,
        "measurement.routeLength": { value: 237.707, unit: "m" },
      },
    },
    {
      // A duration of -1 with a data error is no travel time.
      record: reading("POV01_RWS1_OPR_32b", "traffic.travel_time"),
      expect: { "result.type": "unknown", "quality.dataError": true },
    },
  ],
  "roads/cars-signs": [
    {
      record: "nySigns:Sample:_S-101",
      expect: {
        "name.0.text": "I-87 NB VMS AT EXIT 6",
        "location.roads.0.name.0.text": "I-87",
        "location.direction.compass": "N",
      },
    },
    {
      record: reading("nySigns:Sample:_S-101", "vms.display", "0"),
      expect: {
        "result.value.messages.0.text.0.lines.0.0.text": "CRASH AHEAD",
        "result.value.messages.0.text.1.lines.1.0.text": "CLOSED",
      },
    },
    {
      // ERROR_OR_FAILURE
      record: reading("nySigns:Sample:_S-103", "vms.display", "0"),
      expect: { "result.value.workingStatus": "fault" },
    },
  ],
};
