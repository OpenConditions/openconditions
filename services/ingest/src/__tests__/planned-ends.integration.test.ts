import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

const feed = repoFeed("de-sn-leipzig-events");
const registry = productionRegistry();

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await syncSources(db.sql, [feed]);
}, 120_000);
afterEach(async () => {
  await db?.close();
}, 30_000);

it("keeps a closure past its planned end while the publisher says its list is unchanged", async () => {
  const list = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [12.37, 51.34] },
        properties: {
          objectid: 7,
          sperrart: "Vollsperrung",
          beginn: "2026-08-03T07:00:00",
          ende: "2026-08-07T17:00:00",
        },
      },
    ],
  };
  const roles = createRoleState();
  const fetchState = createFetchState();
  const statuses: number[] = [];
  const poll = (at: string) =>
    runSource(feed, {
      sql: db.sql,
      roles,
      fetchState,
      fetch: async (_input, init) => {
        const known = new Headers(init?.headers).get("if-none-match") === '"1"';
        statuses.push(known ? 304 : 200);
        return known
          ? new Response(null, { status: 304 })
          : Response.json(list, { headers: { etag: '"1"' } });
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => at,
      model: { registry, instanceId: "test.local" },
    });
  const validity = async () =>
    (
      await db.sql<{ validity: Record<string, string> }[]>`
        SELECT record -> 'validity' AS validity FROM conditions.situation
         WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
    ).map((row) => row.validity);
  const start = "2026-08-03T05:00:00.000Z";
  const planned = "2026-08-07T15:00:00.000Z";

  expect((await poll("2026-08-06T10:00:00Z")).error).toBeUndefined();
  expect(await validity()).toEqual([{ status: "active", start, end: planned }]);
  expect((await poll("2026-08-08T10:00:00Z")).error).toBeUndefined();
  expect(statuses).toEqual([200, 304]);
  expect(await validity()).toEqual([{ status: "active", start, estimatedEnd: planned }]);
}, 60_000);
