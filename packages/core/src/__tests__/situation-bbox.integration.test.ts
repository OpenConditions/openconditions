import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { listSituations, type SituationQuery } from "../situations.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, operator,
      license, attribution, restricted, cadence_sec, freshness_window_sec)
    VALUES ('private', 'roads', 'csv', 'events', 'bulk', 'operator', 'test',
      'CC0-1.0', 'test', true, 300, 900)`;
  // The last 126 points lie in the small box, including one on each edge.
  await db.sql`
    INSERT INTO conditions.situation (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality,
      source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
      recorded_at, content_hash, fetched_at, severity, certainty, planned, validity_status,
      geom, expires_at)
    SELECT 1, 1, 1, id, jsonb_build_object('id', id), id, 'closure', 'roads', 'live',
      CASE WHEN n = 4998 THEN 'private' ELSE 'test' END, id, 'feed', 'bulk', 'authoritative',
      'local', 1, now(), 'h', now(), 'major', 'observed', false, 'active',
      ST_SetSRID(ST_Point(10 + (5000 - n) / 1000.0, 50), 4326),
      CASE WHEN n = 4999 THEN '2026-01-01'::timestamptz END
    FROM generate_series(1, 5000) n, LATERAL (SELECT lpad(n::text, 4, '0') AS id) r`;
  // One effect adds a situation outside the box. The other repeats a root.
  await db.sql`
    INSERT INTO conditions.situation_effect (situation_id, effect_id, kind,
      applicability_kind, normalization, compliance, geom, value)
    SELECT id, 'closure', 'closure', 'all', 'complete', 'mandatory',
      ST_SetSRID(ST_Point(10.01, 50), 4326), '{}'
    FROM (VALUES ('4800'), ('4875')) AS effects(id)`;
  await db.sql`ANALYZE conditions.situation`;
  await db.sql`ANALYZE conditions.situation_effect`;
});

afterAll(async () => {
  await db?.close();
});

async function page(sql: postgres.ISql, options: Partial<SituationQuery> = {}) {
  const { records, next } = await listSituations(
    {
      execute: async <T>(query: string, params?: unknown[]) =>
        (await sql.unsafe(query, params as never)) as T,
    },
    {
      scope: "public",
      at: new Date("2026-01-01T00:00:00Z"),
      bbox: options.spatialCandidates ? undefined : [10, 49.95, 10.125, 50.05],
      limit: 500,
      ...options,
    },
  );
  return { ids: records.map((r) => r["id"]), next };
}

// Count heap visits in this transaction, independent of timing and plan names.
async function visits(tx: postgres.ISql) {
  const [stats] = await tx<{ visits: number }[]>`
    SELECT (seq_tup_read + idx_tup_fetch)::int AS visits FROM pg_stat_xact_user_tables
    WHERE relid = 'conditions.situation'::regclass`;
  return stats!.visits;
}

it("reads the complete set of 128 spatial hits without walking unrelated situations", async () => {
  await db.sql.begin(async (tx) => {
    const before = await visits(tx);
    const { ids, next } = await page(tx);
    expect(ids).toEqual([
      "4800",
      ...Array.from({ length: 123 }, (_, i) => String(4875 + i)),
      "5000",
    ]);
    expect(next).toBeNull();
    expect((await visits(tx)) - before).toBeLessThan(500);
  });
});

it.each([
  [14.75, 49.95, 15, 50.05],
  [-180, -90, 180, 90],
])("stops a busy page starting at %s without collecting all matching ids", async (w, s, e, n) => {
  await db.sql.begin(async (tx) => {
    const before = await visits(tx);
    expect(await page(tx, { bbox: [w, s, e, n], limit: 2 })).toEqual({
      ids: ["0001", "0002"],
      next: "0002",
    });
    expect((await visits(tx)) - before).toBeLessThan(500);
  });
});

it.each([
  [10.125, 4875],
  [10.1265, 4874],
  [10.15, 4850],
])("pages root and effect hits once through longitude %s", async (east, start) => {
  const bbox: SituationQuery["bbox"] = [10, 49.95, east, 50.05];
  const first = await page(db.sql, { bbox, limit: 1 });
  expect(first).toEqual({ ids: ["4800"], next: "4800" });
  const rest = await page(db.sql, { bbox, cursor: "4800" });
  expect(rest.ids).toEqual([
    ...Array.from({ length: 4998 - start }, (_, i) => String(start + i)),
    "5000",
  ]);
  expect(rest.next).toBeNull();
  expect(await page(db.sql, { bbox, cursor: "4997", scope: "operator" })).toEqual({
    ids: ["4998", "5000"],
    next: null,
  });
});

it("pages disjoint envelope hits, effect places and previous IDs under the same public and expiry checks", async () => {
  const spatialCandidates: SituationQuery["spatialCandidates"] = {
    boxes: [
      [10.0099, 49, 10.0101, 51],
      [10, 49, 10.0001, 51],
    ],
    previousIds: ["0002", "4800", "4998", "4999"],
  };
  expect(await page(db.sql, { spatialCandidates, limit: 2 })).toEqual({
    ids: ["0002", "4800"],
    next: "4800",
  });
  expect(await page(db.sql, { spatialCandidates, cursor: "4800" })).toEqual({
    ids: ["4875", "4990", "5000"],
    next: null,
  });
});

it("matches the envelope of a bend even off the line and keeps a small subscription local", async () => {
  await db.sql.begin(async (tx) => {
    await tx`UPDATE conditions.situation SET geom=ST_GeomFromText('LINESTRING(6 50, 6 51, 7 51)',4326) WHERE id='0001'`;
    const box: [number, number, number, number] = [6.5, 50.2, 6.6, 50.3];
    expect((await page(tx, { bbox: box })).ids).toEqual([]);
    const before = await visits(tx);
    const spatialCandidates = { boxes: [box, box], previousIds: [] };
    expect((await page(tx, { spatialCandidates })).ids).toEqual(["0001"]);
    expect((await visits(tx)) - before).toBeLessThan(500);
  });
});
