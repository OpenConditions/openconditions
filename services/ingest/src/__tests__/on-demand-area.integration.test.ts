import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { repoFeed } from "./helpers/catalog.js";
import { useOnDemandApi } from "./helpers/on-demand-api.js";

/**
 * Where a cell's request may ask and where its answer may lie, with the readers
 * and the catalogue as they are shipped: the coverage bounds the one, the cell
 * and what its format declares beyond it the other.
 */
const TOKEN = "operator-token-of-the-on-demand-area-suite-0123";
const fixture = (domain: string, name: string) =>
  readFileSync(
    new URL(`../../../../packages/${domain}/src/__tests__/fixtures/${name}`, import.meta.url),
    "utf8",
  );

const asked: string[] = [];
/** What Overpass answers the next cell with; without one, the recorded answer about Germany. */
let elements: object[] | undefined;
const RECORDED: Readonly<Record<string, [string, string]>> = {
  parking: ["parking", "overpass-parking.json"],
  charging_station: ["charging", "overpass-charging.json"],
  fuel: ["fuel", "overpass-fuel.json"],
};
const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
  asked.push(String(input));
  if (new URL(String(input)).hostname === "creativecommons.tankerkoenig.de") {
    return Response.json({ ok: true, status: "ok", stations: [] });
  }
  if (elements !== undefined) return Response.json({ elements });
  const [, amenity = ""] = /"amenity"="(\w+)"/.exec(String(init?.body)) ?? [];
  return new Response(fixture(...RECORDED[amenity]!));
}) as typeof fetch;

const OSM = {
  parking_site: "osm-parking",
  charging_site: "osm-charging",
  fuel_station: "osm-fuel",
} as const;
const api = useOnDemandApi({
  now: new Date("2026-10-06T03:00:00.000Z"),
  token: TOKEN,
  fetch: upstream,
  feeds: [...Object.values(OSM), "de-tankerkoenig-fuel"].map((id) => repoFeed(id)),
  credentials: { "de-tankerkoenig-fuel.api_key": "tk-test-key" },
});

/** Reads the surroundings of a point, and what the source says of its part in the answer. */
async function read(kind: keyof typeof OSM, [lon, lat]: [number, number], source: string) {
  const bbox = [lon, lat, lon + 0.001, lat + 0.001].join(",");
  const body = await api.get(`/features?bbox=${bbox}&kind=${kind}&source=${source}`, true);
  const [part] = (body.coverage as { sources: Record<string, unknown>[] }).sources;
  return { part, records: body.records };
}
const stored = async (source: string) =>
  (
    await api.sql<{ id: string }[]>`
      SELECT id FROM conditions.feature WHERE source_id = ${source} ORDER BY id`
  ).map(({ id }) => id.split(":").at(-1));
const status = async (source: string) =>
  (
    await api.sql<{ last_outcome: string; last_error: string | null }[]>`
      SELECT last_outcome, last_error FROM conditions.source_status WHERE source = ${source}`
  )[0];
const station = (id: number, lon: number, lat: number) => ({
  type: "node",
  id,
  lon,
  lat,
  tags: { amenity: "charging_station" },
});

test.each(Object.entries(OSM))(
  "an answer about another place is none about the cell: %s",
  async (kind, source) => {
    elements = undefined;
    const { part, records } = await read(kind as keyof typeof OSM, [0.01, 0.01], source);
    expect(part).toMatchObject({ complete: false, reason: "failed" });
    expect(records).toEqual([]);
    expect(await stored(source)).toEqual([]);
    expect((await status(source))!.last_error).toMatch(/none of the \d+ records.*lies where/);
  },
);

test("what lies beyond the reach of its format is left out, and the answer says so", async () => {
  // In the cell, just past its edge as the centre of a large site may be, and in the next country.
  elements = [station(1, 10.05, 50.05), station(2, 10.13, 50.05), station(3, 12.5, 50.05)];
  const { part } = await read("charging_site", [10.05, 50.05], "osm-charging");
  expect(part).toMatchObject({ complete: false, reason: "partial" });
  expect(await stored("osm-charging")).toEqual(["node/1", "node/2"]);
  expect((await status("osm-charging"))!.last_error).toContain("lie elsewhere than was asked");
});

test("a record that cannot be placed makes no empty answer", async () => {
  elements = [{ type: "way", id: 9, tags: { amenity: "charging_station" } }];
  const unread = await read("charging_site", [20.05, 50.05], "osm-charging");
  expect(unread.part).toEqual({ id: "osm-charging", complete: false, reason: "partial" });
  expect(await status("osm-charging")).toMatchObject({
    last_outcome: "partial",
    last_error: "none of the 1 records of the answer could be used",
  });
  elements = [];
  const empty = await read("charging_site", [20.25, 50.05], "osm-charging");
  expect(empty.part).toEqual({ id: "osm-charging", complete: true, empty: true });
});

test("nothing is asked for outside a feed's coverage", async () => {
  const before = asked.length;
  // The last corner of Tankerkönig's coverage, which its grid cell reaches 15 km past.
  const { part } = await read("fuel_station", [15.09, 55.09], "de-tankerkoenig-fuel");
  expect(part).toMatchObject({ complete: true });
  const [search] = asked.slice(before).map((url) => new URL(url).searchParams);
  expect([search!.get("lat"), search!.get("lng")]).toEqual(["55.05", "15.05"]);
  expect(Number(search!.get("rad"))).toBeLessThan(7);
});
