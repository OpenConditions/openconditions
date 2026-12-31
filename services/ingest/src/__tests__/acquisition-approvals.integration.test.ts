import type { IngestRole } from "@openconditions/core/server";
import type { Catalog } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  commitAcquisition,
  previewAcquisition,
  verifyDelegation,
} from "../acquisition/approvals.js";
import { claimableFeeds, readSelection } from "../acquisition/selection.js";
import { readApprovals } from "../acquisition/stored.js";
import { registerScope } from "../api/scope.js";
import { claimIngestWork, IngestClaimConflict } from "../claims.js";
import { loadIngestCatalog } from "../domains.js";
import { FeedStatusStore } from "../feed-status.js";
import { runFeedReviewCommand } from "../ops/feed-review.js";
import {
  closeAbandonedPollAttempts,
  openPollAttempt,
  upsertSourceStatus,
} from "../pipeline/source-status.js";
import { registerPublishRoutes } from "../publish-routes.js";

const INSTANCE = "test.example.org";
const TOKEN = "operator-token-of-at-least-32-characters";
const IRVE = "fr-irve-charging";
const FLOW = "nl-ndw-flow";
const FEEDS = "OPENCONDITIONS_INGEST_FEEDS";
const WORKER = "OPENCONDITIONS_INGEST_WORKER_FEEDS";
const ROLE = "OPENCONDITIONS_INGEST_ROLE";

let catalog: Catalog;
let db: TestDatabase;
let sql: postgres.Sql;
const open: postgres.Sql[] = [];

beforeAll(async () => {
  catalog = await loadIngestCatalog({});
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
}, 60_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.source_approval, conditions.source, conditions.source_status,
            conditions.source_poll_attempt`;
});
afterEach(async () => {
  for (const claims of open.splice(0)) await claims.end();
});
afterAll(async () => {
  await db?.close();
}, 30_000);

/** `feed-review` run as an operator would, over the database: the value it prints, and its exit. */
async function review(names: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFeedReviewCommand(["--json", ...names], {
    env: { OPENCONDITIONS_INSTANCE_ID: INSTANCE, DATABASE_URL: db.url, ...env },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  const result = JSON.parse(out.join("\n") || "{}") as {
    value: string;
    feeds: { id: string; approved: boolean; changes?: { field: string }[] }[];
  };
  return { code, err: err.join("\n"), ...result };
}

const select = (env: NodeJS.ProcessEnv, from = catalog) => readSelection(from, INSTANCE, env);
const primary = (env: NodeJS.ProcessEnv, from = catalog, expected?: string) =>
  commitAcquisition(sql, select(env, from), expected);
const ids = (feeds: readonly { id: string }[]) => feeds.map((f) => f.id);

/** The claims of a running process of `role`, held until the test ends. */
async function running(env: NodeJS.ProcessEnv, role: IngestRole) {
  const claims = postgres(db.url, { max: 1, idle_timeout: 0, max_lifetime: null });
  open.push(claims);
  const feeds = claimableFeeds(select({ ...env, [ROLE]: role }));
  await claimIngestWork(claims, { role, feeds });
  return claims;
}

const moved = (id: string): Catalog => ({
  ...catalog,
  feeds: catalog.feeds.map((f) =>
    f.id === id ? { ...f, terms: { ...f.terms, revision: "2027" } } : f,
  ),
});

describe("the primary's start", () => {
  it("approves nothing on a new installation without a selection, and then what was reviewed", async () => {
    expect((await primary({})).bulk).toEqual([]);
    expect(await readApprovals(sql)).toEqual(new Map());
    const { value, code } = await review([IRVE]);
    expect(code).toBe(0);
    const plan = await primary({ [FEEDS]: value });
    expect(ids(plan.bulk)).toEqual([IRVE]);
    const stored = await readApprovals(sql);
    expect(stored.get(IRVE)).toMatchObject({ epoch: 0, delegated: false });
    // Only what was approved, and nothing the catalogue calls active.
    expect(stored.size).toBe(1);
    const [active] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.source WHERE active`;
    expect(active?.n).toBe(catalog.feeds.length);
  });

  it("changes nothing on an unchanged restart", async () => {
    const env = { [FEEDS]: (await review([IRVE])).value };
    await primary(env);
    const row = () => sql`SELECT * FROM conditions.source_approval`;
    const before = await row();
    await primary(env);
    expect(await row()).toEqual(before);
    expect((await previewAcquisition(sql, select(env))).changes).toBe(0);
  });

  it("needs a new review after a deselection, a revocation or a return to an older catalogue", async () => {
    const first = (await review([IRVE])).value;
    await primary({ [FEEDS]: first });
    await primary({});
    expect((await primary({ [FEEDS]: first })).bulk).toEqual([]);

    const second = await review([IRVE]);
    expect(second.value).not.toBe(first);
    expect(second.feeds[0]).toMatchObject({ approved: false, changes: [] });
    expect(ids((await primary({ [FEEDS]: second.value })).bulk)).toEqual([IRVE]);

    // Another release changes the terms; going back to the old one revives nothing.
    expect((await primary({ [FEEDS]: second.value }, moved(IRVE))).bulk).toEqual([]);
    expect((await primary({ [FEEDS]: second.value })).bulk).toEqual([]);
    expect((await readApprovals(sql)).get(IRVE)).toMatchObject({ epoch: 2, review: null });
    const third = (await review([IRVE])).value;
    expect(ids((await primary({ [FEEDS]: third })).bulk)).toEqual([IRVE]);
  });

  it("leaves the catalogue and the approvals alone when it fails", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    await running(env, "heavy");
    const before = await readApprovals(sql);
    const disabled: Catalog = {
      ...catalog,
      feeds: catalog.feeds.filter((f) => f.id !== IRVE && f.id !== FLOW),
    };
    await expect(primary(env, disabled)).rejects.toThrow(IngestClaimConflict);
    expect(await readApprovals(sql)).toEqual(before);
    const [row] = await sql<{ active: boolean }[]>`
      SELECT active FROM conditions.source WHERE id = ${IRVE}`;
    expect(row?.active).toBe(true);
  });

  it("goes on alone with feeds the worker does not hold", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    await running(env, "heavy");
    const plan = await primary({ ...env, [FEEDS]: (await review([FLOW])).value });
    expect(plan.bulk).toEqual([]);
    expect(ids(plan.delegated)).toEqual([FLOW]);
  });

  it("refuses to reassign or drop a feed a worker still polls", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    const worker = await running(env, "heavy");
    await expect(primary({ ...env, [WORKER]: "" })).rejects.toThrow(/nl-ndw-flow/);
    await expect(primary({})).rejects.toThrow(/nl-ndw-flow/);
    await worker.end();
    expect(ids((await primary({ ...env, [WORKER]: "" })).bulk).sort()).toEqual([IRVE, FLOW]);
  });

  it("refuses an authority that is no longer the one it was admitted with", async () => {
    const env = { [FEEDS]: (await review([IRVE])).value };
    await primary(env);
    const { plan } = await previewAcquisition(sql, select(env));
    await expect(primary(env, catalog, plan.authority)).resolves.toBeDefined();
    await sql`UPDATE conditions.source_approval SET epoch = 5, review = NULL`;
    await expect(primary(env, catalog, plan.authority)).rejects.toThrow(/stop-first/);
  });
});

