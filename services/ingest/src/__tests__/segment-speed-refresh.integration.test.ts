import { syncSources } from "@openconditions/storage";
import { setPermissions } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import {
  refreshSegmentSpeed,
  SEGMENT_OBSERVATION,
  SEGMENT_SPEED,
} from "../pipeline/segment-speed.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { bindSite, type SiteReading, siteKey, writeSiteReadings } from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { mvtProperties } from "./helpers/mvt-properties.js";
import { seedTravelTimeSource, writeRoutes } from "./helpers/travel-times.js";

let sql: postgres.Sql;
useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

// The routing feed judges travel times by the database's clock: leave room for later polls.
const start = Math.floor(Date.now() / 60_000 - 8) * 60_000;
const minute = (n: number) => new Date(start + n * 60_000).toISOString();
const TRAVEL = "nl-ndw-traveltimes";
const operator = { authorization: "Bearer operator-token-for-refresh-tests-0123456789" };
const app = Fastify();

beforeAll(() => {
  registerScope(app, operator.authorization.slice("Bearer ".length));
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
});
afterAll(() => app.close());
afterEach(() => vi.unstubAllEnvs());

const emptySpeeds = () => sql`
  TRUNCATE conditions.segment_speed, conditions.segment_observation, conditions.travel_time_speed,
    conditions.travel_time_coverage, conditions.segment_speed_publication`;

beforeEach(async () => {
  vi.stubEnv("TRAVEL_TIME_ROUTING", "true");
  await emptySpeeds();
  await sql`TRUNCATE conditions.sensor_segment, conditions.road_segment, conditions.road_graph_state,
    conditions.observation_latest, conditions.feature, conditions.source CASCADE`;
  await syncSources(sql, []);
  // Way 2 continues way 1, way 4 continues way 3 on another road, way 5 is apart.
  for (const [id, from, lat, ref] of [
    [1, 5, 52, "A1"],
    [2, 5.01, 52, "A1"],
    [3, 5, 52.1, "A2"],
    [4, 5.01, 52.1, "A2"],
    [5, 5, 52.2, "A3"],
  ] as const) {
    await sql`INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
      SELECT ${`${id}:f`}, ${id}, 'f', g, 'motorway', ${ref}, ST_Length(g::geography), 5, 100, ${minute(0)}
        FROM ST_GeomFromText(${`LINESTRING(${from} ${lat},${from + 0.01} ${lat})`}, 4326) g`;
  }
  await activate("graph-1");
});

const activate = (generation: string) => sql`
  INSERT INTO conditions.road_graph_state
    (singleton, generation, status, regions, highway_classes, pbf_provenance, imported_at, activated_at)
  VALUES (true, ${generation}, 'ready', '[]', '[]', '[]', ${minute(0)}, ${minute(0)})
  ON CONFLICT (singleton) DO UPDATE SET generation = excluded.generation`;

const geometry: SiteReading["geometry"] = { type: "Point", coordinates: [5.005, 52] };

const read = (source: string, at: number, readings: Record<string, Partial<SiteReading>>) =>
  writeSiteReadings(
    sql,
    source,
    Object.entries(readings).map(([site, reading]) => ({
      site,
      geometry,
      at: minute(at),
      ...reading,
    })),
    minute(at),
  );
const bind = (source: string, site: string, segment: string, from = 0, to = 1) =>
  bindSite(sql, siteKey(source, site), segment, minute(0), from, to);
const travel = (at: number, seconds: number) =>
  writeRoutes(
    sql,
    TRAVEL,
    [{ route: "t", line: [5.002, 5.008], lat: 52.2, lengthM: 411, seconds, at: minute(at) }],
    minute(at),
  );
const refresh = (at: number, travelTimes = true) =>
  refreshSegmentSpeed(sql, () => minute(at), { travelTimes });

