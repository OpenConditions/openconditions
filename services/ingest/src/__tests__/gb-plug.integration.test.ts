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

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
      "utf8",
    ),
  ) as { data: { id: string }[] };

const feed = repoFeed("gb-plug-charging");
const registry = productionRegistry();
const START = Date.parse("2026-12-30T14:21:36Z");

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

/** A poll of the feed as the service runs it, two records to a page, its roles kept. */
function harness() {
  const answers = {
    locations: fixture("gb-plug-locations.json"),
    tariffs: fixture("gb-plug-tariffs.json"),
  };
  const down = new Set<string>();
  const stripped = new Set<string>();
  const roles = createRoleState();
  const fetchState = createFetchState();
  const poll = async (minutes: number) => {
    const asked: string[] = [];
    const result = await runSource(feed, {
      sql: db.sql,
      credentials: { "gb-plug-charging.api_key": "test-key" },
      roles,
      fetchState,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const role = url.pathname.split("/").pop() as keyof typeof answers;
        const offset = Number(url.searchParams.get("offset") ?? 0);
        asked.push(`${role} ${offset}`);
        if (new Headers(init?.headers).get("authorization") !== "Token test-key")
          return new Response(null, { status: 401 });
        if (down.has(role)) return new Response(null, { status: 503 });
        const { data } = answers[role];
        const link =
          offset + 2 < data.length
            ? { link: `<${url.origin}${url.pathname}?offset=${offset + 2}&limit=2>; rel="next"` }
            : undefined;
        return new Response(
          JSON.stringify({ status_code: 1000, data: data.slice(offset, offset + 2) }),
          { headers: stripped.has(role) ? {} : { "x-total-count": String(data.length), ...link } },
        );
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + minutes * 60_000).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    return { asked: asked.sort(), result };
  };
  return { down, poll, stripped, roles };
}

const count = async (table: "feature" | "offer") =>
  (
    await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
  )[0]!.n;

/** When the source last counted as current. */
const current = async () =>
  (
    await db.sql<{ at: Date }[]>`
      SELECT last_success_at AS at FROM conditions.source_status WHERE source = ${feed.id}`
  )[0]!.at;

it("asks for every page of the locations each minute, and of the tariffs each hour", async () => {
  const { poll } = harness();
  const locations = ["locations 0", "locations 2"];
  const first = await poll(0);
  expect(first.result.error).toBeUndefined();
  expect(first.asked).toEqual([...locations, "tariffs 0", "tariffs 2"]);
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
  expect((await poll(1)).asked).toEqual(locations);
  expect((await poll(60)).asked).toEqual(first.asked);
});

it("does not publish the held statuses as current while the locations fail", async () => {
  const { down, poll } = harness();
  await poll(0);
  const before = await current();
  down.add("locations");
  const { asked, result } = await poll(60);
  expect(asked).toContain("locations 0");
  expect(result.error).toContain("HTTP 503");
  expect(await current()).toEqual(before);
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
});

it("keeps the prices while only the tariffs fail", async () => {
  const { down, poll } = harness();
  await poll(0);
  const before = await current();
  down.add("tariffs");
  const { asked } = await poll(60);
  expect(asked).toContain("tariffs 0");
  expect(new Date(await current()).getTime()).toBeGreaterThan(new Date(before).getTime());
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
});

it("keeps all sites and offers when a proxy strips both Link and X-Total-Count", async () => {
  const { poll, stripped, roles } = harness();
  expect((await poll(0)).result.error).toBeUndefined();
  const base = roles.payloads.main;
  const before = await current();
  stripped.add("locations");
  expect((await poll(1)).result).toMatchObject({
    outcome: "partial",
    error: expect.stringMatching(/no total/),
  });
  expect(await current()).toEqual(before);
  expect(roles.payloads.main).toBe(base);
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
  stripped.clear();
  expect((await poll(2)).result.error).toBeUndefined();
  expect(roles.lastFetchedAt.main).toBe(START + 120_000);
});
