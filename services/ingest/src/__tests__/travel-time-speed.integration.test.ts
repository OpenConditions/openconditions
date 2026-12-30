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

describe("the routing way inventory", () => {
  const inventory = (headers: Record<string, string> = {}) =>
    app.inject({ url: "/segments/speed-ways.csv", headers });
  it("prepares a whole binding even without a usable time and never emits a speed", async () => {
    await cycle([
      route("empty", 5.006, 5.013, { seconds: null }),
      route("poor", 5.012, 5.017, { measurement: { coveragePct: 0 } }),
    ]);
    expect(await rows()).toEqual([]);
    const response = await inventory();
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("way_id\n1\n2");
    expect(response.headers["x-data-license"]).toBe("CC0-1.0, ODbL-1.0");
    vi.stubEnv("TRAVEL_TIME_ROUTING", "false");
    expect((await inventory(operator)).body).toBe("way_id");
  });

  it("rechecks scope, receipts and the graph instead of trusting an old match", async () => {
    await cycle([route("private", 5.002, 5.008)]);
    await seedTravelTimeSource(sql, SRC, { restricted: true });
    expect((await inventory()).body).toBe("way_id");
    const own = await inventory(operator);
    expect(own.body).toBe("way_id\n1");
    expect(own.headers["cache-control"]).toContain("no-store");
    await activate("graph-2");
    expect((await inventory(operator)).body).toBe("way_id");
    await bindTravelTimeRoutes(sql, now);
    await seedTravelTimeSource(sql, SRC);
    expect((await inventory()).body).toBe("way_id\n1");
    await sql`UPDATE conditions.observation_latest SET contributor_receipt_id=NULL`;
    expect((await inventory()).body).toBe("way_id");
  });

  it("includes measured links independently of travel times and excludes point counters", async () => {
    vi.stubEnv("TRAVEL_TIME_ROUTING", "false");
    await writeSiteReadings(
      sql,
      "direct",
      [
        { site: "point", at, speed: 30, geometry: { type: "Point", coordinates: [5.005, 52] } },
        {
          site: "link",
          at,
          speed: 30,
          geometry: {
            type: "LineString",
            coordinates: [
              [5.012, 52],
              [5.018, 52],
            ],
          },
        },
      ],
      at,
    );
    await matchSensors(sql, now);
    expect((await inventory()).body).toBe("way_id\n2");
    await sql`UPDATE conditions.sensor_segment SET location_hash='outdated'`;
    expect((await inventory(operator)).body).toBe("way_id");
  });
});

