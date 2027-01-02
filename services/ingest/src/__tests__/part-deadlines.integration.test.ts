import { readFileSync } from "node:fs";
import { buildZip } from "@openconditions/ingest-framework/test/zip";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { approveFeed } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { age, exported, scheduledWorker, standing, sweepNow } from "./helpers/scheduled-worker.js";

/** How long readers, the sweep and peers keep what one endpoint of a source stated, whatever the others do. */
const registry = productionRegistry();
const DAY = 1440;
const START = Date.now();

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

const fixture = (domain: string, name: string) =>
  readFileSync(
    new URL(`../../../../packages/${domain}/src/__tests__/fixtures/${name}`, import.meta.url),
    "utf8",
  );

/** The ids the public reads of a source now. */
async function shown(
  source: string,
  path: "situations" | "features" | "offers" | "observations/latest",
) {
  const api = Fastify();
  onTestFinished(() => api.close());
  registerApiRoutes(api, db.sql, { registry });
  const response = await api.inject(`/${path}?source=${source}`);
  expect(response.statusCode, response.body).toBe(200);
  return (response.json().records as { id: string }[]).map(({ id }) => id).sort();
}

it("ends a warning an hour after its last answer, though the areas are good for a month", async () => {
  const feed = repoFeed("de-dwd-alerts");
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  // A warning without an end of its own, issued ten minutes ago.
  const issued = new Date(START - 600_000).toISOString().replace(/\.\d+Z$/, "+00:00");
  const warning = fixture("hazards", "dwd-coast-strong-wind-mul.xml")
    .replace(/2026-10-09T16:02:00\+02:00/g, issued)
    .replace(/<references>.*<\/references>/, "");
  expect(warning).not.toContain("<expires>");
  const zip = buildZip([{ name: "coast.MUL.xml", data: Buffer.from(warning), method: 0 }]);
  let down = false;
  const w = await scheduledWorker(db.sql, feed, {
    start: START,
    answer(role) {
      if (role === "areas") return new Response(fixture("hazards", "dwd-areas-coast.json"));
      return down ? new Response(null, { status: 503 }) : new Response(new Uint8Array(zip));
    },
  });
  expect((await w.tick(0)).error).toBeUndefined();
  expect(w.asked).toContain("areas");
  expect(await shown(feed.id, "situations")).toHaveLength(1);
  expect((await standing(db.sql, feed.id)).records).toBe(60);

  // Polls of the warnings alone renew it.
  await age(db.sql, feed.id, 50);
  expect((await w.tick(50)).error).toBeUndefined();
  expect(w.asked).toEqual(["alerts"]);
  expect((await standing(db.sql, feed.id)).records).toBe(60);

  down = true;
  await age(db.sql, feed.id, 55);
  expect((await w.tick(105)).error).toMatch(/503/);
  expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 0 });
  expect(await shown(feed.id, "situations")).toHaveLength(1);
  await age(db.sql, feed.id, 10);
  expect((await w.tick(115)).error).toMatch(/503/);
  expect(await shown(feed.id, "situations")).toEqual([]);
  expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 1 });
}, 120_000);

it("keeps a register whose live endpoint has never answered", async () => {
  const feed = repoFeed("fr-irve-charging");
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  let down = true;
  const w = await scheduledWorker(db.sql, feed, {
    start: START,
    answer(role, { etag, now }) {
      if (role !== "status") {
        if (etag === `"${role}"`) return new Response(null, { status: 304 });
        const body = fixture("charging", role === "main" ? "irve-static.csv" : "irve-tariffs.csv");
        return new Response(body, { headers: { etag: `"${role}"` } });
      }
      if (down) return new Response(null, { status: 503 });
      const observed = new Date(now - 60_000).toISOString();
      return new Response(
        fixture("charging", "irve-dynamic.csv").replace(/2026-10-0[^,]+/g, observed),
      );
    },
  });
  const catalogue = async () => ({
    features: await shown(feed.id, "features"),
    offers: await shown(feed.id, "offers"),
  });
  await w.tick(0);
  const first = await catalogue();
  expect(first.features).toHaveLength(5);
  expect(first.offers).not.toEqual([]);
  const since = await standing(db.sql, feed.id);
  // Two days, and what its daily files may come late.
  expect(since.records).toBe(2 * DAY + 30);
  expect(since.offers).toBe(2 * DAY + 30);
  expect(since.readings).toBeLessThan(0);

  // Through a day of failing states it stands, for readers, the sweep and peers.
  let last = 0;
  const later = async (minute: number) => {
    await age(db.sql, feed.id, minute - last);
    last = minute;
    return w.tick(minute);
  };
  for (const minute of [65, 400, 900, DAY - 15]) {
    await later(minute);
    expect(w.asked).toEqual(["status"]);
    expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 0, expired: 0 });
    expect(await catalogue()).toEqual(first);
    expect((await standing(db.sql, feed.id)).records).toBe(2 * DAY + 30 - minute);
  }
  const sent = await exported(db.sql, feed.id);
  expect(sent.ids).toEqual([...first.features, ...first.offers].sort());
  expect(sent.recordsUntil).toBeGreaterThan(Date.now() + 86_400_000);

  // Its own unchanged answer renews it, and the first states join it.
  await later(DAY + 15);
  expect(w.asked).toEqual(expect.arrayContaining(["main?", "tariffs?"]));
  expect((await standing(db.sql, feed.id)).records).toBe(2 * DAY + 30);
  expect(await catalogue()).toEqual(first);
  expect(await shown(feed.id, "observations/latest")).toEqual([]);
  down = false;
  expect((await later(DAY + 30)).error).toBeUndefined();
  expect(await shown(feed.id, "observations/latest")).not.toEqual([]);
  expect((await standing(db.sql, feed.id)).readings).toBeGreaterThan(0);

  // It lapses with its own answers and no sooner.
  await age(db.sql, feed.id, 2 * DAY + 20);
  expect(await sweepNow(db.sql)).toMatchObject({
    orphaned: first.features.length + first.offers.length,
  });
  expect(await catalogue()).toEqual({ features: [], offers: [] });
}, 120_000);
