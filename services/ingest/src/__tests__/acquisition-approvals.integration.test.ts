import { sealInstanceId } from "@openconditions/core/server";
import type { Catalog } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { denySources } from "../acquisition/deny.js";
import { readApprovals } from "../acquisition/stored.js";
import { registerScope } from "../api/scope.js";
import { closeAbandonedAttempts } from "../authority/permit.js";
import { loadCheckoutCatalog } from "../domains.js";
import { FeedStatusStore } from "../feed-status.js";
import { recordUnpolled } from "../pipeline/source-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { testAuthority } from "./helpers/authority.js";
import { decider, type Selected } from "./helpers/decisions.js";
import { INSTANCE, WHO } from "./helpers/instance.js";

const TOKEN = "operator-token-of-at-least-32-characters";
const IRVE = "fr-irve-charging";
const FLOW = "nl-ndw-flow";

let catalog: Catalog;
let db: TestDatabase;
let sql: postgres.Sql;
let decisions: ReturnType<typeof decider>;

beforeAll(async () => {
  catalog = loadCheckoutCatalog();
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
  decisions = decider(sql);
}, 60_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.source_approval, conditions.source, conditions.source_status, conditions.source_endpoint,
            conditions.source_poll_attempt, conditions.ingest_role_lease, conditions.feed_setting,
            conditions.instance_state, conditions.instance_decision`;
});
afterAll(async () => {
  await db?.close();
}, 30_000);

const ids = (feeds: readonly { id: string }[]) => feeds.map((f) => f.id);
const moved = (id: string): Catalog => ({
  ...catalog,
  feeds: catalog.feeds.map((f) =>
    f.id === id ? { ...f, terms: { ...f.terms, revision: "2027" } } : f,
  ),
});
const select = (selected: Selected, from = catalog) => decisions.select(from, selected);

describe("an approval", () => {
  it("is given to what was reviewed alone, and not changed by deciding the same again", async () => {
    expect((await select({})).bulk).toEqual([]);
    expect(await readApprovals(sql)).toEqual(new Map());
    expect(ids((await select({ [IRVE]: {} })).bulk)).toEqual([IRVE]);
    const stored = await readApprovals(sql);
    expect(stored.get(IRVE)).toMatchObject({ epoch: 0, delegated: false });
    // Only what was approved, and nothing the catalogue calls active.
    expect(stored.size).toBe(1);
    const [active] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.source WHERE active`;
    expect(active?.n).toBe(catalog.feeds.length);
    const row = () => sql`SELECT * FROM conditions.source_approval`;
    const before = await row();
    await select({ [IRVE]: {} });
    expect(await row()).toEqual(before);
  });

  it("is spent by a deselection, a revocation or a return to an older catalogue", async () => {
    const first = { [IRVE]: { review: await decisions.review(catalog, IRVE) } };
    await select(first);
    await select({});
    // The review that was accepted once accepts nothing the second time.
    expect((await select(first)).bulk).toEqual([]);

    const second = { [IRVE]: { review: await decisions.review(catalog, IRVE) } };
    expect(second).not.toEqual(first);
    expect(ids((await select(second)).bulk)).toEqual([IRVE]);

    // Another release changes the terms; going back to the old one revives nothing.
    const keep = { [IRVE]: { approve: false as const } };
    expect((await select(keep, moved(IRVE))).bulk).toEqual([]);
    expect((await select(second)).bulk).toEqual([]);
    expect((await readApprovals(sql)).get(IRVE)).toMatchObject({ epoch: 2, review: null });
    expect(ids((await select({ [IRVE]: {} })).bulk)).toEqual([IRVE]);
  });

  it("moves from a worker that runs, or ends under it, and its poll has no authority left", async () => {
    const heavy = { [IRVE]: {}, [FLOW]: { role: "heavy" as const } };
    for (const change of [{ [IRVE]: {}, [FLOW]: { role: "primary" as const } }, { [IRVE]: {} }]) {
      await sql`TRUNCATE conditions.source_approval, conditions.source_poll_attempt,
                conditions.feed_setting`;
      await select(heavy);
      await testAuthority(sql, "heavy");
      await sql`
        INSERT INTO conditions.source_poll_attempt
          (source, attempted_at, outcome, network_validated, role, incarnation, approval_epoch, generation)
        SELECT source_id, now(), 'running', false, 'heavy', 1, epoch, generation
          FROM conditions.source_approval WHERE source_id = ${FLOW}`;
      expect(await closeAbandonedAttempts(sql)).toBe(0);
      const plan = await select(change);
      expect(ids(plan.bulk).includes(FLOW)).toBe(FLOW in change);
      expect(await closeAbandonedAttempts(sql)).toBe(1);
    }
  });

  it("covers the addresses the deployment set, without storing a login in them", async () => {
    const env = {
      OVERPASS_URLS: "https://alice:private@example.org/path?code=hidden,https://two.example.org",
    };
    const own = decider(sql, env);
    const { preview } = await own.preview(catalog, { "osm-parking": {} });
    expect(JSON.stringify(preview)).not.toMatch(/alice|private|hidden/);
    expect(ids((await own.select(catalog, { "osm-parking": {} })).onDemand)).toEqual([
      "osm-parking",
    ]);
    const rows = await sql`SELECT * FROM conditions.instance_decision`;
    expect(JSON.stringify([...(await readApprovals(sql)), ...rows])).not.toMatch(
      /alice|private|hidden/,
    );
    expect((await select({ "osm-parking": { approve: false } })).onDemand).toEqual([]);
  });
});