describe("overlapping and tied routes", () => {
  it("retains a shorter measurement at its own extent and rejects all its longer peers", async () => {
    await cycle([
      route("long", 5, 5.01),
      route("other", 5.002, 5.011),
      route("short", 5.003, 5.007, { seconds: 27.5 }),
    ]);
    expect(await coverage()).toMatchObject({ routing: 1, withheld: { overlap: 2 } });
    expect((await rows())[0]!.split(",").slice(5).join(",")).toMatch(/5\.003 52;5\.007 52$/);
  });
  it.each([
    [400, 1],
    [401, 0],
  ])("checks the 20 percent cutoff at %i m against a 500 m route", async (lengthM, expected) => {
    await cycle([
      route("long", 5, 5.0073, { lengthM: 500 }),
      route("short", 5.0005, 5.0063, { lengthM }),
    ]);
    expect(await rows()).toHaveLength(expected);
  });
  it("requires a material length advantage over every peer", async () => {
    await cycle([
      route("long", 5, 5.01),
      route("short", 5.003, 5.007),
      route("similar", 5.003, 5.0075),
    ]);
    expect(await rows()).toEqual([]);
  });
  it("never ranks length across observation times or missing receipts", async () => {
    await cycle([route("long", 5, 5.01), route("short", 5.003, 5.007, { at: minutes(-1) })]);
    expect(await rows()).toEqual([]);
    await writeRoutes(sql, SRC, [route("long", 5, 5.01), route("short", 5.003, 5.007)], at);
    await sql`UPDATE conditions.observation_latest SET contributor_receipt_id=NULL`;
    await refresh();
    expect(await rows()).toEqual([]);
  });
  it("recovers only the directed path shared by all plausible endpoint choices", async () => {
    await cycle([route("near", 5.00996, 5.016)]);
    expect(await reasonOf("near")).toBeNull();
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]).toMatch(/^2,f,.*5\.01 52;5\.016 52$/);
  });
  it("a shared subpath can never displace a unique path", async () => {
    await cycle([route("near", 5.00996, 5.014), route("unique", 5.01, 5.019)]);
    expect(await reasonOf("near")).toBeNull();
    expect(await coverage()).toMatchObject({ routing: 1, withheld: { overlap: 1 } });
    expect((await rows())[0]).toMatch(/5\.01 52;5\.019 52$/);
  });
  it("does not rank two recovered matches against one another", async () => {
    await cycle([route("near", 5.00996, 5.014), route("further", 5.00996, 5.019)]);
    expect(await coverage()).toMatchObject({ routing: 0, withheld: { overlap: 2 } });
    expect(await rows()).toEqual([]);
  });
  it("rejects a tie when even the tiny extra piece is on an ineligible road", async () => {
    await sql`UPDATE conditions.road_segment SET highway='primary' WHERE way_id=1`;
    await cycle([route("near", 5.00996, 5.016)]);
    expect(await reasonOf("near")).toBe("ambiguous");
  });
  it("keeps a short line ambiguous when the disputed path exceeds two percent", async () => {
    await cycle([route("near", 5.00994, 5.0116)]);
    expect(await reasonOf("near")).toBe("ambiguous");
  });
});

