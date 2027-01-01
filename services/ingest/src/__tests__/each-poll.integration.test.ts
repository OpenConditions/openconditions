import {
  type CatalogFeed,
  emptyParseOutput,
  type FeedDefinition,
} from "@openconditions/ingest-framework";
import { buildRegistry, type Registry } from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { permittedFeed } from "./helpers/catalog.js";
import { itemStation, lastAttempt, liveItemIds, tickFor } from "./helpers/fuel-poll.js";
import { defineStubDomain } from "./helpers/stub-importers.js";

/** The requests in order, the items of one sweep by name: those are asked for at once. */
function asked(requests: readonly string[]): string[] {
  const sweep = requests.findIndex((r) => r.startsWith("detail:"));
  if (sweep < 0) return [...requests];
  return [...requests.slice(0, sweep), ...requests.slice(sweep).sort()];
}

const FORMAT = "station-details";

/** One fuel station per `detail` payload, a JSON `{ id, lon, lat }`. */
function parseDetails(feed: CatalogFeed, payloads: Readonly<Record<string, readonly Buffer[]>>) {
  const out = emptyParseOutput();
  for (const buffer of payloads["detail"] ?? []) {
    out.features.push(itemStation(buffer, feed.id, FORMAT, "2026-10-03T10:00:00Z"));
  }
  return out;
}

const testDomain = defineStubDomain({
  id: "fuel",
  products: ["fuel"],
  formats: {
    [FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: {
        sites: { required: false },
        detail: { required: true },
        status: { required: false },
      },
      parse: parseDetails,
    },
  },
});

vi.mock("../domains.js", async (importOriginal) => {
  const { withFuelDomain } = await import("./helpers/fuel-domain.js");
  return withFuelDomain(await importOriginal<typeof import("../domains.js")>(), () => testDomain);
});

vi.mock("../importers/installed.js", async () => {
  const { stubImporters } = await import("./helpers/stub-importers.js");
  return { importers: () => stubImporters(testDomain) };
});

const registry: Registry = buildRegistry(productionModules);

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date("2026-10-03T10:00:00Z"),
  });
});

afterAll(async () => {
  await db?.close();
}, 30_000);

const T0 = Date.parse("2026-10-03T10:00:00.000Z");
const DAY = 86_400_000;
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

/**
 * A feed with a daily `sites` role and a `detail` role fetched once per id in
 * the sites payload. `detail` is written first so that only the poll's own
 * ordering, not the feed's, can put the sites request ahead of it.
 */
function harness(
  operator: string,
  opts: { tolerant?: boolean; status?: boolean; sitesSec?: number; detailSec?: number } = {},
) {
  const definition: FeedDefinition = {
    operator,
    product: "fuel",
    name: "Test stations",
    format: FORMAT,
    tier: "authoritative",
    endpoints: {
      detail: {
        url: `https://example.test/${operator}/stations/{item}`,
        cadenceSec: opts.detailSec ?? 300,
        each: { role: "sites", records: "stations", field: "id" },
        ...(opts.tolerant ? { fanout: "tolerant" as const } : {}),
      },
      sites: {
        url: `https://example.test/${operator}/sites.json`,
        cadenceSec: opts.sitesSec ?? DAY / 1000,
      },
      ...(opts.status
        ? { status: { url: `https://example.test/${operator}/status.json`, cadenceSec: 300 } }
        : {}),
    },
    freshnessWindowSec: 900,
    license: "CC0-1.0",
    attribution: "Test stations",
    privacyUrl: "https://example.test/privacy",
  };
  const feed = permittedFeed(definition, {
    domain: "fuel",
    region: "de",
    file: "feeds/fuel/de.jsonc",
    maintainers: [],
  });
  const roles = createRoleState();
  const answer = { sitesFail: false, ids: ["a", "b"], failIds: [] as string[] };
  const requested: string[] = [];
  const fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.endsWith("/sites.json")) {
      requested.push("sites");
      if (answer.sitesFail) throw new Error("connect ECONNRESET");
      return new Response(JSON.stringify({ stations: answer.ids.map((id) => ({ id })) }));
    }
    if (href.endsWith("/status.json")) {
      requested.push("status");
      return new Response(JSON.stringify({ stations: [] }));
    }
    const id = href.slice(href.lastIndexOf("/") + 1);
    requested.push(`detail:${id}`);
    if (answer.failIds.includes(id)) return new Response("upstream error", { status: 503 });
    return new Response(JSON.stringify({ id, lon: 8, lat: 50 }));
  }) as typeof globalThis.fetch;
  const tick = tickFor(feed, { sql, fetch, roles, registry, at });
  const liveFeatures = () => liveItemIds(sql, feed.id);
  return { answer, requested, tick, liveFeatures, lastAttempt: () => lastAttempt(sql, feed.id) };
}

