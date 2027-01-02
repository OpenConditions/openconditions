import { readFileSync } from "node:fs";
import type { LookupFn } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { runSource } from "./helpers/authority.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";

const feed = repoFeed("us-ca-caltrans-d04-events");
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const row = () =>
  JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/roads/src/__tests__/fixtures/caltrans-lcs/d04.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ).data[0].lcs;
const base = Date.parse("2026-07-31T12:00:00Z");
const at = (minute: number) => new Date(base + minute * 60000).toISOString();
function active(minute: number) {
  const r = row();
  r.recordTimestamp.recordEpoch = String(base / 1000 + minute * 60);
  r.closure.code1097 = {
    isCode1097: "true",
    code1097Timestamp: { code1097Epoch: String(base / 1000 + 600) },
  };
  return r;
}
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 120000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.situation, conditions.source_status, conditions.source_endpoint, conditions.source_poll_attempt CASCADE`;
});
const poll = (minute: number, ...rows: unknown[]) =>
  runSource(feed, {
    sql: db.sql,
    lookup,
    now: () => at(minute),
    fetch: async () => new Response(JSON.stringify({ data: rows.map((lcs) => ({ lcs })) })),
  });
const lastError = async () =>
  (await db.sql`SELECT last_error FROM conditions.source_status WHERE source = ${feed.id}`)[0]?.[
    "last_error"
  ];
const current = () =>
  db.sql`SELECT revision,record FROM conditions.situation WHERE source_id=${feed.id} AND tombstoned_at IS NULL`;

it("refreshes unchanged work without a revision and serves an implemented exit under Caltrans terms", async () => {
  expect((await poll(1, row())).error).toBeUndefined();
  const r = row();
  r.recordTimestamp.recordEpoch = String(base / 1000 + 300);
  expect((await poll(6, r)).error).toBeUndefined();
  expect(await current()).toMatchObject([
    { revision: 1, record: { validity: { status: "planned" }, freshness: { expiresAt: at(20) } } },
  ]);
  expect((await poll(11, active(10))).error).toBeUndefined();
  const app = Fastify();
  registerScope(app, undefined);
  registerApiRoutes(app, db.sql, {
    registry: productionRegistry(),
    catalog: { sources: [feed] },
    now: () => new Date(at(11)),
  });
  try {
    const response = await app.inject({ method: "GET", url: `/situations?at=${at(11)}` });
    expect(response.statusCode).toBe(200);
    expect(response.json().records).toMatchObject([
      {
        validity: { status: "active" },
        effects: [{ kind: "closure", scope: "ramp", actionStatus: "implemented" }],
        provenance: {
          recordId: r.index,
          sourceFormat: "caltrans-lcs",
          attribution: { provider: "Caltrans", license: "LicenseRef-Caltrans-Conditions-of-Use" },
        },
      },
    ]);
  } finally {
    await app.close();
  }
});

it("accepts a repeated generation and withdraws a missing record only from a newer district file", async () => {
  const first = active(10),
    second = { ...active(10), index: "another" };
  expect((await poll(11, first, second)).error).toBeUndefined();
  expect((await poll(12, first, second)).error).toBeUndefined();
  expect((await poll(13, second)).error).toBeDefined();
  expect(await current()).toHaveLength(2);
  expect((await poll(16, { ...active(15), index: "another" })).error).toBeUndefined();
  expect(await current()).toMatchObject([
    { record: { provenance: { recordId: "another" } }, revision: 1 },
  ]);
});

it("keeps a closure whose row cannot be read beside the others, until the row says it is done", async () => {
  const other = (minute: number, facility: string) => {
    const r = { ...active(minute), index: "other" };
    r.closure = { ...r.closure, facility };
    return r;
  };
  const broken = (minute: number) => ({ ...active(minute), location: null });
  const { index } = row();
  expect((await poll(11, active(10), other(10, "Off Ramp"))).error).toBeUndefined();
  for (const minute of [15, 20, 25]) {
    const polled = await poll(minute + 1, broken(minute), other(minute, "Mainline"));
    expect(polled).toMatchObject({ outcome: "changed", deleted: 0, rejected: 1 });
    const stored = new Map((await current()).map((r) => [r["record"].provenance.recordId, r]));
    // Each lasts a quarter of an hour from the file that lists it.
    for (const id of [index, "other"])
      expect(stored.get(id)?.["record"].freshness.expiresAt).toBe(at(minute + 15));
    expect(stored.get(index)?.["revision"]).toBe(1);
    expect(stored.get("other")?.["record"].effects).toMatchObject([{ scope: "carriageway" }]);
  }
  const done = { ...broken(30), closure: { code1098: { isCode1098: "true" } } };
  expect(await poll(31, done, other(30, "Mainline"))).toMatchObject({ deleted: 1 });
  expect(await current()).toMatchObject([{ record: { provenance: { recordId: "other" } } }]);
});

it("protects the last publication and cannot resurrect a cancelled closure from a delayed file", async () => {
  const r = active(10);
  expect((await poll(11, r)).error).toBeUndefined();
  const before = await current();
  expect(before).toHaveLength(1);
  const bad = active(15);
  bad.location.end.endLatitude = "0";
  expect((await poll(16, bad)).error).toBeUndefined();
  const [kept] = await current();
  expect(kept).toMatchObject({ revision: before[0]!["revision"] });
  expect(await lastError()).toMatch(/1 entry of the answer cannot be read; 1 stored situation/);
  expect((await poll(16)).error).toBeUndefined();
  expect(await current()).toEqual([kept]);
  const cancelled = active(16);
  cancelled.closure.code1022.isCode1022 = "true";
  expect((await poll(17, cancelled)).error).toBeUndefined();
  expect(await current()).toHaveLength(0);
  expect((await poll(18, r)).error).toBeDefined();
  expect((await poll(18, active(16))).error).toBeDefined();
  expect(await current()).toHaveLength(0);
  expect((await poll(21, active(20))).error).toBeUndefined();
  expect(await current()).toHaveLength(1);
});

// The segment query also checks expiry against the database's current clock.
it("routes planned and confirmed work only on the correct slip road, then removes it", async () => {
  const now = Math.floor(Date.now() / 1000) - 30;
  const instant = (seconds: number) => new Date((now + seconds) * 1000).toISOString();
  const sql = db.sql;
  await sql`INSERT INTO conditions.road_graph_state
    (singleton,generation,regions,highway_classes,pbf_provenance,imported_at,activated_at)
    VALUES (true,'lcs-test','[]','["motorway","motorway_link"]','[]',now(),now())`;
  await sql`INSERT INTO conditions.road_segment (segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,computed_at) VALUES
    ('10:f',10,'f',ST_GeomFromText('LINESTRING(-122.4 37.59,-122.4 37.6)',4326),'motorway','US 101',1100,5,now()),
    ('11:f',11,'f',ST_GeomFromText('LINESTRING(-122.4 37.6,-122.4 37.61)',4326),'motorway','US 101',1100,5,now()),
    ('20:f',20,'f',ST_GeomFromText('LINESTRING(-122.4 37.6,-122.399 37.602)',4326),'motorway_link',NULL,240,5,now()),
    ('21:f',21,'f',ST_GeomFromText('LINESTRING(-122.399 37.598,-122.4 37.6)',4326),'motorway_link',NULL,240,5,now())`;
  const r = row();
  Object.assign(r.location.end, {
    endLatitude: r.location.begin.beginLatitude,
    endLongitude: r.location.begin.beginLongitude,
  });
  Object.assign(r.closure.closureTimestamp, {
    closureStartEpoch: String(now + 600),
    closureEndEpoch: String(now + 3600),
  });
  const publish = async (seconds: number) => {
    r.recordTimestamp.recordEpoch = String(now + seconds);
    const result = await runSource(feed, {
      sql,
      lookup,
      now: () => instant(seconds),
      fetch: async () => new Response(JSON.stringify({ data: [{ lcs: r }] })),
    });
    expect(result.error).toBeUndefined();
  };
  const app = Fastify();
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([{ id: "us-ca", bbox: [-125, 32, -114, 42], tz: "America/Los_Angeles" }]),
  );
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
  const routes = async () => (await app.inject("/segments/conditions.json?scheduled=1")).json();
  const exit = {
    effect: { scope: "ramp" },
    segments: [{ way_id: 20, dir: "f" }],
    routing_evidence: { reason_codes: [] },
  };
  try {
    await publish(0);
    expect(await routes()).toMatchObject({ conditions: [], scheduled_closures: [exit] });
    // The operator moves the approved start into the past without reporting
    // implementation. The closure must drop out of both routing lists.
    r.closure.closureTimestamp.closureStartEpoch = String(now - 60);
    await publish(1);
    expect(await routes()).toMatchObject({ conditions: [], scheduled_closures: [] });
    r.closure.code1097 = {
      isCode1097: "true",
      code1097Timestamp: { code1097Epoch: String(now + 1) },
    };
    await publish(2);
    expect(await routes()).toMatchObject({ conditions: [exit], scheduled_closures: [] });
    // A correction at exactly the same coordinates must replace the bound link.
    r.closure.facility = "On Ramp";
    await publish(3);
    expect(await routes()).toMatchObject({
      conditions: [{ ...exit, segments: [{ way_id: 21, dir: "f" }] }],
      scheduled_closures: [],
    });
    r.closure.code1098.isCode1098 = "true";
    await publish(4);
    expect(await routes()).toMatchObject({ conditions: [], scheduled_closures: [] });
  } finally {
    vi.unstubAllEnvs();
    await app.close();
  }
});
