import type { CredentialValues } from "@openconditions/ingest-framework";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, test, vi } from "vitest";
import { workGate } from "../authority/dispatch.js";
import { chargeDaily } from "../authority/provider-account.js";
import type { ImporterRunner } from "../importers/runner.js";
import { takeCellTokens } from "../on-demand/limits.js";
import { admitWork, approveFeed, readThrough, testAuthority } from "./helpers/authority.js";
import { heldFor } from "./helpers/credentials.js";
import {
  interactive,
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

/** The database's clock goes on by `seconds`, or back: what it wrote lies that much further behind it. */
const pass = (feed: { id: string }, seconds: number) => sql`
  UPDATE conditions.on_demand_quota SET
    refilled_at = refilled_at - make_interval(secs => ${seconds}),
    days = (SELECT jsonb_object_agg(((key::date - make_interval(secs => ${seconds}))::date)::text, value)
              FROM jsonb_each(days))
   WHERE source_id = ${feed.id}`;
const DAY = 86_400;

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
        { bbox: THREE_CELLS, class: "feature", kinds: ["fuel_station"], ...interactive(feed) },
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
    await pass(feed, 30);
    await read();
    expect(up.calls).toHaveLength(1);

    clock.now = at(60);
    await pass(feed, 30);
    await read();
    expect(up.calls).toHaveLength(2);
    expect(await fetchedCells()).toEqual(["0.1/80/490", "0.1/81/490"]);

    // The bucket refills perMinute tokens per 60 s, never beyond perMinute.
    const bucket = onDemandFeed("bucket", { requestLimits: { perMinute: 2 } });
    const taken = async (n: number) => {
      const results: boolean[] = [];
      for (let i = 0; i < n; i++) results.push(!!(await takeCellTokens(sql, bucket)));
      return results;
    };
    expect(await taken(3)).toEqual([true, true, false]);
    await pass(bucket, 30);
    expect(await taken(2)).toEqual([true, false]);
    await pass(bucket, 3600);
    expect(await taken(3)).toEqual([true, true, false]);
    // Set back by an hour, the clock refills nothing at once, and goes on refilling from there.
    await pass(bucket, -3600);
    expect(await taken(1)).toEqual([false]);
    await pass(bucket, 30);
    expect(await taken(2)).toEqual([true, false]);

    // An absent limit does not limit.
    const unlimited = onDemandFeed("unlimited");
    for (let i = 0; i < 10; i++) expect(await takeCellTokens(sql, unlimited)).toBeDefined();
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
      { bbox: THREE_CELLS, class: "feature", kinds: ["fuel_station"], ...interactive(feed) },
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
    expect(await takeCellTokens(sql, feed)).toBeDefined();
    expect(await takeCellTokens(sql, feed)).toBeDefined();
    expect(await takeCellTokens(sql, feed)).toBeUndefined();

    // A restarted service (a fresh module and connection pool) counts on.
    vi.resetModules();
    const restarted = await import("../on-demand/limits.js");
    const restartedSql = postgres(db.url, { max: 1 });
    try {
      expect(await restarted.takeCellTokens(restartedSql, feed)).toBeUndefined();
      // Each UTC day has a count of its own.
      await pass(feed, DAY);
      expect(await restarted.takeCellTokens(restartedSql, feed)).toBeDefined();
      expect(await restarted.takeCellTokens(restartedSql, feed)).toBeDefined();
      expect(await restarted.takeCellTokens(restartedSql, feed)).toBeUndefined();
    } finally {
      await restartedSql.end();
    }
  }, 60_000);

  test("a clock that is set back or ahead gives no day's requests twice, and strands none", async () => {
    const feed = onDemandFeed("stepped", { requestLimits: { perDay: 1 } });
    const take = () => takeCellTokens(sql, feed);
    expect(await take()).toBeDefined();
    // A day on, a day back, and there again: every day was spent once.
    await pass(feed, DAY);
    expect(await take()).toBeDefined();
    await pass(feed, -DAY);
    expect(await take()).toBeUndefined();
    await pass(feed, DAY);
    expect(await take()).toBeUndefined();
    // Years ahead by mistake, and back: the day it is has its own count, and so has the next.
    await pass(feed, 1000 * DAY);
    expect(await take()).toBeDefined();
    await pass(feed, -1000 * DAY);
    expect(await take()).toBeUndefined();
    await pass(feed, DAY);
    expect(await take()).toBeDefined();
  });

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
        { bbox: [8, 49, 8.1, 49.1], class: "feature", domain: "fuel", ...interactive(feed) },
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
        { bbox: THREE_CELLS, class: "feature", domain: "fuel", ...interactive(feed, limitedFeed) },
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
        { bbox: THREE_CELLS, class: "feature", kinds: ["fuel_station"], ...interactive(feed) },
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

