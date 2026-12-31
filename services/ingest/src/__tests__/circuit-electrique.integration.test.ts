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

const list = readFileSync(
  new URL(
    "../../../../packages/charging/src/__tests__/fixtures/ca-circuit-electrique.csv",
    import.meta.url,
  ),
  "utf8",
);
const catalogued = repoFeed("ca-circuitelectrique-charging");
// The fixture is an excerpt, so the least number of rows is its own.
const feed = { ...catalogued, snapshot: { ...catalogued.snapshot!, minimumRecords: 30 } };
const registry = productionRegistry();
const START = Date.parse("2026-12-30T14:36:00Z");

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
const poll = async (body: string, hours: number) =>
  (
    await runSource(feed, {
      sql: db.sql,
      env: {},
      roles: createRoleState(),
      fetchState: createFetchState(),
      fetch: async () => new Response(body),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + hours * 3_600_000).toISOString(),
      model: { registry, instanceId: "test.local" },
    })
  ).error;

const live = async (table: "feature" | "offer") =>
  (
    await db.sql<{ id: string }[]>`
      SELECT id FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
  ).map((r) => r.id);

it("keeps every site and price when the list comes cut short, and replaces a changed price", async () => {
  expect(await poll(list, 0)).toBeUndefined();
  const sites = await live("feature");
  const offers = await live("offer");
  expect(sites.length).toBeGreaterThan(5);
  expect(offers.length).toBeGreaterThan(5);

  const lines = list.split("\n");
  expect(await poll(`${lines.slice(0, 3).join("\n")}\n`, 6)).toMatch(/minimum record count/);
  expect(await poll(list.slice(0, list.lastIndexOf(",")), 12)).toMatch(/truncated CSV row/);
  expect(await poll(list.slice(0, list.lastIndexOf('"')), 18)).toMatch(/unterminated CSV quote/);
  expect(await live("feature")).toEqual(sites);
  expect(await live("offer")).toEqual(offers);

  expect(await poll(list.replaceAll(',1.1,"par heure"', ',3,"par heure"'), 24)).toBeUndefined();
  expect(await live("feature")).toEqual(sites);
  const after = await live("offer");
  expect(after).toHaveLength(offers.length);
  const added = after.filter((id) => !offers.includes(id));
  expect(added.map((id) => id.split(":").pop())).toEqual(["TIME%3A3", "TIME%3A3"]);
}, 60_000);
