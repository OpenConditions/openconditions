import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { LookupFn } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { clearReferenceCaches } from "../pipeline/reference.js";
import { runSource } from "../pipeline/run.js";
import { repoFeed } from "./helpers/catalog.js";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;
useTestSql(
  (client) => {
    sql = client;
  },
  { max: 2 },
);

const fixture = (name: string) =>
  readFileSync(
    new URL(
      `../../../../packages/roads/src/__tests__/fixtures/ndw-travel-times/${name}`,
      import.meta.url,
    ),
    "utf8",
  );
const ROUTES = fixture("routes.xml");
const READINGS = fixture("readings.xml");
const FAST = "RWS08_VZP_001";
const CITY = "ABM01_1084_1086";
const feed = repoFeed("nl-ndw-traveltimes");
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

/** One poll, `minutes` after the captured publication, of documents as the publisher would then serve them. */
function poll(minutes: number, { routes = ROUTES, readings = READINGS } = {}) {
  const shifted = (time: string) => new Date(Date.parse(time) + minutes * 60_000).toISOString();
  const later = readings
    .replaceAll("2026-12-29T19:26:00Z", shifted("2026-12-29T19:26:00Z").replace(".000Z", "Z"))
    .replaceAll("2026-12-29T19:27:00.000453934Z", shifted("2026-12-29T19:27:00Z"));
  const fetchFn = async (url: string | URL | Request) =>
    new Response(
      new Uint8Array(gzipSync(String(url) === feed.endpoints["sites"]?.url ? routes : later)),
    );
  return runSource(feed, {
    sql,
    fetch: fetchFn as typeof fetch,
    now: () => shifted("2026-12-29T19:28:37Z"),
    lookup,
  });
}

/** `xml` with `change` applied to one site of it. */
const edit = (xml: string, id: string, change: (site: string) => string) =>
  xml
    .split("\n")
    .map((line) => (line.includes(`id="${id}"`) ? change(line) : line))
    .join("\n");

async function latest(id: string) {
  const [row] = await sql`
    SELECT l.value_num, l.reading->'result'->>'type' AS result, l.reading->'measurement' AS measurement,
      l.reading #>> '{provenance,recordVersion}' AS revision, l.effective_from, l.effective_until
      FROM conditions.observation_latest l
     WHERE l.feature_id = ${`oc:feature:${feed.id}:${id}`} AND l.property = 'traffic.travel_time'`;
  return row;
}

async function route(id: string) {
  const [row] = await sql`
    SELECT kind, tombstone_reason, revision, record->'details' AS details, record->'provenance' AS provenance,
      ST_GeometryType(geom) AS geometry
      FROM conditions.feature WHERE id = ${`oc:feature:${feed.id}:${id}`}`;
  return row;
}

beforeEach(async () => {
  clearReferenceCaches();
  await sql`TRUNCATE conditions.observation_latest, conditions.feature, conditions.source_status CASCADE`;
});

describe("the NDW travel time feed", () => {
  it("stores each route once and its journey time with the publisher's evidence", async () => {
    expect((await poll(0)).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({
      value_num: 23.347067,
      result: "quantity",
      revision: "61",
      effective_from: new Date("2026-12-29T19:26:00Z"),
      effective_until: new Date("2026-12-29T19:27:00Z"),
      measurement: {
        method: "reconstituted",
        expected: { value: 24.114155, unit: "s" },
        availabilityPct: 100,
        coveragePct: 100,
        timelinessPct: 99.676636,
      },
    });
    expect(await route(FAST)).toMatchObject({
      kind: "travel_time_route",
      geometry: "ST_LineString",
      details: { length: { value: 770.319, unit: "m" }, equipment: "probe" },
      provenance: { recordVersion: "61", attribution: { license: "CC0-1.0" } },
    });
    expect((await poll(5)).error).toBeUndefined();
    expect(await route(FAST)).toMatchObject({ revision: 1 });
    const [counts] = await sql`
      SELECT (SELECT count(*)::int FROM conditions.feature) AS routes,
        (SELECT count(*)::int FROM conditions.observation_latest) AS series,
        (SELECT count(*)::int FROM conditions.observation) AS history`;
    expect(counts).toEqual({ routes: 5, series: 5, history: 0 });
  });

  it("replaces a time with unknown as soon as the publisher has none", async () => {
    await poll(0);
    const readings = edit(READINGS, FAST, (s) =>
      s.replace("<roa:duration>23.347067", "<roa:duration>-1.0"),
    );
    expect((await poll(5, { readings })).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({
      value_num: null,
      result: "unknown",
      measurement: null,
      effective_from: new Date("2026-12-29T19:31:00Z"),
    });
    expect(await latest(CITY)).toMatchObject({ value_num: 25.521532 });
    // The next good reading is taken up again.
    await poll(10);
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067, result: "quantity" });
  });

  it("withdraws a time of a revision it cannot place until the table catches up", async () => {
    await poll(0);
    const revised = (xml: string) =>
      edit(xml, FAST, (s) => s.replace('version="61"', 'version="62"'));
    const readings = revised(READINGS);
    expect(await poll(5, { readings })).toMatchObject({ skipped: { no_geometry: 1 } });
    expect(await latest(FAST)).toMatchObject({ result: "unknown", revision: "61" });

    clearReferenceCaches();
    await poll(10, { readings, routes: revised(ROUTES) });
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067, revision: "62" });
    expect(await route(FAST)).toMatchObject({ revision: 2 });
  });

  it("withdraws a route the table no longer defines", async () => {
    await poll(0);
    const without = (xml: string) =>
      xml
        .split("\n")
        .filter((line) => !line.includes(`id="${FAST}"`))
        .join("\n");
    clearReferenceCaches();
    expect((await poll(5, { routes: without(ROUTES), readings: without(READINGS) })).error).toBe(
      undefined,
    );
    expect(await route(FAST)).toMatchObject({ tombstone_reason: "withdrawn" });
    expect(await route(CITY)).toMatchObject({ tombstone_reason: null });
  });

  it("keeps the last publication when a document breaks off", async () => {
    await poll(0);
    const result = await poll(5, { readings: READINGS.slice(0, READINGS.length / 2) });
    expect(result.error).toBeDefined();
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067 });
    expect(await route(FAST)).toMatchObject({ tombstone_reason: null });
  });
});