describe("adjacent travel times on a directed way", () => {
  // A quarter at 18 km/h and three quarters at 90 km/h take as long as
  // the whole way at 45 km/h. The first span alone is not the answer.
  const west = route("west", 5, 5.0025, { seconds: 172 / 5 });
  const east = route("east", 5.0025, 5.01, { seconds: 515 / 25 });

  it("adds travel times in distance order and credits both routes in either scope", async () => {
    await cycle([east, west]);
    for (const headers of [{}, operator]) {
      const plain = await rows(headers);
      expect(plain).toHaveLength(1);
      const fields = plain[0]!.split(",");
      expect(Number(fields[2])).toBeCloseTo(45, 5);
      expect(fields.slice(3)).toEqual(["100", "queuing", "0", "1", ""]);
      const detailed = await csv(headers, "?coverage=1");
      expect(detailed.body.split("\n")[1]).toBe(
        `${plain[0]},${Date.parse(minutes(15))},${SRC}:${Date.parse(at)}:1;2`,
      );
      expect(detailed.headers["cache-control"]).toContain("no-store");
      expect(detailed.headers["x-data-license"]).toBe("CC0-1.0, ODbL-1.0");
    }
    expect(await coverage()).toMatchObject({ routing: 2, publicRouting: 2 });
    expect(await sql`SELECT FROM conditions.travel_time_speed`).toHaveLength(2);
  });

  it("publishes the first expiry of an adjoining chain even if the second part expires first", async () => {
    await cycle([west, east]);
    await sql`UPDATE conditions.travel_time_speed SET expires_at=${minutes(9)} WHERE from_fraction>0`;
    const served = (await csv({}, "?coverage=1")).body.split("\n");
    expect(served).toHaveLength(2);
    expect(served[1]?.split(",")[8]).toBe(String(Date.parse(minutes(9))));
    expect((await csv({})).body.split("\n")[0]).toBe(HEADER);
  });

  it("uses metres for both matching and timing a bend in the reverse direction", async () => {
    // Each leg takes half the coordinate space, but one is 343 m and the other 556 m.
    await way(3, 5.03, 5.035, { dirs: ["b"] });
    await sql`UPDATE conditions.road_segment SET geom=g, length_m=ST_Length(g::geography)
      FROM ST_GeomFromText('LINESTRING(5.035 52,5.03 52,5.03 52.005)',4326) g
      WHERE segment_id='3:b'`;
    await cycle([
      route("westbound", 5.035, 5.03, { lengthM: 343, seconds: 343 / 10 }),
      {
        route: "northbound",
        line: [
          [5.03, 52],
          [5.03, 52.005],
        ],
        lengthM: 556,
        seconds: 556 / 20,
        at,
      },
    ]);
    expect(await coverage()).toMatchObject({ routing: 2 });
    const served = await rows();
    expect(served).toHaveLength(1);
    const fields = served[0]!.split(",");
    expect(fields.slice(0, 2)).toEqual(["3", "b"]);
    expect(Number(fields[2])).toBeCloseTo((343.39 + 556.34) / (343.39 / 36 + 556.34 / 72), 1);
    expect(fields.slice(5)).toEqual(["0", "1", ""]);
  });

  it("keeps a uniform speed on its exact congestion threshold", async () => {
    await cycle([route("west", 5, 5.005), route("east", 5.005, 5.01)]);
    // Exercise every boundary. Rounding just below one changes the level
    // and may also cost a router one speed increment.
    for (const [kph, los] of [
      [15, "queuing"],
      [50, "heavy"],
      [85, "free_flow"],
    ] as const) {
      await sql`UPDATE conditions.travel_time_speed SET current_kph=${kph}`;
      const served = await rows();
      expect(served).toEqual([`1,f,${kph},100,${los},0,1,`]);
    }
  });

  it("keeps every remaining span clipped when an interior route is withdrawn before refresh", async () => {
    const a = route("a", 5.01, 5.013);
    const b = route("b", 5.013, 5.017);
    const c = route("c", 5.017, 5.02);
    await cycle([c, a, b]);
    expect(await rows()).toEqual([expect.stringMatching(/^2,f,[^,]+,,unknown,0,1,$/)]);
    await writeRoutes(sql, SRC, [a, { ...b, seconds: null, at: minutes(1) }, c], at);
    const remaining = await rows({});
    expect(remaining).toHaveLength(2);
    expect(remaining.map((r) => r.split(",")[7]).sort()).toEqual([
      "5.01 52;5.013 52",
      "5.017 52;5.02 52",
    ]);
  });

  it.each([
    ["a gap", [west, route("east", 5.002500001, 5.01)]],
    ["an uncovered start", [route("west", 5.0001, 5.0025), east]],
    ["an uncovered end", [west, route("east", 5.0025, 5.0099)]],
    ["different minutes", [west, { ...east, at: minutes(-1) }]],
    ["distinct readings within clock skew", [west, { ...east, at: minutes(0.25) }]],
  ] as const)("keeps partial rows for %s", async (_, pair) => {
    await cycle([...pair]);
    const served = await rows();
    expect(served).toHaveLength(2);
    expect(served.every((r) => r.split(",")[7]?.includes(";"))).toBe(true);
  });

  it("counts a sub-metre endpoint overlap once without extending either reading", async () => {
    // The eastern route starts about 34 cm inside the western one.
    await cycle([west, route("east", 5.002495, 5.01)]);
    const parts = await sql`SELECT from_fraction, to_fraction FROM conditions.travel_time_speed
      ORDER BY from_fraction`;
    expect(parts).toHaveLength(2);
    expect(parts[0]!.to_fraction).toBeCloseTo(0.25, 9);
    expect(parts[1]!.from_fraction).toBe(parts[0]!.to_fraction);
    const served = await rows();
    expect(served).toHaveLength(1);
    expect(Number(served[0]!.split(",")[2])).toBeCloseTo(72 / 1.75, 4);
  });

  it("joins three routes with two small overlaps and keeps the remaining parts clipped after expiry", async () => {
    await cycle([route("a", 5, 5.003), route("b", 5.002995, 5.006), route("c", 5.005995, 5.01)]);
    expect(await coverage()).toMatchObject({ routing: 3, withheld: {} });
    expect(await rows()).toEqual(["1,f,72,100,heavy,0,1,"]);
    await sql`UPDATE conditions.travel_time_speed SET expires_at = now() - interval '1 second'
      WHERE from_fraction = 0`;
    // The trimmed parts do not grow back into the stretch that expired.
    expect((await rows()).map((r) => r.split(",")[7]).sort()).toEqual([
      "5.003 52;5.006 52",
      "5.006 52;5.01 52",
    ]);
  });

  it.each([
    ["a longer overlap", route("east", 5.00248, 5.01)],
    ["endpoints on different lines", route("east", 5.002495, 5.01, { lat: 52.00005 })],
    ["a different minute", route("east", 5.002495, 5.01, { at: minutes(-1) })],
    ["duplicate routes", { ...west, route: "duplicate" }],
  ] as const)("still withholds both routes for %s", async (_, other) => {
    await cycle([west, other]);
    expect(await coverage()).toMatchObject({ routing: 0, withheld: { overlap: 2 } });
    expect(await rows()).toEqual([]);
  });

  it("keeps an upstream route when its neighbour conflicts further down the road", async () => {
    await cycle([
      west,
      route("middle", 5.0025, 5.012),
      route("next", 5.011995, 5.018),
      route("other", 5.014, 5.019),
    ]);
    expect(await coverage()).toMatchObject({ routing: 2, withheld: { overlap: 2 } });
    const served = await rows();
    expect(served).toHaveLength(2);
    expect(served.some((r) => r.startsWith("1,f,") && r.endsWith(",0,1,"))).toBe(true);
    expect(served.some((r) => r.endsWith(",5.01 52;5.012 52"))).toBe(true);
    // The middle route contributes to the joined way and the next partial one.
    const detailed = (await csv({}, "?coverage=1")).body.split("\n").slice(1);
    const sites = (way: number) =>
      detailed
        .find((r) => r.startsWith(`${way},`))
        ?.split(":")
        .at(-1);
    expect(sites(1)?.split(";")).toHaveLength(2);
    expect(sites(2)).toBe(sites(1)?.split(";")[1]);
  });

  it("never trims away a conflict between three routes at one boundary", async () => {
    await cycle([west, route("east", 5.002495, 5.01), route("third", 5.002498, 5.008)]);
    expect(await coverage()).toMatchObject({ routing: 0, withheld: { overlap: 3 } });
  });

  it("does not use a hidden span to complete a public way", async () => {
    await cycle([west, east]);
    await sql`UPDATE conditions.travel_time_speed SET permission_licenses = NULL WHERE from_fraction > 0`;
    const visible = await rows({});
    expect(visible).toHaveLength(1);
    expect(visible[0]!.split(",")[7]).toBe("5 52;5.0025 52");
    expect(await rows()).toHaveLength(2);
  });

  it("does not combine adjacent times from different sources", async () => {
    const other = "nl-other-traveltimes";
    await seedTravelTimeSource(sql, other);
    await writeRoutes(sql, other, [east], at);
    await cycle([west]);
    expect(await rows()).toHaveLength(2);
  });

  it("withholds even a small overlap across different sources", async () => {
    const other = "nl-other-traveltimes";
    await seedTravelTimeSource(sql, other);
    await writeRoutes(sql, other, [route("east", 5.002495, 5.01)], at);
    await cycle([west]);
    expect(await rows()).toEqual([]);
    for (const source of [SRC, other]) {
      expect(await coverage(source)).toMatchObject({ routing: 0, withheld: { overlap: 1 } });
    }
  });

  it("leaves a way longer than the pilot limit in short pieces", async () => {
    await way(3, 5.03, 5.05);
    await cycle([route("a", 5.03, 5.04), route("b", 5.04, 5.05)]);
    expect(await rows()).toHaveLength(2);
  });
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
    expect(header).toBe(`${HEADER},valid_until_ms,speed_sites`);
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
