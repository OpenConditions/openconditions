import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildZip } from "@openconditions/ingest-framework/test/zip";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { PermittedFeed } from "../acquisition/permit.js";
import { registerApiRoutes } from "../api/routes.js";
import { NoRoom } from "../capacity/guard.js";
import { approveFeed } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { type TestInstance, testInstance } from "./helpers/instance.js";
import { age, scheduledWorker, standing, sweepNow } from "./helpers/scheduled-worker.js";

/**
 * An interval is spent by an answer that was accepted, not by a request. What readers are
 * served while one is missing is what counts here, and how soon it is whole again.
 */
const registry = productionRegistry();
const DAY = 1440;
const irve = repoFeed("fr-irve-charging");
const dwd = repoFeed("de-dwd-alerts");

const fixture = (domain: string, file: string) =>
  readFileSync(
    new URL(`../../../../packages/${domain}/src/__tests__/fixtures/${file}`, import.meta.url),
  );

let instance: TestInstance;
beforeEach(async () => {
  instance = await testInstance();
  const { sql } = instance;
  for (const now of [Date.now() - 5 * 86_400_000, Date.now()])
    await ensureObservationPartitions(sql, {
      now: new Date(now),
      classes: retentionClasses(registry),
    });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await instance.close();
}, 30_000);

