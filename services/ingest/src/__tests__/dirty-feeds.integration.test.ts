import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { listSituations } from "@openconditions/core";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { PermittedFeed } from "../acquisition/permit.js";
import { registerApiRoutes } from "../api/routes.js";
import { approveFeed } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { age, scheduledWorker, standing, sweepNow } from "./helpers/scheduled-worker.js";

/**
 * Ordinary publishers always send a few records nobody can use: an event without
 * a place, a sensor without a name, a charge point of a station the register
 * left out. Each is counted and left out, and says nothing of the others.
 */
const registry = productionRegistry();
const fixture = (path: string) =>
  readFileSync(new URL(`../../../../packages/${path}`, import.meta.url), "utf8");

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  for (const daysAgo of [3, 0])
    await ensureObservationPartitions(db.sql, {
      now: new Date(Date.now() - daysAgo * 86_400_000),
      classes: retentionClasses(registry),
    });
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

/** What is wrong with a publisher's answers now, and which of its records are away. */
interface World {
  /** How many records nobody can use are in every list. */
  dirt: number;
  away: ReadonlySet<number>;
}

/** What a publisher answers at an instant. */
interface Publisher {
  feed: PermittedFeed;
  /** How many of its records come and go, by their place in its list; the others stay. */
  varies: number;
  answer(role: string, at: number, world: World): string;
  /** Whether a served record is one of those that are away. */
  isAway?(id: string, world: World): boolean;
  /** What of it the public reads, as the paths of the API. */
  serves: readonly ("situations" | "features" | "offers" | "observations/latest")[];
}

const times = <T>(n: number, make: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => make(i));
const present = <T>(rows: readonly T[], { away }: World): T[] =>
  rows.filter((_, i) => !away.has(i));
const iso = (ms: number) => new Date(ms).toISOString();

/** British Columbia's road events, one of them without a place. */
function events(): Publisher {
  const { events: rows } = JSON.parse(
    fixture("roads/src/__tests__/fixtures/drivebc/events.json"),
  ) as { events: Record<string, unknown>[] };
  const local = (ms: number) =>
    new Date(ms).toLocaleString("sv", { timeZone: "America/Vancouver" }).replace(" ", "T");
  const schedule = {
    intervals: [
      `${local(Date.now() - 10 * 86_400_000).slice(0, 16)}/${local(Date.now() + 10 * 86_400_000).slice(0, 16)}`,
    ],
  };
  return {
    feed: repoFeed("ca-bc-drivebc-events"),
    varies: rows.length,
    isAway: (id, { away }) =>
      [...away].some((i) => id.endsWith(String(rows[i]!["id"]).split("/").at(-1)!)),
    answer: (_role, _at, world) =>
      JSON.stringify({
        events: [
          ...present(rows, world).map((row) => ({ ...row, schedule })),
          ...times(world.dirt, (i) => ({
            ...rows[0],
            id: `drivebc.ca/DBC-NOWHERE-${i}`,
            geography: i % 2 === 0 ? null : { type: "Point", coordinates: [] },
          })),
        ],
      }),
    serves: ["situations"],
  };
}

/** How the traffic runs on two roads of Bordeaux, and on one that is nowhere. */
function traffic(): Publisher {
  const road = (ident: string, lat: number | undefined, at: number) => ({
    type: "Feature",
    geometry:
      lat === undefined
        ? null
        : {
            type: "LineString",
            coordinates: [
              [-0.58, lat],
              [-0.57, lat + 0.01],
            ],
          },
    properties: {
      ident,
      etat: Math.floor(at / 60_000) % 2 === 0 ? "FLUIDE" : "DENSE",
      mdate: iso(at - 60_000),
    },
  });
  return {
    feed: repoFeed("fr-bordeauxmetropole-flow"),
    // A road that reported nothing once is still there, so none of them goes.
    varies: 0,
    answer: (_role, at, { dirt }) =>
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          road("one", 44.84, at),
          road("two", 44.86, at),
          ...times(dirt, (i) => road(`nowhere-${i}`, undefined, at)),
        ],
      }),
    serves: ["features", "observations/latest"],
  };
}