it("ends the decode of a cell with the role it is read under", async () => {
  const feed = onDemandFeed("lostrole");
  const up = upstream();
  const lost = new AbortController();
  const authority = { ...(await testAuthority(sql)), signal: lost.signal };
  await approveFeed(sql, feed);
  const installed = stubImporters(testDomain);
  let ended = false;
  const importers: ImporterRunner = {
    ...installed,
    run: (_, { signal }) =>
      new Promise((_resolve, reject) => {
        const late = setTimeout(() => reject(new Error("nobody ended the decode")), 4_000);
        signal?.addEventListener("abort", () => {
          ended = true;
          clearTimeout(late);
          reject(signal.reason);
        });
        lost.abort(new Error("the role was lost"));
      }),
  };
  const cell: [number, number, number, number] = [8, 49, 8.1, 49.1];
  const read = await readThrough(
    sql,
    { feeds: [feed] },
    { bbox: cell, class: "feature", kinds: ["fuel_station"], ...interactive(feed) },
    { ...readThroughDeps(up.fetch, 20_000), importers, authority },
  );
  expect(ended).toBe(true);
  expect(read?.sources).toMatchObject([{ id: feed.id, complete: false, reason: "unavailable" }]);
  // It says nothing of the publisher, and nothing of the cell.
  expect(await sql`SELECT 1 FROM conditions.source_status WHERE source = ${feed.id}`).toEqual([]);
  expect(await sql`SELECT 1 FROM conditions.on_demand_fetch WHERE source_id = ${feed.id}`).toEqual(
    [],
  );
});

it.each([1, -1])(
  "moves a prepaid cell request to its dispatch day across a %i day clock step",
  async (step) => {
    const feed = onDemandFeed(step > 0 ? "next-day" : "prior-day", {
      requestLimits: { perDay: 2 },
    });
    const authority = await testAuthority(sql);
    await approveFeed(sql, feed);
    const admission = await admitWork(authority, {
      feed,
      purpose: "cell",
      scope: "cell:a",
      at: START.toISOString(),
    });
    if (!("permit" in admission)) throw new Error(JSON.stringify(admission));
    const work = workGate(authority, admission.permit);
    const req = { host: "example.test", timeoutMs: 1000 };
    // Two URLs prepaid before the clock step. Simulate the passing day by
    // shifting both the persisted counter and the receipt for those requests.
    const paid = await takeCellTokens(sql, feed, 2);
    if (!paid?.day) throw new Error("expected a day");
    await pass(feed, step * DAY);
    const prior = new Date(paid.day);
    prior.setUTCDate(prior.getUTCDate() - step);
    const prepaid = { cellDay: prior.toISOString().slice(0, 10) };
    (await work.gate(req, prepaid))?.(new Response("first"));
    // A retry taken today must not be billed twice.
    const retry = await takeCellTokens(sql, feed, 1);
    if (!retry?.day) throw new Error("expected a day");
    (await work.gate(req, { cellDay: retry.day }))?.(new Response("retry"));
    await work.drained();
    await expect(work.gate(req, prepaid)).rejects.toThrow(/daily/);
    expect(await takeCellTokens(sql, feed)).toBeUndefined();
    const [quota] =
      await sql`SELECT days FROM conditions.on_demand_quota WHERE source_id=${feed.id}`;
    expect(quota?.days).toEqual({ [prepaid.cellDay]: 1, [retry.day]: 2 });
  },
);

it("refuses a cell at the UTC send margin even without an account, and rolls back a debit refused by an account", async () => {
  const feed = onDemandFeed("sharing", { requestLimits: { perDay: 2 } });
  const authority = await testAuthority(sql);
  await approveFeed(sql, feed);
  const admission = await admitWork(authority, {
    feed,
    purpose: "cell",
    scope: "cell:a",
    at: START.toISOString(),
  });
  if (!("permit" in admission)) throw new Error(JSON.stringify(admission));
  const { permit } = admission;
  const paid = await takeCellTokens(sql, feed);
  if (!paid?.day) throw new Error("expected a day");
  // A whole day's margin always spans midnight, regardless of the database clock.
  await expect(sql.begin((tx) => chargeDaily(tx, permit, DAY * 1000, paid.day))).rejects.toThrow(
    /daily/,
  );
  await pass(feed, DAY);
  const prior = new Date(paid.day);
  prior.setUTCDate(prior.getUTCDate() - 1);
  const yesterday = prior.toISOString().slice(0, 10);
  const shared = {
    ...permit,
    publisher: { ...permit.publisher, accounts: ["shared"], dailyByAccount: { shared: 1 } },
  };
  await sql`INSERT INTO conditions.provider_account (key,opened_at,requests)
    VALUES ('daily account shared',date_trunc('day',now(),'UTC'),1)`;
  await expect(sql.begin((tx) => chargeDaily(tx, shared, 10000, yesterday))).rejects.toThrow(
    /daily/,
  );
  const [quota] = await sql`SELECT days FROM conditions.on_demand_quota WHERE source_id=${feed.id}`;
  expect(quota?.days).toEqual({ [yesterday]: 1 });
});
