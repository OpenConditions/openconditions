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

function harness(live?: (since: string | null) => Response) {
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
        const url = new URL(String(input));
        if (live && url.pathname.endsWith("/evses"))
          return live(url.searchParams.get("last_updated_since"));
        const items = answers[url.pathname.split("/").pop()!]!;
        return Response.json({ items, total_count: items.length });
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(at).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
  return { answers, poll, roles, fetchState };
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

it("recovers a station change inside the gap left by a partial hourly list", async () => {
  const at = (minute: number) => START + minute * 60_000;
  const state = (uid: string, status: string, minute: number) => ({
    uid,
    status,
    status_last_updated: new Date(at(minute)).toISOString(),
  });
  const a = state("259994190", "AVAILABLE", -5);
  const b = state("259994189", "AVAILABLE", -5);
  const earlier = state(b.uid, "CHARGING", 4);
  const missed = state(b.uid, "OUTOFORDER", 30);
  const latest = async () => {
    const [row] = await db.sql<{ value: string }[]>`
      SELECT value_text AS value FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND template #>> '{subject,componentKey}' = ${b.uid}
         AND NOT (reading ? 'validUntil')`;
    return row?.value;
  };
  const bounds: string[] = [];
  let minute = 0;
  const { poll, roles } = harness((since) => {
    if (minute === 61) return new Response(null, { status: 304 });
    if (minute === 62) return new Response(null, { status: 503 });
    if (since) bounds.push(since);
    const changes = [earlier, missed].filter(
      ({ status_last_updated }) =>
        since &&
        Date.parse(status_last_updated) >= Date.parse(since) &&
        Date.parse(status_last_updated) <= at(minute),
    );
    // The changes endpoint reports the latest state of each EVSE once.
    // At 63 a bad answer instead counts both states of the same EVSE.
    const items = since
      ? minute === 63
        ? changes
        : changes.slice(-1)
      : minute === 60
        ? [a, a]
        : [a, b];
    return Response.json({ items, total_count: items.length });
  });
  const run = (when: number) => {
    minute = when;
    return poll(at(when));
  };
  expect((await run(0)).error).toBeUndefined();
  expect(await latest()).toBe("available");
  expect((await run(5)).error).toBeUndefined();
  expect(await latest()).toBe("charging");
  const { statusIndex, payloads, lastFetchedAt } = roles;
  expect((await run(60)).outcome).toBe("partial");
  expect((await run(61)).outcome).toBe("failed");
  expect((await run(62)).outcome).toBe("failed");
  expect((await run(63)).error).toMatch(/received 1 of the 2 records/);
  expect((await lastAttempt(db.sql, feed.id)).outcome).toBe("failed");
  expect(await latest()).toBe("charging");
  expect(roles.payloads).toBe(payloads);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect(roles.statusIndex).toBe(statusIndex);
  expect((await run(65)).error).toBeUndefined();
  expect(bounds.at(-1)).toBe("2026-10-06T03:04:00Z");
  expect(await latest()).toBe("out_of_order");
  expect(roles.lastFetchedAt.status).toBe(at(65));
  expect(roles.lastFetchedAt.changes).toBe(at(65));
  expect(roles.payloads.changes).toHaveLength(1);
}, 60_000);

it("retries a counted but withheld hourly list from the accepted delta boundary", async () => {
  const at = (minute: number) => START + minute * 60_000;
  const listed = ["262347503", "262347502", "262347501", "262347500", "259994189", "259994190"].map(
    (uid) => ({ uid, status: "AVAILABLE", status_last_updated: new Date(at(-5)).toISOString() }),
  );
  const missed = {
    uid: "259994189",
    status: "CHARGING",
    status_last_updated: new Date(at(30)).toISOString(),
  };
  let minute = 0;
  const bounds: string[] = [];
  const { poll, roles, answers, fetchState } = harness((since) => {
    if (since) bounds.push(since);
    const items = since
      ? minute === 65 && Date.parse(since) <= at(30)
        ? [missed]
        : []
      : minute === 60 || minute >= 125
        ? listed.slice(0, 2)
        : listed;
    return Response.json(
      { items, total_count: items.length },
      { headers: { etag: `"${minute}"` } },
    );
  });
  // Only the live endpoint states the EVSEs' status.
  for (const location of answers["locations"] as { evses: { status: string }[] }[])
    for (const evse of location.evses) evse.status = "STATIC";
  const run = (when: number) => {
    minute = when;
    return poll(at(when));
  };
  const live = async () => db.sql`
    SELECT value_text FROM conditions.observation_latest
     WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`;
  expect((await run(0)).error).toBeUndefined();
  expect(await live()).toHaveLength(6);
  expect((await run(5)).error).toBeUndefined();
  const { payloads, lastFetchedAt, statusIndex } = roles;
  const validators = new Map(fetchState.conditional);
  expect((await run(60)).withheld).toBe(4);
  expect(roles.payloads).toBe(payloads);
  expect(roles.statusIndex).toBe(statusIndex);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect(fetchState.conditional).toEqual(validators);
  expect(await live()).toHaveLength(6);
  expect((await run(65)).error).toBeUndefined();
  expect(bounds.slice(-2)).toEqual(["2026-10-06T03:04:00Z", "2026-10-06T03:04:00Z"]);
  expect(await live()).toContainEqual({ value_text: "charging" });
  expect(roles.lastFetchedAt).toMatchObject({ status: at(65), changes: at(65) });

  for (const when of [125, 130]) {
    expect((await run(when)).withheld).toBe(4);
    expect(roles.lastFetchedAt).toMatchObject({ status: at(65), changes: at(65) });
  }
  expect((await run(135)).withheld).toBeUndefined();
  expect(bounds.slice(-3)).toEqual(Array(3).fill("2026-10-06T04:04:00Z"));
  expect(roles.lastFetchedAt).toMatchObject({ status: at(135), changes: at(135) });
  expect(await live()).toHaveLength(2);
}, 60_000);
