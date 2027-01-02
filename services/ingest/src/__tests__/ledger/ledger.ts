import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuxiliaryEntry, SlotEntry } from "./entry.js";

/**
 * Everything a built importer has to serve, one entry per slot with its modes
 * and reference decoders, and one per auxiliary operation. It is kept by hand
 * and derives nothing from the descriptors, so a slot that goes, comes or
 * loses a mode fails the test beside it until somebody says so here. The six
 * slots without a candidate feed are held like any other.
 */

const json = (value: unknown) => Buffer.from(JSON.stringify(value));

const captured = (path: string) =>
  readFileSync(join(import.meta.dirname, "../../../../../packages", path));

/** One municipality's captured file between two readings of the manifest that lists it. */
const PUN_GENERATION: Buffer[] = (() => {
  const file = captured("charging/src/__tests__/fixtures/pun-uta.json");
  const md5 = createHash("md5").update(file).digest("hex");
  const files = [{ key: "pun/092090.json", size: file.length, md5 }];
  const manifest = json({
    sources: { pun: { status: "ok", last_run: "2026-11-06T07:08:53Z", files } },
  });
  return [manifest, file, manifest];
})();

/** Two EVSEs of the OCPDB location fixture as its live list gives them. */
const OCPDB_STATES = json({
  items: ["262347503", "262347502"].map((uid) => ({
    uid,
    status: "CHARGING",
    last_updated: "2026-10-06T02:59:00Z",
  })),
  total_count: 2,
});

/** The Korean chargers' states with a change of the last minutes, which is all the API lists. */
const KECO_STATES = Buffer.from(
  captured("charging/src/__tests__/fixtures/keco-status.json")
    .toString("utf8")
    .replaceAll("20190829121020", "20261006115500"),
);

/** One station of a national answer, as a whole collection of one. */
const SWOB_STATION = json({
  ...JSON.parse(captured("weather/src/__tests__/fixtures/eccc/caab.json").toString("utf8")),
  numberMatched: 1,
  numberReturned: 1,
  links: [],
});

/** One of TDX's answers, as its API wraps the rows of any. */
const tdxRows = (name: string, row: Record<string, unknown>) =>
  json({ UpdateTime: "2026-10-06T12:00:00+08:00", [name]: [row] });