/** Where each stored speed is and which transaction wrote it, by its interval. */
async function versions() {
  const rows = await sql<{ key: string; version: string }[]>`
    SELECT concat_ws(' ', segment_id, from_fraction, to_fraction) AS key, concat(ctid, xmin) AS version
      FROM conditions.segment_speed`;
  return new Map(rows.map((r) => [r.key, r.version]));
}

/** The intervals whose row was written, or removed, since `before`. */
async function touched(before: Map<string, string>) {
  const after = await versions();
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key))
    .sort();
}

/**
 * A CSV answer with its licence, as a set of rows. The feed is in no order and
 * numbers its stations as they come, so the numbers are given again in the
 * order of the sorted rows: what they say is which rows share a station.
 */
async function lines(url: string, headers: Record<string, string>): Promise<string[]> {
  const response = await app.inject({ url, headers });
  expect(response.statusCode).toBe(200);
  const stations = /(?<=:\d{13}:)[\d;]+$/;
  const numbers = new Map<string, number>();
  const renumbered = (station: string) => {
    numbers.set(station, numbers.get(station) ?? numbers.size + 1);
    return String(numbers.get(station));
  };
  const rows = response.body
    .split("\n")
    .map((line) => [line.replace(stations, ""), stations.exec(line)?.[0]] as const)
    .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
    .map(([line, ids]) => line + (ids?.split(";").map(renumbered).join(";") ?? ""));
  return [String(response.headers["x-data-license"]), ...rows];
}

/** Everything a consumer reads of the speeds: the routing feed, the map and its tile, and the rows. */
async function published() {
  const [tile] = await sql<{ mvt: Buffer }[]>`
    SELECT conditions.segment_flow(8, 131, 84, '{}'::json) AS mvt`;
  const map = async (headers: Record<string, string>) => {
    const response = await app.inject({ url: "/segments.geojson?bbox=4,51,6,53", headers });
    const { features } = response.json() as { features: object[] };
    return [response.headers["x-data-license"], ...features.map((f) => JSON.stringify(f)).sort()];
  };
  return {
    routing: await lines("/segments/speed.csv", {}),
    detail: await lines("/segments/speed.csv?coverage=1", {}),
    operator: await lines("/segments/speed.csv?coverage=1", operator),
    map: await map({}),
    operatorMap: await map(operator),
    tile: mvtProperties(tile!.mvt)
      .map((p) => JSON.stringify(p, Object.keys(p).sort()))
      .sort(),
    speeds:
      await sql`SELECT * FROM conditions.segment_speed ORDER BY segment_id, from_fraction, to_fraction`,
    travel:
      await sql`SELECT * FROM conditions.travel_time_speed ORDER BY segment_id, from_fraction`,
    publication: await sql`SELECT * FROM conditions.segment_speed_publication`,
  };
}

/** Refreshes on what is stored, and expects what a refresh of empty tables publishes. */
async function refreshAsRebuilt(at: number) {
  const before = await versions();
  const result = await refresh(at);
  const changes = await touched(before);
  expect(result.changed).toBe(changes.length);
  const incremental = await published();
  await emptySpeeds();
  const rebuilt = await refresh(at);
  expect(await published()).toEqual(incremental);
  expect(rebuilt).toMatchObject({ measured: result.measured, estimated: result.estimated });
  return { ...result, changes, ...incremental };
}

it.each([SEGMENT_OBSERVATION, SEGMENT_SPEED])(
  "compares and writes every column of $name",
  async ({ name, key, columns }) => {
    const [table] = await sql<{ columns: string[] }[]>`
      SELECT array_agg(attname::text ORDER BY attname) AS columns FROM pg_attribute
       WHERE attrelid = ${name}::regclass AND attnum > 0 AND NOT attisdropped`;
    expect([...key, ...columns].sort()).toEqual([...table!.columns].sort());
  },
);

