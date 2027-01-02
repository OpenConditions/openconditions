import { readFileSync } from "node:fs";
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

/**
 * Records a publisher lists and nobody can read may be the very ones the answer
 * seems to lack: whoever changes the shape of one field ends nothing by it at once.
 */
const registry = productionRegistry();
const START = Date.parse("2026-06-25T17:00:00Z");

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../../packages/${path}`, import.meta.url), "utf8"));

async function harness(id: string, cls: "situation" | "feature") {
  const feed = repoFeed(id);
  await syncSources(db.sql, [feed]);
  const roles = createRoleState();
  return {
    poll: (minute: number, body: unknown) =>
      runSource(feed, {
        sql: db.sql,
        roles,
        credentials: { "au-nsw-tfnsw.api_key": "key" },
        // NZTA's second layer lists nothing here.
        fetch: async (url) =>
          Response.json(
            String(url).includes("/FeatureServer/1/")
              ? { type: "FeatureCollection", features: [] }
              : body,
          ),
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => new Date(START + minute * 60_000).toISOString(),
        model: { registry, instanceId: "test.local" },
      }),
    live: async () =>
      (
        await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM ${db.sql(`conditions.${cls}`)}
           WHERE source_id = ${id} AND tombstoned_at IS NULL`
      )[0]!.n,
  };
}

const nzta = fixture("roads/src/__tests__/fixtures/nzta-nz/road-events.geojson") as {
  features: { properties: Record<string, unknown> }[];
};
const unplaced = (feature: (typeof nzta.features)[number]) => ({ ...feature, geometry: null });

it("holds road events back while most of the list cannot be read", async () => {
  const { poll, live } = await harness("nz-nzta-events", "situation");
  expect((await poll(0, nzta)).error).toBeUndefined();
  expect(await live()).toBe(6);
  const [first, ...others] = nzta.features;
  const body = { ...nzta, features: [first, ...others.map(unplaced)] };
  for (const minute of [5, 10]) {
    expect((await poll(minute, body)).error).toMatch(
      /states 1 of the 6 stored situations and 5 more that nobody can read \(they may be the ones it lacks, \d answer/,
    );
    expect(await live()).toBe(6);
  }
  expect((await poll(15, body)).error).toBeUndefined();
  expect(await live()).toBe(1);
});

it("ends events at once beside records the publisher never writes readably", async () => {
  const { poll, live } = await harness("nz-nzta-events", "situation");
  const noise = Array.from({ length: 30 }, (_, i) =>
    unplaced({ properties: { ...nzta.features[0]!.properties, eventId: `noise-${i}` } }),
  );
  expect(
    (await poll(0, { ...nzta, features: [...nzta.features, ...noise] })).error,
  ).toBeUndefined();
  expect(await live()).toBe(6);
  const fewer = { ...nzta, features: [nzta.features[0], ...noise] };
  expect(await poll(5, fewer)).toMatchObject({ outcome: "changed", deleted: 5 });
  expect(await live()).toBe(1);
});

it("holds places back while most of the list cannot be read", async () => {
  const list = fixture("parking/src/__tests__/fixtures/tfnsw-full-list.json") as object[];
  const { poll, live } = await harness("au-nsw-tfnsw-parking", "feature");
  expect((await poll(0, list)).error).toBeUndefined();
  expect(await live()).toBe(3);
  const body = list.map((site, i) => (i === 0 ? site : { ...site, facility_id: null }));
  for (const minute of [5, 10]) {
    expect((await poll(minute, body)).error).toMatch(/1 of the 3 stored features and 2 more that/);
    expect(await live()).toBe(3);
  }
  expect((await poll(15, body)).error).toBeUndefined();
  expect(await live()).toBe(1);
});
