import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import type { TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { readRoleView } from "../instance/view.js";
import { approveFeed, withdrawAtWrite } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { sameEnds } from "./helpers/endpoint-account.js";
import { type TestInstance, testInstance } from "./helpers/instance.js";
import { age, exported, scheduledWorker, standing, sweepNow } from "./helpers/scheduled-worker.js";
import { testStorage } from "./helpers/storage.js";

/**
 * A publisher whose catalogue does not change says so and sends nothing. Once a
 * maintenance sweep ended the records of an interrupted source, that word alone
 * brings nothing back: the catalogue has to be published again.
 */
const feed = repoFeed("fr-irve-charging");
const registry = productionRegistry();
const DAY = 1440;
const START = Date.now() - 5 * 86_400_000;

const fixture = (part: string) =>
  readFileSync(
    new URL(
      `../../../../packages/charging/src/__tests__/fixtures/irve-${part}.csv`,
      import.meta.url,
    ),
    "utf8",
  );

let instance: TestInstance;
let db: TestDatabase;
beforeEach(async () => {
  instance = await testInstance();
  db = instance.db;
  for (const now of [START, Date.now()])
    await ensureObservationPartitions(db.sql, {
      now: new Date(now),
      classes: retentionClasses(registry),
    });
  await db.sql`UPDATE conditions.instance_state SET capacity = '{"databaseBytes":100000000000}'`;
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await instance.close();
}, 30_000);

/** A measured worker and what the publisher has: each version answers "not modified" to its own validator. */
async function worker(src = feed) {
  const says = {
    version: { main: 1, status: 1, tariffs: 1 } as Record<string, number>,
    /** A station it no longer lists, by what begins the ids of it and its points. */
    without: undefined as RegExp | undefined,
  };
  const listed = (part: string) =>
    fixture(part)
      .split("\n")
      .filter((row) => !says.without?.test(row))
      .join("\n");
  const polls = await scheduledWorker(db.sql, src, {
    start: START,
    storage: await testStorage(db.sql),
    answer(role, { etag, now }) {
      const current = `"${role}-${says.version[role]}"`;
      if (etag === current) return new Response(null, { status: 304 });
      const observed = new Date(now - 60_000).toISOString();
      const body =
        role === "main"
          ? listed("static")
          : role === "tariffs"
            ? fixture("tariffs")
            : listed("dynamic").replace(/2026-10-0[^,]+/g, observed);
      return new Response(body, { headers: { etag: current } });
    },
  });
  return { ...polls, says };
}

/** What stands of the source: the rows, their links in the canonical view, and what the public reads. */
async function stands() {
  const { sql } = db;
  const api = Fastify();
  onTestFinished(() => api.close());
  registerApiRoutes(api, sql, { registry });
  const read = async (path: string) => {
    const response = await api.inject(`/${path}?source=${feed.id}`);
    expect(response.statusCode, response.body).toBe(200);
    return (response.json().records as { id: string }[]).map(({ id }) => id).sort();
  };
  const rows = async (table: "feature" | "offer") =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM ${sql(`conditions.${table}`)}
         WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
    ).map(({ id }) => id);
  return {
    features: await rows("feature"),
    offers: await rows("offer"),
    links: (
      await sql<{ member: string }[]>`
        SELECT DISTINCT member FROM conditions.feature_canonical, unnest(member_ids) member
         WHERE member LIKE ${`oc:feature:${feed.id}:%`} ORDER BY member`
    ).map(({ member }) => member),
    publicFeatures: await read("features"),
    publicOffers: await read("offers"),
  };
}
const NOTHING = { features: [], offers: [], links: [], publicFeatures: [], publicOffers: [] };

const marks = async () =>
  (
    await db.sql`
      SELECT bool_or('records' = ANY(ended)) AS records, bool_or('offers' = ANY(ended)) AS offers
        FROM conditions.source_endpoint WHERE source_id = ${feed.id}`
  )[0];

