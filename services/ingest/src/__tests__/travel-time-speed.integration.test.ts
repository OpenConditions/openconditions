import { syncSources } from "@openconditions/storage";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { matchSensors } from "../pipeline/sensor-match.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { readTravelTimeCoverage } from "../pipeline/travel-time-speed.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { writeSiteReadings } from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";
import {
  type RouteReading,
  routeId,
  seedTravelTimeSource,
  writeRoutes,
} from "./helpers/travel-times.js";

let sql: postgres.Sql;
useTestSql(
  (client) => {
    sql = client;
  },
  { max: 2 },
);

// The feed judges the reading in effect by the database's clock: leave room for later ones.
const at = new Date(Math.floor(Date.now() / 60_000 - 5) * 60_000).toISOString();
const minutes = (n: number) => new Date(Date.parse(at) + n * 60_000).toISOString();
const now = () => at;
const SRC = "nl-ndw-traveltimes";
const token = "operator-token-for-travel-time-tests-0123456789";
const operator = { authorization: `Bearer ${token}` };
const app = Fastify();
const HEADER = "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape";
/** Metres of one thousandth of a degree of longitude at latitude 52. */
const M = 68.68;

const route = (id: string, from: number, to: number, extra: Partial<RouteReading> = {}) => {
  const lengthM = Math.round((to - from) * 1000 * M);
  // 72 km/h over the stated length.
  return { route: id, line: [from, to], lengthM, seconds: lengthM / 20, at, ...extra };
};

async function way(
  id: number,
  from: number,
  to: number,
  { dirs = ["f"], highway = "motorway", lat = 52, kph = 100 as number | null } = {},
) {
  for (const dir of dirs) {
    const ends = dir === "f" ? [from, to] : [to, from];
    const wkt = `LINESTRING(${ends[0]} ${lat},${ends[1]} ${lat})`;
    await sql`INSERT INTO conditions.road_segment
      (segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,free_flow_kph,computed_at)
      SELECT ${`${id}:${dir}`},${id},${dir},g,${highway},'A1',ST_Length(g::geography),5,${kph},${at}
        FROM ST_GeomFromText(${wkt},4326) g`;
  }
}

async function activate(generation: string, status = "ready") {
  await sql`INSERT INTO conditions.road_graph_state
    (singleton,generation,status,regions,highway_classes,pbf_provenance,imported_at,activated_at)
    VALUES (true,${generation},${status},'[]','[]','[]',${at},${at})
    ON CONFLICT (singleton) DO UPDATE SET generation=excluded.generation, status=excluded.status`;
}

const refresh = (clock = now) => refreshSegmentSpeed(sql, clock, { travelTimes: true });
/** One cycle of both jobs over the routes as polled. */
async function cycle(routes: RouteReading[], source = SRC) {
  await writeRoutes(sql, source, routes, at);
  await bindTravelTimeRoutes(sql, now);
  return refresh();
}

async function csv(headers: Record<string, string> = operator, query = "") {
  const response = await app.inject({ url: `/segments/speed.csv${query}`, headers });
  expect(response.statusCode).toBe(200);
  return response;
}
const rows = async (headers?: Record<string, string>) =>
  (await csv(headers)).body.split("\n").slice(1).filter(Boolean);
const coverage = async (source = SRC) => (await readTravelTimeCoverage(sql)).get(source);
const reasonOf = async (id: string) =>
  (
    await sql`SELECT reason FROM conditions.travel_time_binding WHERE feature_id=${routeId(SRC, id)}`
  )[0]?.["reason"];

beforeAll(() => {
  registerScope(app, token);
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
});
afterAll(() => app.close());
afterEach(() => vi.unstubAllEnvs());
beforeEach(async () => {
  vi.stubEnv("TRAVEL_TIME_ROUTING", "true");
  await sql`TRUNCATE conditions.segment_speed,conditions.segment_observation,conditions.sensor_segment,
    conditions.sensor_match_failure,conditions.speed_coverage,conditions.road_segment,conditions.road_graph_state,
    conditions.travel_time_speed,conditions.travel_time_coverage,
    conditions.observation_latest,conditions.feature,conditions.source CASCADE`;
  await syncSources(sql, []);
  await seedTravelTimeSource(sql, SRC);
  await way(1, 5, 5.01);
  await way(2, 5.01, 5.02, { kph: null });
  await activate("graph-1");
});