/** What the public API serves of a source now. */
async function served(feed: PermittedFeed, what: "features" | "offers" | "situations") {
  const api = Fastify();
  onTestFinished(() => api.close());
  registerApiRoutes(api, instance.sql, { registry });
  const response = await api.inject(`/${what}?source=${feed.id}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().records as { id: string; location?: { geometry?: unknown } }[];
}

/** What the source's status says is wrong, as an operator reads it in `/feeds/status`. */
const said = async (feed: PermittedFeed) =>
  (
    await instance.sql<{ last_error: string | null }[]>`
      SELECT last_error FROM conditions.source_status WHERE source = ${feed.id}`
  )[0]?.last_error ?? undefined;

describe("a daily file of a charging register", () => {
  /** A publisher whose daily register `fails` at will; each day it has another version of it. */
  async function publisher() {
    const says = { version: 1, fails: undefined as string | undefined };
    await syncSources(instance.sql, [irve]);
    await approveFeed(instance.sql, irve);
    const polls = await scheduledWorker(instance.sql, irve, {
      start: Date.now() - 4 * 86_400_000,
      room: async () => {
        if (says.fails === "no room")
          throw new NoRoom("no_room", "held: the database is tight on room", 1);
      },
      answer(role, { etag, now }) {
        if (role === "main" && says.fails === "an error status")
          return new Response("busy", { status: 503 });
        if (role === "main" && says.fails === "a body nobody can read")
          return new Response("<html>maintenance</html>", { headers: { etag: '"page"' } });
        const current = role === "main" ? `"main-${says.version}"` : `"${role}"`;
        if (etag === current) return new Response(null, { status: 304 });
        const observed = new Date(now - 60_000).toISOString();
        const part = { main: "static", tariffs: "tariffs" }[role] ?? "dynamic";
        const body = fixture("charging", `irve-${part}.csv`).toString("utf8");
        return new Response(role === "status" ? body.replace(/2026-10-0[^,]+/g, observed) : body, {
          headers: { etag: current },
        });
      },
    });
    return { ...polls, says };
  }

  it.each(["an error status", "a body nobody can read", "no room"])(
    "that fails with %s once on two days running costs readers nothing",
    async (kind) => {
      const { sql } = instance;
      const w = await publisher();
      expect((await w.tick(0)).error).toBeUndefined();
      const stations = (await served(irve, "features")).map(({ id }) => id).sort();
      expect(stations).toHaveLength(5);

      for (const day of [1, 2]) {
        await age(sql, irve.id, DAY - 10);
        w.says.version++;
        w.says.fails = kind;
        // The interval counts from the last answer that was accepted, ten minutes later each day.
        const due = day * DAY + (day - 1) * 10;
        await w.tick(due);
        expect(await said(irve), `day ${day}`).toBeDefined();
        expect(w.asked.filter((asked) => asked.startsWith("main"))).toHaveLength(1);
        await sweepNow(sql);
        expect((await served(irve, "features")).map(({ id }) => id).sort()).toEqual(stations);

        w.says.fails = undefined;
        await age(sql, irve.id, 10);
        const again = await w.tick(due + 10);
        expect(again, `day ${day}`).toMatchObject({ outcome: "changed" });
        expect(again.error, `day ${day}`).toBeUndefined();
        expect(w.asked.filter((asked) => asked.startsWith("main"))).toHaveLength(1);
        // Once it came it is a daily file again, and its stations stand for two days from now.
        // So do the prices, whose own file said "not modified" in the poll that failed.
        const { records, offers } = await standing(sql, irve.id);
        expect(records, `day ${day}`).toBeGreaterThan(2 * DAY - 5);
        expect(offers, `day ${day}`).toBeGreaterThan(2 * DAY - 15);
        await w.tick(due + 20);
        expect(w.asked).not.toContain("main");
        expect(w.asked).not.toContain("main?");
      }
      await sweepNow(sql);
      expect((await served(irve, "features")).map(({ id }) => id).sort()).toEqual(stations);
      expect((await served(irve, "offers")).length).toBeGreaterThan(0);
    },
    60_000,
  );

  it("that is refused at the very first request is asked again at the next tick", async () => {
    const w = await publisher();
    w.says.fails = "an error status";
    expect((await w.tick(0)).error).toBeDefined();
    expect(await served(irve, "features")).toEqual([]);
    // It is asked less and less often while it stays away, and never less than every hour.
    const asked: number[] = [];
    for (let minute = 10; minute <= 240; minute += 10) {
      await w.tick(minute);
      if (w.asked.includes("main")) asked.push(minute);
    }
    expect(asked).toEqual([10, 30, 70, 130, 190]);
    w.says.fails = undefined;
    expect((await w.tick(250)).error).toBeUndefined();
    expect(await served(irve, "features")).toHaveLength(5);
  }, 60_000);

  it("waits as long as its publisher asks for, and not for its interval", async () => {
    const { sql } = instance;
    await syncSources(sql, [irve]);
    await approveFeed(sql, irve);
    let busy = true;
    const w = await scheduledWorker(sql, irve, {
      start: Date.now() - 3600_000,
      answer: (role) =>
        busy
          ? new Response("busy", { status: 503, headers: { "retry-after": "7200" } })
          : new Response(
              fixture(
                "charging",
                `irve-${{ main: "static", tariffs: "tariffs" }[role] ?? "dynamic"}.csv`,
              ),
            ),
    });
    expect((await w.tick(0)).error).toBeDefined();
    busy = false;
    expect((await w.tick(10)).error).toContain("is to be left alone for");
    expect(w.asked).toEqual([]);
    await sql`UPDATE conditions.provider_account SET not_before = now() - interval '1 second'
               WHERE not_before IS NOT NULL`;
    expect((await w.tick(20)).error).toBeUndefined();
    expect(w.asked).toEqual(["main", "status", "tariffs"]);
  }, 60_000);
});

describe("the monthly shapes of the German coast", () => {
  /** A coastal wind warning that names its areas by code alone, as the DWD sends them. */
  const warning = buildZip([
    {
      name: "warning.xml",
      data: fixture("hazards", "dwd-coast-strong-wind-mul.xml"),
      method: 0,
    },
  ]);
  async function start(options: { volume?: string; shapes?: () => boolean } = {}) {
    return scheduledWorker(instance.sql, dwd, {
      start: Date.now() - 30 * 60_000,
      ...(options.volume ? { volume: options.volume } : {}),
      answer(role, { etag, url }) {
        if (role === "alerts") return new Response(new Uint8Array(warning));
        if (options.shapes?.() === false) return new Response("busy", { status: 503 });
        if (etag === '"shapes"') return new Response(null, { status: 304 });
        const file = url.href.includes("Kueste") ? "dwd-areas-coast.json" : "dwd-areas-lakes.json";
        return new Response(fixture("hazards", file), { headers: { etag: '"shapes"' } });
      },
    });
  }
  /** The warning with the shape that is stored of it, and whether the public sees it on a map. */
  const shown = async () => {
    const rows = await instance.sql<{ placed: boolean }[]>`
      SELECT geom IS NOT NULL AS placed FROM conditions.situation
       WHERE source_id = ${dwd.id} AND tombstoned_at IS NULL`;
    const records = await served(dwd, "situations");
    return {
      stored: rows.map(({ placed }) => placed),
      served: records.map(({ location }) => location?.geometry != null),
    };
  };
  beforeEach(async () => {
    await syncSources(instance.sql, [dwd]);
    await approveFeed(instance.sql, dwd);
  });

  it("put the warning on the map minutes after one refusal, not a month", async () => {
    let up = false;
    const w = await start({ shapes: () => up });
    await w.tick(0);
    expect((await shown()).served).not.toContain(true);
    expect(await said(dwd)).toContain("areas");
    up = true;
    expect((await w.tick(5)).error).toBeUndefined();
    expect(w.asked).toEqual(["alerts", "areas", "areas"]);
    expect(await shown()).toEqual({ stored: [true], served: [true] });
  }, 60_000);

  it("stay on the map through a restart with the process's volume", async () => {
    const volume = await mkdtemp(join(tmpdir(), "oc-shapes-"));
    onTestFinished(() => rm(volume, { recursive: true, force: true }));
    const first = await start({ volume });
    expect((await first.tick(0)).error).toBeUndefined();
    expect(await shown()).toEqual({ stored: [true], served: [true] });
    first.job.stop();

    const next = await start({ volume });
    expect((await next.tick(5)).error).toBeUndefined();
    expect(next.asked).toEqual(["alerts"]);
    expect(await shown()).toEqual({ stored: [true], served: [true] });
    next.job.stop();

    // Without it they come back within the hour, and the status says what is missing.
    const lost = await start();
    await lost.tick(10);
    expect(lost.asked).toEqual(["alerts"]);
    expect(await said(dwd)).toMatch(/areas: no retained answer .*, from /);
    expect((await lost.tick(60)).error).toBeUndefined();
    expect(lost.asked).toEqual(["alerts", "areas", "areas"]);
    expect(await shown()).toEqual({ stored: [true], served: [true] });
  }, 60_000);
});
