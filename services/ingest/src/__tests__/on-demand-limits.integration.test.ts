import type { CredentialValues } from "@openconditions/ingest-framework";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { ImporterRunner } from "../importers/runner.js";
import { takeCellTokens } from "../on-demand/limits.js";
import { readThrough } from "./helpers/authority.js";
import { heldFor } from "./helpers/credentials.js";
import {
  onDemandFeed,
  readThroughDeps,
  registry,
  START,
  testDomain,
  upstream,
} from "./helpers/on-demand.js";
import { stubImporters } from "./helpers/stub-importers.js";

vi.mock("../domains.js", async (importOriginal) => {
  const { mockOnDemandDomain } = await import("./helpers/on-demand.js");
  return mockOnDemandDomain(importOriginal);
});
vi.mock("../importers/installed.js", async () => {
  const { mockOnDemandImporters } = await import("./helpers/on-demand.js");
  return mockOnDemandImporters();
});

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: START });
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

const at = (seconds: number) => new Date(START.getTime() + seconds * 1000);

/** Three cells of 0.1°, in id order 0.1/80/490, 0.1/81/490, 0.1/82/490. */
const THREE_CELLS: [number, number, number, number] = [8, 49, 8.3, 49.1];

describe("on-demand request limits", () => {
  test("perMinute limits fetches and reports the rest as limited", async () => {
    const feed = onDemandFeed("perminute", { requestLimits: { perMinute: 1 } });
    const up = upstream();
    const clock = { now: START };
    const read = () =>
      readThrough(
        sql,
        { feeds: [feed] },
        { bbox: THREE_CELLS, class: "feature", kinds: ["fuel_station"], scope: "public" },
        readThroughDeps(up.fetch, 5000, { now: () => clock.now }),
      );
    const fetchedCells = async () =>
      (
        await sql<{ cell: string }[]>`
          SELECT cell FROM conditions.on_demand_fetch
           WHERE source_id = ${feed.id} AND status = 'fresh' ORDER BY cell`
      ).map((r) => r.cell);

    expect(await read()).toEqual({
      partial: true,
      sources: [{ id: feed.id, complete: false, reason: "limited", action: "wait" }],
    });
    expect(up.calls).toHaveLength(1);
    expect(await fetchedCells()).toEqual(["0.1/80/490"]);
    // A cell the limit refused is nowhere: no row to scan, no attempt to prune.
    const [left] = await sql<{ rows: number; attempts: number }[]>`
      SELECT (SELECT count(*)::int FROM conditions.on_demand_fetch WHERE source_id = ${feed.id}) AS rows,
             (SELECT count(*)::int FROM conditions.source_poll_attempt WHERE source = ${feed.id}) AS attempts`;
    expect(left).toEqual({ rows: 1, attempts: 1 });

    clock.now = at(30);
    await read();
    expect(up.calls).toHaveLength(1);

    clock.now = at(60);
    await read();
    expect(up.calls).toHaveLength(2);
    expect(await fetchedCells()).toEqual(["0.1/80/490", "0.1/81/490"]);

    // The bucket refills perMinute tokens per 60 s, never beyond perMinute.
    const bucket = onDemandFeed("bucket", { requestLimits: { perMinute: 2 } });
    expect(await takeCellTokens(sql, bucket, at(0))).toBe(true);
    expect(await takeCellTokens(sql, bucket, at(0))).toBe(true);
    expect(await takeCellTokens(sql, bucket, at(0))).toBe(false);
    expect(await takeCellTokens(sql, bucket, at(30))).toBe(true);
    expect(await takeCellTokens(sql, bucket, at(30))).toBe(false);
    expect(await takeCellTokens(sql, bucket, at(3600))).toBe(true);
    expect(await takeCellTokens(sql, bucket, at(3600))).toBe(true);
    expect(await takeCellTokens(sql, bucket, at(3600))).toBe(false);

    // An absent limit does not limit.
    const unlimited = onDemandFeed("unlimited");
    for (let i = 0; i < 10; i++) expect(await takeCellTokens(sql, unlimited, at(0))).toBe(true);
  }, 60_000);

  test("a cell takes one request of the limit per URL of its data endpoint", async () => {
    const feed = onDemandFeed("multiurl", {
      endpoints: {
        main: {
          urls: [
            "https://example.test/multiurl/a?w={west}&s={south}&e={east}&n={north}",
            "https://example.test/multiurl/b?w={west}&s={south}&e={east}&n={north}",
          ],
          cadenceSec: 900,
        },
      },
      requestLimits: { perMinute: 3 },
    });
    const up = upstream();
    up.answerEmpty(true);
    const coverage = await readThrough(
      sql,
      { feeds: [feed] },
      { bbox: THREE_CELLS, class: "feature", kinds: ["fuel_station"], scope: "public" },
      readThroughDeps(up.fetch, 5000),
    );
    // Three requests a minute: the first cell's two, and none left for a second cell.
    expect(coverage).toEqual({
      partial: true,
      sources: [{ id: feed.id, complete: false, reason: "limited", action: "wait" }],
    });
    expect(up.calls.map((u) => u.pathname).sort()).toEqual(["/multiurl/a", "/multiurl/b"]);
  }, 60_000);

  test("perDay survives a restart because it is counted in the database", async () => {
    const feed = onDemandFeed("perday", { requestLimits: { perDay: 2 } });
    const day = new Date("2026-10-03T23:59:00.000Z");
    expect(await takeCellTokens(sql, feed, day)).toBe(true);
    expect(await takeCellTokens(sql, feed, day)).toBe(true);
    expect(await takeCellTokens(sql, feed, day)).toBe(false);

    // A restarted service (a fresh module and connection pool) counts on.
    vi.resetModules();
    const restarted = await import("../on-demand/limits.js");
    const restartedSql = postgres(db.url, { max: 1 });
    try {
      expect(await restarted.takeCellTokens(restartedSql, feed, day)).toBe(false);
      // The day counter resets at the UTC date change.
      const nextDay = new Date("2026-10-04T00:00:30.000Z");
      expect(await restarted.takeCellTokens(restartedSql, feed, nextDay)).toBe(true);
      expect(await restarted.takeCellTokens(restartedSql, feed, nextDay)).toBe(true);
      expect(await restarted.takeCellTokens(restartedSql, feed, nextDay)).toBe(false);
    } finally {
      await restartedSql.end();
    }
  }, 60_000);

  test("a source whose credentials are missing is not fetched and says so", async () => {
    const feed = onDemandFeed("keyed", {
      endpoints: {
        main: {
          url: "https://example.test/keyed?w={west}&s={south}&e={east}&n={north}&key=${api_key}",
          cadenceSec: 900,
        },
      },
      credentials: { api_key: { title: "API key" } },
    });
    const up = upstream();
    const read = (values: CredentialValues) =>
      readThrough(
        sql,
        { feeds: [feed] },
        { bbox: [8, 49, 8.1, 49.1], class: "feature", domain: "fuel", scope: "public" },
        readThroughDeps(up.fetch, 5000, heldFor([feed], values)),
      );
    // Listed with its reason, yet no gap: waiting or zooming in never helps it.
    expect(await read({})).toEqual({
      partial: false,
      sources: [
        { id: feed.id, complete: false, reason: "missing_configuration", action: "operator" },
      ],
    });
    expect(up.calls).toHaveLength(0);

    // Beside a source held back by its request limit, the read is partial.
    const limitedFeed = onDemandFeed("keyedlimited", { requestLimits: { perMinute: 1 } });
    const limitedUp = upstream();
    expect(
      await readThrough(
        sql,
        { feeds: [feed, limitedFeed] },
        { bbox: THREE_CELLS, class: "feature", domain: "fuel", scope: "public" },
        readThroughDeps(limitedUp.fetch, 5000, heldFor([feed, limitedFeed], {})),
      ),
    ).toEqual({
      partial: true,
      sources: [
        { id: feed.id, complete: false, reason: "missing_configuration", action: "operator" },
        { id: limitedFeed.id, complete: false, reason: "limited", action: "wait" },
      ],
    });

    expect(await read({ "de-keyed-fuel.api_key": "k-123" })).toEqual({
      partial: false,
      sources: [{ id: feed.id, complete: true }],
    });
    expect(up.calls.map((u) => u.searchParams.get("key"))).toEqual(["k-123"]);
  }, 60_000);

  test("a cell no reader is installed for spends no request and is asked for once there is one", async () => {
    const feed = onDemandFeed("noreader", { requestLimits: { perDay: 50 } });
    const up = upstream();
    const installed = stubImporters(testDomain);
    let missing = true;
    const importers: ImporterRunner = {
      ...installed,
      artifact: (family) =>
        missing
          ? Promise.reject(new Error(`no importer ${family} is installed`))
          : installed.artifact(family),
    };
    const read = () =>
      readThrough(
        sql,
        { feeds: [feed] },
        { bbox: THREE_CELLS, class: "feature", kinds: ["fuel_station"], scope: "public" },
        { ...readThroughDeps(up.fetch, 5000), importers },
      );
    const expected = { id: feed.id, complete: false, reason: "unavailable", action: "wait" };
    expect(await read()).toEqual({ partial: true, sources: [expected] });
    expect(await read()).toEqual({ partial: true, sources: [expected] });
    const [left] = await sql<{ cells: number; attempts: number; quota: number }[]>`
      SELECT (SELECT count(*)::int FROM conditions.on_demand_fetch WHERE source_id = ${feed.id}) AS cells,
             (SELECT count(*)::int FROM conditions.source_poll_attempt WHERE source = ${feed.id}) AS attempts,
             (SELECT count(*)::int FROM conditions.on_demand_quota WHERE source_id = ${feed.id}) AS quota`;
    expect(left).toEqual({ cells: 0, attempts: 0, quota: 0 });
    expect(up.calls).toHaveLength(0);

    missing = false;
    expect(await read()).toEqual({ partial: false, sources: [{ id: feed.id, complete: true }] });
    expect(up.calls).toHaveLength(3);
  }, 60_000);
});
