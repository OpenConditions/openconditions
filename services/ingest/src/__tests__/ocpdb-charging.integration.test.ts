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
import { lastAttempt } from "./helpers/fuel-poll.js";

/**
 * The charge-point database of Baden-Württemberg, polled as the service polls
 * it. Its totals count what it lists, so a location listed twice stands in the
 * place of one that is not listed.
 */
type Item = Record<string, unknown> & { id: number };

const fixture = (name: string): Item[] =>
  JSON.parse(
    readFileSync(
      new URL(
        `../../../../packages/ocpi/src/__tests__/fixtures/ocpdb-${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  ).items;

const feed = repoFeed("de-bw-mobidata-charging");
const registry = productionRegistry();
const START = Date.parse("2026-10-06T03:00:00Z");
const DAY = 86_400_000;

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
  const answers: Record<string, readonly unknown[]> = {
    locations: fixture("locations"),
    tariffs: fixture("tariffs"),
    "tariff-associations": fixture("associations"),
    sources: fixture("sources"),
    evses: [],
  };
  const roles = createRoleState();
  const fetchState = createFetchState();
  const poll = (at: number) =>
    runSource(feed, {
      sql: db.sql,
      roles,
      fetchState,
      fetch: async (input) => {
        const items = answers[new URL(String(input)).pathname.split("/").pop()!]!;
        return Response.json({ items, total_count: items.length });
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(at).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
  return { answers, poll, roles };
}

const count = async (table: "feature" | "offer") =>
  (
    await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
  )[0]!.n;

const lastError = async () => (await lastAttempt(db.sql, feed.id)).error;

it("withdraws no location that a repeated one took the place of, and says why", async () => {
  const { answers, poll, roles } = harness();
  expect((await poll(START)).error).toBeUndefined();
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);

  const { statusIndex, payloads, lastFetchedAt } = roles;
  const [first, , third] = answers["locations"] as Item[];
  answers["locations"] = [first, first, third];
  const result = await poll(START + DAY);
  expect(result.outcome).toBe("partial");
  expect(roles.statusIndex).toBe(statusIndex);
  expect(roles.payloads).toBe(payloads);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
  expect(await lastError()).toBe("main: 1 of its 3 records came twice, so others may be missing");

  // The incomplete role stays due.
  expect((await poll(START + DAY + 3_600_000)).outcome).toBe("partial");
  expect(await lastError()).toContain("main: 1 of its 3 records came twice");

  // Without the repetition the same two locations are all there is, and the third has ended.
  answers["locations"] = [first, third];
  expect((await poll(START + 2 * DAY)).error).toBeUndefined();
  expect([await count("feature"), await lastError()]).toEqual([2, null]);
}, 60_000);
