import { drainSkipped } from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { parseBnetza } from "../formats/bnetza.js";
import { parseGeofa } from "../formats/geofa.js";
import { parseLayout } from "../formats/layout.js";
import { parseNobil } from "../formats/nobil.js";
import { parseOverpassCharging } from "../formats/overpass.js";
import { catalogFeed, parseContext, walloniaFeed } from "./helpers/charging-feed.js";

const ctx = parseContext("2026-10-06T06:00:00Z");
const main = (doc: unknown) => ({
  main: [Buffer.from(typeof doc === "string" ? doc : JSON.stringify(doc))],
});

test("BNetzA preserves both time ranges when there is only one weekday", () => {
  const csv =
    "Ladeeinrichtungs-ID;Breitengrad;Längengrad;Öffnungszeiten: Wochentage;Öffnungszeiten: Tageszeiten\n" +
    "78;50,1;8,5;Montag;08:00-11:00|13:00-17:00\n" +
    "79;50,1;8,5;Montag|Dienstag;08:00-11:00\n";
  const { features } = parseBnetza(catalogFeed("de-bnetza-charging"), main(csv), ctx);
  expect(features[0]).not.toHaveProperty("openingHours");
  expect(features[0]).toMatchObject({
    details: { openingHoursText: [{ text: "Montag: 08:00-11:00, 13:00-17:00" }] },
  });
  expect(features[1]).toMatchObject({ openingHours: { osm: "Mo,Tu 08:00-11:00" } });
});

test("GeoFA detects spaced spellings of the same eMI3 identity across facilities", () => {
  const feed = catalogFeed("dk-geofa-charging");
  const facility = (objekt_id: string, internationalt_id: string) => ({
    type: "Feature",
    geometry: { type: "MultiPoint", coordinates: [[12, 55]] },
    properties: {
      objekt_id,
      internationalt_id,
      antal_ladepunkter: 1,
      off_kode: 1,
      statuskode: 3,
      ladefacilitet_type_kode: 1,
      tilgaengelighed_type_kode: 1,
    },
  });
  const payload = main({
    type: "FeatureCollection",
    crs: { properties: { name: "EPSG:4326" } },
    features: [facility("a", "DK*SPA*E1"), facility("b", "DK*SPA*E 1")],
  });
  const partial = parseGeofa(feed, payload, ctx);
  expect(partial.features.map((f) => f["components"] ?? [])).toEqual([[], []]);
  expect(partial.features[1]).toMatchObject({ extras: { internationalt_id: "DK*SPA*E 1" } });
  feed.endpoints["main"]!.geofa = {};
  expect(() => parseGeofa(feed, payload, ctx)).toThrow(/conflicting EVSE identity/);
});

test("a missing layout key leaves literal row keys and grouped connectors intact", () => {
  const csv =
    "CONNECTEUR_ID;EMPLACEMENT_ID;PUISSANCE_KW;WKT_GEOM\n" +
    [";loc;11", "row-1;loc;22", "row-1;loc;33", "row-1:2;loc;44"]
      .map((row) => `${row};POINT (184781.2 128873.1)`)
      .join("\n");
  const { features } = parseLayout(walloniaFeed(), main(csv), ctx);
  expect(features[0]).toMatchObject({
    components: [
      { key: "row-1" },
      { key: "row-1/1", details: { maxPowerKw: 22 } },
      { key: "row-1/2", details: { maxPowerKw: 33 } },
      { key: "row-1:2" },
      { key: "row-1:2/1", details: { maxPowerKw: 44 } },
      { key: "row-1:3" },
      { key: "row-1:3/1", details: { maxPowerKw: 11 } },
    ],
  });
});

test("NOBIL only advertises payment and authentication from charging entries", () => {
  const feed = catalogFeed("no-nobil-charging");
  drainSkipped(feed.id);
  const conn = {
    1: { 4: { attrvalid: "32" } },
    2: { 4: { attrvalid: "70" }, 19: { attrvalid: "2" }, 1: { attrvalid: "4" } },
    3: { 4: { attrvalid: "82" }, 19: { attrvalid: "unknown" } },
  };
  const { features } = parseNobil(
    feed,
    main({ chargerstations: [{ csmd: { id: 7, Position: "(59.9,10.7)" }, attr: { conn } }] }),
    ctx,
  );
  expect(features[0]).toMatchObject({ components: [{ key: "1" }, { key: "1/1" }] });
  expect(features[0]).not.toHaveProperty("access.payment");
  expect(features[0]).not.toHaveProperty("access.authentication");
  expect(drainSkipped(feed.id)).toEqual({ unknown_value: 1 });
});

test("Overpass excludes zero groups without moving the rating, and keeps the one EVSE ID of two charge points with the site", () => {
  const tags = {
    amenity: "charging_station",
    "socket:type2": "0;2",
    "socket:type2:output": "11 kW;22 kW",
    "ref:EU:EVSE": "DE*ABC*E1",
  };
  const { features } = parseOverpassCharging(
    catalogFeed("osm-charging"),
    main({ elements: [{ type: "node", id: 1, lat: 52, lon: 13, tags }] }),
    ctx,
  );
  expect(features[0]).toMatchObject({
    components: [
      { key: "type2-2", details: { quantity: 2 } },
      { key: "type2-2/1", details: { maxPowerKw: 22 } },
    ],
  });
  expect(features[0]?.["externalIds"]).toContainEqual(
    expect.objectContaining({ scheme: "emi3:evse", id: "DEABCE1" }),
  );
  expect(JSON.stringify(features[0]?.["components"])).not.toContain("evseId");
});