describe("poll of a feed with a per-item role", () => {
  it("fetches the source first, then one request per id of that poll's payload", async () => {
    const h = harness("each-fresh");
    const result = await h.tick(0);
    expect(result.error).toBeUndefined();
    expect(asked(h.requested)).toEqual(["sites", "detail:a", "detail:b"]);
    expect(await h.liveFeatures()).toEqual(["a", "b"]);

    // The next day both are due again: the ids come from the new sites payload.
    h.answer.ids = ["b", "c"];
    h.requested.length = 0;
    const next = await h.tick(DAY);
    expect(next.error).toBeUndefined();
    expect(asked(h.requested)).toEqual(["sites", "detail:b", "detail:c"]);
  }, 60_000);

  it("fetches the other roles before the per-item sweep, so their payloads date from the poll's start", async () => {
    // A long sweep (Digitraffic's ~800 details at 60 a minute) would otherwise
    // fetch a role of current states minutes after the time the poll is read as of.
    const h = harness("each-order", { status: true });
    const result = await h.tick(0);
    expect(result.error).toBeUndefined();
    expect(asked(h.requested)).toEqual(["sites", "status", "detail:a", "detail:b"]);
  }, 60_000);

  it("uses the held sites payload when the source is not due", async () => {
    const h = harness("each-held-notdue");
    await h.tick(0);
    h.requested.length = 0;
    // The sites changed upstream, but are not asked for again until their cadence.
    h.answer.ids = ["z"];
    const result = await h.tick(300_000);
    expect(result.error).toBeUndefined();
    expect(asked(h.requested)).toEqual(["detail:a", "detail:b"]);
  }, 60_000);

  it("reads a source more often than its per-item role without sweeping the items again", async () => {
    // Digitraffic's weather station list is read hourly for its maintenance
    // states, while the ~530 station details stay daily.
    const h = harness("each-source-often", { sitesSec: 3600, detailSec: DAY / 1000 });
    await h.tick(0);
    h.requested.length = 0;
    const result = await h.tick(3_600_000);
    expect(result.error).toBeUndefined();
    expect(h.requested).toEqual(["sites"]);
    expect(await h.liveFeatures()).toEqual(["a", "b"]);
  }, 60_000);

  it("uses the held sites payload when the source fails", async () => {
    const h = harness("each-held-failed");
    await h.tick(0);
    h.requested.length = 0;
    h.answer.sitesFail = true;
    const result = await h.tick(DAY);
    expect(result.error).toBeUndefined();
    expect(asked(h.requested)).toEqual(["sites", "detail:a", "detail:b"]);
    expect(await h.liveFeatures()).toEqual(["a", "b"]);
  }, 60_000);

  it("a tolerant role publishes the items that answered when one fails, holding none yet", async () => {
    const h = harness("each-partial-first", { tolerant: true });
    h.answer.ids = ["a", "b", "c"];
    h.answer.failIds = ["b"];
    const result = await h.tick(0);
    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe("changed");
    expect(asked(h.requested)).toEqual(["sites", "detail:a", "detail:b", "detail:c"]);
    expect(await h.liveFeatures()).toEqual(["a", "c"]);
    expect((await h.lastAttempt()).error).toMatch(/detail: 1\/3 items failed/);

    // The role answered: it is not due again before its cadence.
    h.requested.length = 0;
    await h.tick(60_000);
    expect(h.requested).toEqual([]);
  }, 60_000);

  it("a tolerant role publishes this poll's items over its held payload when one fails", async () => {
    const h = harness("each-partial-held", { tolerant: true });
    h.answer.ids = ["a", "b", "c"];
    await h.tick(0);
    expect(await h.liveFeatures()).toEqual(["a", "b", "c"]);

    h.answer.failIds = ["c"];
    h.requested.length = 0;
    const result = await h.tick(300_000);
    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe("changed");
    expect((await h.lastAttempt()).error).toMatch(/detail: 1\/3 items failed/);
    expect(asked(h.requested)).toEqual(["detail:a", "detail:b", "detail:c"]);
    // The item that failed may be there all the same, so nothing ends by its absence.
    expect(await h.liveFeatures()).toEqual(["a", "b", "c"]);

    h.requested.length = 0;
    await h.tick(360_000);
    expect(h.requested).toEqual([]);
  }, 60_000);

  it("fails the poll when the source has neither a fresh nor a held payload", async () => {
    const h = harness("each-none");
    h.answer.sitesFail = true;
    const result = await h.tick(0);
    expect(result.error).toMatch(/no sites payload/);
    expect(h.requested).toEqual(["sites"]);
    expect(await h.liveFeatures()).toEqual([]);
    const attempt = await h.lastAttempt();
    expect(attempt.outcome).toBe("failed");
    expect(attempt.error).toMatch(/no sites payload/);
  }, 60_000);
});
