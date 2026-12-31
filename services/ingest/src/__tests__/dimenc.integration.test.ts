import { readFileSync } from "node:fs";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

const read = (name: string) =>
  readFileSync(
    new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
    "utf8",
  );
const stations = read("nc-dimenc-stations.json");
const points = read("nc-dimenc-points.json");
const feed = repoFeed("nc-dimenc-charging");
const registry = productionRegistry();
const START = Date.parse("2026-12-30T16:32:00Z");

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  await syncSources(db.sql, [feed]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

/** The error of a poll by a process that has just started. */
const poll = async (main: string, table: string, days: number) =>
  (
    await runSource(feed, {
      sql: db.sql,
      env: {},
      roles: createRoleState(),
      fetchState: createFetchState(),
      fetch: async (url) =>
        new Response(String(url).includes("/FeatureServer/0/") ? main : table, {
          headers: { "content-type": "application/geo+json" },
        }),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + days * 86_400_000).toISOString(),
      model: { registry, instanceId: "test.local" },
    })
  ).error;

const live = async () =>
  (
    await db.sql<{ id: string }[]>`
      SELECT id FROM conditions.feature
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
  ).map((r) => r.id);

it("repeats an import without duplicates, survives a failed one and withdraws a removed station", async () => {
  expect(await poll(stations, points, 0)).toBeUndefined();
  const sites = await live();
  expect(sites).toHaveLength(7);
  expect(await poll(stations, points, 1)).toBeUndefined();
  expect(await live()).toEqual(sites);

  const error = '{"error":{"code":500,"message":"Error performing query"}}';
  const empty = '{"type":"FeatureCollection","features":[]}';
  expect(await poll(error, points, 2)).toBeDefined();
  expect(await poll(stations, error, 3)).toBeDefined();
  expect(await poll(stations, empty, 4)).toMatch(/no charge point/);
  expect(await live()).toEqual(sites);

  const fewer = JSON.parse(stations) as {
    features: { properties: { ID_STATION: string } }[];
  };
  fewer.features = fewer.features.filter((f) => f.properties.ID_STATION !== "NC-98880-2025-47-S");
  expect(await poll(JSON.stringify(fewer), points, 5)).toBeUndefined();
  expect(await live()).toEqual(sites.filter((id) => !id.includes("NC-98880-2025-47-S")));
}, 60_000);