it("publishes an unchanged catalogue again after a sweep between two polls ended it", async () => {
  const w = await worker();
  expect(await w.tick(0)).toMatchObject({ outcome: "changed" });
  const before = await stands();
  expect(before.features).toHaveLength(5);
  expect(before.offers.length).toBeGreaterThan(0);
  expect(before.publicFeatures).toEqual(before.features);
  expect(before.publicOffers.length).toBeGreaterThan(0);

  // While the rows stand, the publisher's word is enough, and nothing is decoded.
  expect(await w.tick(DAY)).toMatchObject({ outcome: "validated_unchanged", count: 0 });
  expect(await stands()).toEqual(before);

  // Collection is interrupted for two days and an hour.
  await age(db.sql, feed.id, 2 * DAY + 60);
  const lapsed = await sweepNow(db.sql);
  expect(lapsed.orphaned).toBe(before.features.length + before.offers.length);
  expect(await stands()).toEqual(NOTHING);
  expect(await marks()).toEqual({ records: true, offers: true });

  // Every endpoint still answers that nothing changed.
  const recovered = await w.tick(3 * DAY + 60);
  expect(w.asked).toEqual(["main?", "status?", "tariffs?"]);
  expect(recovered).toMatchObject({ outcome: "changed" });
  expect(recovered.error).toBeUndefined();
  expect(await stands()).toEqual(before);
  expect(await marks()).toEqual({ records: false, offers: false });
  const { recordsUntil, offersUntil, ids } = await exported(db.sql, feed.id);
  expect(recordsUntil).toBeGreaterThan(Date.now() + 86_400_000);
  expect(offersUntil).toBeGreaterThan(Date.now() + 86_400_000);
  expect(ids).toEqual([...before.features, ...before.offers].sort());

  // From here on it is the cheap path again, and a sweep finds nothing to end.
  expect((await w.tick(4 * DAY + 60)).error).toBeUndefined();
  expect(await w.tick(4 * DAY + 70)).toMatchObject({ outcome: "validated_unchanged" });
  expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 0, expired: 0 });
  expect(await stands()).toEqual(before);
}, 120_000);

it("publishes it with the next states where its own poll could not", async () => {
  const w = await worker();
  await w.tick(0);
  const before = await stands();
  await age(db.sql, feed.id, 2 * DAY + 60);
  await sweepNow(db.sql);
  const held = await standing(db.sql, feed.id);

  await db.sql.unsafe(`
    CREATE FUNCTION conditions.refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'not now'; END $$;
    CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON conditions.feature
      FOR EACH STATEMENT EXECUTE FUNCTION conditions.refuse_write()`);
  expect((await w.tick(2 * DAY + 60)).error).toMatch(/not now/);
  // Nothing was accepted, so all three are asked again, and that poll fails as well.
  expect((await w.tick(2 * DAY + 70)).error).toMatch(/not now/);
  expect(w.asked).toEqual(["main?", "status?", "tariffs?"]);
  await db.sql`DROP FUNCTION conditions.refuse_write CASCADE`;
  expect(await stands()).toEqual(NOTHING);
  expect((await standing(db.sql, feed.id)).records).toBe(held.records);
  expect(await marks()).toEqual({ records: true, offers: true });

  // The catalogue waits twice as long after its second failure. The states do not.
  w.says.version["status"] = 2;
  expect(await w.tick(2 * DAY + 80)).toMatchObject({ outcome: "changed" });
  expect(w.asked).toEqual(["status?"]);
  expect(await stands()).toEqual(before);
  expect((await standing(db.sql, feed.id)).records).toBeGreaterThan(DAY);
}, 120_000);

it("does not take new states for a word on the catalogue that was swept", async () => {
  const w = await worker();
  await w.tick(0);
  await age(db.sql, feed.id, 2 * DAY + 60);
  await sweepNow(db.sql);
  w.says.version["status"] = 2;
  expect((await w.tick(10)).error).toBeUndefined();
  expect(w.asked).toEqual(["status?"]);
  expect(await stands()).toEqual(NOTHING);
  const after = await standing(db.sql, feed.id);
  expect(after.readings).toBeGreaterThan(0);
  expect(after.records).toBeLessThan(0);
  expect(after.offers).toBeLessThan(0);
  expect(await marks()).toEqual({ records: true, offers: true });
}, 120_000);

