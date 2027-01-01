import { CONTRIBUTOR_RECEIPT_VERSION } from "@openconditions/core";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { seedProfileGraph } from "./helpers/flow-series.js";
import { speedsOfNow } from "./helpers/speeds-of-now.js";

let db: TestDatabase;
let sql: postgres.Sql;

const NOW = "2026-01-01T00:00:00.000Z";

// A single segment near Utrecht, NL: lon 5.1, lat 52.1 -- well inside BBOX.
const SEGMENT_ID = "500:f";
const SEGMENT_WKT = "LINESTRING(5.1 52.1, 5.11 52.1)";
const BBOX = "5,52,5.2,52.2";

// A speed-less segment far outside BBOX -- proves the bbox filter, not just
// the LEFT JOIN, actually restricts the result set.
const FAR_SEGMENT_ID = "900:f";
const FAR_WKT = "LINESTRING(-170 0, -170.01 0)";

// A base segment INSIDE the bbox with NO segment_speed row -- the LEFT JOIN
// yields SQL NULL for every speed column. Proves a real driver null never
// leaks into the emitted GeoJSON as a `null` property.
const BASE_SEGMENT_ID = "700:f";
const BASE_WKT = "LINESTRING(5.12 52.12, 5.13 52.12)";

// A segment with a mix of daytime + nighttime segment_profile buckets.
const PROFILE_SEGMENT_ID = "600:f";
const PROFILE_WKT = "LINESTRING(5.14 52.14, 5.15 52.14)";

// A segment whose speed a restricted flow source contributed to.
const RESTRICTED_SEGMENT_ID = "550:f";
const RESTRICTED_WKT = "LINESTRING(5.105 52.105, 5.115 52.105)";
const RESTRICTED_FLOW = "xx-restricted-flow";
const TOKEN = "operator-token-of-the-segments-suite-0123456789";