describe("a refresh of the segment speeds", () => {
  const seed = async () => {
    await read("open", 0, { a: { speed: 50 }, b: { speed: 70 } });
    await bind("open", "a", "1:f");
    await bind("open", "b", "3:f");
    expect(await refresh(0)).toMatchObject({ measured: 2, estimated: 2, changed: 4 });
  };

  it("expires an average and its estimate at the oldest input, even after a delayed refresh", async () => {
    await read("open", -3, { a: { speed: 50, at: minute(-8) }, b: { speed: 70 } });
    await bind("open", "a", "1:f");
    await bind("open", "b", "1:f");
    let calls = 0;
    expect(await refreshSegmentSpeed(sql, () => minute(calls++ === 0 ? -3 : 1))).toMatchObject({
      measured: 1,
      estimated: 1,
    });
    const result = await published();
    expect(result.speeds.map((s) => s.current_kph)).toEqual([60, 60]);
    expect(result.routing.filter((line) => line.startsWith("1,"))).toEqual([]);
    expect(result.detail.filter((line) => line.startsWith("1,"))).toEqual([]);
    for (const surface of [result.map, result.operatorMap, result.tile])
      expect(surface.join("")).not.toContain("current_kph");
    expect(result.publication[0]?.published_at).toEqual(new Date(minute(1)));
    expect(await refresh(8)).toMatchObject({ measured: 1, estimated: 1, changed: 2 });
    expect((await published()).routing).toContain("1,f,70,100,heavy,0,1,");
  });

  it("keeps the first explicit deadline on each clipped interval and removes withdrawn stations", async () => {
    await read("open", 0, { a: { speed: 50 }, b: { speed: 70 } });
    await bind("open", "a", "1:f");
    await bind("open", "b", "1:f", 0.25, 0.75);
    await sql`UPDATE conditions.observation_latest SET expires_at=${minute(12)},
      reading=jsonb_set(reading,'{validUntil}',to_jsonb(${minute(11)}::text))
      WHERE subject_key=${siteKey("open", "a")}`;
    await sql`UPDATE conditions.observation_latest SET expires_at=${minute(4)}
      WHERE subject_key=${siteKey("open", "b")}`;
    expect(await refresh(1)).toMatchObject({ measured: 3 });
    const result = await published();
    expect(result.routing.filter((line) => line.startsWith("1,"))).toHaveLength(2);
    for (const surface of [result.detail, result.operator]) {
      const links = surface.filter((line) => line.startsWith("1,"));
      expect(links.map((line) => line.split(",")[8])).toEqual(
        Array(2).fill(String(Date.parse(minute(11)))),
      );
    }
    await sql`DELETE FROM conditions.observation_latest`;
    expect(await refresh(2)).toMatchObject({ measured: 0, estimated: 0 });
    expect((await published()).speeds).toEqual([]);
  });

  it("retires the speed when its winning declared traffic level expires first", async () => {
    await read("open", 0, { a: { speed: 50 } });
    await bind("open", "a", "1:f");
    await read("stated", 0, { b: { los: "queuing" } });
    await bind("stated", "b", "1:f");
    await sql`UPDATE conditions.observation_latest SET expires_at=${minute(3)}
      WHERE source_id='stated'`;
    expect(await refresh(1)).toMatchObject({ measured: 1, estimated: 1 });
    const result = await published();
    expect(result.speeds[0]).toMatchObject({ los: "queuing", expires_at: new Date(minute(3)) });
    expect(result.operator.filter((line) => line.startsWith("1,"))).toEqual([]);
    await refresh(4);
    expect((await published()).routing).toContain("1,f,50,100,heavy,0,1,");
  });

  it("writes nothing when nothing changed, and is noted all the same", async () => {
    await seed();
    const before = await versions();
    expect(await refresh(1)).toMatchObject({ written: 0, measured: 2, estimated: 2, changed: 0 });
    expect(await touched(before)).toEqual([]);
    expect(await sql`SELECT * FROM conditions.segment_speed_publication`).toEqual([
      {
        singleton: true,
        published_at: new Date(minute(1)),
        graph_generation: "graph-1",
        travel_times_ready: true,
      },
    ]);
    // A consumer still learns how current the untouched speeds are.
    const [, ...feed] = (
      await app.inject({ url: "/segments/speed.csv?coverage=1", headers: operator })
    ).body.split("\n");
    expect(feed).toHaveLength(2);
    for (const line of feed) expect(line).toContain(`open:${Date.parse(minute(1))}:`);
  });

  it("writes the intervals that say something else, and their estimates, alone", async () => {
    await seed();
    const cases: [string, () => Promise<unknown>][] = [
      ["a speed", () => read("open", 1, { a: { speed: 40 }, b: { speed: 70, at: minute(0) } })],
      ["the time of the same speed", () => read("open", 2, { a: { speed: 40 } })],
      [
        "a licence",
        () =>
          read("open", 2, {
            a: { speed: 40, attribution: { provider: "Test", license: "CC-BY-4.0" } },
          }),
      ],
    ];
    for (const [what, change] of cases) {
      const before = await versions();
      await change();
      expect(await refresh(3), what).toMatchObject({ written: 1, changed: 2 });
      expect(await touched(before), what).toEqual(["1:f 0 1", "2:f 0 1"]);
    }
  });

  it("publishes, change after change, what a refresh of empty tables would", async () => {
    await seed();
    await seedTravelTimeSource(sql, TRAVEL);
    await travel(0, 20.55);
    await bindTravelTimeRoutes(sql, () => minute(0));

    const first = await refreshAsRebuilt(1);
    expect(first).toMatchObject({ measured: 2, estimated: 2, changed: 0, travelTimes: 1 });
    expect(first.routing.filter((line) => /^[1-5],/.test(line))).toHaveLength(3);

    // A second source on the first way, whose licence is not a public one.
    await read("closed", 1, {
      c: { speed: 30, attribution: { provider: "Closed", license: "LicenseRef-closed" } },
    });
    await bind("closed", "c", "1:f", 0.25, 0.75);
    const mixed = await refreshAsRebuilt(2);
    // The way is cut in three, and what continued it whole no longer has an estimate.
    expect(mixed.changes).toEqual([
      "1:f 0 0.25",
      "1:f 0 1",
      "1:f 0.25 0.75",
      "1:f 0.75 1",
      "2:f 0 1",
    ]);
    expect(mixed.routing.some((line) => line.startsWith("1,"))).toBe(false);
    expect(mixed.operator.filter((line) => line.startsWith("1,"))).toHaveLength(3);

    // A restriction withholds its speeds without a row changing.
    await setPermissions(sql, "open", { redistribute: "no" });
    const restricted = await refreshAsRebuilt(3);
    expect(restricted.changes).toEqual([]);
    expect(restricted.routing.some((line) => /^[1-4],/.test(line))).toBe(false);
    await setPermissions(sql, "open");

    // The continuing way gets a station, so its measurement takes the estimate's place.
    await read("open", 4, { a: { speed: 50 }, b: { speed: 70 }, d: { speed: 65 } });
    await bind("open", "d", "4:f");
    await travel(4, 30);
    const measured = await refreshAsRebuilt(4);
    expect(measured.speeds.find((r) => r["segment_id"] === "4:f")).toMatchObject({
      is_estimated: false,
      confidence: "measured",
      current_kph: 65,
    });

    // A stated level of service colours the way whose speed stays.
    await read("stated", 5, { e: { los: "queuing" } });
    await bind("stated", "e", "3:f");
    const stated = await refreshAsRebuilt(5);
    expect(stated.changes).toEqual(["3:f 0 1"]);
    expect(stated.speeds.find((r) => r["segment_id"] === "3:f")).toMatchObject({
      los: "queuing",
      current_kph: 70,
    });

    // The closed source's reading of minute 1 runs out alone: the way is whole again.
    const expired = await refreshAsRebuilt(16);
    expect(expired.speeds.filter((r) => r["segment_id"] === "1:f")).toHaveLength(1);
    expect(expired.changes).toContain("1:f 0 1");

    // Then everything does.
    const empty = await refreshAsRebuilt(40);
    expect(empty).toMatchObject({
      measured: 0,
      estimated: 0,
      travelTimes: 0,
      speeds: [],
      travel: [],
    });
    expect(empty.publication[0]).toMatchObject({ published_at: new Date(minute(40)) });
  });

  it("leaves everything as it was when it fails", async () => {
    await seed();
    const before = await published();
    const rows = await versions();
    await read("open", 1, { a: { speed: 20 }, b: { speed: 20 } });
    await sql`ALTER TABLE conditions.segment_speed_publication ADD CONSTRAINT broken CHECK (false) NOT VALID`;
    try {
      expect(await refresh(1)).toMatchObject({ measured: 0, changed: 0 });
    } finally {
      await sql`ALTER TABLE conditions.segment_speed_publication DROP CONSTRAINT broken`;
    }
    expect(await published()).toEqual(before);
    expect(await touched(rows)).toEqual([]);
  });
});