describe("the worker's start", () => {
  const worker = (env: NodeJS.ProcessEnv, from = catalog) =>
    verifyDelegation(sql, select({ ...env, [ROLE]: "heavy" }, from));

  it("polls what the primary committed under the same configuration", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await expect(worker(env)).rejects.toThrow(/start the primary first/);
    await primary(env);
    const plan = await worker(env);
    expect(ids(plan.bulk)).toEqual([FLOW]);
    expect(plan.scope).toEqual({ only: [FLOW] });
  });

  it("refuses a stale review, list or catalogue", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    await expect(worker({ [FEEDS]: IRVE, [WORKER]: IRVE })).rejects.toThrow(/nl-ndw-flow/);
    await expect(worker({ ...env, [FEEDS]: `${IRVE},${FLOW}` })).rejects.toThrow(/nl-ndw-flow/);
    await expect(worker(env, moved(FLOW))).rejects.toThrow(/nl-ndw-flow/);
    // The primary took the feed back.
    await primary({ ...env, [WORKER]: "" });
    await expect(worker(env)).rejects.toThrow(/nl-ndw-flow/);
  });

  it("waits, without polling, for a feed the primary holds back too", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    await primary(env, moved(FLOW));
    const plan = await worker(env, moved(FLOW));
    expect(plan.bulk).toEqual([]);
    expect(plan.decisions.get(FLOW)?.state).not.toBe("approved");
  });
});

describe("work left behind", () => {
  it("of a deselected feed is settled by the primary, and of a delegated one by its worker", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    const at = new Date().toISOString();
    for (const id of [IRVE, FLOW, "xx-gone-events"]) await openPollAttempt(sql, id, at);
    const left = async () =>
      (
        await sql<{ source: string }[]>`
          SELECT source FROM conditions.source_poll_attempt WHERE outcome = 'running' ORDER BY 1`
      ).map((r) => r.source);
    const plan = await primary({ ...env, [FEEDS]: (await review([FLOW])).value });
    await closeAbandonedPollAttempts(sql, plan.scope);
    expect(await left()).toEqual([FLOW]);
    const worker = await verifyDelegation(
      sql,
      select({ [FEEDS]: (await review([FLOW])).value, [WORKER]: FLOW, [ROLE]: "heavy" }),
    );
    await closeAbandonedPollAttempts(sql, worker.scope);
    expect(await left()).toEqual([]);
  });
});