/** France's charge points: a register, their states and their prices, each from an endpoint of its own. */
function chargePoints(): Publisher {
  const part = (name: string) => fixture(`charging/src/__tests__/fixtures/irve-${name}.csv`);
  const [header, ...points] = part("static").trimEnd().split("\n");
  return {
    feed: repoFeed("fr-irve-charging"),
    varies: 0,
    answer(role, at, { dirt }) {
      if (role === "tariffs") return part("tariffs");
      if (role === "main") {
        // Points whose rows lost their coordinates.
        const broken = points[0]!.replaceAll(/-?\d+\.\d{4,}/g, "");
        const lost = times(dirt, (i) => broken.replace(/FRBFC(.)VDIUF1/, `FRBFC$1VDIUF9${i}`));
        return [header, ...points, ...lost].join("\n");
      }
      const seen = iso(at - 60_000);
      const states = part("dynamic")
        .replace(/2026-10-0[^,]+/g, seen)
        .trimEnd();
      const strange = times(dirt, (i) => `FRXXXENOWHERE${i},en_service,libre,${seen},,,,`);
      return [states, ...strange].join("\n");
    },
    serves: ["features", "offers", "observations/latest"],
  };
}

/** Germany's charge points, whose states come as an hourly list and the changes in between. */
function chargePointChanges(): Publisher {
  const items = (name: string) =>
    JSON.parse(fixture(`ocpi/src/__tests__/fixtures/ocpdb-${name}.json`)).items as Record<
      string,
      unknown
    >[];
  const sites = items("locations").map((site) => ({
    ...site,
    evses: (site["evses"] as object[]).map((evse) => ({ ...evse, status: "STATIC" })),
  }));
  const state = (uid: string, at: number) => ({
    uid,
    status: "AVAILABLE",
    status_last_updated: iso(at - 60_000),
  });
  const uids = ["262347503", "262347502", "262347501", "262347500", "259994189", "259994190"];
  return {
    // The requests of a simulated day do not wait for the minutes of a real one.
    feed: { ...repoFeed("de-bw-mobidata-charging"), requestLimits: undefined },
    varies: 0,
    answer(role, at, { dirt }) {
      const list: object[] =
        role === "main"
          ? [
              ...sites,
              ...times(dirt, (i) => ({ ...sites[0], id: `nowhere-${i}`, coordinates: null })),
            ]
          : role === "status"
            ? uids.map((uid) => state(uid, at))
            : role === "changes"
              ? [state(uids[Math.floor(at / 300_000) % uids.length]!, at)]
              : items(role);
      // Charge points of stations the register has no place for.
      if (role === "status" || role === "changes")
        list.push(...times(dirt, (i) => state(`nowhere-${i}`, at)));
      return JSON.stringify({ items: list, total_count: list.length });
    },
    serves: ["features", "offers", "observations/latest"],
  };
}

const publishers = { events, traffic, chargePoints, chargePointChanges };

/** A worker of a publisher's feed, and what the public reads of it. */
async function follow({ feed, answer, serves }: Publisher, start: number) {
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  const world: World & { down: (role: string) => boolean } = {
    dirt: 0,
    away: new Set<number>(),
    down: () => false,
  };
  const worker = await scheduledWorker(db.sql, feed, {
    start,
    answer(role, { now, etag }) {
      if (world.down(role)) return new Response("try again later", { status: 503 });
      const body = answer(role, now, world);
      const version = `"${createHash("sha1").update(body).digest("hex")}"`;
      return etag === version
        ? new Response(null, { status: 304 })
        : new Response(body, { headers: { etag: version } });
    },
  });
  const api = Fastify();
  onTestFinished(() => api.close());
  registerApiRoutes(api, db.sql, { registry });
  const reader = {
    execute: async (query: string, params?: unknown[]) =>
      (await db.sql.unsafe(query, params as never)) as never,
  };
  const idsOf = (records: readonly Record<string, unknown>[]) =>
    records.map(({ id }) => id as string).sort();
  const served = async () =>
    Object.fromEntries(
      await Promise.all(
        serves.map(async (path) => {
          if (path === "situations") {
            const { records } = await listSituations(reader, {
              scope: "public",
              sources: [feed.id],
              limit: 100,
            });
            return [path, idsOf(records)] as const;
          }
          const response = await api.inject(`/${path}?source=${feed.id}`);
          expect(response.statusCode, response.body).toBe(200);
          const ids = idsOf(response.json().records);
          // A reading's id names its instant: what matters is that each is there.
          return [path, path === "observations/latest" ? ids.map(() => "reading") : ids] as const;
        }),
      ),
    );
  /** One step of the simulation: time passes for the database and for the worker. */
  let last = 0;
  const poll = async (minute: number) => {
    await age(db.sql, feed.id, minute - last);
    last = minute;
    return worker.tick(minute);
  };
  return { world, served, poll };
}

