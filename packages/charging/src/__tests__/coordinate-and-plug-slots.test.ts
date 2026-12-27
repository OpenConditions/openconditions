import { drainSkipped, type FeedPayloads } from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { chargingDomain } from "../domain.js";
import { catalogFeed, parseContext } from "./helpers/charging-feed.js";
import { sealFailures } from "./helpers/seal.js";

const json = (value: unknown) => [Buffer.from(JSON.stringify(value))];
function parse(id: string, payloads: FeedPayloads) {
  const feed = catalogFeed(id);
  drainSkipped(id);
  const out = chargingDomain.formats[feed.format]!.parse(
    feed,
    payloads,
    parseContext("2026-10-06T06:00:00Z"),
  );
  expect(sealFailures(out.features)).toEqual([]);
  return { sites: out.features, skipped: drainSkipped(id) };
}

test("EIPA falls back past missing pool and station ordinates without inventing point positions", () => {
  const { sites, skipped } = parse("pl-eipa-charging", {
    pools: json([{ id: 1, latitude: null, longitude: 16 }]),
    stations: json([
      { pool_id: 1, id: 2, type: "E", latitude: 50, longitude: " " },
      { pool_id: 1, id: 3, type: "E", latitude: 52, longitude: 16 },
    ]),
    points: json([
      { station_id: 2, id: 4 },
      { station_id: 3, id: 5 },
    ]),
  });
  expect(sites).toMatchObject([
    {
      location: { geometry: { coordinates: [16, 52] } },
      components: [{ key: "4" }, { key: "5", position: { coordinates: [16, 52] } }],
    },
  ]);
  expect(sites[0]).not.toHaveProperty("components.0.position");
  expect(skipped).toEqual({});
});

test("EVRoam rejects a blank ordinate before deriving the site ID and keeps a real zero", () => {
  const features = [
    [175, " "],
    [0, 52],
  ].map((coordinates) => ({ properties: { name: "A" }, geometry: { type: "Point", coordinates } }));
  const { sites, skipped } = parse("nz-nzta-charging", { main: json({ features }) });
  expect(sites).toMatchObject([{ id: "oc:feature:nz-nzta-charging:52,0,a" }]);
  expect(skipped).toEqual({ no_geometry: 1 });
});

test("TDX requires both ordinates and accepts a zero latitude", () => {
  const { sites, skipped } = parse("tw-tdx-charging", {
    sites: json(
      [null, 0].map((PositionLat, i) => ({ StationID: String(i), PositionLat, PositionLon: 121 })),
    ),
  });
  expect(sites).toMatchObject([{ location: { geometry: { coordinates: [121, 0] } } }]);
  expect(skipped).toEqual({ no_geometry: 1 });
});

const oicp = (...records: unknown[]) => parse("ch-bfe-charging", { main: json(records) });
const charger = { EvseID: "DE*ABC*E1", GeoCoordinates: { Google: "52.1 13" } };
test("OICP checks both decimal and Google coordinates, including the entrance", () => {
  const { sites, skipped } = oicp(
    { ...charger, GeoCoordinates: { DecimalDegree: { Latitude: " ", Longitude: 13 } } },
    { ...charger, GeoCoordinates: { Google: "52," } },
    { ...charger, GeoCoordinates: { Google: "0,13" }, GeoChargingPointEntrance: { Google: ",13" } },
  );
  expect(sites).toMatchObject([{ location: { geometry: { coordinates: [13, 0] } } }]);
  expect(sites[0]).not.toHaveProperty("details.entrance");
  expect(skipped).toEqual({ no_geometry: 2 });
});

test("OICP pairs original plug and facility slots even when either list has holes", () => {
  const { sites } = oicp(
    {
      ...charger,
      Plugs: ["Type 2 Outlet", "CHAdeMO"],
      ChargingFacilities: [null, { Power: 100, PowerType: "DC" }],
    },
    {
      ...charger,
      EvseID: "DE*ABC*E2",
      Plugs: [null, "CHAdeMO"],
      ChargingFacilities: [{ Power: 11 }, { Power: 50 }],
    },
  );
  expect(sites[0]).toMatchObject({
    components: [
      { key: "DE*ABC*E1" },
      { key: "DE*ABC*E1/1", details: { standard: "IEC_62196_T2" } },
      { key: "DE*ABC*E1/2", details: { standard: "CHADEMO", maxPowerKw: 100 } },
      { key: "DE*ABC*E2" },
      { key: "DE*ABC*E2/2", details: { standard: "CHADEMO", maxPowerKw: 50 } },
    ],
  });
  expect(sites[0]).not.toHaveProperty("components.1.details.maxPowerKw");
});

test("OICP position groups publish only an operator common to every EVSE", () => {
  const a = { ...charger, OperatorName: "A" };
  const b = { ...charger, EvseID: "DE*XYZ*E2", OperatorName: "B" };
  for (const rows of [
    [a, b],
    [b, a],
  ]) {
    const { sites } = oicp(...rows);
    expect(sites).toMatchObject([
      {
        id: "oc:feature:ch-bfe-charging:52.10000,13.00000",
        components: [{ key: a.EvseID }, { key: b.EvseID }],
      },
    ]);
    expect(sites[0]).not.toHaveProperty("operator");
  }
  expect(oicp(a, { ...b, OperatorName: "A" }).sites[0]).toMatchObject({
    operator: { name: [{ text: "A" }] },
  });
});