// A segment with only a nighttime segment_profile bucket -- no daytime data.
const NIGHT_ONLY_SEGMENT_ID = "800:f";
const NIGHT_ONLY_WKT = "LINESTRING(5.16 52.16, 5.17 52.16)";

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;

  await sql`
    INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
    VALUES (${SEGMENT_ID}, 500, 'f',
      ST_SetSRID(ST_GeomFromText(${SEGMENT_WKT}), 4326),
      'motorway', 'A2', 1000, 5, 100, ${NOW}),
      (${RESTRICTED_SEGMENT_ID}, 550, 'f',
      ST_SetSRID(ST_GeomFromText(${RESTRICTED_WKT}), 4326),
      'motorway', 'A2', 1000, 5, 100, ${NOW}),
      (${FAR_SEGMENT_ID}, 900, 'f',
      ST_SetSRID(ST_GeomFromText(${FAR_WKT}), 4326),
      'motorway', NULL, 1000, 5, 100, ${NOW}),
      (${BASE_SEGMENT_ID}, 700, 'f',
      ST_SetSRID(ST_GeomFromText(${BASE_WKT}), 4326),
      'primary', NULL, 1000, 5, 100, ${NOW}),
      (${PROFILE_SEGMENT_ID}, 600, 'f',
      ST_SetSRID(ST_GeomFromText(${PROFILE_WKT}), 4326),
      'primary', NULL, 1000, 5, 100, ${NOW}),
      (${NIGHT_ONLY_SEGMENT_ID}, 800, 'f',
      ST_SetSRID(ST_GeomFromText(${NIGHT_ONLY_WKT}), 4326),
      'primary', NULL, 1000, 5, 110, ${NOW})`;
  await sql`
    INSERT INTO conditions.segment_speed
      (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at)
    VALUES (0, 1, ${SEGMENT_ID}, 50, 100, 0.5, 'heavy', 'measured', 'sensor', ARRAY['test-source'], false, ${NOW})`;

  await syncSources(sql, [
    {
      id: RESTRICTED_FLOW,
      domain: "roads",
      format: "datex2",
      product: "flow",
      tier: "authoritative",
      operator: RESTRICTED_FLOW,
      license: "CC-BY-4.0",
      attribution: RESTRICTED_FLOW,
      restricted: true,
      cadenceSec: 60,
      freshnessWindowSec: 600,
    },
  ]);
  await sql`
    INSERT INTO conditions.segment_speed
      (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at)
    VALUES (0, 1, ${RESTRICTED_SEGMENT_ID}, 30, 100, 0.3, 'queuing', 'measured', 'sensor',
      ARRAY['test-source', ${RESTRICTED_FLOW}], false, ${NOW})`;
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([{ id: "nl", bbox: [3, 50, 8, 54], tz: "Europe/Amsterdam" }]),
  );
  await seedProfileGraph(sql);
  await sql`UPDATE conditions.road_graph_state SET profile_generation=generation`;
  await speedsOfNow(sql);

  // A profiled segment with both daytime (07-19) and nighttime buckets --
  // proves `hourly` is assembled at the right dow*24+tod_hour indices and
  // `constrained_kph` is the median of the daytime buckets only.
  await sql`
    INSERT INTO conditions.segment_profile (segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph, sample_count, computed_at, contributing)
    VALUES
      (${PROFILE_SEGMENT_ID}, 0, 1, 1, 7, 20, 30, ${NOW}, ARRAY['test-source']),
      (${PROFILE_SEGMENT_ID}, 0, 1, 1, 12, 30, 30, ${NOW}, ARRAY['test-source']),
      (${PROFILE_SEGMENT_ID}, 0, 1, 1, 19, 40, 30, ${NOW}, ARRAY['test-source']),
      (${PROFILE_SEGMENT_ID}, 0, 1, 1, 22, 90, 30, ${NOW}, ARRAY['test-source'])`;

  // A profiled segment with NO daytime buckets -- proves constrained_kph
  // falls back to free_flow_kph rather than being computed from nighttime
  // buckets or omitted.
  await sql`
    INSERT INTO conditions.segment_profile (segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph, sample_count, computed_at, contributing)
    VALUES (${NIGHT_ONLY_SEGMENT_ID}, 0, 1, 0, 2, 60, 30, ${NOW}, ARRAY['test-source'])`;
  // This fixture explicitly models acquired CC0 measurements, separate from source policy.
  await sql`UPDATE conditions.segment_speed SET permission_licenses=ARRAY['CC0-1.0']`;
  await sql`INSERT INTO conditions.contributor_receipt(id,version,contributors,provenance)
    VALUES ('test-profile-acquisition',${CONTRIBUTOR_RECEIPT_VERSION},'[{"sourceId":"test-source","name":"Captured profile supplier"}]'::jsonb,
    '{"sourceId":"test-source","attribution":{"provider":"Captured profile supplier","license":"CC0-1.0"},"upstream":[]}'::jsonb)`;
  await sql`UPDATE conditions.segment_profile SET permission_licenses=ARRAY['CC0-1.0'],contributor_receipt_ids=ARRAY['test-profile-acquisition'],lineage_complete=true`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await db?.close();
}, 30_000);

async function withApp(token: string | undefined, fn: (app: FastifyInstance) => Promise<void>) {
  const app = Fastify();
  try {
    if (token) registerScope(app, token);
    registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
    await app.ready();
    await fn(app);
  } finally {
    await app.close();
  }
}

