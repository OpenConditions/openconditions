import { syncSources } from "@openconditions/storage";
import { setPermissions } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { matchSensors } from "../pipeline/sensor-match.js";
import { readSpeedCoverage } from "../pipeline/speed-coverage.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import {
  seedFlowSource,
  siteKey,
  writeSiteFeature,
  writeSiteReadings,
} from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { speedsOfNow } from "./helpers/speeds-of-now.js";

let sql: postgres.Sql;
useTestSql(
  (client) => {
    sql = client;
  },
  { max: 2 },
);
const at = "2026-01-01T00:00:00.000Z";
const now = () => at;
const src = "nl-ndw-flow";
const token = "operator-token-for-speed-diagnostics-0123456789";
const headers = { authorization: `Bearer ${token}` };
const app = Fastify();
const point = { type: "Point" as const, coordinates: [5.005, 52] };
const link = {
  type: "LineString" as const,
  coordinates: [
    [5, 52],
    [5.01, 52],
    [5.02, 52],
  ],
};

beforeAll(() => {
  registerScope(app, token);
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
});
afterAll(() => app.close());
beforeEach(async () => {
  await sql`TRUNCATE conditions.segment_speed,conditions.segment_observation,conditions.sensor_segment,
    conditions.sensor_match_failure,conditions.speed_coverage,conditions.road_segment,
    conditions.observation_latest,conditions.feature,conditions.source CASCADE`;
  await syncSources(sql, []);
  await sql`INSERT INTO conditions.road_segment(segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,computed_at)
    VALUES ('1:f',1,'f',ST_GeomFromText('LINESTRING(5 52,5.01 52)',4326),'motorway','A1',685,5,${at}),
    ('2:f',2,'f',ST_GeomFromText('LINESTRING(5.01 52,5.02 52)',4326),'motorway','A1',685,5,${at})`;
});

it("counts a site once across ways, overlaps and lanes and separates selection, public permission and routing", async () => {
  await writeSiteReadings(
    sql,
    src,
    [
      { site: "long-private-id", at, speed: 30, geometry: link },
      {
        site: "overlap",
        at,
        speed: 50,
        geometry: {
          type: "LineString",
          coordinates: [
            [5.002, 52],
            [5.008, 52],
          ],
        },
      },
      { site: "counter", at, speed: 0, geometry: point },
      { site: "counter", at, speed: 61, geometry: point, componentKey: "lane" },
      { site: "only-lane", at, speed: 60, geometry: point, componentKey: "lane" },
      { site: "declared", at, los: "heavy", geometry: point },
    ],
    at,
  );
  await writeSiteFeature(sql, src, "empty", point, [{ ref: "A1" }], at);
  await writeSiteReadings(
    sql,
    "other",
    [{ site: "loser", at: "2025-12-31T23:59:00Z", speed: 25, geometry: link }],
    at,
  );
  await seedFlowSource(sql, "unpolled");
  await matchSensors(sql, now);
  expect((await refreshSegmentSpeed(sql, now)).measured).toBe(5);
  const counts = await readSpeedCoverage(sql);
  expect(counts.get(src)).toEqual({
    asOf: at,
    sites: 6,
    withSpeed: 3,
    fresh: 3,
    notFresh: {},
    matched: 3,
    unmatched: {},
    selected: 3,
    published: 3,
    routing: 2,
    publicRouting: 2,
  });
  expect(counts.get("other")).toMatchObject({
    fresh: 1,
    matched: 1,
    selected: 0,
    published: 0,
    routing: 0,
  });
  expect(counts.get("unpolled")).toMatchObject({ sites: 0, fresh: 0, matched: 0, unmatched: {} });
  const status = async (operator: boolean) => {
    const response = await app.inject({ url: "/feeds/status", headers: operator ? headers : {} });
    expect(response.statusCode).toBe(200);
    if (operator) expect(response.headers["cache-control"]).toBe("private, no-store");
    return response.json().feeds.find((f: { id: string }) => f.id === src);
  };
  expect((await status(true)).speedCoverage).toEqual(counts.get(src));
  expect(await status(false)).not.toHaveProperty("speedCoverage");
  const url = "/segments/speed.csv?coverage=1";
  // The refresh above is of a day long past: nothing of it is shown as the present.
  expect((await app.inject(url)).body.split("\n")).toHaveLength(1);
  const refreshed = await speedsOfNow(sql);
  const rich = await app.inject(url);
  const plain = await app.inject("/segments/speed.csv");
  expect(plain.body).not.toContain("speed_sites");
  expect(rich.body).not.toContain("long-private-id");
  const [header, ...rows] = rich.body.split("\n");
  expect(header).toMatch(/shape,valid_until_ms,speed_sites$/);
  expect(rows).toHaveLength(4);
  const tags = rows.map((row) => row.split(",").at(-1)!);
  const prefix = `${src}:${refreshed}:`;
  expect(tags.every((tag) => tag.startsWith(prefix))).toBe(true);
  const sites = tags.map((tag) => tag.slice(prefix.length).split(";"));
  expect(new Set(sites.flat())).toEqual(new Set(["1", "2"]));
  expect(sites.filter((group) => group.length === 2)).toHaveLength(1);
  expect(new Set(sites.filter((group) => group.length === 1).flat()).size).toBe(1);
  expect((await app.inject("/segments/speed.csv?coverage=2")).statusCode).toBe(400);
  // A losing source still controls public eligibility on both ways.
  await setPermissions(sql, "other", { redistribute: "no" });
  await refreshSegmentSpeed(sql, now);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({
    selected: 3,
    published: 0,
    routing: 2,
    publicRouting: 0,
  });
  await speedsOfNow(sql);
  expect((await app.inject(url)).body.split("\n")).toHaveLength(1);
  expect((await app.inject({ url, headers })).body.split("\n")).toHaveLength(5);
});