describe("travel times", () => {
  const routed = async () =>
    (await lines("/segments/speed.csv", operator)).filter((line) => line.startsWith("5,"));

  beforeEach(async () => {
    await seedTravelTimeSource(sql, TRAVEL);
    await travel(0, 20.55);
    await bindTravelTimeRoutes(sql, () => minute(0));
    expect(await refresh(0)).toMatchObject({ measured: 0, travelTimes: 1 });
    expect(await routed()).toHaveLength(1);
  });

  it("are served only of the refresh that completed last, though older ones could not be removed", async () => {
    await sql.unsafe(`
      CREATE FUNCTION conditions.refuse() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE DELETE ON conditions.travel_time_speed
        FOR EACH STATEMENT EXECUTE FUNCTION conditions.refuse();`);
    try {
      expect(await refresh(1)).toMatchObject({ travelTimes: 0 });
      expect(await sql`SELECT FROM conditions.travel_time_speed`).toHaveLength(1);
      expect(
        await sql`SELECT travel_times_ready FROM conditions.segment_speed_publication`,
      ).toEqual([{ travel_times_ready: false }]);
      expect(await routed()).toEqual([]);
    } finally {
      await sql`DROP FUNCTION conditions.refuse() CASCADE`;
    }
    expect(await refresh(2)).toMatchObject({ travelTimes: 1 });
    expect(await routed()).toHaveLength(1);
  });

  it("withholds measured and travel speeds together on a future clock or nonmatching graph", async () => {
    await read("open", 0, { a: { speed: 50 } });
    await bind("open", "a", "1:f");
    const ways = async () => (await published()).routing.filter((line) => /^[15],/.test(line));
    expect(await refresh(1)).toMatchObject({ measured: 1, travelTimes: 1 });
    expect(await ways()).toHaveLength(2);
    await sql`UPDATE conditions.segment_speed_publication SET published_at=now()+interval '1 minute'`;
    expect(await ways()).toEqual([]);
    await refresh(1);
    await sql`UPDATE conditions.road_graph_state SET status='building'`;
    const building = await published();
    expect(building.operator.filter((line) => /^[15],/.test(line))).toEqual([]);
    for (const surface of [building.map, building.tile])
      expect(surface.join("")).not.toContain("current_kph");
    await refresh(2);
    await sql`UPDATE conditions.road_graph_state SET status='ready'`;
    expect(await ways()).toEqual([]);
    await refresh(2);
    await activate("graph-2");
    expect(await ways()).toEqual([]);
    await bindTravelTimeRoutes(sql, () => minute(3));
    await refresh(3);
    expect(await ways()).toHaveLength(2);
  });

  it("wait for a refresh on the graph that replaced theirs", async () => {
    await activate("graph-2");
    await bindTravelTimeRoutes(sql, () => minute(1));
    expect(await routed()).toEqual([]);
    await refresh(1);
    expect(await routed()).toHaveLength(1);
  });

  it("are gone once the operator opts out", async () => {
    await refresh(1, false);
    expect(await routed()).toEqual([]);
  });
});