describe("travel times as routing speeds", () => {
  it("supplies the mean speed over exactly the matched part of each way", async () => {
    const [whole] = [route("a", 5.004, 5.016)];
    expect(await cycle([whole!])).toMatchObject({ travelTimes: 1, measured: 0, estimated: 0 });
    const served = (await rows()).map((r) => r.split(","));
    expect(served).toHaveLength(2);
    const [first, second] = served as [string[], string[]];
    expect(first.slice(0, 2)).toEqual(["1", "f"]);
    expect(Number(first[2])).toBeCloseTo(72, 6);
    expect(first.slice(3, 5)).toEqual(["100", "heavy"]);
    expect(Number(first[5])).toBeCloseTo(0.4, 6);
    expect(first[6]).toBe("1");
    expect(first[7]).toMatch(/^5\.004\d* 52;5\.01 52$/);
    // No free-flow speed of its own, and the publisher's reference is not one.
    expect(second.slice(0, 2)).toEqual(["2", "f"]);
    expect(second.slice(3, 6)).toEqual(["", "unknown", "0"]);
    expect(Number(second[6])).toBeCloseTo(0.6, 6);
  });

  it("changes nothing unless the operator opted in", async () => {
    await cycle([route("a", 5.004, 5.008)]);
    expect(await rows()).toHaveLength(1);
    // Off in the server: rows still in the table are not served.
    for (const value of ["", "false", "1", "yes"]) {
      vi.stubEnv("TRAVEL_TIME_ROUTING", value);
      expect((await csv()).body).toBe(HEADER);
    }
    // Off in the refresh: they are removed.
    expect(await refreshSegmentSpeed(sql, now)).toMatchObject({ travelTimes: 0 });
    expect(await sql`SELECT FROM conditions.travel_time_speed`).toHaveLength(0);
    expect(await coverage()).toBeUndefined();
  });

  it("leaves measured speeds, the map and neighbouring roads as they are", async () => {
    await way(3, 5.02, 5.03);
    const link = {
      type: "LineString" as const,
      coordinates: [
        [5.02, 52],
        [5.025, 52],
        [5.03, 52],
      ],
    };
    const measure = () =>
      writeSiteReadings(sql, "direct", [{ site: "link", at, speed: 50, geometry: link }], at);
    await measure();
    await matchSensors(sql, now);
    await refreshSegmentSpeed(sql, now);
    const measured = await sql`SELECT * FROM conditions.segment_speed ORDER BY segment_id`;
    vi.stubEnv("TRAVEL_TIME_ROUTING", "");
    const before = (await csv()).body;
    const map = async () =>
      (await app.inject({ url: "/segments.geojson?bbox=4.9,51.9,5.1,52.1" })).json();
    const mapBefore = await map();

    vi.stubEnv("TRAVEL_TIME_ROUTING", "true");
    expect(await cycle([route("a", 5.001, 5.009)])).toMatchObject({ travelTimes: 1, measured: 1 });
    expect(await sql`SELECT * FROM conditions.segment_speed ORDER BY segment_id`).toEqual(measured);
    expect(await map()).toEqual(mapBefore);
    const after = (await csv()).body;
    // The measured rows come first and are byte for byte the same.
    expect(after.startsWith(`${before}\n1,f,`)).toBe(true);
    expect(after.split("\n")).toHaveLength(before.split("\n").length + 1);
  });

  it("gives way to a measured link anywhere on the same directed way", async () => {
    await writeSiteReadings(
      sql,
      "direct",
      [
        {
          site: "link",
          at,
          speed: 30,
          geometry: {
            type: "LineString",
            coordinates: [
              [5.001, 52],
              [5.002, 52],
              [5.003, 52],
            ],
          },
        },
      ],
      at,
    );
    await matchSensors(sql, now);
    // Beside the link, not over it. The way after it has none.
    await cycle([route("beside", 5.005, 5.009), route("next", 5.012, 5.018)]);
    expect(await coverage()).toMatchObject({ routing: 1, withheld: { measured_link: 1 } });
    expect((await rows()).map((r) => r.split(",").slice(0, 3))).toEqual([
      ["1", "f", "30"],
      ["2", "f", "72"],
    ]);
  });

  it("is not displaced by a counter or a neighbour's estimate, which routing never uses", async () => {
    await writeSiteReadings(
      sql,
      "direct",
      [{ site: "counter", at, speed: 30, geometry: { type: "Point", coordinates: [5.005, 52] } }],
      at,
    );
    await matchSensors(sql, now);
    await cycle([route("a", 5.004, 5.008)]);
    expect((await rows()).map((r) => r.split(",")[2])).toEqual(["72"]);
  });

  it("withholds both routes over one stretch and keeps those that only meet", async () => {
    await cycle([
      route("a", 5.001, 5.005),
      route("b", 5.003, 5.008),
      route("c", 5.012, 5.015),
      route("d", 5.015, 5.018),
    ]);
    expect(await coverage()).toMatchObject({ routes: 4, routing: 2, withheld: { overlap: 2 } });
    expect((await rows()).every((r) => r.startsWith("2,f,"))).toBe(true);
    // Once one has no time, the other stands alone.
    await writeRoutes(
      sql,
      SRC,
      [route("a", 5.001, 5.005), route("b", 5.003, 5.008, { seconds: null, at: minutes(1) })],
      at,
    );
    await refresh();
    expect(await coverage()).toMatchObject({ routing: 1, withheld: { no_travel_time: 1 } });
  });

  it.each([
    ["availability", { measurement: { availabilityPct: 89.9 } }],
    ["coverage", { measurement: { coveragePct: 49 } }],
    ["timeliness", { measurement: { timelinessPct: 89.9 } }],
    ["timeliness", { measurement: { timelinessPct: undefined } }],
    ["method", { measurement: { method: "estimated" } }],
    ["no_travel_time", { seconds: null }],
    ["implausible_speed", { seconds: 5 }],
    ["route_definition", { readingRevision: "2" }],
    ["route_definition", { readingLengthM: 280 }],
    ["stale", { at: minutes(-15) }],
    ["future", { at: minutes(2) }],
  ] as const)("withholds a route for %s", async (reason, extra) => {
    await cycle([route("a", 5.004, 5.008, extra)]);
    expect(await coverage()).toEqual({
      asOf: at,
      routes: 1,
      routing: 0,
      publicRouting: 0,
      withheld: { [reason]: 1 },
    });
    expect(await rows()).toEqual([]);
  });

  // A poll lands between two refreshes, and the speed derived before it is still stored.
  const poll = (extra: Partial<RouteReading>, from = 5.004, to = 5.008) =>
    writeRoutes(sql, SRC, [route("a", from, to, extra), route("b", 5.012, 5.018)], minutes(1));
  const ways = async () => (await rows()).map((r) => r.split(",")[0]).sort();
  const seed = async () => {
    await cycle([route("a", 5.004, 5.008), route("b", 5.012, 5.018)]);
    expect(await ways()).toEqual(["1", "2"]);
  };

  it.each([
    ["has no time any more", { at: minutes(1), seconds: null }],
    ["is worse", { at: minutes(1), measurement: { timelinessPct: 60 } }],
    ["was corrected for the same minute", { measurement: { timelinessPct: 1 } }],
    ["is implausible", { at: minutes(1), seconds: 5 }],
    ["has a new revision", { at: minutes(1), revision: "2" }],
    ["has a corrected length under one revision", { at: minutes(1), lengthM: 280 }],
  ] as const)("stops routing on a route at the poll that says it %s", async (_what, extra) => {
    await seed();
    await poll(extra);
    // The other route keeps its speed.
    expect(await ways()).toEqual(["2"]);
  });

  it("stops routing on a withdrawn route at once", async () => {
    await seed();
    await writeRoutes(sql, SRC, [route("b", 5.012, 5.018)], minutes(1));
    expect(await ways()).toEqual(["2"]);
  });

  it("keeps a derived speed through newer readings that qualify", async () => {
    await seed();
    const before = await rows();
    await poll({ at: minutes(1), seconds: 20 });
    expect(await rows()).toEqual(before);
    await refresh(() => minutes(1));
    expect((await rows()).sort()).not.toEqual(before.sort());
    expect(await ways()).toEqual(["1", "2"]);
  });

  it("serves nothing of a route's old place once it is matched to a new one", async () => {
    await seed();
    await poll({ at: minutes(1), revision: "2" }, 5.001, 5.003);
    expect(await bindTravelTimeRoutes(sql, () => minutes(1))).toMatchObject({ matched: 1 });
    expect(await ways()).toEqual(["2"]);
    await refresh(() => minutes(1));
    expect(await ways()).toEqual(["1", "2"]);
    expect((await rows()).find((r) => r.startsWith("1,"))).toMatch(/,5\.001\d* 52;5\.003\d* 52$/);
  });

  it.each([
    ["moved", 5.001, 5.005, {}],
    ["corrected in length", 5.004, 5.008, { lengthM: 280 }],
  ] as const)(
    "does not put an older time on a route that was %s under the same revision",
    async (_what, from, to, extra) => {
      await seed();
      // The reading is older than the one in effect, so only the route changes.
      await poll({ at: minutes(-1), ...extra }, from, to);
      expect(await ways()).toEqual(["2"]);
      await bindTravelTimeRoutes(sql, () => minutes(1));
      expect(await ways()).toEqual(["2"]);
      await refresh(() => minutes(1));
      expect(await ways()).toEqual(["2"]);
      expect(await coverage()).toMatchObject({ routing: 1, withheld: { route_definition: 1 } });
      // A time of the route as it is now is used.
      await poll({ at: minutes(2), ...extra }, from, to);
      await refresh(() => minutes(2));
      expect(await ways()).toEqual(["1", "2"]);
    },
  );

  it("serves no row past the life of its reading", async () => {
    await cycle([route("a", 5.004, 5.008)]);
    expect(await rows()).toHaveLength(1);
    await sql`UPDATE conditions.travel_time_speed SET expires_at = now() - interval '1 second'`;
    expect(await rows()).toEqual([]);
  });

  it("names the travel-time feed apart from the stations that measure speed", async () => {
    await cycle([route("a", 5.004, 5.008)]);
    const [header, row] = (await csv(operator, "?coverage=1")).body.split("\n");
    expect(header).toBe(`${HEADER},speed_sites`);
    expect(row).toMatch(new RegExp(`,${SRC}:${Date.parse(at)}:1$`));
    const status = async (headers: Record<string, string>) =>
      (await app.inject({ url: "/feeds/status", headers }))
        .json()
        .feeds.find((f: { id: string }) => f.id === SRC);
    expect((await status(operator)).travelTimeCoverage).toMatchObject({ routes: 1, routing: 1 });
    expect(await status({})).not.toHaveProperty("travelTimeCoverage");
  });

  it("keeps a restricted or unlicensed time out of the public feed", async () => {
    await cycle([route("a", 5.004, 5.008)]);
    const open = await csv({});
    expect(open.body.split("\n")).toHaveLength(2);
    expect(open.headers["x-data-license"]).toBe("CC0-1.0, ODbL-1.0");

    await seedTravelTimeSource(sql, SRC, { restricted: true });
    await refresh();
    expect(await rows({})).toEqual([]);
    expect(await rows()).toHaveLength(1);
    expect(await coverage()).toMatchObject({ routing: 1, publicRouting: 0 });

    await seedTravelTimeSource(sql, SRC);
    await sql`UPDATE conditions.travel_time_speed SET permission_licenses = NULL`;
    expect(await rows({})).toEqual([]);
  });

  it("drops the old times of a cycle whose derivation fails, with no measured speed to date them", async () => {
    await cycle([route("a", 5.004, 5.008)]);
    expect(await rows()).toHaveLength(1);
    await sql`ALTER TABLE conditions.travel_time_coverage ADD CONSTRAINT broken CHECK (false) NOT VALID`;
    try {
      expect(await refresh(() => minutes(1))).toMatchObject({ measured: 0, travelTimes: 0 });
      // The reading still qualifies: only the refresh can have dropped its speed.
      expect(await rows()).toEqual([]);
      expect(await sql`SELECT FROM conditions.travel_time_speed`).toHaveLength(0);
      expect(await coverage()).toBeUndefined();
    } finally {
      await sql`ALTER TABLE conditions.travel_time_coverage DROP CONSTRAINT broken`;
    }
    expect(await refresh(() => minutes(1))).toMatchObject({ travelTimes: 1 });
  });

  it("keeps the measured speeds of a cycle whose derivation fails, and drops the old times", async () => {
    await writeSiteReadings(
      sql,
      "direct",
      [
        {
          site: "link",
          at,
          speed: 50,
          geometry: {
            type: "LineString",
            coordinates: [
              [5.01, 52],
              [5.015, 52],
              [5.02, 52],
            ],
          },
        },
      ],
      at,
    );
    await matchSensors(sql, now);
    await cycle([route("a", 5.004, 5.008)]);
    expect(await rows()).toHaveLength(2);
    await sql`ALTER TABLE conditions.travel_time_coverage ADD CONSTRAINT broken CHECK (false) NOT VALID`;
    try {
      expect(await refresh(() => minutes(1))).toMatchObject({ measured: 1, travelTimes: 0 });
      expect((await rows()).map((r) => r.split(",")[0])).toEqual(["2"]);
    } finally {
      await sql`ALTER TABLE conditions.travel_time_coverage DROP CONSTRAINT broken`;
    }
  });
});