describe.each(Object.entries(publishers))("%s", (_name, publisher) => {
  it.each([
    ["with a record nobody can use in every answer", 1],
    ["without one", 0],
  ])(
    "stays current for hours %s",
    async (_, dirt) => {
      const made = publisher();
      const w = await follow(made, Date.now() - 2 * 86_400_000);
      // The first answer is clean, so the source has been accepted once.
      expect((await w.poll(0)).error).toBeUndefined();
      const before = await w.served();
      for (const ids of Object.values(before)) expect(ids).not.toEqual([]);

      w.world.dirt = dirt;
      let counted = 0;
      for (let minute = 25; minute <= 250; minute += 25) {
        const polled = await w.poll(minute);
        expect(polled.error).toBeUndefined();
        counted += polled.rejected ?? 0;
        expect(await w.served()).toEqual(before);
        const { readings, records } = await standing(db.sql, made.feed.id);
        expect(Math.min(readings, records)).toBeGreaterThan(0);
        expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 0, expired: 0 });
      }
      expect(counted > 0).toBe(dirt > 0);
    },
    180_000,
  );

  it("serves what its publisher lists, through a day and a half of ordinary trouble", async () => {
    const made = publisher();
    const w = await follow(made, Date.now() - 2 * 86_400_000);
    // The same trouble at every run.
    let seed = 20270101;
    const chance = () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    await w.poll(0);
    const all = await w.served();
    const rows = Object.values(all)[0]!;
    // Three hours without an answer, long enough for everything of a quick feed to lapse.
    const outage = { from: 1200, to: 1380 };
    const quick = Object.entries(made.feed.endpoints)
      .filter(([, { cadenceSec }]) => cadenceSec <= 3600)
      .map(([role]) => role);
    let troubled = false;
    let failures = 0;
    for (let minute = 12; minute <= 36 * 60; minute += 12) {
      w.world.dirt = Math.floor(chance() * 4);
      w.world.away = new Set(times(made.varies, (i) => i).filter((i) => i > 0 && chance() < 0.25));
      const away = minute >= outage.from && minute < outage.to;
      // One endpoint fails now and then, and answers the next time.
      const failing =
        !troubled && chance() < 0.08 ? quick[Math.floor(chance() * quick.length)] : undefined;
      w.world.down = (role) => away || role === failing;
      const polled = await w.poll(minute);
      troubled = polled.error !== undefined;
      if (troubled) failures++;
      if (minute % 60 === 0) {
        const swept = await sweepNow(db.sql);
        if (!away) expect(swept, `minute ${minute}`).toMatchObject({ orphaned: 0, expired: 0 });
      }
      if (away) continue;
      if (troubled) {
        // It costs a poll, and nothing of what the last one left. So does a list as short
        // as this one of which most is gone, beside as many more that nobody can read.
        const unread = /more that nobody can read/.test(polled.error ?? "");
        expect(failing !== undefined || unread, polled.error).toBe(true);
        continue;
      }
      const expected = Object.fromEntries(
        Object.entries(all).map(([path, ids]) => [
          path,
          made.varies === 0 ? ids : rows.filter((id) => !made.isAway?.(id, w.world)),
        ]),
      );
      expect(await w.served(), `minute ${minute}`).toEqual(expected);
      const { readings, records } = await standing(db.sql, made.feed.id);
      expect(Math.min(readings, records), `minute ${minute}`).toBeGreaterThan(0);
    }
    expect(failures).toBeGreaterThan(15);
  }, 180_000);
});