/** JMA's index with two reports of the last hours, which its first poll asks of the long index too. */
const JMA_INDEX = Buffer.from(
  `<feed xmlns="http://www.w3.org/2005/Atom"><updated>2026-11-09T05:09:00Z</updated>${[
    "20261109045644_0_VXSE52_010000",
    "20261109050528_0_VXSE53_010000",
  ]
    .map((name) => `https://www.data.jma.go.jp/developer/xml/data/${name}.xml`)
    .map((url) => `<entry><id>${url}</id><link href="${url}"/></entry>`)
    .join("")}</feed>`,
);

/** The one earthquake of the GeoNet fixtures, as each of its lists and details gives it. */
const GEONET_EVENT = json({
  type: "FeatureCollection",
  features: JSON.parse(
    captured("hazards/src/__tests__/fixtures/geonet/history.geojson").toString("utf8"),
  ).features.slice(0, 1),
});
const GEONET_LIST = Buffer.from(
  [
    "#EventID | Time | Magnitude | EventType",
    "2026p837394|2026-11-06T20:03:41|2.1|earthquake",
    "",
  ].join("\n"),
);

export const SLOT_LEDGER: Readonly<Record<string, SlotEntry>> = {
  "roads/sevas": {
    kind: "situations",
    full: {
      feed: "de-nw-sevas-conditions",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/sevas/restrictions.gml" },
      gives: { situations: 13 },
    },
  },
  "roads/caltrans-cms": {
    kind: "features",
    full: {
      feed: "us-ca-caltrans-d02-signs",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/caltrans-cms/activation/generation1/d02.raw" },
      gives: { features: 42, observations: 42 },
    },
  },
  "roads/caltrans-lcs": {
    kind: "situations",
    full: {
      feed: "us-ca-caltrans-d04-events",
      at: "2026-07-31T12:00:00Z",
      payloads: { main: "roads/caltrans-lcs/d04.json" },
      gives: { situations: 1 },
    },
    nothing: { main: json({ data: [] }) },
  },
  "roads/datex2": {
    kind: "situations",
    full: {
      feed: "hr-hc-roadworks-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/hc-hr/events.datex3.xml" },
      gives: { situations: 3 },
    },
    nothing: {
      main: Buffer.from(
        '<messageContainer xmlns:sit="urn:sit"><payload xsi:type="sit:SituationPublication" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><publicationTime>2026-09-18T10:00:00Z</publicationTime></payload></messageContainer>',
      ),
    },
  },
  "roads/open511": {
    kind: "situations",
    full: {
      feed: "ca-bc-drivebc-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/drivebc/events.json" },
      gives: { situations: 4 },
    },
    nothing: { main: json({ events: [], pagination: { offset: "0" } }) },
  },
  "roads/wzdx": {
    kind: "situations",
    full: {
      feed: "us-wzdx-fe9b3423ea03546f-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/wzdx/feed.json" },
      gives: { situations: 3 },
    },
    nothing: {
      main: json({ feed_info: { version: "4.2" }, type: "FeatureCollection", features: [] }),
    },
  },
  "roads/geojson": {
    kind: "situations",
    full: {
      feed: "nz-nzta-events",
      at: "2027-01-02T02:02:00.000Z",
      payloads: {
        main: [
          "roads/nzta-nz/highway-information.geojson",
          "roads/nzta-nz/highway-information-areas.geojson",
        ],
      },
      gives: { situations: 12 },
    },
    nothing: { main: json({ type: "FeatureCollection", features: [] }) },
  },
  "roads/cars": {
    kind: "situations",
    full: {
      feed: "us-ny-511-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/cars-ny/events.json" },
      gives: { situations: 4 },
    },
    nothing: { main: json([]) },
  },
  "roads/ibi511": {
    kind: "situations",
    full: {
      feed: "ca-on-511-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/ibi511/events.json" },
      gives: { situations: 3 },
    },
    nothing: { main: json([]) },
  },
  "roads/ibi511-conditions": {
    kind: "situations",
    full: {
      feed: "ca-on-511-conditions",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/ibi511/conditions.json" },
      gives: { situations: 2 },
    },
    nothing: { main: json([]) },
  },
  "roads/lta": {
    kind: "situations",
    full: {
      feed: "sg-lta-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/lta/incidents.json" },
      gives: { situations: 3 },
    },
    nothing: { main: json({ "odata.metadata": "https://example.test/", value: [] }) },
  },
  "roads/gddkia": {
    kind: "situations",
    full: {
      feed: "pl-gddkia-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/gddkia-pl/utrdane.xml" },
      gives: { situations: 6 },
    },
    nothing: { main: Buffer.from('<utrudnienia gen="2026-09-18T11:55:00"></utrudnienia>') },
  },
  "roads/flatjson": {
    kind: "situations",
    full: {
      feed: "th-longdo-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/longdo-th/events.json" },
      gives: { situations: 4 },
    },
    nothing: { main: json([]) },
  },
  "roads/trafikverket": {
    kind: "situations",
    full: {
      feed: "se-trafikverket-situations-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/trafikverket/situations.json" },
      gives: { situations: 4 },
    },
    nothing: { main: json({ RESPONSE: { RESULT: [{ Situation: [] }] } }) },
  },
  "roads/autobahn": {
    kind: "situations",
    full: {
      feed: "de-autobahn-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/autobahn/warning.json" },
      gives: { situations: 2 },
    },
    nothing: { main: json({ warning: [] }) },
  },
  "roads/digitraffic": {
    kind: "situations",
    full: {
      feed: "fi-digitraffic-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/digitraffic/v2-restrictions.json" },
      gives: { situations: 5 },
    },
    nothing: {
      main: json({
        type: "FeatureCollection",
        dataUpdatedTime: "2026-09-18T09:59:00Z",
        features: [],
      }),
    },
  },
  "roads/ohgo-events": {
    kind: "situations",
    full: {
      feed: "us-oh-ohgo-construction-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/ohgo-oh/construction.json" },
      gives: { situations: 2 },
    },
    nothing: { main: json({ TotalResultCount: 0, Results: [] }) },
  },
  "roads/vic-disruptions": {
    kind: "situations",
    full: {
      feed: "au-vic-transportvic-planned-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/vic-au/planned.json" },
      gives: { situations: 2 },
    },
    nothing: { main: json({ disruptions: [] }) },
  },
  "roads/wa-webeoc": {
    kind: "situations",
    full: {
      feed: "au-wa-mainroads-closures-events",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/wa-webeoc/2026-11-08.geojson" },
      gives: { situations: 6 },
    },
    nothing: { main: json({ type: "FeatureCollection", features: [] }) },
  },
  "roads/cifs": {
    kind: "situations",
    candidate: false,
    full: {
      feed: {},
      at: "2026-09-01T10:00:00.000Z",
      payloads: { main: "roads/cifs/mobidata-bw.json" },
      gives: { situations: 2 },
    },
    nothing: { main: json({ incidents: [] }) },
  },
  "roads/datex2-measured": {
    native: true,
    kind: "measurements",
    delivery: "stream",
    full: {
      feed: "nl-ndw-flow",
      at: "2026-07-31T12:00:00Z",
      payloads: { main: "roads/ndw-flow/trafficspeed.xml" },
      tables: {
        sites: { decoder: "datex2-sites", document: "roads/ndw-flow/measurement_site_table.xml" },
      },
      gives: { features: 3, observations: 10 },
    },
    stream: true,
  },
  "roads/datex2-elaborated": {
    kind: "measurements",
    full: {
      feed: "de-nw-autobahn-flow",
      at: "2026-07-31T12:00:00Z",
      payloads: { main: "roads/autobahn-bab-nrw/data.xml" },
      tables: {
        sites: { decoder: "datex2-locations", document: "roads/autobahn-bab-nrw/verortung.xml" },
      },
      gives: { features: 1, observations: 3 },
    },
  },
  "roads/fintraffic-tms": {
    kind: "measurements",
    full: {
      feed: "fi-fintraffic-flow",
      at: "2026-03-04T14:31:00Z",
      payloads: { main: "roads/flow/fintraffic-tms.json" },
      tables: {
        sites: { decoder: "fintraffic-stations", document: "roads/flow/fintraffic-stations.json" },
      },
      gives: { features: 2, observations: 3 },
    },
  },
  "roads/webtris": {
    kind: "measurements",
    candidate: false,
    full: {
      feed: {},
      at: "2026-03-05T00:00:00Z",
      payloads: { main: "roads/flow/webtris.json" },
      tables: { sites: { decoder: "webtris-sites", document: "roads/flow/webtris-sites.json" } },
      gives: { features: 1, observations: 2 },
    },
  },
  "roads/nyc-dot": {
    kind: "measurements",
    full: {
      feed: "us-nyc-dot-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/nyc-dot.json" },
      gives: { features: 1, observations: 1 },
    },
  },
  "roads/ohgo": {
    kind: "measurements",
    full: {
      feed: "us-oh-ohgo-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/ohgo.json" },
      gives: { situations: 1, features: 2, observations: 2 },
    },
  },
  "roads/trafikverket-flow": {
    kind: "measurements",
    full: {
      feed: "se-trafikverket-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/trafikverket-flow.json" },
      gives: { features: 2, observations: 3 },
    },
  },
  "roads/bonn": {
    kind: "measurements",
    candidate: false,
    full: {
      feed: "de-nw-bonn-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/bonn.json" },
      gives: { situations: 1, features: 2, observations: 4 },
    },
  },
  "roads/informo": {
    kind: "measurements",
    full: {
      feed: "es-madrid-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/informo.xml" },
      gives: { situations: 1, features: 2, observations: 4 },
    },
  },
  "roads/lta-speedbands": {
    kind: "measurements",
    full: {
      feed: "sg-lta-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/lta-speedbands.json" },
      gives: { features: 1, observations: 1 },
    },
  },
  "roads/miv": {
    kind: "measurements",
    full: {
      feed: "be-miv-flow",
      at: "2026-07-10T15:25:00Z",
      payloads: { main: "roads/flow/miv.xml" },
      tables: { sites: { decoder: "miv-config", document: "roads/flow/miv-config.xml" } },
      gives: { features: 1, observations: 4 },
    },
  },
  "roads/fdt": {
    kind: "measurements",
    full: {
      feed: "it-turin-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/fdt.xml" },
      gives: { features: 1, observations: 2 },
    },
  },
  "roads/hk-td": {
    kind: "measurements",
    full: {
      feed: "hk-td-flow",
      at: "2026-09-19T17:52:00Z",
      payloads: { main: "roads/flow/hk-td.xml" },
      tables: { sites: { decoder: "hk-detector-csv", document: "roads/flow/hk-detectors.csv" } },
      gives: { features: 1, observations: 9 },
    },
  },
  "roads/geojson-flow": {
    kind: "measurements",
    full: {
      feed: "fr-rennesmetropole-flow",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/flow/geojson-flow.json" },
      gives: { features: 1, observations: 2 },
    },
  },
  "roads/bcn-trams": {
    kind: "measurements",
    full: {
      feed: "es-bcn-ajuntament-flow",
      at: "2026-07-29T11:20:00Z",
      payloads: { main: "roads/flow/bcn-trams.dat" },
      tables: { sites: { decoder: "bcn-trams-csv", document: "roads/flow/bcn-trams.csv" } },
      gives: { situations: 1, features: 2, observations: 2 },
    },
    passes: { main: ["cut-row"] },
  },
  "roads/digitraffic-traffic-measurement": {
    kind: "measurements",
    candidate: false,
    full: {
      feed: {},
      at: "2026-06-24T10:01:00Z",
      payloads: { main: "roads/digitraffic-flow/flow.json" },
      gives: { situations: 2, features: 4, observations: 8 },
    },
  },
  "roads/datex2-travel-times": {
    kind: "measurements",
    delivery: "stream",
    full: {
      feed: "nl-ndw-traveltimes",
      at: "2026-12-29T19:28:37.000Z",
      payloads: { main: "roads/ndw-travel-times/readings.xml" },
      tables: {
        sites: {
          decoder: "datex2-travel-time-routes",
          document: "roads/ndw-travel-times/routes.xml",
        },
      },
      gives: { features: 5, observations: 5 },
    },
    stream: true,
  },
  "roads/cars-signs": {
    kind: "features",
    full: {
      feed: "us-ny-511-signs",
      at: "2026-09-18T10:00:00.000Z",
      payloads: { main: "roads/cars-ny/signs.json" },
      gives: { features: 3, observations: 3 },
    },
  },
  "fuel/minetur": {
    kind: "features",
    full: {
      feed: "es-minetur-fuel",
      at: "2026-10-04T01:20:00Z",
      payloads: { main: "fuel/minetur-stations.json" },
      gives: { features: 2, observations: 12 },
    },
  },
  "fuel/prix-carburants": {
    kind: "features",
    full: {
      feed: "fr-prixcarburants-fuel",
      at: "2026-10-17T12:15:00Z",
      payloads: { main: "fuel/prix-carburants.json" },
      gives: { features: 5, observations: 47 },
    },
  },
  "fuel/tankerkoenig": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "de-tankerkoenig-fuel",
      at: "2026-10-04T01:20:00Z",
      payloads: { main: "fuel/tankerkoenig-list.json" },
      gives: { features: 3, observations: 11 },
    },
  },
  "fuel/econtrol": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "at-econtrol-fuel",
      at: "2026-10-04T01:20:00Z",
      payloads: { main: "fuel/econtrol-by-address-die.json" },
      gives: { features: 10, observations: 15 },
    },
  },
  "fuel/overpass": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "osm-fuel",
      at: "2026-10-04T01:20:00Z",
      payloads: { main: "fuel/overpass-fuel.json" },
      gives: { features: 38, observations: 180 },
    },
  },
  "parking/geojson": {
    kind: "features",
    full: {
      feed: "at-5-salzburg-parking",
      at: "2026-10-05T03:13:00Z",
      payloads: { main: "parking/salzburg.geojson" },
      gives: { features: 5, observations: 6 },
    },
  },
  "parking/json": {
    kind: "features",
    full: {
      feed: "es-ct-barcelona-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: { main: "parking/barcelona.json" },
      gives: { features: 3 },
    },
  },
  "parking/csv": {
    kind: "features",
    full: {
      feed: "es-md-madrid-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: { main: "parking/madrid.csv" },
      gives: { features: 4 },
    },
    passes: { main: ["cut-row"] },
  },
  "parking/parkapi-v3": {
    kind: "features",
    full: {
      feed: "de-bw-mobidata-parking",
      at: "2026-10-17T12:12:00Z",
      payloads: {
        main: "parking/parkapi-v3-sites.json",
        sources: "parking/parkapi-v3-sources.json",
        spots: "parking/parkapi-v3-spots.json",
      },
      // Toll Collect's lorry park and its readings are left out for its licence.
      gives: { features: 7, observations: 6 },
    },
  },
  "parking/datex2": {
    kind: "features",
    full: {
      feed: "nl-ndw-truck-parking",
      at: "2026-10-05T03:33:00Z",
      payloads: { sites: "parking/ndw-truck-table.xml", status: "parking/ndw-truck-status.xml" },
      gives: { features: 2, observations: 10, offers: 1 },
    },
  },
  "parking/datex2-light": {
    kind: "features",
    full: {
      feed: "de-nw-mobidrom-parkride-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: { main: "parking/mobidrom-parkride.json" },
      gives: { features: 4, observations: 1 },
    },
  },
  "parking/overpass": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "osm-parking",
      at: "2026-10-05T03:44:00Z",
      payloads: { main: "parking/overpass-parking.json" },
      gives: { features: 6 },
    },
  },
  "parking/db-bahnpark": {
    kind: "features",
    full: {
      feed: "de-db-bahnpark-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: { main: "parking/db-bahnpark-sample.json" },
      gives: { features: 3, offers: 1 },
    },
  },
  "parking/rdw": {
    kind: "features",
    full: {
      feed: "nl-rdw-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: {
        specs: "parking/rdw-nl-specs.json",
        areas: [
          "parking/rdw-nl-garage.json",
          "parking/rdw-nl-pnr.json",
          "parking/rdw-nl-carpool.json",
        ],
      },
      gives: { features: 3 },
    },
  },
  "parking/sbb": {
    kind: "features",
    full: {
      feed: "ch-sbb-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: { main: "parking/sbb-parking.json" },
      gives: { features: 5, observations: 2, offers: 5 },
    },
  },
  "parking/opendatahub": {
    kind: "features",
    full: {
      feed: "it-32-opendatahub-parking",
      at: "2026-05-23T12:00:00Z",
      payloads: {
        sites: "parking/opendatahub-it-stations.json",
        status: "parking/opendatahub-it-measurements.json",
      },
      gives: { features: 3, observations: 3 },
    },
  },
  "parking/taipei": {
    kind: "features",
    full: {
      feed: "tw-tpe-pma-parking",
      at: "2026-11-07T08:11:00Z",
      payloads: { sites: "parking/taipei-sites.xml", status: "parking/taipei-status.xml" },
      gives: { features: 5, observations: 8 },
    },
  },
  "parking/hdb": {
    kind: "features",
    full: {
      feed: "sg-hdb-parking",
      at: "2026-05-23T02:00:00Z",
      payloads: { sites: "parking/singapore-static.json", status: "parking/singapore-live.json" },
      gives: { features: 2, observations: 5 },
    },
  },
  "parking/utmc": {
    kind: "features",
    full: {
      feed: "gb-eng-netraveldata-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: {
        sites: "parking/utmc-static-sample.json",
        status: "parking/utmc-dynamic-sample.json",
      },
      gives: { features: 2, observations: 6 },
    },
  },
  "parking/tfnsw": {
    kind: "features",
    full: {
      feed: "au-nsw-tfnsw-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: { main: "parking/tfnsw-full-list.json" },
      gives: { features: 3, observations: 6 },
    },
  },
  "parking/vegvesen-parkreg": {
    kind: "features",
    full: {
      feed: "no-vegvesen-parking",
      at: "2026-10-05T03:12:00Z",
      payloads: {
        main: "parking/vegvesen-parkreg.json",
        inventory: "parking/vegvesen-parkreg.json",
      },
      gives: { features: 2 },
    },
  },
  "charging/geojson": {
    kind: "features",
    full: {
      feed: "au-vic-deeca-charging",
      at: "2026-10-06T02:15:00Z",
      payloads: { main: "charging/au-vic.geojson" },
      gives: { features: 5 },
    },
  },
  "charging/json": {
    kind: "features",
    candidate: false,
    full: {
      feed: {
        layout: { lon: "lon", lat: "lat" },
        charging: { id: "id", connectors: { row: {} } },
      },
      at: "2026-10-05T12:00:00Z",
      payloads: { main: json([{ id: "a", lon: 8.54, lat: 47.37 }]) },
      gives: { features: 1 },
    },
  },
  "charging/csv": {
    kind: "features",
    full: {
      feed: "be-wal-spw-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/be-wal-spw.csv" },
      gives: { features: 4 },
    },
    passes: { main: ["cut-row"] },
  },
  "charging/ocpi": {
    kind: "features",
    full: {
      feed: "de-bw-mobidata-charging",
      at: "2026-10-06T03:00:00Z",
      payloads: {
        main: "ocpi/ocpdb-locations.json",
        tariffs: "ocpi/ocpdb-tariffs.json",
        associations: "ocpi/ocpdb-associations.json",
        sources: "ocpi/ocpdb-sources.json",
      },
      gives: { features: 3, observations: 9, offers: 3 },
    },
    status: {
      payloads: { status: OCPDB_STATES },
      gives: { observations: 9 },
      changes: ["262347503", "262347502"].map((componentKey) => ({
        subject: {
          kind: "feature",
          featureId: "oc:feature:de-bw-mobidata-charging:308744",
          componentKey,
        },
        property: "charging.evse_status",
        phenomenonTime: { instant: "2026-10-06T02:59:00Z" },
        result: { type: "category", value: "charging", vocabulary: "evse_status" },
      })),
    },
  },
  "charging/oicp": {
    kind: "features",
    candidate: false,
    full: {
      feed: {},
      at: "2026-10-06T02:45:56Z",
      payloads: { main: "charging/oicp-data.json", status: "charging/oicp-status.json" },
      gives: { features: 6, observations: 13 },
    },
    status: { payloads: { status: "charging/oicp-status.json" }, gives: { observations: 13 } },
  },
  "charging/datex2": {
    kind: "features",
    full: {
      feed: "pt-mobie-charging",
      at: "2026-12-30T14:56:00Z",
      payloads: { main: "datex2/pt-mobie-table.xml", status: "datex2/pt-mobie-status.xml" },
      gives: { features: 5, observations: 13 },
    },
    status: { payloads: { status: "datex2/pt-mobie-status.xml" }, gives: { observations: 13 } },
  },
  "charging/digitraffic": {
    kind: "features",
    full: {
      feed: "fi-digitraffic-charging",
      at: "2026-10-06T00:10:00Z",
      payloads: {
        main: "ocpi/digitraffic-locations.json",
        status: "ocpi/digitraffic-statuses.json",
        tariffs: "ocpi/digitraffic-tariffs.json",
      },
      // A third tariff has its price in its text alone.
      gives: { features: 5, observations: 8, offers: 1 },
    },
    status: { payloads: { status: "ocpi/digitraffic-statuses.json" }, gives: { observations: 8 } },
  },
  "charging/tii-dxp": {
    kind: "features",
    full: {
      feed: "ie-tii-charging",
      at: "2026-12-28T10:42:00Z",
      payloads: {
        main: "charging/tii-dxp-static.json",
        status: "charging/tii-dxp-dynamic.json",
        tariffs: "charging/tii-dxp-tariffs.json",
      },
      gives: { features: 6, observations: 12, offers: 6 },
    },
    status: { payloads: { status: "charging/tii-dxp-dynamic.json" }, gives: { observations: 12 } },
  },
  "charging/ich-tanke-strom": {
    kind: "features",
    full: {
      feed: "ch-bfe-charging",
      at: "2026-12-29T10:40:00Z",
      payloads: {
        main: "charging/ch-bfe-locations.json",
        status: "charging/ch-bfe-status.json",
        tariffs: "charging/ch-bfe-tariffs.json",
      },
      gives: { features: 5, observations: 11, offers: 5 },
    },
    status: { payloads: { status: "charging/ch-bfe-status.json" }, gives: { observations: 11 } },
  },
  "charging/myfah": {
    kind: "features",
    full: {
      feed: "gr-myfah-charging",
      at: "2026-12-30T13:21:00Z",
      payloads: { main: "charging/gr-myfah-static.json", status: "charging/gr-myfah-dynamic.json" },
      gives: { features: 7, observations: 11, offers: 9 },
    },
    status: { payloads: { status: "charging/gr-myfah-dynamic.json" }, gives: { observations: 11 } },
  },
  "charging/overpass": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "osm-charging",
      at: "2026-10-06T02:47:00Z",
      payloads: { main: "charging/overpass-charging.json" },
      gives: { features: 12 },
    },
  },
  "charging/bnetza": {
    kind: "features",
    full: {
      feed: "de-bnetza-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/bnetza.csv" },
      gives: { features: 12 },
    },
    passes: { main: ["cut-row"] },
  },
  "charging/geofa": {
    kind: "features",
    full: {
      feed: "dk-geofa-charging",
      at: "2026-11-08T16:00:00Z",
      payloads: { main: "charging/geofa/agreeing-versions.json" },
      gives: { features: 5 },
    },
  },
  "charging/irve": {
    kind: "features",
    full: {
      feed: "fr-irve-charging",
      at: "2026-10-06T05:40:00Z",
      payloads: {
        main: "charging/irve-static.csv",
        status: "charging/irve-dynamic.csv",
        tariffs: "charging/irve-tariffs.csv",
      },
      gives: { features: 5, observations: 4, offers: 1 },
    },
    status: { payloads: { status: "charging/irve-dynamic.csv" }, gives: { observations: 4 } },
    passes: { main: ["cut-row"], status: ["cut-row"], tariffs: ["cut-row"] },
  },
  "charging/afdc": {
    kind: "features",
    full: {
      feed: "us-afdc-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/afdc.json" },
      gives: { features: 3 },
    },
    described: {
      feed: "us-afdc-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: {
        main: "charging/afdc-more.json",
        networks: json([{ key: "Tesla", name: "Tesla, Inc." }]),
      },
    },
  },
  "charging/nobil": {
    kind: "features",
    full: {
      feed: "no-nobil-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/nobil.json" },
      gives: { features: 2 },
    },
  },
  "charging/eipa": {
    kind: "features",
    full: {
      feed: "pl-eipa-charging",
      at: "2026-07-29T04:00:00Z",
      payloads: {
        pools: "charging/eipa-pool.json",
        stations: "charging/eipa-station.json",
        points: "charging/eipa-point.json",
        operators: "charging/eipa-operator.json",
        dictionary: "charging/eipa-dictionary.json",
        status: "charging/eipa-dynamic.json",
      },
      gives: { features: 2, observations: 2, offers: 2 },
    },
    status: { payloads: { status: "charging/eipa-dynamic.json" }, gives: { observations: 2 } },
  },
  "charging/circuit-electrique": {
    kind: "features",
    full: {
      feed: "ca-circuitelectrique-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/ca-circuit-electrique.csv" },
      gives: { features: 13, offers: 13 },
      excerpt: true,
    },
    passes: { main: ["cut-row"] },
  },
  "charging/dimenc": {
    kind: "features",
    full: {
      feed: "nc-dimenc-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: {
        main: "charging/nc-dimenc-stations.json",
        points: "charging/nc-dimenc-points.json",
      },
      gives: { features: 7 },
    },
  },
  "charging/cynap": {
    kind: "features",
    full: {
      feed: "cy-cynap-charging",
      at: "2026-10-06T04:08:00Z",
      payloads: { main: "charging/cynap.xml" },
      gives: { features: 6 },
    },
  },
  "charging/chargy": {
    kind: "features",
    full: {
      feed: "lu-chargy-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/chargy.kml" },
      gives: { features: 6, observations: 24 },
    },
  },
  "charging/evroam": {
    kind: "features",
    full: {
      feed: "nz-nzta-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/evroam.geojson" },
      gives: { features: 6 },
    },
  },
  "charging/keco": {
    kind: "features",
    full: {
      feed: "kr-keco-charging",
      at: "2026-10-06T03:00:00Z",
      payloads: { main: "charging/keco-info.json", status: KECO_STATES },
      gives: { features: 1, observations: 1 },
    },
    status: { payloads: { status: KECO_STATES }, gives: { observations: 1 } },
  },
  "charging/lta": {
    kind: "features",
    full: {
      feed: "sg-lta-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/lta-batch.json" },
      gives: { features: 2, observations: 4, offers: 3 },
    },
  },
  "charging/tdx": {
    kind: "features",
    full: {
      feed: "tw-tdx-charging",
      at: "2026-10-06T04:15:00Z",
      payloads: {
        sites: "charging/tdx-station.json",
        tariffs: "charging/tdx-rate.json",
        status: "charging/tdx-live.json",
      },
      gives: { features: 4, observations: 15, offers: 2 },
    },
    status: { payloads: { status: "charging/tdx-live.json" }, gives: { observations: 15 } },
    described: {
      feed: "tw-tdx-charging",
      at: "2026-10-06T04:15:00Z",
      payloads: {
        sites: "charging/tdx-station.json",
        status: "charging/tdx-live.json",
        operators: tdxRows("Operators", {
          OperatorID: "90807408",
          OperatorName: { Zh_tw: "測試營運商" },
        }),
        points: tdxRows("ChargingPoints", {
          StationID: "TPE0201U03",
          ChargingPointID: "90807408-PCP03576",
          Floor: "B1",
        }),
        servicetimes: tdxRows("ServiceTimes", {
          StationID: "TPE0201U03",
          OpeningHours: [{ ServiceType: 3, DayType: 2, StartTime: "08:00", EndTime: "20:00" }],
        }),
      },
    },
  },
  "charging/ocm": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "ocm-charging",
      at: "2026-10-05T12:00:00Z",
      payloads: { main: "charging/ocm.json" },
      // Two more have a provider whose licence does not let them pass on.
      gives: { features: 3 },
    },
  },
  "charging/pun": {
    kind: "features",
    delivery: "generation",
    full: {
      feed: "it-agid-pun-charging",
      at: "2026-11-07T12:00:00Z",
      payloads: { main: PUN_GENERATION },
      gives: { features: 18 },
    },
  },
  "cameras/geojson": {
    kind: "features",
    full: {
      feed: "no-vegvesen-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/no-vegvesen-cctvsimple.json" },
      gives: { features: 4, observations: 7 },
      excerpt: true,
    },
  },
  "cameras/json": {
    kind: "features",
    full: {
      feed: "us-ca-caltrans-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/us-ca-caltrans-d7.json" },
      gives: { features: 4, observations: 4 },
    },
  },
  "cameras/csv": {
    kind: "features",
    full: {
      feed: "ca-bc-drivebc-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/ca-bc-drivebc.csv" },
      gives: { features: 47, observations: 61 },
      excerpt: true,
    },
    passes: { main: ["cut-row"] },
  },
  "cameras/overpass": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "osm-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/osm-cameras.json" },
      gives: { features: 9, observations: 9 },
    },
  },
  "cameras/digitraffic": {
    kind: "features",
    full: {
      feed: "fi-digitraffic-cameras",
      at: "2026-10-08T07:17:00Z",
      payloads: {
        sites: "cameras/fi-digitraffic-stations.json",
        details: [
          "cameras/fi-digitraffic-station-C01503.json",
          "cameras/fi-digitraffic-station-C01632.json",
        ],
        status: "cameras/fi-digitraffic-data.json",
      },
      gives: { features: 3, observations: 7 },
    },
    status: {
      payloads: { status: "cameras/fi-digitraffic-data.json" },
      gives: { observations: 7 },
    },
    // What a station's details and its image times add to the station list.
    passes: { details: ["beside"], status: ["beside"] },
  },
  "cameras/trafikverket": {
    kind: "features",
    full: {
      feed: "se-trafikverket-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/se-trafikverket-cameras.json" },
      gives: { features: 3, observations: 3 },
    },
  },
  "cameras/ibi511": {
    kind: "features",
    full: {
      feed: "ca-on-511-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/ca-on-511-cameras.json" },
      gives: { features: 3, observations: 5 },
    },
  },
  "cameras/tdx": {
    kind: "features",
    full: {
      feed: "tw-tdx-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/tw-tdx-cctv-highway.json" },
      gives: { features: 3, observations: 3 },
    },
  },
  "cameras/hk-td": {
    kind: "features",
    full: {
      feed: "hk-td-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/hk-td-cameras-en.xml", names: "cameras/hk-td-cameras-tc.xml" },
      gives: { features: 3, observations: 3 },
    },
  },
  "cameras/datex2": {
    kind: "features",
    full: {
      feed: "es-dgt-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "datex2/es-dgt-cameras.xml" },
      gives: { features: 3, observations: 3 },
    },
  },
  "cameras/windy": {
    kind: "features",
    delivery: "cells",
    full: {
      feed: "windy-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/windy-webcams.json" },
      gives: { features: 3, observations: 3 },
    },
  },
  "cameras/tfl": {
    kind: "features",
    full: {
      feed: "gb-eng-tfl-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/gb-eng-tfl-jamcams.json" },
      gives: { features: 3, observations: 3 },
    },
  },
  "cameras/nps": {
    kind: "features",
    full: {
      feed: "us-nps-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/us-nps-webcams.json" },
      gives: { features: 4, observations: 4 },
    },
  },
  "cameras/tripcheck": {
    kind: "features",
    full: {
      feed: "us-or-tripcheck-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/us-or-tripcheck-cctv-inventory.json" },
      gives: { features: 2, observations: 3 },
    },
  },
  "cameras/cars-cctv": {
    kind: "features",
    full: {
      feed: "us-ny-511-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/us-ny-511-cctv.xml" },
      gives: { features: 2, observations: 2 },
    },
  },
  "cameras/quebec-cameras": {
    kind: "features",
    full: {
      feed: "ca-qc-mtmd-cameras",
      at: "2026-10-08T07:00:00Z",
      payloads: { main: "cameras/ca-qc-mtmd.json" },
      gives: { features: 4 },
    },
  },
  "hazards/jma-xml": {
    kind: "situations",
    delivery: "session",
    planned: {
      feed: "jp-jma-quakes",
      at: "2026-11-09T05:10:00Z",
      answer: (operation, { message }) =>
        operation === "index" ? JMA_INDEX : `hazards/jma/live-20261109/${message}.xml`,
      asks: { index: 2, report: 2 },
      gives: { situations: 2 },
    },
  },
  "hazards/geonet": {
    kind: "situations",
    delivery: "session",
    planned: {
      feed: "nz-geonet-quakes",
      at: "2026-11-06T20:10:00Z",
      retained: [],
      answer: (operation) => {
        if (operation === "window") return GEONET_LIST;
        if (operation === "solution") return "hazards/geonet/event.xml";
        return operation === "history"
          ? json({ type: "FeatureCollection", features: [] })
          : GEONET_EVENT;
      },
      asks: { recent: 1, window: 1, detail: 1, history: 1, solution: 1 },
      gives: { situations: 1 },
    },
  },
  "hazards/nsw-rfs": {
    kind: "situations",
    full: {
      feed: "au-nsw-rfs-alerts",
      at: "2026-11-07T17:13:00Z",
      payloads: { alerts: "hazards/nsw-rfs-current.xml" },
      gives: { situations: 17 },
    },
  },
  "hazards/cap": {
    planned: {
      feed: "ar-smn-alerts",
      at: "2026-11-07T15:48:00Z",
      answer: (operation, { name }) =>
        operation === "index"
          ? "hazards/smn/ar-rss.xml"
          : `hazards/smn/cap-${String(name).endsWith("0") ? 1 : 2}.xml`,
      asks: { index: 1, message: 32 },
      gives: { situations: 1 },
    },
    kind: "situations",
    full: {
      feed: "ca-eccc-alerts",
      at: "2026-10-08T21:10:00Z",
      payloads: { alerts: "hazards/eccc-datamart/T_WHCN13_C_CWTO_202610081959_1129882422.cap" },
      gives: { situations: 2 },
    },
    passes: { alerts: ["among"] },
    // A warning that names its area by DWD's warn cell alone.
    described: {
      feed: "de-dwd-alerts",
      at: "2026-10-09T15:00:00Z",
      payloads: {
        alerts: "hazards/dwd-coast-strong-wind-mul.xml",
        areas: ["hazards/dwd-areas-coast.json", "hazards/dwd-areas-lakes.json"],
      },
    },
  },
  "hazards/nws": {
    kind: "situations",
    full: {
      feed: "us-nws-alerts",
      at: "2026-10-08T21:10:00Z",
      payloads: {
        alerts: "hazards/nws-alerts-active.json",
        zones: ["hazards/nws-zone-county-FLC079.json", "hazards/nws-zone-forecast-FLZ019.json"],
      },
      gives: { situations: 5 },
    },
    // The shapes of the zones: without them an alert keeps its codes.
    passes: { zones: ["beside"] },
    nothing: { alerts: json({ type: "FeatureCollection", features: [] }) },
  },
  "hazards/meteoalarm": {
    kind: "situations",
    full: {
      feed: "eu-meteoalarm-alerts",
      at: "2026-09-28T12:00:00Z",
      payloads: {
        alerts: "hazards/meteoalarm-warnings.json",
        geocodes: "hazards/meteoalarm-geocodes.json",
      },
      // Spain's fifth is of awareness level green.
      gives: { situations: 4 },
    },
    // The shapes of the regions: without them a warning keeps its codes.
    passes: { alerts: ["among"], geocodes: ["beside"] },
    described: {
      feed: "eu-meteoalarm-alerts",
      at: "2026-10-05T06:00:00Z",
      payloads: {
        alerts: "hazards/meteoalarm-austria.json",
        geocodes: "hazards/meteoalarm-geocodes.json",
      },
    },
    nothing: { alerts: json({ warnings: [] }) },
  },
  "hazards/firms": {
    kind: "measurements",
    full: {
      feed: "nasa-firms-viirs-fires",
      at: "2026-10-09T01:15:00Z",
      payloads: { main: "hazards/firms-viirs-n21.csv" },
      gives: { observations: 4 },
    },
    passes: { main: ["cut-row"] },
  },
  "hazards/slstr-frp": {
    kind: "measurements",
    full: {
      feed: "eumetsat-slstr-fires",
      at: "2026-10-16T21:00:00Z",
      payloads: {
        granules: "hazards/slstr-frp-granules.json",
        fires: "hazards/slstr-frp-s3b-night.csv",
      },
      gives: { observations: 9 },
    },
    // A granule without an FRP file is one of many; no pixel ends by being absent.
    passes: { fires: ["cut-row", "among"] },
  },
  "hazards/wfigs": {
    kind: "situations",
    full: {
      feed: "us-nifc-fires",
      at: "2026-10-09T01:15:00Z",
      payloads: {
        perimeters: "hazards/nifc-perimeters.geojson",
        incidents: "hazards/nifc-incidents.geojson",
      },
      gives: { situations: 4 },
    },
    nothing: {
      perimeters: json({ type: "FeatureCollection", features: [] }),
      incidents: json({ type: "FeatureCollection", features: [] }),
    },
  },
  "hazards/effis": {
    kind: "situations",
    full: {
      feed: "eu-effis-fires",
      at: "2026-10-09T01:15:00Z",
      payloads: { main: "hazards/effis-burnt-areas.geojson" },
      gives: { situations: 2 },
    },
    nothing: { main: json({ type: "FeatureCollection", features: [] }) },
  },
  "hazards/hms": {
    kind: "situations",
    full: {
      feed: "us-noaa-hms-smoke",
      at: "2026-10-09T01:15:00Z",
      payloads: { main: "hazards/hms-smoke.geojson" },
      gives: { situations: 3 },
    },
    nothing: { main: json({ type: "FeatureCollection", features: [] }) },
  },
  "hazards/usgs": {
    kind: "situations",
    full: {
      feed: "usgs-quakes",
      at: "2026-10-09T01:15:00Z",
      payloads: {
        recent: "hazards/usgs-all-day.geojson",
        window: "hazards/usgs-all-month.geojson",
      },
      gives: { situations: 5 },
    },
    nothing: {
      recent: json({ type: "FeatureCollection", features: [] }),
      window: json({ type: "FeatureCollection", features: [] }),
    },
  },
  "hazards/eonet": {
    kind: "situations",
    full: {
      feed: "nasa-eonet-events",
      at: "2026-10-09T01:15:00Z",
      payloads: { open: "hazards/eonet-open.json", closed: "hazards/eonet-closed.json" },
      gives: { situations: 3 },
    },
    nothing: { open: json({ events: [] }), closed: json({ events: [] }) },
  },
  "hazards/gdacs": {
    kind: "situations",
    full: {
      feed: "gdacs-events",
      at: "2026-10-09T01:15:00Z",
      payloads: { events: "hazards/gdacs-rss.xml", areas: "hazards/gdacs-cap.xml" },
      gives: { situations: 9 },
    },
    nothing: {
      events: Buffer.from('<rss version="2.0"><channel><title>GDACS</title></channel></rss>'),
    },
  },
  "weather/fmi-weather": {
    kind: "features",
    full: {
      feed: "fi-fmi-weather",
      at: "2026-11-07T01:05:00Z",
      payloads: {
        sites: ["weather/fmi/station-101004.xml", "weather/fmi/station-100971.xml"],
        status: "weather/fmi/observations.xml",
      },
      gives: { features: 2, observations: 14 },
    },
    status: { payloads: { status: "weather/fmi/observations.xml" }, gives: { observations: 14 } },
  },
  "weather/eccc-swob": {
    kind: "features",
    full: {
      feed: "ca-eccc-weather",
      at: "2026-11-08T01:10:00Z",
      payloads: { sites: "weather/eccc/stations.json", status: SWOB_STATION },
      gives: { features: 2, observations: 5 },
    },
    status: { payloads: { status: SWOB_STATION }, gives: { observations: 5 } },
  },
  "weather/dwd-cdc-10min": {
    kind: "features",
    full: {
      feed: "de-dwd-cdc-weather",
      at: "2026-11-07T23:05:00Z",
      payloads: {
        tu_stations: "weather/dwd/tu-stations.txt",
        tu: "weather/dwd/tu.zip",
        ff_stations: "weather/dwd/ff-stations.txt",
        ff: "weather/dwd/ff.zip",
        fx_stations: "weather/dwd/fx-stations.txt",
        fx: "weather/dwd/fx.zip",
        rr_stations: "weather/dwd/rr-stations.txt",
        rr: "weather/dwd/rr.zip",
      },
      gives: { features: 2, observations: 7 },
    },
    passes: {
      tu_stations: ["cut-row"],
      ff_stations: ["cut-row"],
      fx_stations: ["cut-row"],
      rr_stations: ["cut-row"],
    },
  },
  "weather/smhi-metobs": {
    kind: "features",
    full: {
      feed: "se-smhi-weather",
      at: "2026-11-08T00:30:00Z",
      payloads: {
        sites: [
          "weather/smhi/1-sites.json.raw",
          "weather/smhi/39-sites.json.raw",
          "weather/smhi/6-sites.json.raw",
          "weather/smhi/12-sites.json.raw",
          "weather/smhi/3-sites.json.raw",
          "weather/smhi/4-sites.json.raw",
          "weather/smhi/21-sites.json.raw",
          "weather/smhi/7-sites.json.raw",
        ],
        status: [
          "weather/smhi/1-status.json.raw",
          "weather/smhi/39-status.json.raw",
          "weather/smhi/6-status.json.raw",
          "weather/smhi/12-status.json.raw",
          "weather/smhi/3-status.json.raw",
          "weather/smhi/4-status.json.raw",
          "weather/smhi/21-status.json.raw",
          "weather/smhi/7-status.json.raw",
        ],
      },
      gives: { features: 221, observations: 1322 },
    },
    status: {
      payloads: {
        status: [
          "weather/smhi/1-status.json.raw",
          "weather/smhi/39-status.json.raw",
          "weather/smhi/6-status.json.raw",
          "weather/smhi/12-status.json.raw",
          "weather/smhi/3-status.json.raw",
          "weather/smhi/4-status.json.raw",
          "weather/smhi/21-status.json.raw",
          "weather/smhi/7-status.json.raw",
        ],
      },
      gives: { observations: 1322 },
    },
  },
  "weather/digitraffic-weather": {
    kind: "features",
    full: {
      feed: "fi-digitraffic-weather",
      at: "2026-10-14T23:25:19Z",
      payloads: {
        sites: "weather/fi-digitraffic-weather-stations.json",
        details: [
          "weather/fi-digitraffic-weather-station-1001.json",
          "weather/fi-digitraffic-weather-station-1030.json",
          "weather/fi-digitraffic-weather-station-1071.json",
          "weather/fi-digitraffic-weather-station-1174.json",
          "weather/fi-digitraffic-weather-station-7037.json",
        ],
        status: "weather/fi-digitraffic-weather-data.json",
      },
      gives: { features: 6, observations: 83 },
    },
    status: {
      payloads: { status: "weather/fi-digitraffic-weather-data.json" },
      gives: { observations: 79 },
    },
    // A station is written for what its details or its values say it measures.
    passes: { details: ["beside", "among"], status: ["beside", "among"] },
  },
  "vehicles/iowa-avl": {
    kind: "measurements",
    full: {
      feed: "us-ia-iowadot-maintenance",
      at: "2026-11-09T17:27:00Z",
      payloads: { main: "vehicles/iowa-live-1.json.txt" },
      gives: { features: 39, observations: 39 },
    },
  },
  "vehicles/digitraffic": {
    kind: "measurements",
    full: {
      feed: "fi-digitraffic-maintenance",
      at: "2026-10-15T07:04:51Z",
      payloads: {
        main: "vehicles/fi-digitraffic-maintenance-latest-paired.json",
        routes: "vehicles/fi-digitraffic-maintenance-routes.json",
      },
      gives: { observations: 5 },
    },
    // The trails behind the positions.
    passes: { routes: ["beside"] },
  },
  "border/cbp-bwt": {
    kind: "features",
    full: {
      feed: "us-cbp-waits",
      at: "2026-10-14T23:38:05Z",
      payloads: { main: "border/cbp-bwtnew.json" },
      gives: { features: 10, observations: 49 },
    },
  },
  "border/cbsa-bwt": {
    kind: "features",
    full: {
      feed: "ca-cbsa-waits",
      at: "2026-10-14T23:38:05Z",
      payloads: { main: "border/cbsa-bwt-eng.csv" },
      gives: { features: 30, observations: 57 },
    },
    passes: { main: ["cut-row"] },
  },
  "border/granica-html": {
    kind: "features",
    full: {
      feed: "pl-granica-waits",
      at: "2026-11-08T07:22:57Z",
      payloads: { main: "border/granica-2026-11-08.html.txt" },
      gives: { features: 3, observations: 6 },
    },
  },
};

const way = {
  type: "way",
  id: 7,
  tags: { highway: "trunk", maxspeed: "100" },
  geometry: [
    { lon: 24.9, lat: 60.2 },
    { lon: 24.91, lat: 60.21 },
  ],
};

export const AUXILIARY_LEDGER: Readonly<Record<string, AuxiliaryEntry>> = {
  "roads/osm-overpass-ways": { body: json({ elements: [way] }), gives: 1 },
  "roads/osm-extract-ways": {
    body: json({
      type: "Feature",
      id: "w7",
      geometry: {
        type: "LineString",
        coordinates: [
          [24.9, 60.2],
          [24.91, 60.21],
        ],
      },
      properties: { highway: "trunk" },
    }),
    gives: 1,
  },
  "roads/osm-overpass-maxspeed": { body: json({ elements: [way] }), gives: 1 },
  "roads/fintraffic-stations": { body: "roads/flow/fintraffic-stations.json", gives: 2 },
  "roads/fintraffic-free-flow": {
    arguments: { on: "2026-07-01T00:00:00Z" },
    body: json({
      id: 23001,
      sensorConstantValues: ["VVAPAAS1", "VVAPAAS2"].map((name) => ({
        name,
        value: 118,
        validFrom: "01-01",
        validTo: "12-31",
      })),
    }),
    gives: 2,
  },
  "roads/autobahn-index": {
    body: "roads/autobahn/road-index.json",
    gives: 5,
    resolver: "autobahn-index",
  },
  "roads/wzdx-registry": {
    body: "roads/wzdx/registry.json",
    gives: 8,
    resolver: "wzdx-registry",
  },
  "charging/ocpi-versions": {
    body: json({
      status_code: 1000,
      data: [{ version: "2.2.1", url: "https://party.example/ocpi/2.2.1" }],
    }),
    gives: 1,
  },
  "charging/ocpi-modules": {
    arguments: { version: "2.2.1" },
    body: json({
      status_code: 1000,
      data: {
        version: "2.2.1",
        endpoints: [
          { identifier: "locations", role: "SENDER", url: "https://party.example/2.2.1/locations" },
        ],
      },
    }),
    gives: 1,
  },
};

/** Decoders a slot has beside the one its ledger call reads its table with. */
export const OTHER_DECODERS: Readonly<Record<string, { feed: string; document: Buffer }>> = {
  "roads/datex2-measured france-comptage-csv": {
    feed: "fr-dir-flow",
    // Lambert 93 metres near Paris; the last five columns hold the line's ends and a code.
    document: Buffer.from(
      "code_pme;x_deb;y_deb;x_fin;y_fin;code\nMXX1.a1;652000;6862000;652100;6862100;1\n",
    ),
  },
};