it("leaves out what the publisher withdrew before the sweep", async () => {
  const w = await worker();
  await w.tick(0);
  const before = await stands();
  w.says.without = /FRBFC[EP]VDIUF/;
  w.says.version["main"] = 2;
  w.says.version["status"] = 2;
  expect((await w.tick(DAY)).error).toBeUndefined();
  const rest = await stands();
  expect(rest.features).toHaveLength(before.features.length - 1);

  await age(db.sql, feed.id, 2 * DAY + 60);
  await sweepNow(db.sql);
  expect(await stands()).toEqual(NOTHING);
  expect((await w.tick(3 * DAY + 60)).error).toBeUndefined();
  expect(w.asked).toEqual(["main?", "status?", "tariffs?"]);
  expect(await stands()).toEqual(rest);
}, 120_000);

it("brings back no record whose own deadline passed", async () => {
  const w = await worker();
  await w.tick(0);
  const before = await stands();
  const [ended, ...others] = before.features;
  await db.sql`UPDATE conditions.feature SET expires_at = now() - interval '1 minute',
    record = jsonb_set(record, '{freshness,expiresAt}', to_jsonb(now() - interval '1 minute'))
    WHERE id = ${ended!}`;
  expect(await sweepNow(db.sql)).toMatchObject({ expired: 1, orphaned: 0 });
  expect(await marks()).toEqual({ records: false, offers: false });
  expect(await w.tick(DAY)).toMatchObject({ outcome: "validated_unchanged" });
  expect((await stands()).features).toEqual(others);
}, 120_000);

it("restores nothing for a source denied while it was read again", async () => {
  const w = await worker();
  await w.tick(0);
  await age(db.sql, feed.id, 2 * DAY + 60);
  await sweepNow(db.sql);
  const allow = await withdrawAtWrite(db.sql, feed.id, "feature");
  expect(await w.tick(2 * DAY + 60)).toMatchObject({ superseded: true });
  await allow();
  expect(await stands()).toEqual(NOTHING);
  expect(await marks()).toEqual({ records: true, offers: true });
  // Denied, it is not asked for anything more.
  await db.sql`UPDATE conditions.source_approval SET epoch = epoch + 1, review = NULL
    WHERE source_id = ${feed.id}`;
  expect(await w.tick(3 * DAY + 60)).toMatchObject({ refused: { reason: "not_approved" } });
  expect(w.asked).toEqual([]);
  expect(await stands()).toEqual(NOTHING);
}, 120_000);

it("publishes, sweeps and hears nothing new while the instance is changed, and nobody waits in a circle", async () => {
  await instance.approve(feed.id);
  const installed = (await readRoleView(instance.ctx, "primary")).plan.bulk.find(
    ({ id }) => id === feed.id,
  )!;
  const w = await worker(installed);
  expect((await w.tick(0)).error).toBeUndefined();
  let going = true;
  const ran = { published: 0, unchanged: 0, swept: 0, changed: 0 };
  const loop = async (once: (n: number) => Promise<void>) => {
    for (let n = 1; going; n++) await once(n);
  };
  const others = [
    // Its records lapse again and again, so that the sweep and the polls are at the same rows.
    loop(async () => {
      await age(db.sql, feed.id, 3 * DAY);
      await sweepNow(db.sql);
      ran.swept++;
    }),
    loop(async (n) => {
      expect(await instance.apply({ release: { pinned: n % 2 === 1 } })).toMatchObject({
        outcome: "committed",
      });
      ran.changed++;
    }),
  ];
  try {
    for (let n = 1; n <= 30; n++) {
      if (n % 2) w.says.version["status"]!++;
      const { error, outcome } = await w.tick(n * 10);
      expect(error).toBeUndefined();
      ran[outcome === "changed" ? "published" : "unchanged"]++;
    }
  } finally {
    going = false;
    await Promise.all(others);
  }
  for (const [what, times] of Object.entries(ran)) expect(times, what).toBeGreaterThan(5);
  await sameEnds(db.sql);
}, 120_000);
