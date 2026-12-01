import { readFile } from "node:fs/promises";
import { CONTRIBUTOR_RECEIPT_VERSION } from "@openconditions/core";
import { runMigrations } from "@openconditions/core/server";
import { RESOLVER_VERSION } from "@openconditions/roads";
import { syncSources } from "@openconditions/storage";
import {
  createTestDatabase,
  type TestDatabase,
  TILES_OWNER_ROLE,
} from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { loadTypicalBaselineMap } from "../pipeline/baseline-store.js";
import { refreshSegmentAnomalies } from "../pipeline/segment-anomalies.js";
import { buildSegments, ensureSegmentAdjacencyBackfilled } from "../pipeline/segment-build.js";
import {
  fuseSegmentSpeed,
  propagateSegmentSpeed,
  writeSensorObservations,
} from "../pipeline/segment-speed.js";
import { deriveSensorTypicalBaselines } from "../pipeline/sensor-typical-baseline.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { siteKey, writeSiteReadings } from "./helpers/flow-series.js";
import { mvtProperties } from "./helpers/mvt-properties.js";

let db: TestDatabase;
let sql: postgres.Sql;

const TOKEN = "operator-token-for-irregularities-tests-0123456789";

// All test segments lie near Utrecht, NL (lon 5.10..5.14, lat 52.10, Europe/Amsterdam CEST = UTC+2).
// z=8 (131, 84) covers lon 5.1, lat 52.1.
const BBOX = "5.05,52.05,5.20,52.15";
const TILE_Z = 8;
const TILE_X = 131;
const TILE_Y = 84;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("congestion irregularities, typical baselines, and corridors (end-to-end)", () => {
  it("builds adjacency past ramps, derives holiday-aware recency baselines, separates public/operator scopes, stitches corridors, attributes feed closures, and masks partial corridor revocations", async () => {
    const receiptA = "receipt-public-a-cc0";
    const receiptB = "receipt-public-b-cc0";
    const restrictedReceiptId = "receipt-restricted-prop";

    // 1. Sync two independent public flow sources (so we can test partial corridor revocation),
    //    one restricted flow source, one India fractional-offset source, and one public closure source.
    await syncSources(sql, [
      {
        id: "public-sensor",
        domain: "roads",
        format: "datex2",
        product: "flow",
        tier: "authoritative",
        country: "NL",
        operator: "Public Sensor Net A",
        license: "CC0-1.0",
        attribution: "Public Sensor Net A",
        restricted: false,
        cadenceSec: 300,
        freshnessWindowSec: 900,
      },
      {
        id: "public-sensor-head",
        domain: "roads",
        format: "datex2",
        product: "flow",
        tier: "authoritative",
        country: "NL",
        operator: "Public Sensor Net B",
        license: "CC0-1.0",
        attribution: "Public Sensor Net B",
        restricted: false,
        cadenceSec: 300,
        freshnessWindowSec: 900,
      },
      {
        id: "restricted-auth",
        domain: "roads",
        format: "datex2",
        product: "flow",
        tier: "authoritative",
        country: "NL",
        operator: "Restricted Commercial",
        license: "CC-BY-4.0",
        attribution: "Restricted Commercial",
        restricted: true,
        cadenceSec: 300,
        freshnessWindowSec: 900,
      },
      {
        id: "india-sensor",
        domain: "roads",
        format: "datex2",
        product: "flow",
        tier: "authoritative",
        country: "IN",
        operator: "India Sensor",
        license: "CC0-1.0",
        attribution: "India Sensor",
        restricted: false,
        cadenceSec: 300,
        freshnessWindowSec: 900,
      },
      {
        id: "public-events",
        domain: "roads",
        format: "datex2",
        product: "events",
        tier: "authoritative",
        country: "NL",
        operator: "Public Road Events",
        license: "CC0-1.0",
        attribution: "Public Road Events",
        restricted: false,
        cadenceSec: 300,
        freshnessWindowSec: 900,
      },
    ]);

    await sql`
      INSERT INTO conditions.contributor_receipt (id, version, contributors, provenance)
      VALUES
        (${receiptA}, ${CONTRIBUTOR_RECEIPT_VERSION},
         '[{"sourceId":"public-sensor","name":"Historical Baseline Supplier A","licensing":{"version":1,"bindings":[{"scope":"data","subject":"Historical Baseline Supplier A","license":{"kind":"spdx","expression":"CC0-1.0"}}]}}]'::jsonb,
         '{"sourceId":"public-sensor","attribution":{"provider":"Historical Baseline Supplier A","license":"CC0-1.0"},"upstream":[]}'::jsonb),
        (${receiptB}, ${CONTRIBUTOR_RECEIPT_VERSION},
         '[{"sourceId":"public-sensor-head","name":"Historical Baseline Supplier B","licensing":{"version":1,"bindings":[{"scope":"data","subject":"Historical Baseline Supplier B","license":{"kind":"spdx","expression":"CC0-1.0"}}]}}]'::jsonb,
         '{"sourceId":"public-sensor-head","attribution":{"provider":"Historical Baseline Supplier B","license":"CC0-1.0"},"upstream":[]}'::jsonb),
        (${restrictedReceiptId}, ${CONTRIBUTOR_RECEIPT_VERSION},
         '[{"sourceId":"restricted-auth","name":"Restricted Commercial"}]'::jsonb,
         '{"sourceId":"restricted-auth","attribution":{"provider":"Restricted Commercial","license":"CC-BY-4.0"},"upstream":[]}'::jsonb)
      ON CONFLICT DO NOTHING`;

    // 2. Seed OSM roads (all timestamps in May 2027 CEST = UTC+2 so valid_until > now() holds):
    //    - 100 (oneway motorway A2, ~1000m): 5.100 -> 5.114
    //    - 101 (oneway motorway A2, ~400m bridge, unmeasured): 5.114 -> 5.120
    //    - 102 (oneway motorway A2, ~1000m): 5.120 -> 5.134
    //    - 103 (oneway motorway_link off-ramp from 100 end): 5.114 -> 5.118,52.102 (~30 deg)
    //    - 104 (oneway service road rest-area branch from 100 end, <= 60 deg — must NOT split A2!)
    //    - 200 (two-way secondary road, oneway=false): 5.100,52.12 -> 5.114,52.12
    const tBuild = "2027-05-11T06:00:00.000Z";
    await sql`
      INSERT INTO conditions.osm_road (way_id, region, highway, ref, oneway, oneway_reversed, maxspeed_kph, geom, imported_at)
      VALUES
        (100, 'nl', 'motorway', 'A 2; E 35', true, false, 100, ST_SetSRID(ST_GeomFromText('LINESTRING(5.100 52.100, 5.114 52.100)'), 4326), ${tBuild}),
        (101, 'nl', 'motorway', 'A2',        true, false, 100, ST_SetSRID(ST_GeomFromText('LINESTRING(5.114 52.100, 5.120 52.100)'), 4326), ${tBuild}),
        (102, 'nl', 'motorway', 'A2',        true, false, 100, ST_SetSRID(ST_GeomFromText('LINESTRING(5.120 52.100, 5.134 52.100)'), 4326), ${tBuild}),
        (103, 'nl', 'motorway_link', NULL,   true, false, 70,  ST_SetSRID(ST_GeomFromText('LINESTRING(5.114 52.100, 5.118 52.102)'), 4326), ${tBuild}),
        (104, 'nl', 'service', NULL,         true, false, 30,  ST_SetSRID(ST_GeomFromText('LINESTRING(5.114 52.100, 5.118 52.099)'), 4326), ${tBuild}),
        (200, 'nl', 'secondary', 'N200',     false, false, 80, ST_SetSRID(ST_GeomFromText('LINESTRING(5.100 52.120, 5.114 52.120)'), 4326), ${tBuild})`;

    const built = await buildSegments(sql, () => tBuild);
    expect(built.built).toBe(7); // 5 oneway + 2 directions for two-way 200
    expect(built.adjacencyEdges).toBeGreaterThanOrEqual(3);

    const adj = await sql<
      { from_segment_id: string; to_segment_id: string; is_link_transition: boolean }[]
    >`
      SELECT from_segment_id, to_segment_id, is_link_transition
      FROM conditions.segment_adjacency
      ORDER BY from_segment_id, to_segment_id`;
    expect(adj).toContainEqual({
      from_segment_id: "100:f",
      to_segment_id: "101:f",
      is_link_transition: false,
    });
    expect(adj).toContainEqual({
      from_segment_id: "100:f",
      to_segment_id: "103:f",
      is_link_transition: true,
    });
    expect(adj).toContainEqual({
      from_segment_id: "101:f",
      to_segment_id: "102:f",
      is_link_transition: false,
    });

    // Verify ref_tokens normalization ("A 2; E 35" -> ['A2', 'E35'])
    const [seg100] = await sql<{ oneway: boolean; ref_tokens: string[] }[]>`
      SELECT oneway, ref_tokens FROM conditions.road_segment WHERE segment_id = '100:f'`;
    expect(seg100).toEqual({ oneway: true, ref_tokens: ["A2", "E35"] });

    // 3. Seed observation_latest sites and bind to segments:
    //    - public-sensor s100 -> 100:f, s200 -> 200:f
    //    - public-sensor-head s102 -> 102:f (separate public source on downstream head!)
    //    - restricted-auth r100 -> 100:f, r102 -> 102:f (wins operator scope, NOT public scope!)
    //    - india-sensor in1 (Bengaluru, Asia/Kolkata +05:30 fractional offset -> must be skipped!)
    const t0 = "2027-05-11T08:00:00.000Z"; // Tuesday 10:00 CEST (dow=2, hour=10)
    await writeSiteReadings(
      sql,
      "public-sensor",
      [
        {
          site: "s100",
          speed: 95,
          at: t0,
          geometry: { type: "Point", coordinates: [5.107, 52.1] },
        },
        {
          site: "s200",
          speed: 30,
          at: t0,
          geometry: { type: "Point", coordinates: [5.107, 52.12] },
        },
      ],
      t0,
    );
    await writeSiteReadings(
      sql,
      "public-sensor-head",
      [
        {
          site: "s102",
          speed: 95,
          at: t0,
          geometry: { type: "Point", coordinates: [5.127, 52.1] },
        },
      ],
      t0,
    );
    await writeSiteReadings(
      sql,
      "restricted-auth",
      [
        {
          site: "r100",
          speed: 95,
          at: t0,
          geometry: { type: "Point", coordinates: [5.107, 52.1] },
        },
        {
          site: "r102",
          speed: 95,
          at: t0,
          geometry: { type: "Point", coordinates: [5.127, 52.1] },
        },
      ],
      t0,
    );
    await writeSiteReadings(
      sql,
      "india-sensor",
      [
        {
          site: "in1",
          speed: 40,
          at: t0,
          geometry: { type: "Point", coordinates: [77.5946, 12.9716] },
        },
      ],
      t0,
    );

    await sql`
      INSERT INTO conditions.sensor_segment (subject_key, segment_id, fraction, offset_m, matched_at)
      VALUES
        (${siteKey("public-sensor", "s100")}, '100:f', 0.5, 0, ${t0}),
        (${siteKey("public-sensor-head", "s102")}, '102:f', 0.5, 0, ${t0}),
        (${siteKey("public-sensor", "s200")}, '200:f', 0.5, 0, ${t0}),
        (${siteKey("restricted-auth", "r100")}, '100:f', 0.5, 0, ${t0}),
        (${siteKey("restricted-auth", "r102")}, '102:f', 0.5, 0, ${t0})`;

    // 4. Seed 3 normal Tuesdays (2027-04-13, 04-20, 05-04) + King's Day 2027-04-27 (Tuesday NL holiday)
    //    at 08:00Z (= 10:00 CEST, dow=2, hour=10) into observation_rollup_hourly (bins of 2 km/h:
    //    bin 50 -> 101 km/h; holiday bin 10 -> 21 km/h must be excluded!).
    const seriesRows = await sql<{ series_id: number; subject_key: string; source_id: string }[]>`
      SELECT series_id, subject_key, source_id FROM conditions.observation_latest
      WHERE property = 'traffic.speed' AND component_key IS NULL`;

    for (const s of seriesRows) {
      const rId =
        s.source_id === "restricted-auth"
          ? restrictedReceiptId
          : s.source_id === "public-sensor-head"
            ? receiptB
            : receiptA;
      for (const [day, bin] of [
        ["2027-04-13", 40], // older day slower (81 km/h), recent days faster (101 km/h)
        ["2027-04-20", 50],
        ["2027-04-27", 10], // King's Day in NL (Tuesday)! Must be excluded!
        ["2027-05-04", 50],
      ] as const) {
        const kph = bin * 2 + 1;
        await sql`
          INSERT INTO conditions.observation_rollup_hourly
            (series_id, hour_utc, min, max, mean, bins, counts, sample_count, contributor_receipt_ids, lineage_complete)
          VALUES
            (${s.series_id}, ${`${day}T08:00:00.000Z`}::timestamptz,
             ${kph}, ${kph}, ${kph},
             ARRAY[${bin}]::smallint[], ARRAY[10]::integer[], 10, ARRAY[${rId}], true)`;
      }
    }

    const derived = await deriveSensorTypicalBaselines(sql, () => "2027-05-11T09:00:00.000Z", {
      windowDays: 35,
    });
    expect(derived.sitesSkippedFractionalTz).toBe(1); // India site skipped fail-closed!
    expect(derived.upserted).toBeGreaterThanOrEqual(5); // 5 NL sites * Tuesday 10:00

    // Verify NL King's Day (2027-04-27) was excluded from Tuesday (dow=2, hour=10):
    // 3 normal Tuesdays remain (day_count=3) and recency weighting keeps speed_p50_kph at 101!
    const [tueBaseline] = await sql<{ speed_p50_kph: number; day_count: number }[]>`
      SELECT speed_p50_kph, day_count FROM conditions.sensor_typical_baseline
      WHERE subject_key = ${siteKey("public-sensor", "s100")} AND dow = 2 AND tod_hour = 10`;
    expect(tueBaseline).toEqual({ speed_p50_kph: 101, day_count: 3 });

    // Verify Monday road_segment rebuild does NOT erase per-site typical baselines!
    await buildSegments(sql, () => "2027-05-11T09:01:00.000Z");
    const [stillThere] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.sensor_typical_baseline`;
    expect(stillThere!.n).toBe(derived.upserted);

    // 5. Feed 4 deteriorating speed readings (5 min apart) on 100:f, 102:f, and two-way 200:f!
    //    Public sensors drop 50 -> 40 -> 30 -> 20 km/h (worsening + active irregularity!)
    //    Restricted auth drops 45 -> 35 -> 25 -> 15 km/h (wins operator scope, NOT public scope!)
    const steps: Array<[string, number, number]> = [
      ["2027-05-11T08:05:00.000Z", 50, 45],
      ["2027-05-11T08:10:00.000Z", 40, 35],
      ["2027-05-11T08:15:00.000Z", 30, 25],
      ["2027-05-11T08:20:00.000Z", 20, 15],
    ];
    for (const [ts, pubKph, restKph] of steps) {
      const restTs = new Date(Date.parse(ts) + 1000).toISOString();
      await writeSiteReadings(
        sql,
        "public-sensor",
        [
          {
            site: "s100",
            speed: pubKph,
            at: ts,
            geometry: { type: "Point", coordinates: [5.107, 52.1] },
          },
          {
            site: "s200",
            speed: pubKph,
            at: ts,
            geometry: { type: "Point", coordinates: [5.107, 52.12] },
          },
        ],
        ts,
      );
      await writeSiteReadings(
        sql,
        "public-sensor-head",
        [
          {
            site: "s102",
            speed: pubKph,
            at: ts,
            geometry: { type: "Point", coordinates: [5.127, 52.1] },
          },
        ],
        ts,
      );
      await writeSiteReadings(
        sql,
        "restricted-auth",
        [
          {
            site: "r100",
            speed: restKph,
            at: restTs,
            geometry: { type: "Point", coordinates: [5.107, 52.1] },
          },
          {
            site: "r102",
            speed: restKph,
            at: restTs,
            geometry: { type: "Point", coordinates: [5.127, 52.1] },
          },
        ],
        restTs,
      );
      await writeSensorObservations(sql, () => restTs);
      await fuseSegmentSpeed(sql, () => restTs);
      await propagateSegmentSpeed(sql, () => restTs);
      const res = await refreshSegmentAnomalies(sql, () => restTs);
      expect(res.ok).toBe(true);
    }

    // 6. Seed a production feed closure (`origin='feed'`, default `routing_eligible=false`,
    //    `resolver_version=RESOLVER_VERSION`, captured `provenance.attribution`) bound to 102:f!
    await sql`
      INSERT INTO conditions.road_graph_state (singleton, generation, status, regions, highway_classes, pbf_provenance, imported_at, activated_at)
      VALUES (true, 'gen-1', 'ready', '["nl"]'::jsonb, '["motorway"]'::jsonb, '{}'::jsonb, ${tBuild}, ${tBuild})
      ON CONFLICT (singleton) DO UPDATE SET generation = 'gen-1'`;
    const sitId = "oc:situation:public-events:closure-102";
    await sql`
      INSERT INTO conditions.situation (
        id, canonical_id, domain, kind, type, temporality, source_id, source_record_id,
        origin, access_mode, privacy_class, instance_id, revision, recorded_at, content_hash,
        fetched_at, expires_at, severity, certainty, planned, validity_status, routing_eligible, record
      ) VALUES (
        ${sitId}, ${sitId}, 'roads', 'closure', 'closure', 'live', 'public-events', 'closure-102',
        'feed', 'bulk', 'authoritative', 'test-inst', 1, '2027-05-11T08:00:00.000Z', 'hash-closure-102',
        '2027-05-11T08:00:00.000Z', '2027-05-11T10:00:00.000Z', 'major', 'observed', false, 'active', false,
        ${sql.json({
          id: sitId,
          validity: {
            status: "active",
            start: "2027-05-11T07:00:00.000Z",
            end: "2027-05-11T10:00:00.000Z",
          },
          provenance: {
            sourceId: "public-events",
            attribution: {
              provider: "Public Road Events Captured",
              license: "CC0-1.0",
            },
            upstream: [],
          },
        })}
      )`;
    await sql`
      INSERT INTO conditions.situation_effect (
        situation_id, effect_id, phase_id, kind, applicability_kind, normalization, compliance, value
      ) VALUES (
        ${sitId}, 'eff-1', '', 'closure', 'all', 'complete', 'mandatory',
        ${sql.json({
          id: "eff-1",
          kind: "closure",
          scope: "carriageway",
          applicability: { kind: "all" },
          normalization: "complete",
          compliance: "mandatory",
          actionStatus: "implemented",
        })}
      )`;
    await sql`
      INSERT INTO conditions.record_binding (
        record_class, record_id, effect_id, graph_generation, resolver_version, geom_hash,
        status, direction_mode, record_revision, bound_at
      ) VALUES (
        'situation', ${sitId}, '', 'gen-1', ${RESOLVER_VERSION}, 'hash-geom-102', 'exact', 'single', 1, '2027-05-11T08:00:00.000Z'
      )`;
    await sql`
      INSERT INTO conditions.record_segment (
        record_class, record_id, effect_id, seq, segment_id, way_id, dir, start_fraction, end_fraction
      ) VALUES (
        'situation', ${sitId}, '', 0, '102:f', 102, 'f', 0.0, 1.0
      )`;

    const finalSweep = await refreshSegmentAnomalies(sql, () => "2027-05-11T08:20:00.000Z");
    expect(finalSweep.ok).toBe(true);
    expect(finalSweep.public.activeIrregularities).toBe(2); // 100:f and 102:f (NOT two-way 200:f!)
    expect(finalSweep.public.corridorsWritten).toBe(1); // 100:f + 101:f (bridge) + 102:f stitched into 1 corridor!

    // 7. Verify HTTP endpoints + MVT for BOTH public and operator scopes!
    const app = Fastify();
    registerScope(app, TOKEN);
    registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
    await app.ready();
    try {
      // 7a. Public /segments.geojson sees public runner-up (20 km/h), historical baseline receipt credits,
      //     and captured closure witness credits!
      const pubGeo = (await app.inject(`/segments.geojson?bbox=${BBOX}`)).json() as {
        features: Array<{ properties: Record<string, unknown> }>;
      };
      const pub102 = pubGeo.features.find(
        (f) => f.properties["segment_id"] === "102:f",
      )!.properties;
      expect(pub102["current_kph"]).toBe(20);
      expect(pub102["typical_kph"]).toBe(101);
      expect(pub102["congestion_trend"]).toBe("worsening");
      expect(pub102["irregularity_level"]).not.toBeUndefined();
      expect(pub102["irregularity_cause"]).toBe("closure_associated");
      expect(pub102["corridor_id"]).toBe("public:102:f");
      const contributors102 = pub102["field_contributors"] as Record<
        string,
        Array<{ name?: string }>
      >;
      expect(
        contributors102["typical"]?.some((c) => c.name === "Historical Baseline Supplier B"),
      ).toBe(true);
      expect(contributors102["cause"]?.some((c) => c.name === "Public Road Events Captured")).toBe(
        true,
      );

      // Two-way segment 200:f must have NO anomaly or corridor!
      const pub200 = pubGeo.features.find(
        (f) => f.properties["segment_id"] === "200:f",
      )!.properties;
      expect(pub200["irregularity_level"]).toBeUndefined();
      expect(pub200["corridor_id"]).toBeUndefined();

      // 7b. Operator /segments.geojson sees restricted winner (15 km/h)!
      const opGeo = (
        await app.inject({
          url: `/segments.geojson?bbox=${BBOX}`,
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).json() as { features: Array<{ properties: Record<string, unknown> }> };
      const op102 = opGeo.features.find((f) => f.properties["segment_id"] === "102:f")!.properties;
      expect(op102["current_kph"]).toBe(15);
      expect(op102["corridor_id"]).toBe("operator:102:f");

      // 7c. Public /segments/speed.csv returns 20 km/h (NOT 15 km/h)
      const pubCsv = await app.inject("/segments/speed.csv");
      expect(pubCsv.body).toContain("102,f,20");
      expect(pubCsv.body).not.toContain("102,f,15");

      // 7d. Public /segments/irregularities.geojson
      const pubIrr = (
        await app.inject(`/segments/irregularities.geojson?bbox=${BBOX}&min_level=minor`)
      ).json() as { features: Array<{ properties: Record<string, unknown> }> };
      expect(pubIrr.features.map((f) => f.properties["segment_id"]).sort()).toEqual([
        "100:f",
        "102:f",
      ]);

      // 7e. Public /segments/corridors.geojson bridges 101:f (400m) without splitting at ramp 103:f!
      const pubCor = (await app.inject(`/segments/corridors.geojson?bbox=${BBOX}`)).json() as {
        features: Array<{ geometry: { type: string }; properties: Record<string, unknown> }>;
      };
      expect(pubCor.features).toHaveLength(1);
      const corProps = pubCor.features[0]!.properties;
      expect(corProps["corridor_id"]).toBe("public:102:f");
      expect(corProps["segment_ids"]).toEqual(["100:f", "101:f", "102:f"]);
      expect(corProps["active_segment_ids"]).toEqual(["100:f", "102:f"]);
      expect(corProps["irregularity_cause"]).toBe("closure_associated");
      expect(corProps["congestion_trend"]).toBe("worsening");
      expect(pubCor.features[0]!.geometry.type).toBe("LineString");

      // 7f. Decoded MVT conditions.segment_flow renders public runner-up speed + anomaly + corridor_id!
      const [tile] = await sql<{ mvt: Buffer }[]>`
        SELECT conditions.segment_flow(${TILE_Z}, ${TILE_X}, ${TILE_Y}, '{}'::json) AS mvt`;
      const mvt102 = mvtProperties(tile!.mvt).find((p) => p["segment_id"] === "102:f")!;
      expect(mvt102["current_kph"]).toBe(20);
      expect(mvt102["typical_kph"]).toBe(101);
      expect(mvt102["congestion_trend"]).toBe("worsening");
      expect(mvt102["corridor_id"]).toBe("public:102:f");

      // 7g. Sub-millisecond microsecond precision on speed_observed_at still matches
      //     millisecond-precision evaluated_speed_at across HTTP and MVT!
      await sql`
        UPDATE conditions.segment_speed_public
        SET speed_observed_at = speed_observed_at + interval '456 microseconds'
        WHERE segment_id = '102:f'`;
      const subMsCor = (await app.inject(`/segments/corridors.geojson?bbox=${BBOX}`)).json() as {
        features: unknown[];
      };
      expect(subMsCor.features).toHaveLength(1);
      const [subMsTile] = await sql<{ mvt: Buffer }[]>`
        SELECT conditions.segment_flow(${TILE_Z}, ${TILE_X}, ${TILE_Y}, '{}'::json) AS mvt`;
      const subMsMvt102 = mvtProperties(subMsTile!.mvt).find((p) => p["segment_id"] === "102:f")!;
      expect(subMsMvt102["irregularity_level"]).not.toBeUndefined();
      expect(subMsMvt102["corridor_id"]).toBe("public:102:f");

      // 7h. Expired cause_valid_until masks irregularity_cause while keeping the speed anomaly visible!
      await sql`
        UPDATE conditions.segment_anomaly
        SET cause_valid_until = now() - interval '1 minute'
        WHERE segment_id = '102:f' AND scope = 'public'`;
      const expiredCauseGeo = (await app.inject(`/segments.geojson?bbox=${BBOX}`)).json() as {
        features: Array<{ properties: Record<string, unknown> }>;
      };
      const expCause102 = expiredCauseGeo.features.find(
        (f) => f.properties["segment_id"] === "102:f",
      )!.properties;
      expect(expCause102["irregularity_level"]).not.toBeUndefined();
      expect(expCause102["irregularity_cause"]).toBeUndefined();
      await sql`
        UPDATE conditions.segment_anomaly
        SET cause_valid_until = '2027-05-11T10:00:00.000Z'
        WHERE segment_id = '102:f' AND scope = 'public'`;

      // 8a. Partial post-sweep corridor revocation (NO sweep re-run!): revoke ONLY head source
      //     `public-sensor-head` (102:f). Corridor `public:102:f` must disappear AND surviving
      //     tail segment `100:f` must NOT leak stale `corridor_id: "public:102:f"` on HTTP or MVT!
      await sql`UPDATE conditions.source SET restricted = true WHERE id = 'public-sensor-head'`;

      const partialCor = (await app.inject(`/segments/corridors.geojson?bbox=${BBOX}`)).json() as {
        features: unknown[];
      };
      expect(partialCor.features).toHaveLength(0);

      const partialGeo = (await app.inject(`/segments.geojson?bbox=${BBOX}`)).json() as {
        features: Array<{ properties: Record<string, unknown> }>;
      };
      const partial100 = partialGeo.features.find(
        (f) => f.properties["segment_id"] === "100:f",
      )!.properties;
      expect(partial100["current_kph"]).toBe(20);
      expect(partial100["irregularity_level"]).not.toBeUndefined();
      expect(partial100["corridor_id"]).toBeUndefined();

      const partialIrr = (
        await app.inject(`/segments/irregularities.geojson?bbox=${BBOX}`)
      ).json() as {
        features: Array<{ properties: Record<string, unknown> }>;
      };
      expect(partialIrr.features.map((f) => f.properties["segment_id"])).toEqual(["100:f"]);
      expect(partialIrr.features[0]!.properties["corridor_id"]).toBeUndefined();

      const [partialTile] = await sql<{ mvt: Buffer }[]>`
        SELECT conditions.segment_flow(${TILE_Z}, ${TILE_X}, ${TILE_Y}, '{}'::json) AS mvt`;
      const partialMvt100 = mvtProperties(partialTile!.mvt).find(
        (p) => p["segment_id"] === "100:f",
      )!;
      expect(partialMvt100["current_kph"]).toBe(20);
      expect(partialMvt100["corridor_id"]).toBeUndefined();

      // 8b. Full post-sweep revocation: flip remaining `public-sensor` to restricted=true.
      await sql`UPDATE conditions.source SET restricted = true WHERE id = 'public-sensor'`;

      const revokedGeo = (await app.inject(`/segments.geojson?bbox=${BBOX}`)).json() as {
        features: Array<{ properties: Record<string, unknown> }>;
      };
      const rev102 = revokedGeo.features.find(
        (f) => f.properties["segment_id"] === "102:f",
      )!.properties;
      expect(rev102["current_kph"]).toBeUndefined();
      expect(rev102["typical_kph"]).toBeUndefined();
      expect(rev102["congestion_trend"]).toBeUndefined();
      expect(rev102["irregularity_level"]).toBeUndefined();

      const revokedIrr = (
        await app.inject(`/segments/irregularities.geojson?bbox=${BBOX}`)
      ).json() as {
        features: unknown[];
      };
      expect(revokedIrr.features).toHaveLength(0);

      const [revokedTile] = await sql<{ mvt: Buffer }[]>`
        SELECT conditions.segment_flow(${TILE_Z}, ${TILE_X}, ${TILE_Y}, '{}'::json) AS mvt`;
      const revMvt102 = mvtProperties(revokedTile!.mvt).find((p) => p["segment_id"] === "102:f")!;
      expect(revMvt102["current_kph"]).toBeUndefined();
      expect(revMvt102["typical_kph"]).toBeUndefined();
      expect(revMvt102["irregularity_level"]).toBeUndefined();
      expect(revMvt102["corridor_id"]).toBeUndefined();

      // 9. Query-plan sanity check (EXPLAIN ANALYZE executes cleanly)
      const plan = await sql<{ "QUERY PLAN": string }[]>`
        EXPLAIN (ANALYZE, BUFFERS)
        SELECT * FROM conditions.segment_flow_public_anomalies(ARRAY['100:f', '102:f'])`;
      expect(plan.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("derives typical baselines without deadlocking on a max: 1 connection pool and applies holiday Sunday fallback", async () => {
    const singleDb = await createTestDatabase({ pool: { max: 1 } });
    try {
      const sSql = singleDb.sql;
      await syncSources(sSql, [
        {
          id: "nl-holiday-flow",
          domain: "roads",
          format: "datex2",
          product: "flow",
          tier: "authoritative",
          country: "NL",
          operator: "NL Holiday Flow",
          license: "CC0-1.0",
          attribution: "NL Holiday Flow",
          restricted: false,
          cadenceSec: 300,
          freshnessWindowSec: 900,
        },
      ]);
      const rId = "receipt-nl-holiday";
      await sSql`
        INSERT INTO conditions.contributor_receipt (id, version, contributors, provenance)
        VALUES (
          ${rId}, ${CONTRIBUTOR_RECEIPT_VERSION},
          '[{"sourceId":"nl-holiday-flow","name":"NL Holiday Flow"}]'::jsonb,
          '{"sourceId":"nl-holiday-flow","attribution":{"provider":"NL Holiday Flow","license":"CC0-1.0"},"upstream":[]}'::jsonb
        )`;
      const tBuild = "2027-04-27T06:00:00.000Z";
      await sSql`
        INSERT INTO conditions.osm_road (way_id, region, highway, ref, oneway, oneway_reversed, maxspeed_kph, geom, imported_at)
        VALUES (300, 'nl', 'motorway', 'A2', true, false, 100,
          ST_SetSRID(ST_GeomFromText('LINESTRING(5.100 52.100, 5.114 52.100)'), 4326), ${tBuild})`;
      await buildSegments(sSql, () => tBuild);

      // Seed site & 3 Sundays (2027-04-04, 04-11, 04-18) at 08:00Z = 10:00 CEST (dow=0, hour=10 -> 101 km/h).
      const tHoliday = "2027-04-27T08:00:00.000Z"; // King's Day (Tuesday) 10:00 CEST
      await writeSiteReadings(
        sSql,
        "nl-holiday-flow",
        [
          {
            site: "h1",
            speed: 40,
            at: tHoliday,
            geometry: { type: "Point", coordinates: [5.107, 52.1] },
          },
        ],
        tHoliday,
      );
      await sSql`
        INSERT INTO conditions.sensor_segment (subject_key, segment_id, fraction, offset_m, matched_at)
        VALUES (${siteKey("nl-holiday-flow", "h1")}, '300:f', 0.5, 0, ${tHoliday})`;
      const [series] = await sSql<{ series_id: number }[]>`
        SELECT series_id FROM conditions.observation_latest WHERE property = 'traffic.speed' AND component_key IS NULL`;
      for (const sunday of ["2027-04-04", "2027-04-11", "2027-04-18"]) {
        await sSql`
          INSERT INTO conditions.observation_rollup_hourly
            (series_id, hour_utc, min, max, mean, bins, counts, sample_count, contributor_receipt_ids, lineage_complete)
          VALUES (${series!.series_id}, ${`${sunday}T08:00:00.000Z`}::timestamptz,
            101, 101, 101, ARRAY[50]::smallint[], ARRAY[10]::integer[], 10, ARRAY[${rId}], true)`;
      }

      // Runs on max: 1 pool without deadlocking!
      const derived = await deriveSensorTypicalBaselines(sSql, () => "2027-04-27T09:00:00.000Z", {
        windowDays: 35,
      });
      expect(derived.upserted).toBe(1);

      await writeSensorObservations(sSql, () => tHoliday);
      await fuseSegmentSpeed(sSql, () => tHoliday);
      await propagateSegmentSpeed(sSql, () => tHoliday);
      const res = await refreshSegmentAnomalies(sSql, () => tHoliday);
      expect(res.ok).toBe(true);
      const [row] = await sSql<{ typical_kph: number; holiday_adjusted: boolean }[]>`
        SELECT typical_kph, holiday_adjusted FROM conditions.segment_anomaly
        WHERE segment_id = '300:f' AND scope = 'public'`;
      expect(row).toEqual({ typical_kph: 101, holiday_adjusted: true });
    } finally {
      await singleDb.close();
    }
  }, 60_000);

  it("upgrades a populated 0001 store through 0002+0003, revokes tile SELECT on speed tables, and backfills road_segment adjacency", async () => {
    const upgradeDb = await createTestDatabase({ empty: true });
    try {
      const uSql = upgradeDb.sql;
      await uSql`CREATE EXTENSION postgis`;
      await uSql`CREATE SCHEMA conditions`;
      await uSql`
        CREATE TABLE conditions.__drizzle_migrations (
          id serial PRIMARY KEY,
          hash text NOT NULL,
          created_at bigint
        )`;

      const drizzleDir = new URL("../../../../packages/core/drizzle/", import.meta.url);
      const journal = JSON.parse(
        await readFile(new URL("meta/_journal.json", drizzleDir), "utf8"),
      ) as { entries: Array<{ tag: string; when: number }> };

      // Apply only shipped 0000_baseline + 0001_database_objects to simulate an existing deployment.
      for (const entry of journal.entries.slice(0, 2)) {
        const fileSql = await readFile(new URL(`${entry.tag}.sql`, drizzleDir), "utf8");
        for (const stmt of fileSql.split("--> statement-breakpoint")) {
          const trimmed = stmt.trim();
          if (trimmed) await uSql.unsafe(trimmed);
        }
        await uSql`
          INSERT INTO conditions.__drizzle_migrations (hash, created_at)
          VALUES (${entry.tag}, ${entry.when})`;
      }
      await uSql`SELECT conditions.grant_consumer_roles()`;

      // Seed pre-upgrade osm_road + legacy road_segment rows (no start_key/oneway yet).
      const tLegacy = "2027-05-01T00:00:00.000Z";
      await uSql`
        INSERT INTO conditions.osm_road (way_id, region, highway, ref, oneway, oneway_reversed, maxspeed_kph, geom, imported_at)
        VALUES
          (401, 'nl', 'motorway', 'A 2', true, false, 100, ST_SetSRID(ST_GeomFromText('LINESTRING(5.100 52.100, 5.110 52.100)'), 4326), ${tLegacy}),
          (402, 'nl', 'motorway', 'A2',  true, false, 100, ST_SetSRID(ST_GeomFromText('LINESTRING(5.110 52.100, 5.120 52.100)'), 4326), ${tLegacy})`;
      await uSql`
        INSERT INTO conditions.road_segment (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
        VALUES
          ('401:f', 401, 'f', ST_SetSRID(ST_GeomFromText('LINESTRING(5.100 52.100, 5.110 52.100)'), 4326), 'motorway', 'A 2', 700, 5, 100, ${tLegacy}),
          ('402:f', 402, 'f', ST_SetSRID(ST_GeomFromText('LINESTRING(5.110 52.100, 5.120 52.100)'), 4326), 'motorway', 'A2',  700, 5, 100, ${tLegacy})`;

      // Now upgrade through runMigrations (applies 0002 + 0003 + grant_consumer_roles).
      await runMigrations(upgradeDb.url);

      // Verify tile role lost direct SELECT on both segment_speed and segment_speed_public.
      for (const table of ["segment_speed", "segment_speed_public"]) {
        await expect(
          uSql.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL ROLE ${TILES_OWNER_ROLE}`);
            await tx.unsafe(`SELECT count(*) FROM conditions.${table}`);
          }),
        ).rejects.toMatchObject({ code: "42501" });
      }

      // Run one-time startup backfill and verify legacy segments gain oneway/keys/ref_tokens + adjacency.
      const backfilled = await ensureSegmentAdjacencyBackfilled(uSql);
      expect(backfilled.segmentsUpdated).toBe(2);
      expect(backfilled.adjacencyEdges).toBe(1);
      const [seg401] = await uSql<
        { oneway: boolean; ref_tokens: string[]; start_key: string | null }[]
      >`
        SELECT oneway, ref_tokens, start_key FROM conditions.road_segment WHERE segment_id = '401:f'`;
      expect(seg401?.oneway).toBe(true);
      expect(seg401?.ref_tokens).toEqual(["A2"]);
      expect(seg401?.start_key).not.toBeNull();
    } finally {
      await upgradeDb.close();
    }
  }, 60_000);

  it("enforces license-policy revocation, refuses non-public captured closures, and filters loadTypicalBaselineMap by subjectKeys", async () => {
    const licDb = await createTestDatabase({ pool: { max: 3 } });
    try {
      const lSql = licDb.sql;
      await syncSources(lSql, [
        {
          id: "cc-by-flow",
          domain: "roads",
          format: "datex2",
          product: "flow",
          tier: "authoritative",
          country: "NL",
          operator: "CC-BY Flow",
          license: "CC-BY-4.0",
          attribution: "CC-BY Flow",
          restricted: false,
          cadenceSec: 300,
          freshnessWindowSec: 900,
        },
        {
          id: "events-mixed",
          domain: "roads",
          format: "datex2",
          product: "events",
          tier: "authoritative",
          country: "NL",
          operator: "Events Mixed",
          license: "CC0-1.0",
          attribution: "Events Mixed",
          restricted: false,
          cadenceSec: 300,
          freshnessWindowSec: 900,
        },
      ]);
      const rId = "receipt-cc-by";
      await lSql`
        INSERT INTO conditions.contributor_receipt (id, version, contributors, provenance)
        VALUES (
          ${rId}, ${CONTRIBUTOR_RECEIPT_VERSION},
          '[{"sourceId":"cc-by-flow","name":"CC-BY Flow"}]'::jsonb,
          '{"sourceId":"cc-by-flow","attribution":{"provider":"CC-BY Flow","license":"CC-BY-4.0"},"upstream":[]}'::jsonb
        )`;

      const tBuild = "2027-05-11T06:00:00.000Z";
      await lSql`
        INSERT INTO conditions.osm_road (way_id, region, highway, ref, oneway, oneway_reversed, maxspeed_kph, geom, imported_at)
        VALUES (501, 'nl', 'motorway', 'A2', true, false, 100,
          ST_SetSRID(ST_GeomFromText('LINESTRING(5.100 52.100, 5.114 52.100)'), 4326), ${tBuild})`;
      await buildSegments(lSql, () => tBuild);

      const t0 = "2027-05-11T08:00:00.000Z";
      await writeSiteReadings(
        lSql,
        "cc-by-flow",
        [
          {
            site: "s1",
            speed: 25,
            at: t0,
            geometry: { type: "Point", coordinates: [5.107, 52.1] },
          },
          {
            site: "s2",
            speed: 95,
            at: t0,
            geometry: { type: "Point", coordinates: [5.108, 52.1] },
          },
        ],
        t0,
      );
      await lSql`
        INSERT INTO conditions.sensor_segment (subject_key, segment_id, fraction, offset_m, matched_at)
        VALUES (${siteKey("cc-by-flow", "s1")}, '501:f', 0.5, 0, ${t0})`;

      const seriesRows = await lSql<{ series_id: number }[]>`
        SELECT series_id FROM conditions.observation_latest WHERE property = 'traffic.speed' AND component_key IS NULL`;
      for (const s of seriesRows) {
        for (const day of ["2027-04-13", "2027-04-20", "2027-05-04"]) {
          await lSql`
            INSERT INTO conditions.observation_rollup_hourly
              (series_id, hour_utc, min, max, mean, bins, counts, sample_count, contributor_receipt_ids, lineage_complete)
            VALUES (${s.series_id}, ${`${day}T08:00:00.000Z`}::timestamptz,
              101, 101, 101, ARRAY[50]::smallint[], ARRAY[10]::integer[], 10, ARRAY[${rId}], true)`;
        }
      }
      await deriveSensorTypicalBaselines(lSql, () => "2027-05-11T09:00:00.000Z", {
        windowDays: 35,
      });

      // loadTypicalBaselineMap filtered by subjectKeys returns only requested key!
      const filtered = await loadTypicalBaselineMap(lSql, "cc-by-flow", new Date(t0), {
        subjectKeys: [siteKey("cc-by-flow", "s1")],
        windowDays: 35,
      });
      expect([...filtered.keys()]).toEqual([siteKey("cc-by-flow", "s1")]);

      // Seed active anomaly (2 readings 5 min apart) + a closure whose captured license is PROPRIETARY!
      await lSql`
        INSERT INTO conditions.road_graph_state (singleton, generation, status, regions, highway_classes, pbf_provenance, imported_at, activated_at)
        VALUES (true, 'gen-1', 'ready', '["nl"]'::jsonb, '["motorway"]'::jsonb, '{}'::jsonb, ${tBuild}, ${tBuild})
        ON CONFLICT (singleton) DO UPDATE SET generation = 'gen-1'`;
      const badSitId = "oc:situation:events-mixed:prop-closure";
      await lSql`
        INSERT INTO conditions.situation (
          id, canonical_id, domain, kind, type, temporality, source_id, source_record_id,
          origin, access_mode, privacy_class, instance_id, revision, recorded_at, content_hash,
          fetched_at, expires_at, severity, certainty, planned, validity_status, routing_eligible, record
        ) VALUES (
          ${badSitId}, ${badSitId}, 'roads', 'closure', 'closure', 'live', 'events-mixed', 'prop-closure',
          'feed', 'bulk', 'authoritative', 'test-inst', 1, ${t0}, 'hash-prop-closure',
          ${t0}, '2027-05-11T10:00:00.000Z', 'major', 'observed', false, 'active', false,
          ${lSql.json({
            id: badSitId,
            validity: {
              status: "active",
              start: "2027-05-11T07:00:00.000Z",
              end: "2027-05-11T10:00:00.000Z",
            },
            provenance: {
              sourceId: "events-mixed",
              attribution: { provider: "Proprietary Closure", license: "PROPRIETARY" },
              upstream: [],
            },
          })}
        )`;
      await lSql`
        INSERT INTO conditions.situation_effect (
          situation_id, effect_id, phase_id, kind, applicability_kind, normalization, compliance, value
        ) VALUES (
          ${badSitId}, 'eff-1', '', 'closure', 'all', 'complete', 'mandatory',
          ${lSql.json({
            id: "eff-1",
            kind: "closure",
            scope: "carriageway",
            applicability: { kind: "all" },
            normalization: "complete",
            compliance: "mandatory",
            actionStatus: "implemented",
          })}
        )`;
      await lSql`
        INSERT INTO conditions.record_binding (
          record_class, record_id, effect_id, graph_generation, resolver_version, geom_hash,
          status, direction_mode, record_revision, bound_at
        ) VALUES (
          'situation', ${badSitId}, '', 'gen-1', ${RESOLVER_VERSION}, 'hash-geom-501', 'exact', 'single', 1, ${t0}
        )`;
      await lSql`
        INSERT INTO conditions.record_segment (
          record_class, record_id, effect_id, seq, segment_id, way_id, dir, start_fraction, end_fraction
        ) VALUES ('situation', ${badSitId}, '', 0, '501:f', 501, 'f', 0.0, 1.0)`;

      for (const ts of ["2027-05-11T08:05:00.000Z", "2027-05-11T08:10:00.000Z"]) {
        await writeSiteReadings(
          lSql,
          "cc-by-flow",
          [
            {
              site: "s1",
              speed: 25,
              at: ts,
              geometry: { type: "Point", coordinates: [5.107, 52.1] },
            },
          ],
          ts,
        );
        await writeSensorObservations(lSql, () => ts);
        await fuseSegmentSpeed(lSql, () => ts);
        await propagateSegmentSpeed(lSql, () => ts);
        await refreshSegmentAnomalies(lSql, () => ts, { windowDays: 35 });
      }

      // Public scope refuses the PROPRIETARY captured closure (stays 'unattributed'), while operator accepts it!
      const [pubRow] = await lSql<{ irregularity_cause: string }[]>`
        SELECT irregularity_cause FROM conditions.segment_anomaly WHERE segment_id = '501:f' AND scope = 'public'`;
      const [opRow] = await lSql<{ irregularity_cause: string }[]>`
        SELECT irregularity_cause FROM conditions.segment_anomaly WHERE segment_id = '501:f' AND scope = 'operator'`;
      expect(pubRow?.irregularity_cause).toBe("unattributed");
      expect(opRow?.irregularity_cause).toBe("closure_associated");

      // Removing CC-BY-4.0 from public_license_policy revokes public visibility WITHOUT setting restricted!
      await lSql`DELETE FROM conditions.public_license_policy WHERE license = 'CC-BY-4.0'`;
      const afterPolicyRemoval = await loadTypicalBaselineMap(lSql, "cc-by-flow", new Date(t0), {
        subjectKeys: [siteKey("cc-by-flow", "s1")],
        windowDays: 35,
      });
      expect(afterPolicyRemoval.size).toBe(0);

      const app = Fastify();
      registerPublishRoutes(app, lSql, new FeedStatusStore(), REPO_CATALOG);
      await app.ready();
      try {
        const irr = (await app.inject(`/segments/irregularities.geojson?bbox=${BBOX}`)).json() as {
          features: unknown[];
        };
        expect(irr.features).toHaveLength(0);
      } finally {
        await app.close();
      }
    } finally {
      await licDb.close();
    }
  }, 60_000);
});