describe("matching travel-time routes", () => {
  it("decides each definition once, and anew when the route, the graph or the length changes", async () => {
    const bind = () => bindTravelTimeRoutes(sql, now);
    await writeRoutes(sql, SRC, [route("a", 5.004, 5.008), route("b", 5.012, 5.018)], at);
    expect(await bind()).toEqual({ bound: 2, matched: 2, more: false });
    expect(await bind()).toMatchObject({ bound: 0 });

    // A moved route is not used where it used to run, even before it is matched again.
    await writeRoutes(sql, SRC, [route("a", 5.001, 5.005), route("b", 5.012, 5.018)], at);
    await refresh();
    expect(await coverage()).toMatchObject({ routing: 1, withheld: { not_attempted: 1 } });
    expect(await bind()).toMatchObject({ bound: 1, matched: 1 });

    await writeRoutes(
      sql,
      SRC,
      [route("a", 5.001, 5.005, { lengthM: 280 }), route("b", 5.012, 5.018)],
      at,
    );
    expect(await bind()).toMatchObject({ bound: 1 });

    await refresh();
    expect(await rows()).toHaveLength(2);
    await activate("graph-1", "rebuilding");
    expect(await rows()).toEqual([]);
    expect(await bind()).toMatchObject({ bound: 0 });
    await activate("graph-2");
    expect(await rows()).toEqual([]);
    expect(await bind()).toMatchObject({ bound: 2, matched: 2 });
  });

  it("stops when its time is up and goes on in the next run", async () => {
    const many = Array.from({ length: 70 }, (_, i) => route(`r${i}`, 5.004, 5.008));
    await writeRoutes(sql, SRC, many, at);
    expect(await bindTravelTimeRoutes(sql, now, { budgetMs: 0 })).toEqual({
      bound: 64,
      matched: 64,
      more: true,
    });
    expect(await bindTravelTimeRoutes(sql, now)).toEqual({ bound: 6, matched: 6, more: false });
  });

  it("forgets a withdrawn route", async () => {
    await cycle([route("a", 5.004, 5.008), route("b", 5.012, 5.018)]);
    await cycle([route("b", 5.012, 5.018)]);
    expect(await coverage()).toMatchObject({ routes: 1, routing: 1 });
  });

  it("matches only short main-carriageway routes along a one-way motorway or trunk road", async () => {
    await way(10, 5, 5.01, { lat: 52.1, dirs: ["f", "b"] });
    await way(11, 5, 5.01, { lat: 52.2, highway: "primary" });
    await way(12, 5, 5.01, { lat: 52.3, highway: "motorway_link" });
    await way(13, 5, 5.01, { lat: 52.4, highway: "trunk" });
    await writeRoutes(
      sql,
      SRC,
      [
        route("short", 5.004, 5.005),
        route("long", 5, 5.02, { line: [5, 5.02] }),
        route("exit", 5.004, 5.008, { end: "exit" }),
        route("entry", 5.004, 5.008, { start: "entry" }),
        route("mislabelled", 5.004, 5.008, { lengthM: 400 }),
        route("reversed", 5.004, 5.008, { line: [5.008, 5.004] }),
        route("undivided", 5.004, 5.008, { lat: 52.1 }),
        route("primary", 5.004, 5.008, { lat: 52.2 }),
        route("slip", 5.004, 5.008, { lat: 52.3 }),
        route("trunk", 5.004, 5.008, { lat: 52.4 }),
        route("elsewhere", 5.004, 5.008, { lat: 53 }),
        route("beyond", 5.018, 5.022),
      ],
      at,
    );
    await bindTravelTimeRoutes(sql, now);
    const reasons = Object.fromEntries(
      await Promise.all(
        [
          "short",
          "long",
          "exit",
          "entry",
          "mislabelled",
          "reversed",
          "undivided",
          "primary",
          "slip",
          "trunk",
          "elsewhere",
          "beyond",
        ].map(async (id) => [id, await reasonOf(id)] as const),
      ),
    );
    expect(reasons).toEqual({
      short: "too_short",
      long: "too_long",
      exit: "carriageway",
      entry: "carriageway",
      mislabelled: "length_mismatch",
      reversed: "direction",
      undivided: "ambiguous",
      primary: "road_class",
      slip: "carriageway",
      trunk: null,
      elsewhere: "no_nearby_road",
      beyond: "no_continuous_path",
    });
  });
});