it("classifies failures before and after the spatial query, including moved and newly arrived sites", async () => {
  await sql`INSERT INTO conditions.road_segment(segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,computed_at)
    VALUES ('1:b',1,'b',ST_GeomFromText('LINESTRING(5.01 52,5 52)',4326),'motorway','A1',685,5,${at})`;
  const base = { at, speed: 12, geometry: point };
  const east = { basis: "compass", value: "unknown", compass: "E" } as const;
  await writeSiteReadings(
    sql,
    src,
    [
      { ...base, site: "tie" },
      { ...base, site: "road", roads: [{ ref: "N2" }] },
      { ...base, site: "moved", direction: east },
      { ...base, site: "far", geometry: { type: "Point", coordinates: [6, 52] } },
      { ...base, site: "conflict", roads: [{ ref: "N2" }] },
      { ...base, site: "inconsistent", los: "heavy" },
      { ...base, site: "missing" },
    ],
    at,
  );
  await writeSiteFeature(sql, src, "conflict", point, [{ ref: "A1" }], at);
  await sql`UPDATE conditions.observation_latest SET geom=NULL WHERE subject_key=${siteKey(src, "missing")}`;
  await sql`UPDATE conditions.observation_latest SET template=jsonb_set(template,'{location,extent}','"linear"')
      WHERE subject_key=${siteKey(src, "inconsistent")} AND property='traffic.los'`;
  await matchSensors(sql, now);
  await writeSiteReadings(sql, src, [{ ...base, site: "new", direction: east }], at);
  await sql`UPDATE conditions.observation_latest SET template=jsonb_set(template,'{location,direction,compass}','"W"')
    WHERE subject_key=${siteKey(src, "moved")}`;
  await refreshSegmentSpeed(sql, now);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({
    fresh: 8,
    matched: 0,
    selected: 0,
    unmatched: {
      ambiguous: 1,
      road_reference: 1,
      no_nearby_road: 1,
      location_changed: 1,
      not_attempted: 1,
      feature_conflict: 1,
      conflicting_location: 1,
      missing_geometry: 1,
    },
  });
  await sql`DELETE FROM conditions.road_segment WHERE dir='b'`;
  await matchSensors(sql, now);
  await refreshSegmentSpeed(sql, now);
  const updated = (await readSpeedCoverage(sql)).get(src)!;
  expect(updated.matched).toBe(2);
  expect(updated.unmatched).not.toHaveProperty("ambiguous");
  expect(Object.values(updated.unmatched).reduce((a, b) => a + b, 0)).toBe(
    updated.fresh - updated.matched,
  );
});

it("uses the rollup clock for period means, expiry, future and stale speeds and replaces old counts", async () => {
  const base = { geometry: point, at, speed: 35 };
  await writeSiteReadings(
    sql,
    src,
    [
      { ...base, site: "period", at: "2025-12-31T23:40:00Z", until: "2025-12-31T23:55:00Z" },
      { ...base, site: "boundary", at: "2025-12-31T23:45:00Z" },
      { ...base, site: "future", at: "2026-01-01T00:01:00Z" },
      { ...base, site: "expired" },
      { ...base, site: "ended" },
      { ...base, site: "invalid" },
    ],
    at,
  );
  await sql`UPDATE conditions.observation_latest SET expires_at=${at} WHERE subject_key=${siteKey(src, "expired")}`;
  await sql`UPDATE conditions.observation_latest SET reading=reading || jsonb_build_object('validUntil',${at}::text)
    WHERE subject_key=${siteKey(src, "ended")}`;
  await sql`UPDATE conditions.observation_latest SET value_num='NaN' WHERE subject_key=${siteKey(src, "invalid")}`;
  await matchSensors(sql, now);
  await refreshSegmentSpeed(sql, now);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({
    withSpeed: 6,
    fresh: 1,
    notFresh: { stale: 1, expired: 2, invalid: 1, future: 1 },
    matched: 1,
    selected: 1,
    routing: 0,
  });
  const [measurement] =
    await sql`SELECT sample_count FROM conditions.segment_observation WHERE current_kph IS NOT NULL`;
  expect(measurement?.sample_count).toBe(1);
  const later = "2026-01-01T00:20:00.000Z";
  await refreshSegmentSpeed(sql, () => later);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({
    asOf: later,
    withSpeed: 6,
    fresh: 0,
    matched: 0,
    selected: 0,
  });
});