describe("the operator's view", () => {
  const status = async (env: NodeJS.ProcessEnv, from = catalog) => {
    const plan = await primary(env, from);
    const app = Fastify();
    registerScope(app, TOKEN);
    registerPublishRoutes(app, sql, new FeedStatusStore(), from, plan);
    const read = async (headers = {}) =>
      (await app.inject({ url: "/feeds/status?review=fi-digitraffic-events", headers })).json() as {
        selection?: { required: string; requested: string[]; unavailable: object[] };
        feeds: ({ id: string } & Record<string, unknown>)[];
      };
    const both = [await read(), await read({ authorization: `Bearer ${TOKEN}` })] as const;
    await app.close();
    return both;
  };

  it("shows why a feed waits and the value it needs, and the public only its state", async () => {
    const env = { [FEEDS]: (await review([IRVE, FLOW])).value, [WORKER]: FLOW };
    await primary(env);
    await upsertSourceStatus(sql, FLOW, {
      freshnessWindowSec: 60,
      outcome: "missing_configuration",
    });
    await running(env, "heavy");
    const [open, operator] = await status(
      { ...env, [FEEDS]: `${env[FEEDS]},ca-eccc-alerts,nope-events` },
      moved(IRVE),
    );
    const of = (answer: typeof open, id: string) => answer.feeds.find((f) => f.id === id)!;
    expect(open.selection).toBeUndefined();
    expect(of(open, IRVE)).toMatchObject({ acquisition: "review_required" });
    expect(open.feeds.every((f) => f["review"] === undefined)).toBe(true);

    expect(of(operator, IRVE)["review"]).toMatchObject({
      required: expect.stringMatching(/^fr-irve-charging@r1\.1\./),
      changes: [{ field: "terms.revision", now: "2027" }],
    });
    // Of the feeds not selected, only the one asked for.
    expect(of(operator, "fi-digitraffic-events")["review"]).toMatchObject({
      required: expect.stringMatching(/^fi-digitraffic-events@r1\.0\./),
      description: { destinations: ["tie.digitraffic.fi"] },
    });
    expect(of(operator, "osm-charging")["review"]).toBeUndefined();
    // The worker's missing credential is not taken for the primary's.
    expect(of(operator, FLOW)).toMatchObject({
      acquisition: "approved",
      hasCredentials: true,
      worker: { credentials: "missing", running: true },
    });
    expect(of(operator, "ca-eccc-alerts")).toMatchObject({ acquisition: "disabled" });
    expect(operator.selection).toMatchObject({
      unavailable: [
        { id: "ca-eccc-alerts", state: "disabled" },
        { id: "nope-events", state: "unknown" },
      ],
    });
    // The shown value is what the next start accepts.
    const next = select({ [FEEDS]: operator.selection!.required, [WORKER]: FLOW }, moved(IRVE));
    expect(ids((await previewAcquisition(sql, next)).plan.bulk)).toEqual([IRVE]);
  });
});

describe("feed-review", () => {
  it("binds a preview to the configured addresses without storing URL credentials", async () => {
    const env = {
      OVERPASS_URLS: "https://alice:private@example.org/path?code=hidden,https://two.example.org",
    };
    const shown = await review(["osm-parking"], env);
    expect(JSON.stringify(shown)).not.toMatch(/alice|private|hidden/);
    const plan = await primary({ ...env, [FEEDS]: shown.value });
    expect(ids(plan.onDemand)).toEqual(["osm-parking"]);
    expect(JSON.stringify([...(await readApprovals(sql))])).not.toMatch(/alice|private|hidden/);
    expect((await primary({ [FEEDS]: shown.value })).onDemand).toEqual([]);
  });

  it("foretells the review a planned change needs, so one restart is enough", async () => {
    const env = { [FEEDS]: (await review([IRVE])).value };
    await primary(env);
    // What the next release's image would print, from the same database.
    const next = select(env, moved(IRVE));
    const foretold = (await previewAcquisition(sql, next)).plan.decisions.get(IRVE)!.required!;
    expect(ids((await primary({ [FEEDS]: foretold }, moved(IRVE))).bulk)).toEqual([IRVE]);
  });

  it("works before the first start and without a database, and says what that is good for", async () => {
    const offline = await review([IRVE], { DATABASE_URL: "" });
    expect(offline.err).toMatch(/never approved/);
    expect(offline.value).toBe((await review([IRVE])).value);
    const empty = await db.sql.unsafe("CREATE DATABASE review_empty").then(() => {
      const url = new URL(db.url);
      url.pathname = "/review_empty";
      return url.href;
    });
    try {
      expect((await review([IRVE], { DATABASE_URL: empty })).value).toBe(offline.value);
    } finally {
      await db.sql.unsafe("DROP DATABASE review_empty WITH (FORCE)");
    }
  });

  it("writes nothing, reviews the configured feeds by default and refuses what cannot be approved", async () => {
    const env = { [FEEDS]: `${IRVE},osm-charging` };
    const shown = await review([], env);
    expect(ids(shown.feeds)).toEqual([IRVE, "osm-charging"]);
    expect(await readApprovals(sql)).toEqual(new Map());
    const some = await review(["fi-digitraffic-*", "ca-eccc-alerts", "nope"], env);
    expect(some.code).toBe(1);
    expect(some.feeds.length).toBeGreaterThan(2);
    expect(some.value).not.toContain("*");
    expect(some.err).toMatch(/ca-eccc-alerts: disabled/);
    expect(some.err).toMatch(/not part of this value: fr-irve-charging, osm-charging/);
    expect((await review([])).code).toBe(2);
  });
});
