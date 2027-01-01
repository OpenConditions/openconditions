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

const FILES = ["dictionary", "dynamic", "operator", "point", "pool", "station"] as const;
const live = JSON.parse(
  readFileSync(
    new URL("../../../../packages/charging/src/__tests__/fixtures/eipa-live.json", import.meta.url),
    "utf8",
  ),
) as Record<(typeof FILES)[number], unknown>;

const feed = repoFeed("pl-eipa-charging");
const registry = productionRegistry();
const START = Date.parse("2026-12-30T16:00:00Z");
const KEY = "secret-reader-key";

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

function harness() {
  const down = new Set<string>();
  const empty = new Set<string>();
  const roles = createRoleState();
  const fetchState = createFetchState();
  const poll = async (minutes: number) => {
    const asked: string[] = [];
    const result = await runSource(feed, {
      sql: db.sql,
      credentials: { "pl-eipa-charging.api_key": KEY },
      roles,
      fetchState,
      fetch: async (input) => {
        const [, file, key] =
          new URL(String(input)).pathname.match(/^\/reader\/export-data\/(\w+)\/(.+)$/) ?? [];
        asked.push(String(file));
        if (key !== KEY) return new Response(null, { status: 404 });
        if (down.has(String(file))) return new Response(null, { status: 429 });
        if (empty.has(String(file))) return new Response(JSON.stringify({ data: [] }));
        return new Response(JSON.stringify(live[file as (typeof FILES)[number]]));
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + minutes * 60_000).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    return { asked: asked.sort(), result };
  };
  return { down, empty, poll };
}

const count = async (table: "feature" | "offer") =>
  (
    await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
  )[0]!.n;

it("downloads the static files every six hours and the status every five minutes", async () => {
  const { poll } = harness();
  const first = await poll(0);
  expect(first.result.error).toBeUndefined();
  expect(first.asked).toEqual([...FILES]);
  const stored = [await count("feature"), await count("offer")];
  expect(stored[0]).toBe(9);
  expect(stored[1]).toBeGreaterThan(0);
  expect((await poll(5)).asked).toEqual(["dynamic"]);
  expect((await poll(360)).asked).toEqual([...FILES]);
  expect([await count("feature"), await count("offer")]).toEqual(stored);
});

it("keeps the stored sites and hides the key when a download limit is reached", async () => {
  const { down, poll } = harness();
  await poll(0);
  const stored = [await count("feature"), await count("offer")];
  down.add("point");
  const { asked, result } = await poll(360);
  expect(asked).toContain("point");
  expect(JSON.stringify(result)).not.toContain(KEY);
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(KEY);
  expect([await count("feature"), await count("offer")]).toEqual(stored);
});

it("keeps the readings while the status file is served empty", async () => {
  const { empty, poll } = harness();
  /** The readings no poll has ended, as an empty complete answer would. */
  const current = async () =>
    (
      await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conditions.observation_latest
         WHERE reading->>'validUntil' IS NULL`
    )[0]!.n;
  await poll(0);
  const before = await current();
  expect(before).toBeGreaterThan(0);
  empty.add("dynamic");
  for (const minutes of [5, 10, 15, 20]) {
    const { result } = await poll(minutes);
    expect(result.error).toContain("EIPA: no records in status");
  }
  expect(await current()).toBe(before);
});