it("removes a swept station from the next feed even when its old speed has time left", async () => {
  await writeSiteReadings(sql, src, [{ site: "temporary", geometry: link, speed: 30, at }], at);
  await matchSensors(sql, now);
  expect((await refreshSegmentSpeed(sql, now)).measured).toBe(2);
  await sql`DELETE FROM conditions.observation_latest WHERE source_id=${src}`;
  await refreshSegmentSpeed(sql, now);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({ sites: 0, selected: 0 });
  expect((await app.inject("/segments/speed.csv?coverage=1")).body.split("\n")).toHaveLength(1);
});

it("publishes speeds even if the diagnostic snapshot cannot be replaced", async () => {
  await writeSiteReadings(sql, src, [{ site: "working", geometry: link, speed: 30, at }], at);
  await matchSensors(sql, now);
  await refreshSegmentSpeed(sql, now);
  await sql`ALTER TABLE conditions.speed_coverage ADD CONSTRAINT block_snapshot CHECK (false) NOT VALID`;
  try {
    await sql`UPDATE conditions.observation_latest SET value_num=42 WHERE source_id=${src}`;
    const next = "2026-01-01T00:05:00.000Z";
    expect((await refreshSegmentSpeed(sql, () => next)).measured).toBe(2);
    expect((await readSpeedCoverage(sql)).get(src)?.asOf).toBe(at);
    const refreshed = await speedsOfNow(sql);
    const response = await app.inject("/segments/speed.csv?coverage=1");
    expect(response.body).toContain(",42,");
    expect(response.body).toContain(`${src}:${refreshed}:`);
  } finally {
    await sql`ALTER TABLE conditions.speed_coverage DROP CONSTRAINT block_snapshot`;
  }
});

it("accepts small clock differences without extending the speed's lifetime", async () => {
  await writeSiteReadings(
    sql,
    src,
    [
      { site: "ahead", at: "2026-01-01T00:00:02Z", speed: 30, geometry: point },
      { site: "boundary", at, until: "2026-01-01T00:00:30Z", speed: 40, geometry: point },
      { site: "future", at: "2026-01-01T00:00:31Z", speed: 60, geometry: point },
    ],
    at,
  );
  await matchSensors(sql, now);
  await refreshSegmentSpeed(sql, now);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({
    withSpeed: 3,
    fresh: 2,
    notFresh: { future: 1 },
    matched: 2,
    selected: 2,
  });
  const [speed] =
    await sql`SELECT observed_at,expires_at,current_kph FROM conditions.segment_observation`;
  expect(speed).toMatchObject({
    observed_at: new Date(at),
    expires_at: new Date("2026-01-01T00:15:00Z"),
    current_kph: 35,
  });
});

it("reports one freshness loss per station across speed qualifiers", async () => {
  const past = "2025-12-31T23:30:00Z";
  const future = "2026-01-01T00:02:00Z";
  await writeSiteReadings(
    sql,
    src,
    [
      { site: "mixed", at: past, speed: 30, geometry: point },
      { site: "other-mixed", at: future, speed: 30, geometry: point },
      { site: "valid", at, speed: 45, geometry: point },
      { site: "other-valid", at: past, speed: 30, geometry: point },
    ],
    at,
  );
  // Represent each second speed as another series of the same station.
  for (const site of ["mixed", "valid"]) {
    await sql`UPDATE conditions.observation_latest other SET
      subject_key=base.subject_key, feature_id=base.feature_id, qualifier_key='second'
      FROM conditions.observation_latest base WHERE base.subject_key=${siteKey(src, site)}
        AND other.subject_key=${siteKey(src, `other-${site}`)}`;
  }
  await matchSensors(sql, now);
  await refreshSegmentSpeed(sql, now);
  expect((await readSpeedCoverage(sql)).get(src)).toMatchObject({
    withSpeed: 2,
    fresh: 1,
    notFresh: { multiple: 1 },
    matched: 1,
    selected: 1,
  });
});

it("keeps a level of service from promoting an older speed over a newer observation", async () => {
  const earlier = "2025-12-31T23:58:00Z";
  await writeSiteReadings(
    sql,
    src,
    [
      { site: "speed", at: earlier, speed: 20, geometry: point },
      { site: "level", at, los: "heavy", geometry: point },
    ],
    at,
  );
  await writeSiteReadings(
    sql,
    "other",
    [{ site: "newer", at: "2025-12-31T23:59:00Z", speed: 35, geometry: point }],
    at,
  );
  await matchSensors(sql, now);
  await refreshSegmentSpeed(sql, now);
  const counts = await readSpeedCoverage(sql);
  expect(counts.get(src)?.selected).toBe(0);
  expect(counts.get("other")?.selected).toBe(1);
  expect(
    (await sql`SELECT current_kph FROM conditions.segment_speed WHERE NOT is_estimated`)[0]
      ?.current_kph,
  ).toBe(35);
});