describe("the operator's view", () => {
  it("withholds even a waiting feed's ordinary review while the role catches up to a denial", async () => {
    await sealInstanceId(sql, INSTANCE);
    const plan = await select({ [IRVE]: {}, [FLOW]: { approve: false } });
    const app = Fastify();
    registerScope(app, TOKEN);
    registerPublishRoutes(app, sql, new FeedStatusStore(), catalog, plan);
    try {
      const read = async () =>
        (
          await app.inject({
            url: "/feeds/status",
            headers: { authorization: `Bearer ${TOKEN}` },
          })
        ).json();
      const before = await read();
      expect(before.selection.waiting).toMatchObject([{ id: FLOW, review: expect.any(String) }]);
      await denySources(sql, INSTANCE, { ...WHO, ids: [IRVE, FLOW], uses: ["display"] });
      const after = await read();
      expect(after.selection.waiting).toBeUndefined();
      for (const id of [IRVE, FLOW]) {
        expect(
          after.feeds.find((feed: { id: string }) => feed.id === id).review.required,
        ).toBeUndefined();
      }
    } finally {
      await app.close();
    }
  });

  const status = async (selected: Selected, from = catalog) => {
    const plan = await select(selected, from);
    const app = Fastify();
    registerScope(app, TOKEN);
    registerPublishRoutes(app, sql, new FeedStatusStore(), from, plan);
    const read = async (headers = {}) =>
      (await app.inject({ url: "/feeds/status?review=fi-digitraffic-events", headers })).json() as {
        selection?: { waiting: object[]; requested: string[]; unavailable: object[] };
        feeds: ({ id: string } & Record<string, unknown>)[];
      };
    const both = [await read(), await read({ authorization: `Bearer ${TOKEN}` })] as const;
    await app.close();
    return both;
  };

  it("shows why a feed waits and the review it needs, and the public only its state", async () => {
    await select({ [IRVE]: {}, [FLOW]: { role: "heavy" } });
    const { owner } = await testAuthority(sql, "heavy");
    await recordUnpolled(sql, owner, FLOW, {
      freshnessWindowSec: 60,
      outcome: "missing_configuration",
    });
    const keep = { approve: false as const };
    const [open, operator] = await status(
      {
        [IRVE]: keep,
        [FLOW]: { ...keep, role: "heavy" },
        "ca-eccc-alerts": keep,
        "nope-events": keep,
      },
      moved(IRVE),
    );
    const of = (answer: typeof open, id: string) => answer.feeds.find((f) => f.id === id)!;
    expect(open.selection).toBeUndefined();
    expect(of(open, IRVE)).toMatchObject({ acquisition: "review_required" });
    expect(open.feeds.every((f) => f["review"] === undefined)).toBe(true);

    expect(of(operator, IRVE)["review"]).toMatchObject({
      required: expect.stringMatching(/^r1\.1\./),
      changes: [{ field: "terms.revision", now: "2027" }],
    });
    // Of the feeds not selected, only the one asked for.
    expect(of(operator, "fi-digitraffic-events")["review"]).toMatchObject({
      required: expect.stringMatching(/^r1\.0\./),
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
      waiting: [{ id: IRVE, review: await decisions.review(moved(IRVE), IRVE) }],
      unavailable: [
        { id: "ca-eccc-alerts", state: "disabled" },
        { id: "nope-events", state: "unknown" },
      ],
    });
  });

  it("says of a paused feed that it is, and polls it no more", async () => {
    const [, operator] = await status({ [IRVE]: { paused: true } });
    expect(operator.feeds.find((f) => f.id === IRVE)).toMatchObject({ acquisition: "paused" });
    expect(operator.selection).toMatchObject({ blocked: [{ id: IRVE, why: "paused" }] });
  });
});