describe("GET /segments.geojson", () => {
  it("returns a FeatureCollection with the bbox segment's speed properties, excluding the far segment", async () => {
    await withApp(undefined, async (app) => {
      const res = await app.inject({ method: "GET", url: `/segments.geojson?bbox=${BBOX}` });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/geo+json; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("public, no-cache");

      const body = res.json() as {
        type: string;
        features: { geometry: unknown; properties: Record<string, unknown> }[];
      };
      expect(body.type).toBe("FeatureCollection");
      const ids = body.features.map((f) => f.properties["segment_id"]);
      expect(ids).toContain(SEGMENT_ID);
      expect(ids).not.toContain(FAR_SEGMENT_ID);

      const f = body.features.find((x) => x.properties["segment_id"] === SEGMENT_ID)!;
      expect(f.properties).toMatchObject({
        segment_id: SEGMENT_ID,
        dir: "f",
        highway: "motorway",
        ref: "A2",
        speed_ratio: 0.5,
        los: "heavy",
        confidence: "measured",
        current_kph: 50,
        free_flow_kph: 100,
        observed_at: NOW,
      });
      expect(f.geometry).toEqual({
        type: "LineString",
        coordinates: [
          [5.1, 52.1],
          [5.11, 52.1],
        ],
      });
    });
  }, 30_000);

  it("emits a base segment with no segment_speed row (LEFT JOIN) without leaking driver nulls as JSON null props", async () => {
    await withApp(undefined, async (app) => {
      const res = await app.inject({ method: "GET", url: `/segments.geojson?bbox=${BBOX}` });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        features: { properties: Record<string, unknown> }[];
      };
      const base = body.features.find((f) => f.properties["segment_id"] === BASE_SEGMENT_ID);
      expect(base).toBeDefined();
      expect(base!.properties).toMatchObject({
        segment_id: BASE_SEGMENT_ID,
        dir: "f",
        highway: "primary",
      });
      for (const k of [
        "speed_ratio",
        "los",
        "confidence",
        "current_kph",
        "free_flow_kph",
        "observed_at",
      ]) {
        expect(k in base!.properties).toBe(false);
      }
    });
  }, 30_000);

  it("keeps the jam of a box that holds more segments than an answer, and says that it was cut", async () => {
    const box = "bbox=9.99,49.99,10.3,50.01";
    const read = async (app: FastifyInstance) => {
      const body = (
        await app.inject({ method: "GET", url: `/segments.geojson?${box}` })
      ).json() as {
        features: { properties: Record<string, unknown> }[];
        truncated?: boolean;
      };
      const [first] = body.features;
      return [body.features.length, first?.properties["segment_id"], body.truncated];
    };
    const fill = (from: number, to: number) => sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
      SELECT n || ':z', 1000000 + n, 'f', ST_SetSRID(ST_MakeLine(
          ST_Point(10 + n / 100000.0, 50), ST_Point(10.00001 + n / 100000.0, 50)), 4326),
        'primary', 1, 5, 50, ${NOW} FROM generate_series(${from}::int, ${to}::int) n`;
    await fill(1, 20_000);
    await sql`
      INSERT INTO conditions.segment_speed
        (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los,
         confidence, source_tier, contributing, is_estimated, observed_at, permission_licenses)
      VALUES (0, 1, '20000:z', 5, 50, 0.1, 'stationary', 'measured', 'sensor',
        ARRAY['test-source'], false, ${NOW}, ARRAY['CC0-1.0'])`;
    await speedsOfNow(sql);
    try {
      await withApp(undefined, async (app) => {
        expect(await read(app)).toEqual([20_000, "20000:z", undefined]);
        await fill(20_001, 20_001);
        expect(await read(app)).toEqual([20_000, "20000:z", true]);
      });
    } finally {
      await sql`DELETE FROM conditions.segment_speed WHERE segment_id LIKE '%:z'`;
      await sql`DELETE FROM conditions.road_segment WHERE segment_id LIKE '%:z'`;
    }
  }, 30_000);

  it("rejects a request with no bbox", async () => {
    await withApp(undefined, async (app) => {
      const res = await app.inject({ method: "GET", url: "/segments.geojson" });
      expect(res.statusCode).toBe(400);
    });
  }, 30_000);
});

describe("GET /segments/speed.csv", () => {
  it("returns the header and a row for the measured segment, omitting speed-less segments", async () => {
    await withApp(undefined, async (app) => {
      const res = await app.inject({ method: "GET", url: "/segments/speed.csv" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/csv");
      expect(res.headers["cache-control"]).toBe("public, no-cache");

      const lines = res.body.split("\n");
      expect(lines[0]).toBe(
        "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
      );
      expect(lines).toContain("500,f,50,100,heavy,0,1,");
      // BASE_SEGMENT_ID (700) has no segment_speed row -- must not appear.
      expect(res.body).not.toContain("700,");
    });
  }, 30_000);
});

it("shows no speed as current once no refresh has completed for a while", async () => {
  await withApp(undefined, async (app) => {
    const read = async () => {
      const geo = await app.inject({ method: "GET", url: `/segments.geojson?bbox=${BBOX}` });
      const { features } = geo.json() as { features: { properties: Record<string, unknown> }[] };
      const csv = await app.inject({ method: "GET", url: "/segments/speed.csv" });
      return {
        speed: features.find((f) => f.properties["segment_id"] === SEGMENT_ID)?.properties[
          "current_kph"
        ],
        rows: csv.body.split("\n").length - 1,
      };
    };
    expect(await read()).toEqual({ speed: 50, rows: 1 });
    try {
      await sql`UPDATE conditions.segment_speed_publication SET published_at = now() - interval '16 minutes'`;
      expect(await read()).toEqual({ speed: undefined, rows: 0 });
    } finally {
      await speedsOfNow(sql);
    }
  });
}, 30_000);

describe("the speed surface's scope", () => {
  const operator = { authorization: `Bearer ${TOKEN}` };

  it("keeps a restricted contributor's segment in /segments.geojson without its speed, except for the operator", async () => {
    await withApp(TOKEN, async (app) => {
      const props = async (headers: Record<string, string>) => {
        const res = await app.inject({
          method: "GET",
          url: `/segments.geojson?bbox=${BBOX}`,
          headers,
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { features: { properties: Record<string, unknown> }[] };
        return body.features.find((f) => f.properties["segment_id"] === RESTRICTED_SEGMENT_ID)
          ?.properties;
      };
      const publicProperties = await props({});
      expect(publicProperties).toMatchObject({
        segment_id: RESTRICTED_SEGMENT_ID,
        dir: "f",
        highway: "motorway",
        ref: "A2",
      });
      expect(publicProperties?.["field_sources"]).toEqual({ geometry: ["openstreetmap"] });
      expect(publicProperties?.["current_kph"]).toBeUndefined();
      expect(await props(operator)).toMatchObject({
        segment_id: RESTRICTED_SEGMENT_ID,
        current_kph: 30,
        los: "queuing",
      });
    });
  }, 30_000);

  it("omits a restricted contributor's row from /segments/speed.csv, except for the operator", async () => {
    await withApp(TOKEN, async (app) => {
      const csv = async (headers: Record<string, string>) =>
        (await app.inject({ method: "GET", url: "/segments/speed.csv", headers })).body;
      const anonymous = await csv({});
      expect(anonymous).toContain("500,f,50,100,heavy,0,1,");
      expect(anonymous).not.toContain("550,");
      expect(await csv(operator)).toContain("550,f,30,100,queuing");
    });
  }, 30_000);
});

describe("GET /segments/profiles.json", () => {
  it("only sends partial profiles with explicit bounds and clipped geometry on request", async () => {
    await sql`INSERT INTO conditions.segment_profile
      (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at,contributing,permission_licenses,contributor_receipt_ids,lineage_complete)
      VALUES ('600:f',0.2,0.6,1,8,18,30,${NOW},ARRAY['test-source'],ARRAY['CC0-1.0'],ARRAY['test-profile-acquisition'],true)`;
    try {
      await withApp(undefined, async (app) => {
        expect((await wayIds(app, {})).filter((id) => id === "600")).toHaveLength(1);
        const response = await app.inject("/segments/profiles.json?coverage=1");
        const rows = response.json().filter((r: { way_id: string }) => r.way_id === "600");
        expect(rows).toHaveLength(2);
        expect(rows[1]).toMatchObject({
          from_fraction: 0.2,
          to_fraction: 0.6,
          geometry: [
            [5.142, 52.14],
            [5.146, 52.14],
          ],
          constrained_kph: 18,
        });
        expect(rows[1].hourly[32]).toBe(18);
        expect(rows[0].hourly[32]).not.toBe(18);
        await sql`UPDATE conditions.segment_profile SET lineage_complete=false WHERE segment_id='600:f' AND from_fraction=0.2`;
        expect(
          (await app.inject("/segments/profiles.json?coverage=1"))
            .json()
            .filter((r: { way_id: string }) => r.way_id === "600"),
        ).toHaveLength(1);
      });
    } finally {
      await sql`DELETE FROM conditions.segment_profile WHERE segment_id='600:f' AND from_fraction=0.2`;
    }
  });
  async function wayIds(app: FastifyInstance, headers: Record<string, string>) {
    const response = await app.inject({ method: "GET", url: "/segments/profiles.json", headers });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ way_id: number | string }[]>().map((s) => String(s.way_id));
  }

  it("withholds a legacy profile with no recorded sources from the public scope; operator keeps it", async () => {
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES ('960:f', 960, 'f', ST_SetSRID(ST_GeomFromText('LINESTRING(5.3 52.3, 5.31 52.3)'), 4326),
        'primary', 1000, 5, 100, ${NOW})`;
    await sql`
      INSERT INTO conditions.segment_profile (segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph, sample_count, computed_at, contributing, permission_licenses, contributor_receipt_ids, lineage_complete)
      VALUES ('960:f', 0, 1, 1, 8, 25, 30, ${NOW}, ARRAY['test-source'], ARRAY['CC0-1.0'], ARRAY['test-profile-acquisition'], true)`;
    await withApp(TOKEN, async (app) => {
      expect(await wayIds(app, {})).toContain("960");
      expect(await wayIds(app, { authorization: `Bearer ${TOKEN}` })).toContain("960");
      await sql`UPDATE conditions.segment_profile SET contributing = '{}'
        WHERE segment_id = '960:f' AND tod_hour = 8`;
      expect(await wayIds(app, {})).not.toContain("960");
      expect(await wayIds(app, { authorization: `Bearer ${TOKEN}` })).toContain("960");
    });
  }, 30_000);

  it("public /segments/profiles.json drops a profile with a restricted contributor; operator keeps it", async () => {
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES ('950:f', 950, 'f', ST_SetSRID(ST_GeomFromText('LINESTRING(5.2 52.2, 5.21 52.2)'), 4326),
        'primary', 1000, 5, 100, ${NOW})`;
    await sql`
      INSERT INTO conditions.segment_profile
        (segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph, sample_count, computed_at, contributing, permission_licenses, contributor_receipt_ids, lineage_complete)
      VALUES ('950:f', 0, 1, 1, 8, 25, 30, ${NOW}, ARRAY['test-source'], ARRAY['CC0-1.0'], ARRAY['test-profile-acquisition'], true),
             ('950:f', 0, 1, 1, 9, 35, 30, ${NOW}, ARRAY['test-source'], ARRAY['CC0-1.0'], ARRAY['test-profile-acquisition'], true)`;
    await withApp(TOKEN, async (app) => {
      expect(await wayIds(app, {})).toContain("950");
      expect(await wayIds(app, { authorization: `Bearer ${TOKEN}` })).toContain("950");
      await sql`UPDATE conditions.segment_profile SET contributing = ARRAY['test-source', ${RESTRICTED_FLOW}]
        WHERE segment_id = '950:f' AND tod_hour = 8`;
      const anonymous = await wayIds(app, {});
      expect(anonymous).toContain("600");
      expect(anonymous).not.toContain("950");
      expect(await wayIds(app, { authorization: `Bearer ${TOKEN}` })).toContain("950");
    });
  }, 30_000);

  it("assembles a 168-length hourly array and a daytime-median constrained_kph", async () => {
    await withApp(undefined, async (app) => {
      const res = await app.inject({ method: "GET", url: "/segments/profiles.json" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("public, no-cache");

      const body = res.json() as {
        way_id: number | string;
        dir: string;
        free_flow_kph: number | null;
        constrained_kph: number | null;
        hourly: (number | null)[];
      }[];

      // Segments with no segment_profile row at all (500, 900, 700) never
      // appear. `way_id` is a bigint column -- postgres-js surfaces it as a
      // string, so compare via String() rather than assuming a JS number.
      const wayIds = body.map((s) => String(s.way_id));
      expect(wayIds).not.toContain("500");
      expect(wayIds).not.toContain("700");

      const profiled = body.find((s) => String(s.way_id) === "600");
      expect(profiled).toBeDefined();
      expect(profiled!.dir).toBe("f");
      expect(profiled!.free_flow_kph).toBe(100);
      expect(profiled!.hourly).toHaveLength(168);
      // dow=1, tod_hour=7/12/19/22 -> indices 31/36/43/46.
      expect(profiled!.hourly[1 * 24 + 7]).toBe(20);
      expect(profiled!.hourly[1 * 24 + 12]).toBe(30);
      expect(profiled!.hourly[1 * 24 + 19]).toBe(40);
      expect(profiled!.hourly[1 * 24 + 22]).toBe(90);
      // Every other bucket is null, not omitted/undefined.
      const populated = new Set([31, 36, 43, 46]);
      for (let i = 0; i < 168; i++) {
        if (!populated.has(i)) expect(profiled!.hourly[i]).toBeNull();
      }
      // Daytime (07-19) buckets are [20, 30, 40] -> median 30.
      expect(profiled!.constrained_kph).toBe(30);

      const nightOnly = body.find((s) => String(s.way_id) === "800");
      expect(nightOnly).toBeDefined();
      expect(nightOnly!.free_flow_kph).toBe(110);
      // No daytime buckets -> falls back to free_flow_kph.
      expect(nightOnly!.constrained_kph).toBe(110);
      expect(nightOnly!.hourly[0 * 24 + 2]).toBe(60);
    });
  }, 30_000);
});

it("clips public geometry and routes partial links without promoting point counters", async () => {
  await sql`INSERT INTO conditions.segment_speed
    (segment_id,from_fraction,to_fraction,current_kph,los,confidence,contributing,permission_licenses)
    VALUES ('700:f',0.25,0.75,30,'heavy','measured',ARRAY['test-source'],ARRAY['CC0-1.0']),
           ('700:f',0.5,0.5,80,'free_flow','measured',ARRAY['test-source'],ARRAY['CC0-1.0'])`;
  await sql`INSERT INTO conditions.segment_speed
    (segment_id,from_fraction,to_fraction,current_kph,los,confidence,is_estimated,permission_licenses)
    VALUES ('600:f',0,1,25,'queuing','estimated',true,ARRAY['CC0-1.0'])`;
  await speedsOfNow(sql);
  await withApp(TOKEN, async (app) => {
    const scoped = await app.inject({ url: "/segments/speed.csv" });
    expect(scoped.body.split("\n")).toEqual(
      expect.arrayContaining([
        "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
        "500,f,50,100,heavy,0,1,",
        "700,f,30,,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12",
      ]),
    );
    expect(scoped.body).not.toContain("700,f,80");
    expect(scoped.body).not.toContain("550,f");
    expect(scoped.body).not.toContain("600,f");
    // The box touches the way but ends before the first measurement.
    const outside = await app.inject({ url: "/segments.geojson?bbox=5.1201,52.119,5.121,52.121" });
    expect(outside.json().features).toEqual([]);
    const geo = await app.inject({ url: `/segments.geojson?bbox=${BBOX}` });
    expect(geo.json().features).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          geometry: {
            type: "LineString",
            coordinates: [
              [5.1225, 52.12],
              [5.1275, 52.12],
            ],
          },
          properties: expect.objectContaining({
            current_kph: 30,
            from_fraction: 0.25,
            to_fraction: 0.75,
          }),
        }),
        expect.objectContaining({
          geometry: { type: "Point", coordinates: [5.125, 52.12] },
          properties: expect.objectContaining({
            current_kph: 80,
            from_fraction: 0.5,
            to_fraction: 0.5,
          }),
        }),
      ]),
    );
  });
});

it("refuses entire simultaneous exports when a clipped line exceeds the reader limit", async () => {
  await sql`UPDATE conditions.road_segment SET geom=(
    SELECT ST_SetSRID(ST_MakeLine(ST_Point(5.14+i/420000.0,52.14) ORDER BY i),4326)
    FROM generate_series(0,4200) i) WHERE segment_id=${PROFILE_SEGMENT_ID}`;
  await sql`INSERT INTO conditions.segment_profile
    (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at,contributing,permission_licenses,contributor_receipt_ids,lineage_complete)
    VALUES ('600:f',0.25,0.75,1,8,18,30,${NOW},ARRAY['test-source'],ARRAY['CC0-1.0'],ARRAY['test-profile-acquisition'],true)`;
  await sql`INSERT INTO conditions.segment_speed
    (segment_id,from_fraction,to_fraction,current_kph,los,confidence,contributing,permission_licenses)
    VALUES ('600:f',0.25,0.75,30,'heavy','measured',ARRAY['test-source'],ARRAY['CC0-1.0'])`;
  // More than one cursor batch. An aborted export must release its connection,
  // and a later successful export must include even the last batch.
  await sql`INSERT INTO conditions.segment_speed
    (segment_id,from_fraction,to_fraction,current_kph,los,confidence,contributing,permission_licenses)
    SELECT '800:f',i/130.0,(i+1)/130.0,30,'heavy','measured',ARRAY['test-source'],ARRAY['CC0-1.0']
    FROM generate_series(0,129) i`;
  await speedsOfNow(sql);
  try {
    await withApp(TOKEN, async (app) => {
      const [speed, profiles, plain] = await Promise.all([
        app.inject({
          url: "/segments/speed.csv?coverage=1",
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
        app.inject("/segments/profiles.json?coverage=1"),
        app.inject("/segments/profiles.json"),
      ]);
      for (const res of [speed, profiles]) {
        expect(res.statusCode).toBe(503);
        expect(res.headers["cache-control"]).toContain("no-store");
        expect(res.json()).toEqual({ error: expect.stringMatching(/limit/) });
      }
      expect(plain.statusCode).toBe(200);
      expect(plain.json().length).toBeGreaterThan(0);
      await sql`UPDATE conditions.road_segment SET geom=ST_GeomFromText(${PROFILE_WKT},4326) WHERE segment_id=${PROFILE_SEGMENT_ID}`;
      const retry = await app.inject("/segments/speed.csv");
      expect(retry.statusCode).toBe(200);
      expect(retry.body.split("\n").filter((line) => line.startsWith("800,"))).toHaveLength(130);
      expect(retry.body).toContain("600,f,30,");
    });
  } finally {
    await sql`UPDATE conditions.road_segment SET geom=ST_GeomFromText(${PROFILE_WKT},4326) WHERE segment_id=${PROFILE_SEGMENT_ID}`;
    await sql`DELETE FROM conditions.segment_profile WHERE segment_id='600:f' AND from_fraction=0.25`;
    await sql`DELETE FROM conditions.segment_speed WHERE (segment_id='600:f' AND from_fraction=0.25) OR segment_id='800:f'`;
  }
});
