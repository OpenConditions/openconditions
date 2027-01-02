import type {
  CatalogFeed,
  FeedDefinition,
  FeedEndpoint,
  HeldPayload,
  LookupFn,
  ParseContext,
  ParseOutput,
  StatusIndex,
  StatusOutput,
  StatusSubject,
} from "@openconditions/ingest-framework";
import { buildRegistry, type Registry } from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  sweepRecords,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NoRoom } from "../capacity/guard.js";
import { atOneInterval, type FeedSettings, withSettings } from "../instance/configuration.js";
import { createRoleState } from "../pipeline/run.js";
import { rawTierFor } from "../raw/tiers.js";
import { runSource } from "./helpers/authority.js";
import { permittedFeed } from "./helpers/catalog.js";
import { acceptedAt } from "./helpers/endpoint-account.js";
import { lastAttempt, tickFor } from "./helpers/fuel-poll.js";
import { fuelStations } from "./helpers/fuel-stations.js";
import { readCompiled } from "./helpers/importers.js";
import { defineStubDomain } from "./helpers/stub-importers.js";

type Rec = Record<string, unknown>;

const FORMAT = "station-list";

/** A JSON list of `{ id, lon, lat, e5 }` stations as fuel stations with one price each. */
function parseStations(feed: CatalogFeed, payloads: Readonly<Record<string, readonly Buffer[]>>) {
  return stationsAt(feed, payloads, "2026-10-03T10:00:00Z");
}

/** The stations of a `main` payload, their prices read at `fetchedAt`. */
function stationsAt(
  feed: CatalogFeed,
  payloads: Readonly<Record<string, readonly Buffer[]>>,
  fetchedAt: string,
) {
  return fuelStations(feed, payloads, { format: feed.format, fetchedAt, productsComplete: true });
}

const TWO_ROLE_FORMAT = "station-sites-status";
/** Sites, and an optional status role (Slovenia's shape). */
const OPTIONAL_STATUS_FORMAT = "station-sites-optional-status";
/** Sites, and an optional status role whose answers hold only the latest changes. */
const CHANGES_FORMAT = "station-sites-changes";

/**
 * A daily `sites` payload (a JSON list of `{ id, lon, lat }`) and a 5-minute
 * `status` payload (a JSON object of price by station id), joined into the
 * stations the single-role parser reads.
 */
function parseSitesAndStatus(
  feed: CatalogFeed,
  payloads: Readonly<Record<string, readonly Buffer[]>>,
) {
  return joinedAt(feed, payloads, "2026-10-03T10:00:00Z");
}

function joinedAt(
  feed: CatalogFeed,
  payloads: Readonly<Record<string, readonly Buffer[]>>,
  readAt: string,
) {
  const sites = (payloads["sites"] ?? []).flatMap(
    (b) => JSON.parse(b.toString("utf8")) as { id: string; lon: number; lat: number }[],
  );
  const prices = Object.assign(
    {},
    ...(payloads["status"] ?? []).map((b) => JSON.parse(b.toString("utf8")) as object),
  ) as Record<string, string>;
  const joined = sites.map((s) => ({ ...s, e5: prices[s.id] ?? "1.999" }));
  return stationsAt(feed, { main: [Buffer.from(JSON.stringify(joined))] }, readAt);
}

/** As {@link TWO_ROLE_FORMAT}, its states without a time of their own: they are as of the poll. */
const DATED_FORMAT = "station-sites-status-dated";
const parseDated = vi.fn(
  (feed: CatalogFeed, payloads: Readonly<Record<string, readonly Buffer[]>>, ctx: ParseContext) =>
    joinedAt(feed, payloads, ctx.fetchedAt),
);

/** Sites, and a status role read alone through `parseStatus` when the sites are not due. */
const LIVE_FORMAT = "station-sites-live";
/** As {@link LIVE_FORMAT}, each status answer listing every state there is. */
const LIVE_LIST_FORMAT = "station-sites-live-list";
/** As {@link LIVE_LIST_FORMAT}, with a role of the changes since the last list. */
const LIVE_LIST_CHANGES_FORMAT = "station-sites-live-list-changes";
/** As {@link LIVE_FORMAT}, its status answers holding only the latest changes. */
const LIVE_CHANGES_FORMAT = "station-sites-live-changes";

/** The full parse of a live format: the joined stations, and an index of their ids. */
const parseLive = vi.fn(
  (feed: CatalogFeed, payloads: Readonly<Record<string, readonly Buffer[]>>): ParseOutput => {
    const out = parseSitesAndStatus(feed, payloads);
    const index = new Map<string, StatusSubject[]>();
    for (const draft of out.features) {
      const stationId = String((draft["provenance"] as { recordId: string }).recordId);
      index.set(stationId, [{ stationId }]);
    }
    return { ...out, statusIndex: index };
  },
);

/** The readings the full parse gives the stations a status answer names; others are rejected. */
const parseLiveStatus = vi.fn(
  (
    feed: CatalogFeed,
    payloads: Readonly<Record<string, readonly Buffer[]>>,
    ctx: ParseContext,
    index: StatusIndex,
  ): StatusOutput => {
    const prices = Object.assign(
      {},
      ...[...(payloads["status"] ?? []), ...(payloads["changes"] ?? [])].map(
        (b) => JSON.parse(b.toString("utf8")) as object,
      ),
    ) as Record<string, string>;
    const known = Object.keys(prices).filter((id) => index.has(id));
    const lonLat = new Map(
      [...index.keys()].map((id, i) => [id, { lon: 8 + i / 100, lat: 50 }] as const),
    );
    // A status answer carries no time: its readings are as of the fetch.
    const out = stationsAt(
      feed,
      {
        main: [
          Buffer.from(
            JSON.stringify(known.map((id) => ({ id, ...lonLat.get(id), e5: prices[id] }))),
          ),
        ],
      },
      ctx.fetchedAt,
    );
    return {
      observations: out.observations,
      rejected: Object.keys(prices).length - known.length,
    };
  },
);

const testDomain = defineStubDomain({
  id: "fuel",
  products: ["fuel"],
  formats: {
    [FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: { main: { required: true } },
      parse: parseStations,
    },
    [TWO_ROLE_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: { sites: { required: true }, status: { required: true } },
      parse: parseSitesAndStatus,
    },
    [DATED_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: { sites: { required: true }, status: { required: true } },
      parse: parseDated,
    },
    [OPTIONAL_STATUS_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: { sites: { required: true }, status: { required: false } },
      parse: parseSitesAndStatus,
    },
    [CHANGES_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: {
        sites: { required: true },
        status: { required: false, accumulatesSince: "sites", changesWindowSec: 600 },
      },
      parse: parseSitesAndStatus,
    },
    [LIVE_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: { sites: { required: true }, status: { required: false, status: true } },
      parse: parseLive,
      parseStatus: parseLiveStatus,
    },
    [LIVE_LIST_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: {
        sites: { required: true },
        status: { required: false, status: true, states: "whole" },
      },
      parse: parseLive,
      parseStatus: parseLiveStatus,
    },
    [LIVE_LIST_CHANGES_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: {
        sites: { required: true },
        status: { required: false, status: true, states: "whole" },
        changes: { required: false, status: true, accumulatesSince: "status" },
      },
      parse: parseLive,
      parseStatus: parseLiveStatus,
    },
    [LIVE_CHANGES_FORMAT]: {
      kind: "features",
      products: ["fuel"],
      roles: {
        sites: { required: true },
        status: {
          required: false,
          status: true,
          accumulatesSince: "sites",
          changesWindowSec: 600,
        },
      },
      parse: parseLive,
      parseStatus: parseLiveStatus,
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

/** A feed of its own (id, source rows and URL), so no test depends on another's state. */
function feedNamed(
  operator: string,
  format = FORMAT,
  endpoints: FeedDefinition["endpoints"] = {
    main: { url: `https://example.test/${operator}.json`, cadenceSec: 300 },
  },
): CatalogFeed {
  const definition: FeedDefinition = {
    operator,
    product: "fuel",
    name: "Test stations",
    format,
    tier: "authoritative",
    endpoints,
    freshnessWindowSec: 900,
    license: "CC0-1.0",
    attribution: "Test stations",
    privacyUrl: "https://example.test/privacy",
  };
  return permittedFeed(definition, {
    domain: "fuel",
    region: "de",
    file: "feeds/fuel/de.jsonc",
    maintainers: [],
  });
}

/** A feed with a daily `sites` endpoint and a 5-minute `status` endpoint. */
function sitesAndStatusFeed(
  operator: string,
  format = TWO_ROLE_FORMAT,
  status: Partial<FeedEndpoint> = {},
): CatalogFeed {
  return feedNamed(operator, format, {
    sites: { url: `https://example.test/${operator}/sites.json`, cadenceSec: 86_400 },
    status: { url: `https://example.test/${operator}/status.json`, cadenceSec: 300, ...status },
  });
}

const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

const stations = (...ids: string[]) =>
  JSON.stringify(
    ids.map((id, i) => ({ id, lon: 8 + i / 100, lat: 50 + i / 100, e5: `1.${700 + i}` })),
  );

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

afterEach(() => {
  vi.unstubAllEnvs();
});

/** One test's feed with its polling double and the reads that pin its stored state. */
function harness(name: string) {
  const feed = feedNamed(name);
  const requests: { ifNoneMatch: string | null; status: number }[] = [];
  const poll = (body: string, opts: { etag?: string; notModifiedFor?: string } = {}) =>
    runSource(feed, {
      sql,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const ifNoneMatch = new Headers(init?.headers).get("If-None-Match");
        if (opts.notModifiedFor !== undefined && ifNoneMatch === opts.notModifiedFor) {
          requests.push({ ifNoneMatch, status: 304 });
          return new Response(null, { status: 304 });
        }
        requests.push({ ifNoneMatch, status: 200 });
        return new Response(body, opts.etag ? { headers: { etag: opts.etag } } : {});
      }) as typeof fetch,
      now: () => "2026-10-03T10:00:00Z",
      lookup: fakeLookup,
      model: { registry, instanceId: "test.local" },
    });
  const live = async (table: "feature" | "offer"): Promise<string[]> => {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM ${sql("conditions." + table)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`;
    return rows.map((r) => r.id);
  };
  const readings = async (): Promise<number> => {
    const [row] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.observation_latest WHERE source_id = ${feed.id}`;
    return row!.n;
  };
  const status = async () => {
    const [row] = await sql<
      { last_outcome: string; last_error: string | null; last_row_count: number }[]
    >`SELECT last_outcome, last_error, last_row_count FROM conditions.source_status
       WHERE source = ${feed.id}`;
    return row!;
  };
  return {
    feed,
    requests,
    poll,
    live,
    readings,
    status,
    lastAttempt: () => lastAttempt(sql, feed.id),
  };
}

describe("features poll", () => {
  it("a features poll publishes features, readings and offers and withdraws a vanished feature", async () => {
    const h = harness("publish");
    const first = await h.poll(stations("a", "b", "c"));
    expect(first.error).toBeUndefined();
    expect(first.outcome).toBe("changed");
    expect(first.activeEvents).toBe(3);
    expect(await h.live("feature")).toHaveLength(3);
    expect(await h.live("offer")).toHaveLength(3);
    expect(await h.readings()).toBe(3);

    const [stamped] = await sql<{ record: Rec }[]>`
      SELECT record FROM conditions.feature WHERE id = ${`oc:feature:${h.feed.id}:a`}`;
    expect((stamped!.record["provenance"] as Rec)["attribution"]).toMatchObject({
      provider: "Test stations",
      license: "CC0-1.0",
    });
    const [offer] = await sql<{ record: Rec }[]>`
      SELECT record FROM conditions.offer WHERE id = ${`oc:offer:${h.feed.id}:a`}`;
    expect((offer!.record["provenance"] as Rec)["attribution"]).toMatchObject({
      provider: "Test stations",
    });
    expect((await h.status()).last_row_count).toBe(3);

    const second = await h.poll(stations("a", "b"));
    expect(second.error).toBeUndefined();
    expect(second.deleted).toBeGreaterThan(0);
    expect(await h.live("feature")).toEqual([
      `oc:feature:${h.feed.id}:a`,
      `oc:feature:${h.feed.id}:b`,
    ]);
    expect(await h.live("offer")).toHaveLength(2);
  }, 60_000);

  it("a features poll that parses no features from a non-empty payload keeps the last publication", async () => {
    const h = harness("zero");
    await h.poll(stations("a", "b"), { etag: '"good"' });
    const result = await h.poll("[]\n", { etag: '"bad"' });
    expect(result.error).toMatch(/produced zero features/);
    expect(result.outcome).toBe("failed");
    expect(result.count).toBe(0);
    expect(await h.live("feature")).toHaveLength(2);
    expect(await h.live("offer")).toHaveLength(2);

    const status = await h.status();
    expect(status.last_outcome).toBe("failed");
    expect(status.last_error).toMatch(/produced zero features/);
    expect(status.last_row_count).toBe(2);
    const attempt = await h.lastAttempt();
    expect(attempt.outcome).toBe("failed");
    expect(attempt.error).toMatch(/produced zero features/);

    // The rejected payload's validator was not accepted: a server answering 304
    // to it is never asked, and the next poll refetches and parses afresh.
    const retry = await h.poll(stations("a", "b"), { etag: '"good"', notModifiedFor: '"bad"' });
    expect(retry.error).toBeUndefined();
    expect(retry.outcome).not.toBe("validated_unchanged");
    expect(h.requests.at(-1)).toEqual({ ifNoneMatch: '"good"', status: 200 });
  }, 60_000);

  it("a features poll that shrinks past the tripwire keeps the last publication", async () => {
    vi.stubEnv("OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO", "0.5");
    const h = harness("shrink");
    await h.poll(stations("a", "b", "c", "d"), { etag: '"good"' });
    const result = await h.poll(stations("a"), { etag: '"shrunk"' });
    expect(result.error).toMatch(/shrank from 4 to 1/);
    expect(await h.live("feature")).toHaveLength(4);

    const status = await h.status();
    expect(status.last_outcome).toBe("failed");
    expect(status.last_error).toMatch(/shrank from 4 to 1/);
    expect(status.last_row_count).toBe(4);
    const attempt = await h.lastAttempt();
    expect(attempt.outcome).toBe("failed");
    expect(attempt.error).toMatch(/shrank from 4 to 1/);

    const retry = await h.poll(stations("a", "b", "c", "d"), {
      etag: '"good"',
      notModifiedFor: '"shrunk"',
    });
    expect(retry.error).toBeUndefined();
    expect(retry.outcome).not.toBe("validated_unchanged");
    expect(h.requests.at(-1)).toEqual({ ifNoneMatch: '"good"', status: 200 });
  }, 60_000);
});

/** Each station's price, by station id. */
const latestPrices = async (source: string) =>
  Object.fromEntries(
    (
      await sql<{ station: string; price: string }[]>`
            SELECT split_part(feature_id, ':', 4) AS station,
                   reading->'result'->>'amount' AS price
              FROM conditions.observation_latest WHERE source_id = ${source}`
    ).map((r) => [r.station, r.price]),
  );

describe("features poll with a slow endpoint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const T0 = Date.parse("2026-10-03T10:00:00.000Z");
  const DAY = 86_400_000;
  const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

  /** A sites + status feed whose endpoints each answer, or fail, as the test sets. */
  function sitesHarness(
    name: string,
    format = TWO_ROLE_FORMAT,
    status: Partial<FeedEndpoint> = {},
  ) {
    const feed = sitesAndStatusFeed(name, format, status);
    const roles = createRoleState();
    const answer = {
      sitesFails: false,
      statusFails: false,
      ids: ["a", "b"],
      price: "1.700",
      /** The status answer; every station at `price` when unset. */
      status: undefined as Record<string, string> | undefined,
      /** The sites answer 304 to a request that names their ETag. */
      sitesUnchanged: false,
      /** How many 304s the sites answered. */
      notModified: 0,
      /** The bytes the instance has room for. */
      room: Number.POSITIVE_INFINITY,
    };
    const requested: string[] = [];
    /** Each status request's URL, query included. */
    const statusUrls: string[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      requested.push(href.endsWith("/sites.json") ? "sites" : "status");
      if (!href.endsWith("/sites.json")) statusUrls.push(href);
      if (href.endsWith("/sites.json")) {
        if (answer.sitesFails) throw new Error("connect ECONNRESET");
        if (answer.sitesUnchanged && new Headers(init?.headers).get("if-none-match") === '"s1"') {
          answer.notModified++;
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify(answer.ids.map((id, i) => ({ id, lon: 8 + i / 100, lat: 50 }))),
          { headers: { etag: '"s1"' } },
        );
      }
      if (answer.statusFails) throw new Error("connect ETIMEDOUT");
      return new Response(
        JSON.stringify(
          answer.status ?? Object.fromEntries(answer.ids.map((id) => [id, answer.price])),
        ),
      );
    }) as typeof globalThis.fetch;
    const room = async ({ bytes }: { bytes: number }) => {
      if (bytes > answer.room)
        throw new NoRoom("no_room", "held: the database has not that much room", bytes);
    };
    const tick = tickFor(feed, { sql, fetch, roles, room, registry, at });
    const liveFeatures = async () =>
      (
        await sql<{ id: string }[]>`
          SELECT id FROM conditions.feature
           WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
      ).map((r) => r.id);
    const prices = async () =>
      (
        await sql<{ price: string }[]>`
          SELECT DISTINCT reading->'result'->>'amount' AS price
            FROM conditions.observation_latest WHERE source_id = ${feed.id}`
      ).map((r) => r.price);
    return {
      feed,
      roles,
      answer,
      requested,
      statusUrls,
      tick,
      liveFeatures,
      prices,
      priceOf: () => latestPrices(feed.id),
      lastAttempt: () => lastAttempt(sql, feed.id),
    };
  }

  it("an optional role that fails with nothing held leaves the poll to publish without it", async () => {
    const h = sitesHarness("optional-status", CHANGES_FORMAT);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.answer.statusFails = true;
    const result = await h.tick(0);
    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe("changed");
    expect(await h.liveFeatures()).toHaveLength(2);
    expect(await h.prices()).toEqual(["1.999"]);
    expect((await h.lastAttempt()).error).toMatch(/^status: .*ETIMEDOUT.* \(left out\)$/);
    // The role stays due: the next tick asks for it again.
    h.answer.statusFails = false;
    h.requested.length = 0;
    await h.tick(300_000);
    expect(h.requested).toEqual(["status"]);
    expect(await h.prices()).toEqual(["1.700"]);
  }, 60_000);

  it("a daily snapshot's sites outlive an hour of failing status polls, not an overdue snapshot", async () => {
    const h = sitesHarness("snapshot-age", OPTIONAL_STATUS_FORMAT);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sweep = (offsetMs: number) =>
      sweepRecords(sql, {
        registry,
        instanceId: "test.local",
        now: at(offsetMs),
        historyDays: 90,
      });
    await h.tick(0);
    // The database dates a poll's acceptance by its own clock; the sweeps here go by the test's.
    await acceptedAt(sql, h.feed.id, (await lastAttempt(sql, h.feed.id)).id, at(0));
    // The status endpoint fails for two hours: no poll succeeds.
    h.answer.statusFails = true;
    for (let t = 300_000; t <= 7_200_000; t += 300_000) await h.tick(t);
    await sweep(7_200_000);
    expect(await h.liveFeatures()).toHaveLength(2);
    // Twice the cadence of the snapshot, and the twenty minutes it may come late: it is overdue.
    await sweep(2 * DAY + 1_260_000);
    expect(await h.liveFeatures()).toEqual([]);
  }, 120_000);

  it("a status outage of several windows refetches the snapshot once per window; a 304 snapshot still starts anew", async () => {
    const h = sitesHarness("changes-outage", CHANGES_FORMAT);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.answer.status = { a: "1.800" };
    await h.tick(0);
    // An hour of failing status answers, a tick every five minutes.
    h.answer.statusFails = true;
    const refetched: number[] = [];
    for (let t = 300_000; t <= 3_600_000; t += 300_000) {
      h.requested.length = 0;
      await h.tick(t);
      if (h.requested.includes("sites")) refetched.push(t / 60_000);
    }
    // The ten-minute window passes, the snapshot is due on the next tick,
    // and the window counts again from that refetch.
    expect(refetched).toEqual([20, 40, 60]);

    // One answer comes, then the status fails again until the snapshot is
    // due. It answers 304: the held sites stay, and the change held from
    // before it is dropped all the same.
    h.answer.statusFails = false;
    h.answer.status = { a: "1.880" };
    await h.tick(3_900_000);
    h.answer.statusFails = true;
    h.answer.sitesUnchanged = true;
    for (const t of [4_200_000, 4_500_000, 4_800_000, 5_100_000]) await h.tick(t);
    expect(h.answer.notModified).toBe(1);
    h.answer.statusFails = false;
    h.answer.status = { b: "1.950" };
    h.requested.length = 0;
    await h.tick(5_400_000);
    expect(h.requested).toEqual(["status"]);
    expect(await h.liveFeatures()).toHaveLength(2);
    expect(await h.priceOf()).toEqual({ a: "1.999", b: "1.950" });
  }, 120_000);

  it("a role of changes is read with every answer since its snapshot; a gap refetches the snapshot", async () => {
    const h = sitesHarness("changes", CHANGES_FORMAT);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.answer.status = { a: "1.800" };
    await h.tick(0);
    expect(await h.priceOf()).toEqual({ a: "1.800", b: "1.999" });

    // Only b changed since: a keeps the change the first answer held.
    h.answer.status = { b: "1.900" };
    await h.tick(300_000);
    expect(await h.priceOf()).toEqual({ a: "1.800", b: "1.900" });

    // A new snapshot starts the changes afresh.
    h.answer.status = {};
    h.requested.length = 0;
    await h.tick(DAY);
    expect(h.requested).toEqual(["sites", "status"]);
    expect(await h.priceOf()).toEqual({ a: "1.999", b: "1.999" });

    // One failed answer within the publisher's ten-minute window loses
    // nothing: the next answer still holds those changes.
    h.answer.status = { a: "1.850" };
    await h.tick(DAY + 300_000);
    h.answer.statusFails = true;
    await h.tick(DAY + 600_000);
    h.answer.statusFails = false;
    h.answer.status = { b: "1.950" };
    h.requested.length = 0;
    await h.tick(DAY + 900_000);
    expect(h.requested).toEqual(["status"]);
    expect(await h.priceOf()).toEqual({ a: "1.850", b: "1.950" });

    // Failing past the window is a gap: the snapshot is fetched again, and
    // the changes held from before it are dropped even while status fails.
    h.answer.statusFails = true;
    for (const t of [1_200_000, 1_500_000, 1_800_000]) await h.tick(DAY + t);
    h.requested.length = 0;
    await h.tick(DAY + 2_100_000);
    expect(h.requested).toEqual(["sites", "status"]);
    expect(await h.priceOf()).toEqual({ a: "1.999", b: "1.999" });
  }, 60_000);

  it("a role of changes that asks since its last answer misses none however long it fails", async () => {
    const h = sitesHarness("changes-since", CHANGES_FORMAT, {
      changesSince: { param: "since" },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const asked = () => new URL(h.statusUrls.at(-1)!).searchParams.get("since");
    // The first poll fetches the snapshot too: its changes are asked from
    // this poll, less a minute.
    h.answer.status = { a: "1.800" };
    await h.tick(0);
    expect(asked()).toBe("2026-10-03T09:59:00Z");
    await h.tick(300_000);
    expect(asked()).toBe("2026-10-03T09:59:00Z");
    h.answer.status = { b: "1.900" };
    await h.tick(600_000);
    expect(asked()).toBe("2026-10-03T10:04:00Z");
    expect(await h.priceOf()).toEqual({ a: "1.800", b: "1.900" });

    // Failing for an hour, past the role's ten-minute window: no snapshot
    // is fetched again, and the next answer is asked from the last one.
    h.answer.statusFails = true;
    h.requested.length = 0;
    for (let t = 900_000; t <= 4_500_000; t += 300_000) await h.tick(t);
    expect(h.requested.length).toBeGreaterThan(0);
    expect(h.requested.every((role) => role === "status")).toBe(true);
    h.answer.statusFails = false;
    h.answer.status = { a: "1.850" };
    await h.tick(4_800_000);
    expect(asked()).toBe("2026-10-03T10:09:00Z");
    expect(await h.priceOf()).toEqual({ a: "1.850", b: "1.900" });
  }, 120_000);

  it("a failing sites endpoint with a held payload still publishes fresh status readings", async () => {
    const h = sitesHarness("held-sites");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await h.tick(0)).error).toBeUndefined();
    expect(await h.prices()).toEqual(["1.700"]);

    const [base] = await sql<{ finished: Date }[]>`
      SELECT accepted_at AS finished FROM conditions.source_endpoint
       WHERE source_id = ${h.feed.id} AND role = 'sites'`;
    h.answer.sitesFails = true;
    h.answer.price = "1.800";
    h.requested.length = 0;
    const result = await h.tick(DAY);

    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe("changed");
    expect(h.requested).toEqual(["sites", "status"]);
    expect(await h.liveFeatures()).toEqual([
      `oc:feature:${h.feed.id}:a`,
      `oc:feature:${h.feed.id}:b`,
    ]);
    expect(await h.prices()).toEqual(["1.800"]);
    expect(h.roles.lastFetchedAt).toEqual({ sites: T0, status: T0 + DAY });
    // The poll speaks for what answered: the catalogue it used is a day old, and stands no longer for it.
    const [carried] = await sql<{ records: Date; offers: Date }[]>`
      SELECT records_until AS records, offers_until AS offers
        FROM conditions.source_evidence WHERE source = ${h.feed.id}`;
    expect(carried?.records.getTime()).toBe(base!.finished.getTime() + 2 * DAY + 20 * 60_000);
    expect((await h.lastAttempt()).error).toMatch(/^sites: .*ECONNRESET.* \(held payload used\)$/);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toContainEqual({ feed: h.feed.id, role: "sites" });

    // Still failing on the next tick: it publishes again, and does not warn again.
    h.answer.price = "1.900";
    expect((await h.tick(DAY + 300_000)).error).toBeUndefined();
    expect(await h.prices()).toEqual(["1.900"]);
    expect(warn).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("a poll whose every fetched role fell back to its held payload is no network success", async () => {
    const h = sitesHarness("all-held");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const freshness = async () => {
      const [row] = await sql<
        { freshness_deadline: Date; last_network_success_at: Date; last_outcome: string }[]
      >`
        SELECT freshness_deadline, last_network_success_at, last_outcome
          FROM conditions.source_status WHERE source = ${h.feed.id}`;
      return row!;
    };
    await h.tick(0);
    const before = await freshness();

    h.answer.sitesFails = true;
    h.answer.statusFails = true;
    const result = await h.tick(DAY);

    expect(result.outcome).not.toBe("validated_unchanged");
    const after = await freshness();
    expect(after.freshness_deadline).toEqual(before.freshness_deadline);
    expect(after.last_network_success_at).toEqual(before.last_network_success_at);
    expect(after.last_outcome).toBe("failed");
    expect((await h.lastAttempt()).error).toMatch(/sites: .*ECONNRESET.*status: .*ETIMEDOUT/);
    // The features stay as published.
    expect(await h.liveFeatures()).toHaveLength(2);
  }, 60_000);

  it("a failing sites endpoint with nothing held fails the poll", async () => {
    const h = sitesHarness("nothing-held");
    h.answer.sitesFails = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await h.tick(0);
    expect(result.error).toMatch(/ECONNRESET/);
    expect(result.count).toBe(0);
    expect(await h.liveFeatures()).toEqual([]);
    expect((await h.lastAttempt()).outcome).toBe("failed");
    expect(h.roles.lastFetchedAt).toEqual({});
  }, 60_000);

  it("a poll that fails after fetching a role leaves that role due, its answer not kept", async () => {
    const h = sitesHarness("aborted");
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The sites answer, then the status fails with nothing held: the poll
    // fails, and the sites' answer goes with it.
    h.answer.statusFails = true;
    expect((await h.tick(0)).error).toMatch(/ETIMEDOUT/);
    expect(h.roles.lastFetchedAt).toEqual({});

    h.answer.statusFails = false;
    h.requested.length = 0;
    expect((await h.tick(300_000)).error).toBeUndefined();
    expect(h.requested).toEqual(["sites", "status"]);
    expect(await h.liveFeatures()).toHaveLength(2);
    expect(await h.prices()).toEqual(["1.700"]);
  }, 60_000);

  it("what there was no room to decode stays due, and is fetched again once there is", async () => {
    const h = sitesHarness("no-room");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await h.tick(0);
    h.answer.ids = ["a", "b", "c"];
    h.answer.room = 10;
    expect(await h.tick(DAY)).toMatchObject({
      outcome: "held",
      held: { bytes: expect.any(Number), reason: "no_room" },
    });
    expect(h.roles.lastFetchedAt).toEqual({ sites: T0, status: T0 });
    expect(await h.lastAttempt()).toMatchObject({
      outcome: "held",
      error: "held: the database has not that much room",
    });
    expect(await h.liveFeatures()).toHaveLength(2);

    h.answer.room = Number.POSITIVE_INFINITY;
    h.requested.length = 0;
    expect((await h.tick(DAY + 300_000)).error).toBeUndefined();
    expect(h.requested).toEqual(["sites", "status"]);
    expect(await h.liveFeatures()).toHaveLength(3);
  }, 60_000);

  it("the failed role is retried on the next tick", async () => {
    const h = sitesHarness("retried");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await h.tick(0);
    h.answer.sitesFails = true;
    await h.tick(DAY);

    h.answer.sitesFails = false;
    h.answer.ids = ["a", "b", "c"];
    h.requested.length = 0;
    const result = await h.tick(DAY + 300_000);

    expect(result.error).toBeUndefined();
    expect(h.requested).toEqual(["sites", "status"]);
    expect(await h.liveFeatures()).toHaveLength(3);
    expect(h.roles.lastFetchedAt).toEqual({
      sites: T0 + DAY + 300_000,
      status: T0 + DAY + 300_000,
    });
    expect((await h.lastAttempt()).error).toBeNull();

    // A later outage warns afresh.
    h.answer.sitesFails = true;
    await h.tick(2 * DAY + 600_000);
    expect(warn).toHaveBeenCalledTimes(2);
  }, 60_000);
});

describe("what a poll goes on from, and what it confirms", () => {
  const T0 = Date.parse("2026-10-03T10:00:00.000Z");
  const DAY = 86_400_000;
  const TICK = 300_000;
  const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

  afterEach(() => {
    parseDated.mockClear();
    vi.restoreAllMocks();
  });

  /** A daily register with a validator for each version of it, and states every five minutes. */
  function publisher(name: string, over: Partial<CatalogFeed> = {}, format = DATED_FORMAT) {
    const feed = { ...sitesAndStatusFeed(name, format), ...over } as CatalogFeed;
    const roles = createRoleState();
    const says = {
      version: "a",
      statusFails: false,
      price: "1.700",
      /** The validator of its states, where it gives one. */
      states: undefined as string | undefined,
    };
    /** Each version of the register: the ids it lists, or something nobody can read. */
    const versions: Record<string, string[] | "broken"> = {
      a: ["one", "two"],
      b: "broken",
      c: ["one", "two", "three"],
    };
    /** The validator each request for the register named, and what it was answered. */
    const asked: [validator: string | null, status: number][] = [];
    /** The same of each request for the states. */
    const askedStates: (string | null)[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const validator = new Headers(init?.headers).get("if-none-match");
      if (!String(url).endsWith("/sites.json")) {
        if (says.statusFails) throw new Error("connect ETIMEDOUT");
        askedStates.push(validator);
        if (validator !== null && validator === says.states)
          return new Response(null, { status: 304 });
        return new Response(
          JSON.stringify({ one: says.price, two: says.price, three: says.price }),
          { headers: says.states === undefined ? {} : { etag: says.states } },
        );
      }
      const etag = `"${says.version}"`;
      asked.push([validator, validator === etag ? 304 : 200]);
      if (validator === etag) return new Response(null, { status: 304 });
      const ids = versions[says.version]!;
      const body =
        ids === "broken"
          ? "<html>"
          : JSON.stringify(ids.map((id, i) => ({ id, lon: 8 + i / 100, lat: 50 })));
      return new Response(body, { headers: { etag } });
    }) as typeof globalThis.fetch;
    const tick = tickFor(feed, { sql, fetch, roles, registry, at });
    const status = async () =>
      (
        await sql`
          SELECT s.last_success_at, s.freshness_deadline, e.accepted_at, e.accepted_attempt,
                 s.last_network_success_at, s.last_outcome, s.consecutive_failures, s.last_error
            FROM conditions.source_status s
            JOIN conditions.source_endpoint e ON e.source_id = s.source AND e.confirms
           WHERE s.source = ${feed.id}`
      )[0]!;
    const readings = async () =>
      (
        await sql<{ price: string; at: string }[]>`
          SELECT DISTINCT reading->'result'->>'amount' AS price,
                 reading #>> '{phenomenonTime,instant}' AS at
            FROM conditions.observation_latest WHERE source_id = ${feed.id}`
      ).map((r) => [r.price, r.at]);
    const sites = async () =>
      (
        await sql`SELECT 1 FROM conditions.feature
                   WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
      ).length;
    return { feed, roles, says, versions, asked, askedStates, tick, status, readings, sites };
  }

  /** What confirms the states: none of it moves while nobody heard of them. */
  const confirmation = (row: postgres.Row) => [
    row["last_success_at"],
    row["freshness_deadline"],
    row["accepted_at"],
    row["accepted_attempt"],
  ];

  it("is not confirmed by an unchanged answer of which not one state could be stored", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = publisher("refused-states");
    const ends = async () =>
      (
        await sql<{ readings: Date; records: Date }[]>`
          SELECT readings_until AS readings, records_until AS records
            FROM conditions.source_evidence WHERE source = ${p.feed.id}`
      )[0]!;
    p.says.states = '"good"';
    expect((await p.tick(0)).error).toBeUndefined();
    const [before, stood] = [await p.status(), await ends()];

    // A new register comes with states that are no prices. It is taken, and they are not.
    Object.assign(p.says, { version: "c", states: '"bad"', price: "closed" });
    expect(await p.tick(DAY)).toMatchObject({ outcome: "changed" });
    expect(await p.sites()).toBe(3);
    expect((await p.status())["last_error"]).toMatch(
      /^every observation of the answer was refused/,
    );
    // The publisher would say now that nothing has changed. It is asked for all of it instead.
    p.askedStates.length = 0;
    await p.tick(DAY + TICK);
    expect(p.askedStates).toEqual([null]);
    expect(confirmation(await p.status())).toEqual(confirmation(before));
    const after = await ends();
    expect(after.readings).toEqual(stood.readings);
    expect(after.records.getTime()).toBeGreaterThan(stood.records.getTime());

    Object.assign(p.says, { states: '"again"', price: "1.900" });
    expect((await p.tick(DAY + 2 * TICK)).error).toBeUndefined();
    expect((await ends()).readings.getTime()).toBeGreaterThan(stood.readings.getTime());
    expect(confirmation(await p.status())).not.toEqual(confirmation(before));
    await p.tick(DAY + 3 * TICK);
    expect(p.askedStates.at(-1)).toBe('"again"');
  }, 60_000);

  it("reads the register its validator speaks of, whatever came after it and failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = publisher("validator-pair");
    expect((await p.tick(0)).error).toBeUndefined();
    p.says.version = "b";
    expect((await p.tick(DAY)).error).toBeDefined();
    // The publisher takes it back: what stood before stands again, by its own validator.
    p.says.version = "a";
    p.says.price = "1.800";
    const again = await p.tick(2 * DAY);
    expect(p.asked).toEqual([
      [null, 200],
      ['"a"', 200],
      ['"a"', 304],
    ]);
    expect(again.error).toBeUndefined();
    expect(await p.readings()).toEqual([["1.800", at(2 * DAY)]]);
    expect(await p.sites()).toBe(2);
    expect(p.roles.unaccepted).toEqual({});
  }, 60_000);

  it("tries a register that failed again without asking for it, and then goes on with the last good one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = publisher("given-up");
    await p.tick(0);
    p.says.version = "b";
    p.says.price = "1.800";
    const failed: boolean[] = [];
    for (let i = 0; i < 5; i++) failed.push((await p.tick(DAY + i * TICK)).error !== undefined);
    expect(failed).toEqual([true, true, true, false, false]);
    // Its states are current again, and the register was asked for once in its day.
    expect(await p.readings()).toEqual([["1.800", at(DAY + 3 * TICK)]]);
    expect(p.asked).toHaveLength(2);
    await p.tick(2 * DAY);
    expect(p.asked.at(-1)).toEqual(['"a"', 200]);
  }, 60_000);

  it("goes on with the register before one that is held back, until enough answers of it agree", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = publisher("doubted-register");
    p.versions["a"] = ["one", "two", "three", "four"];
    p.versions["b"] = ["five", "six", "seven", "eight"];
    p.versions["c"] = ["five", "six", "seven", "nine"];
    p.says.states = '"same"';
    expect((await p.tick(0)).error).toBeUndefined();
    const answers = async () =>
      (
        await sql<{ answers: number }[]>`
          SELECT answers FROM conditions.source_shrink WHERE source_id = ${p.feed.id}`
      )[0]?.answers;
    // One register with other sites: the states go on by the one before it, from the very poll
    // that brought it, and none of their answers counts for it.
    p.says.version = "b";
    for (let i = 0; i <= 4; i++) {
      p.says.states = `"${i}"`;
      p.says.price = `1.${710 + i}`;
      expect((await p.tick(DAY + i * TICK)).error).toBeUndefined();
      expect(await p.readings()).toContainEqual([p.says.price, at(DAY + i * TICK)]);
      // What is held back is said as long as it is.
      expect((await p.status())["last_error"]).toMatch(/turnover of ids, 1 answer/);
      expect(await answers()).toBe(1);
    }
    // An unchanged answer of the states says nothing of the register either.
    expect((await p.tick(DAY + 5 * TICK)).outcome).toBe("validated_unchanged");
    expect((await p.status())["last_error"]).toMatch(/turnover of ids, 1 answer/);
    expect(await answers()).toBe(1);
    expect(p.asked).toHaveLength(2);
    expect(await p.sites()).toBe(4);

    // Only the publisher's own later answers count, though one of its sites changed since.
    p.says.version = "c";
    for (const [hours, n] of [
      [1, 2],
      [2, 3],
    ] as const) {
      delete p.roles.lastFetchedAt["sites"];
      p.says.price = `1.${800 + n}`;
      expect((await p.tick(DAY + hours * 3_600_000)).error).toBeUndefined();
      const said = (await p.status())["last_error"];
      if (n === 2) expect(said).toMatch(/turnover of ids, 2 answer/);
      else expect(said).toBeNull();
    }
    expect(await answers()).toBeUndefined();
    const stored = await sql<{ id: string }[]>`
      SELECT source_record_id AS id FROM conditions.feature
       WHERE source_id = ${p.feed.id} AND tombstoned_at IS NULL ORDER BY id`;
    expect(stored.map(({ id }) => id)).toEqual(["five", "nine", "seven", "six"]);
  }, 60_000);

  it("accepts a register with its validator once it is published, though that took a second poll", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = publisher("second-try");
    await p.tick(0);
    p.says.version = "c";
    await sql.unsafe(`
      CREATE FUNCTION conditions.refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'not now'; END $$;
      CREATE TRIGGER refuse_write BEFORE INSERT ON conditions.feature
        FOR EACH STATEMENT EXECUTE FUNCTION conditions.refuse_write()`);
    try {
      expect((await p.tick(DAY)).error).toMatch(/not now/);
    } finally {
      await sql`DROP FUNCTION conditions.refuse_write CASCADE`;
    }
    expect(await p.sites()).toBe(2);
    expect((await p.tick(DAY + TICK)).error).toBeUndefined();
    expect(await p.sites()).toBe(3);
    expect(p.asked).toHaveLength(2);
    await p.tick(2 * DAY);
    expect(p.asked.at(-1)).toEqual(['"c"', 304]);
    expect(await p.sites()).toBe(3);
  }, 60_000);

  it("is not confirmed by a register that is unchanged while its states do not come", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = publisher("outage-unchanged");
    await p.tick(0);
    const before = await p.status();
    p.says.statusFails = true;
    const result = await p.tick(DAY);
    expect(result).toMatchObject({ outcome: "failed", error: expect.stringMatching(/ETIMEDOUT/) });
    expect(p.asked.at(-1)).toEqual(['"a"', 304]);
    const after = await p.status();
    expect(confirmation(after)).toEqual(confirmation(before));
    expect(after).toMatchObject({ last_outcome: "failed", consecutive_failures: 1 });
    // What there is was confirmed all the same: its records are not taken for abandoned.
    expect(after["last_network_success_at"]).toEqual(new Date(T0 + DAY));
    p.says.statusFails = false;
    await p.tick(DAY + TICK);
    expect((await p.status())["last_success_at"]).toEqual(new Date(T0 + DAY + TICK));
  }, 60_000);

  it("takes a new register without dating old states as of now", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = publisher("outage-changed");
    await p.tick(0);
    const before = await p.status();
    p.says.statusFails = true;
    p.says.version = "c";
    expect((await p.tick(DAY)).error).toBeUndefined();
    expect(await p.sites()).toBe(3);
    expect(await p.readings()).toEqual([["1.700", at(0)]]);
    expect(confirmation(await p.status())).toEqual(confirmation(before));
  }, 60_000);

  it("is confirmed by every role of live states, not by some of them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const feed = feedNamed("outage-partial", LIVE_LIST_CHANGES_FORMAT, {
      sites: { url: "https://example.test/partial/sites.json", cadenceSec: 86_400 },
      status: { url: "https://example.test/partial/status.json", cadenceSec: 300 },
      changes: { url: "https://example.test/partial/changes.json", cadenceSec: 300 },
    });
    let fails = "";
    const fetch = (async (url: string | URL | Request) => {
      const role = /(\w+)\.json$/.exec(String(url))![1]!;
      if (role === fails) throw new Error("connect ETIMEDOUT");
      return new Response(
        role === "sites"
          ? JSON.stringify([{ id: "one", lon: 8, lat: 50 }])
          : JSON.stringify(role === "status" ? { one: "1.700" } : {}),
      );
    }) as typeof globalThis.fetch;
    const tick = tickFor(feed, { sql, fetch, roles: createRoleState(), registry, at });
    const success = async () =>
      (
        await sql`SELECT last_success_at FROM conditions.source_status WHERE source = ${feed.id}`
      )[0]!["last_success_at"];
    await tick(0);
    for (const [i, role] of ["changes", "status"].entries()) {
      fails = role;
      await tick((i + 1) * TICK);
      expect(await success()).toEqual(new Date(T0));
    }
    fails = "";
    await tick(3 * TICK);
    expect(await success()).toEqual(new Date(T0 + 3 * TICK));
  }, 60_000);

  it("keeps no raw file where the operator wants none, and asks for the register once a day all the same", async () => {
    const plain = sitesAndStatusFeed("no-raw", DATED_FORMAT);
    const settings = { role: "primary", paused: false, cadence: {}, options: { keepRaw: false } };
    const p = publisher("no-raw", withSettings(plain, settings as FeedSettings));
    for (let t = 0; t < DAY; t += 12 * TICK) {
      expect((await p.tick(t)).error).toBeUndefined();
      await p.tick(t + TICK);
    }
    expect(p.asked).toEqual([[null, 200]]);
    await p.tick(DAY);
    expect(p.asked.at(-1)).toEqual(['"a"', 304]);
    expect(rawTierFor(p.feed, "feed")).toBeUndefined();
  }, 60_000);

  it("keeps nothing at all where that is forbidden, and then asks for everything at the longest interval", async () => {
    const strict = { ...sitesAndStatusFeed("nothing-kept", DATED_FORMAT), rawRetention: "none" };
    const p = publisher("nothing-kept", atOneInterval(strict as CatalogFeed));
    expect(p.feed.cadenceSec).toBe(86_400);
    for (let t = 0; t <= 2 * DAY; t += 3_600_000) await p.tick(t);
    expect(p.asked).toEqual([
      [null, 200],
      [null, 200],
      [null, 200],
    ]);
    expect(parseDated).toHaveBeenCalledTimes(3);
    expect(p.roles).toMatchObject({ payloads: {}, urls: {}, unaccepted: {} });
  }, 60_000);
});

describe("status-only polls", () => {
  const T0 = Date.parse("2026-10-07T10:00:00.000Z");
  const DAY = 86_400_000;
  const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

  /** A live sites + status feed, its answers as the test sets them, and its stored state. */
  function liveHarness(
    name: string,
    format = LIVE_FORMAT,
    feed = sitesAndStatusFeed(name, format),
  ) {
    let roles = createRoleState();
    const answer = {
      ids: ["a", "b"],
      /** Each answer's prices by station; every station at 1.700 when unset. */
      status: undefined as Record<string, string> | undefined,
      /** Bytes of padding in the sites answer. */
      pad: 0,
      /** The status endpoint does not answer. */
      statusFails: false,
      /** The answer of a role of changes. */
      changes: {} as Record<string, string>,
    };
    const requested: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/sites.json")) {
        requested.push("sites");
        const sites = answer.ids.map((id, i) => ({
          id,
          lon: 8 + i / 100,
          lat: 50,
          ...(i === 0 && answer.pad > 0 ? { pad: "x".repeat(answer.pad) } : {}),
        }));
        return new Response(JSON.stringify(sites));
      }
      if (href.endsWith("/changes.json")) {
        requested.push("changes");
        return new Response(JSON.stringify(answer.changes));
      }
      requested.push("status");
      if (answer.statusFails) throw new TypeError("fetch failed");
      return new Response(
        JSON.stringify(answer.status ?? Object.fromEntries(answer.ids.map((id) => [id, "1.700"]))),
      );
    }) as typeof globalThis.fetch;
    const tick = (offsetMs: number) =>
      runSource(feed, {
        sql,
        fetch,
        now: () => at(offsetMs),
        lookup: fakeLookup,
        model: { registry, instanceId: "test.local" },
        roles,
      });
    const restart = () => {
      roles = createRoleState();
    };
    const records = async (table: "feature" | "offer") =>
      (
        await sql<{ id: string; revision: number }[]>`
          SELECT id, revision FROM ${sql(`conditions.${table}`)}
           WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
      ).map((r) => `${r.id}@${r.revision}`);
    const status = async () => {
      const [row] = await sql<
        { last_outcome: string; last_success_at: Date; last_row_count: number }[]
      >`SELECT last_outcome, last_success_at, last_row_count FROM conditions.source_status
         WHERE source = ${feed.id}`;
      return row!;
    };
    return {
      feed,
      roles: () => roles,
      answer,
      requested,
      tick,
      restart,
      records,
      priceOf: () => latestPrices(feed.id),
      status,
    };
  }

  afterEach(() => {
    parseLive.mockClear();
    parseLiveStatus.mockClear();
  });

  it("a status tick writes the new readings without parsing the snapshot; features and offers stay", async () => {
    const h = liveHarness("live-status");
    await h.tick(0);
    expect(parseLive).toHaveBeenCalledTimes(1);
    const features = await h.records("feature");
    const offers = await h.records("offer");
    expect(features).toHaveLength(2);
    expect(offers).toHaveLength(2);

    h.answer.status = { a: "1.810", b: "1.820", gone: "1.000" };
    h.requested.length = 0;
    const result = await h.tick(300_000);

    expect(h.requested).toEqual(["status"]);
    expect(parseLive).toHaveBeenCalledTimes(1);
    expect(parseLiveStatus).toHaveBeenCalledTimes(1);
    expect(Object.keys(parseLiveStatus.mock.calls[0]![1])).toEqual(["status"]);
    expect(result).toMatchObject({ outcome: "changed", rejected: 1 });
    expect(result.error).toBeUndefined();
    expect(await h.priceOf()).toEqual({ a: "1.810", b: "1.820" });
    expect(await h.records("feature")).toEqual(features);
    expect(await h.records("offer")).toEqual(offers);
    // A successful poll: the source is fresh, and its row count is still its sites.
    const after = await h.status();
    expect(after.last_outcome).toBe("changed");
    expect(after.last_success_at.toISOString()).toBe(at(300_000));
    expect(after.last_row_count).toBe(2);
  }, 60_000);

  it("a status tick restating every status writes no reading; a change is dated by its fetch", async () => {
    const h = liveHarness("live-unchanged");
    await h.tick(0);
    h.answer.status = { a: "1.810", b: "1.820" };
    await h.tick(300_000);
    const latest = async () => {
      const rows = await sql<{ station: string; effective_from: Date }[]>`
        SELECT split_part(feature_id, ':', 4) AS station, effective_from
          FROM conditions.observation_latest WHERE source_id = ${h.feed.id} ORDER BY station`;
      return Object.fromEntries(rows.map((r) => [r.station, r.effective_from.toISOString()]));
    };
    const history = async () => {
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conditions.observation o
          JOIN conditions.observation_latest l USING (series_id)
         WHERE l.source_id = ${h.feed.id}`;
      return row!.n;
    };
    const updated = async () => {
      const [row] = await sql<{ last_updated: number }[]>`
        SELECT last_updated FROM conditions.source_status WHERE source = ${h.feed.id}`;
      return row!.last_updated;
    };
    expect(await latest()).toEqual({ a: at(300_000), b: at(300_000) });
    const kept = await history();

    // The same statuses again: nothing is written, the poll still succeeds.
    await h.tick(600_000);
    expect(await updated()).toBe(0);
    expect(await latest()).toEqual({ a: at(300_000), b: at(300_000) });
    expect(await history()).toBe(kept);
    expect((await h.status()).last_success_at.toISOString()).toBe(at(600_000));

    // One status changes: only it is written, as of the fetch that saw it.
    h.answer.status = { a: "1.830", b: "1.820" };
    await h.tick(900_000);
    expect(await updated()).toBe(1);
    expect(await latest()).toEqual({ a: at(900_000), b: at(300_000) });
    // Fuel prices keep no history: the change moves the latest row only.
    expect(await history()).toBe(kept);
  }, 60_000);

  const validity = async (source: string) =>
    Object.fromEntries(
      (
        await sql<{ station: string; valid_until: string | null }[]>`
            SELECT split_part(feature_id, ':', 4) AS station,
                   conditions.observation_record(template, reading) ->> 'validUntil' AS valid_until
              FROM conditions.observation_latest WHERE source_id = ${source}`
      ).map((r) => [r.station, r.valid_until]),
    );

  it("a full poll ends the readings of a station it no longer holds; a status tick of no whole list ends none", async () => {
    const h = liveHarness("live-ended");
    await h.tick(0);
    // A status answer naming a alone ends nothing: its format does not call it a whole list.
    h.answer.status = { a: "1.700" };
    await h.tick(300_000);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null });
    // The day's full parse no longer holds b: its reading stops holding then.
    h.answer.ids = ["a"];
    await h.tick(DAY);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: at(DAY) });
  }, 60_000);

  it("a status tick listing every state ends the one gone from it, until it is listed again", async () => {
    const h = liveHarness("live-list", LIVE_LIST_FORMAT);
    h.answer.ids = ["a", "b", "c"];
    await h.tick(0);
    h.answer.status = { a: "1.700", b: "1.700" };
    await h.tick(300_000);
    expect(parseLive).toHaveBeenCalledTimes(1);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null, c: at(300_000) });
    // Its site and offer are the register's to withdraw.
    expect(await h.records("feature")).toHaveLength(3);
    expect(await h.records("offer")).toHaveLength(3);
    // Still gone: it ended when it was first missing.
    await h.tick(600_000);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null, c: at(300_000) });
    // Back with the state it had.
    h.answer.status = undefined;
    await h.tick(900_000);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null, c: null });
  }, 60_000);

  it("most states gone from the list at once end only when later lists confirm it", async () => {
    const h = liveHarness("live-list-shrunk", LIVE_LIST_FORMAT);
    h.answer.ids = ["a", "b", "c"];
    await h.tick(0);
    const held = { a: null, b: null, c: null };
    h.answer.status = { a: "1.700" };
    await h.tick(300_000);
    await h.tick(600_000);
    expect(await validity(h.feed.id)).toEqual(held);
    expect((await lastAttempt(sql, h.feed.id)).error).toBe(
      "the answer states 1 of 3 readings in effect, and the other 2 are not ended: " +
        `2 answer(s) in a row agree, held back since ${at(300_000)}, until ${at(900_000)} at the earliest`,
    );
    // One whole list in between starts the count over.
    h.answer.status = undefined;
    await h.tick(900_000);
    h.answer.status = { a: "1.700" };
    await h.tick(1_200_000);
    await h.tick(1_500_000);
    expect(await validity(h.feed.id)).toEqual(held);
    await h.tick(1_800_000);
    expect(parseLive).toHaveBeenCalledTimes(1);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: at(1_800_000), c: at(1_800_000) });
  }, 60_000);

  /** A live feed with an hourly whole list of states and the changes since it. */
  const listAndChanges = (name: string) => {
    const role = (file: string, cadenceSec: number) => ({
      url: `https://example.test/${name}/${file}.json`,
      cadenceSec,
    });
    return liveHarness(
      name,
      LIVE_LIST_CHANGES_FORMAT,
      feedNamed(name, LIVE_LIST_CHANGES_FORMAT, {
        sites: role("sites", 86_400),
        status: role("status", 3600),
        changes: role("changes", 300),
      }),
    );
  };

  it("a tick of changes beside a whole list ends nothing, nor does a held list; a new list does", async () => {
    const h = listAndChanges("live-list-changes");
    await h.tick(0);
    h.answer.changes = { a: "1.810" };
    h.requested.length = 0;
    await h.tick(300_000);
    expect(h.requested).toEqual(["changes"]);
    expect(await h.priceOf()).toEqual({ a: "1.810", b: "1.700" });
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null });
    // The list is due and fails: its held copy stands in.
    h.answer.statusFails = true;
    await h.tick(3_600_000);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null });
    h.answer.statusFails = false;
    h.answer.changes = {};
    h.answer.status = { a: "1.810" };
    await h.tick(3_900_000);
    expect(parseLive).toHaveBeenCalledTimes(1);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: at(3_900_000) });
  }, 60_000);

  it("one cut-off sites answer is not confirmed by the whole lists read through its index", async () => {
    const h = liveHarness("live-list-cut-sites", LIVE_LIST_FORMAT);
    h.answer.ids = ["a", "b", "c"];
    h.answer.status = { a: "1.700", b: "1.700", c: "1.700" };
    await h.tick(0);
    const held = { a: null, b: null, c: null };
    h.answer.ids = ["a"];
    await h.tick(DAY);
    for (const later of [300_000, 600_000, 900_000]) await h.tick(DAY + later);
    expect(parseLive).toHaveBeenCalledTimes(2);
    expect(await validity(h.feed.id)).toEqual(held);
    // The next sites hold them all: the lists may end a reading again.
    h.answer.ids = ["a", "b", "c"];
    await h.tick(2 * DAY);
    h.answer.status = { a: "1.700", b: "1.700" };
    await h.tick(2 * DAY + 300_000);
    expect(await validity(h.feed.id)).toEqual({ ...held, c: at(2 * DAY + 300_000) });
  }, 60_000);

  it("a parse without the whole list leaves no index: the list that comes next is parsed in full", async () => {
    const h = liveHarness("live-list-restart", LIVE_LIST_FORMAT);
    await h.tick(0);
    h.restart();
    h.answer.statusFails = true;
    await h.tick(300_000);
    expect(parseLive).toHaveBeenCalledTimes(2);
    expect(h.roles().statusIndex).toBeUndefined();
    h.answer.statusFails = false;
    await h.tick(600_000);
    expect(parseLive).toHaveBeenCalledTimes(3);
    expect(readCompiled<StatusIndex>(h.roles().statusIndex!).size).toBe(2);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null });
  }, 60_000);

  it("a held list parsed again and again counts once towards a shrink", async () => {
    const h = listAndChanges("live-list-held");
    h.answer.ids = ["a", "b", "c"];
    await h.tick(0);
    h.answer.ids = ["a"];
    await h.tick(DAY);
    // Each tick fetches the changes alone and, without an index, parses in full.
    for (const later of [300_000, 600_000, 900_000]) {
      delete h.roles().statusIndex;
      await h.tick(DAY + later);
    }
    expect(parseLive).toHaveBeenCalledTimes(5);
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null, c: null });
  }, 60_000);

  it("a full poll whose status role was left out ends no reading", async () => {
    const h = liveHarness("live-left-out");
    const initial = await h.tick(0);
    expect(initial.error).toBeUndefined();
    expect(initial.outcome).toBe("changed");
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null });
    h.restart();
    h.requested.length = 0;
    h.answer.ids = ["a"];
    h.answer.statusFails = true;
    const result = await h.tick(300_000);
    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe("changed");
    expect(h.requested).toEqual(["sites", "status"]);
    expect(parseLive).toHaveBeenCalledTimes(2);
    const inputs = parseLive.mock.calls[1]![1];
    expect(inputs["sites"]).toHaveLength(1);
    expect(inputs["status"]).toEqual([]);
    const attempt = await lastAttempt(sql, h.feed.id);
    expect(attempt.error).toMatch(/^status: .*fetch failed.* \(left out\)$/);
    expect(parseLiveStatus).not.toHaveBeenCalled();
    expect(await validity(h.feed.id)).toEqual({ a: null, b: null });
  }, 60_000);

  it("a tick the snapshot is due on parses in full and refreshes the index", async () => {
    const h = liveHarness("live-refresh");
    await h.tick(0);
    h.answer.ids = ["a", "b", "c"];
    h.answer.status = { a: "1.800", c: "1.830" };
    // The snapshot is not due: c is not in the index yet.
    expect(await h.tick(300_000)).toMatchObject({ rejected: 1 });
    expect(parseLive).toHaveBeenCalledTimes(1);

    h.requested.length = 0;
    await h.tick(DAY);
    expect(h.requested).toEqual(["sites", "status"]);
    expect(parseLive).toHaveBeenCalledTimes(2);
    expect(await h.records("feature")).toHaveLength(3);

    h.answer.status = { c: "1.840" };
    expect(await h.tick(DAY + 300_000)).toMatchObject({ outcome: "changed", rejected: 0 });
    expect(parseLive).toHaveBeenCalledTimes(2);
    expect((await h.priceOf())["c"]).toBe("1.840");
  }, 60_000);

  it("without an index from a full parse a status tick parses in full", async () => {
    const h = liveHarness("live-restart");
    await h.tick(0);
    // A restart: nothing held, every role due.
    h.restart();
    h.requested.length = 0;
    await h.tick(300_000);
    expect(h.requested).toEqual(["sites", "status"]);
    expect(parseLive).toHaveBeenCalledTimes(2);

    // Payloads held but no index: the status tick parses the held snapshot.
    delete h.roles().statusIndex;
    h.answer.status = { a: "1.850", b: "1.860" };
    h.requested.length = 0;
    await h.tick(600_000);
    expect(h.requested).toEqual(["status"]);
    expect(parseLive).toHaveBeenCalledTimes(3);
    expect(parseLiveStatus).not.toHaveBeenCalled();
    expect(await h.priceOf()).toEqual({ a: "1.850", b: "1.860" });
    expect(readCompiled<StatusIndex>(h.roles().statusIndex!).size).toBe(2);
  }, 60_000);

  it("a role of changes hands every answer since its snapshot to the status-only parse", async () => {
    const h = liveHarness("live-changes", LIVE_CHANGES_FORMAT);
    h.answer.status = { a: "1.800" };
    await h.tick(0);
    h.answer.status = { b: "1.900" };
    await h.tick(300_000);
    // Nothing changed: the poll is accepted all the same, so the states stand from it on.
    const { id } = sitesAndStatusFeed("live-changes", LIVE_CHANGES_FORMAT);
    const acceptedAt = async () => {
      const [row] = await sql<{ at: Date }[]>`
        SELECT polled_at AS at FROM conditions.source_evidence WHERE source = ${id}`;
      return row!.at.getTime();
    };
    const before = await acceptedAt();
    h.answer.status = {};
    await h.tick(600_000);
    expect(await acceptedAt()).toBeGreaterThan(before);
    expect(parseLive).toHaveBeenCalledTimes(1);
    expect(parseLiveStatus).toHaveBeenCalledTimes(2);
    expect(parseLiveStatus.mock.calls[1]![1]["status"]).toHaveLength(3);
    expect(await h.priceOf()).toEqual({ a: "1.800", b: "1.900" });
  }, 60_000);

  it("keeps only the payloads, gzipped when large, and the index between polls", async () => {
    const h = liveHarness("live-held");
    h.answer.pad = 2 * 1024 * 1024;
    await h.tick(0);
    const roles = h.roles();
    expect(Object.keys(roles).sort()).toEqual([
      "acceptedRevision",
      "answers",
      "failing",
      "incomplete",
      "items",
      "lastFetchedAt",
      "payloads",
      "statusIndex",
      "unaccepted",
      "urls",
    ]);
    // By the attempt that brought it, another worker's answer is told from one still held.
    const brought = await sql<{ role: string; attempt: string }[]>`
      SELECT role, answer_attempt AS attempt FROM conditions.source_endpoint
       WHERE source_id = ${h.feed.id}`;
    expect(brought).toHaveLength(2);
    expect(roles.acceptedRevision).toEqual(
      Object.fromEntries(brought.map(({ role, attempt }) => [role, Number(attempt)])),
    );
    expect(roles.unaccepted).toEqual({});
    const held = roles.payloads as Record<string, readonly HeldPayload[]>;
    expect(Object.keys(held).sort()).toEqual(["sites", "status"]);
    // Beside each held payload its URL, and no per-item role keeps anything.
    expect(Object.keys(roles.urls).sort()).toEqual(["sites", "status"]);
    expect(roles.urls["sites"]).toHaveLength(1);
    expect(roles.items).toEqual({});
    // Neither role is a tolerant `urls` role: no answer is kept per URL.
    expect(roles.answers).toEqual({});
    const [sites] = held["sites"]!;
    expect(sites).toMatchObject({ gzipped: true });
    expect(sites!.data).toBeInstanceOf(Buffer);
    expect(sites!.bytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(sites!.data.length).toBeLessThan(sites!.bytes / 10);
    expect(held["status"]![0]).toMatchObject({ gzipped: false });
    for (const payload of Object.values(held).flat()) {
      expect(Object.keys(payload).sort()).toEqual(["bytes", "data", "gzipped"]);
    }
    // The host holds the index as the reader compiled it, and nothing decoded.
    expect(Object.keys(roles.statusIndex!).sort()).toEqual([
      "data",
      "digest",
      "importer",
      "reader",
    ]);
    expect([...readCompiled<StatusIndex>(roles.statusIndex!).values()].flat()).toEqual([
      { stationId: "a" },
      { stationId: "b" },
    ]);

    // The held snapshot reads back in full when a status tick has no index.
    delete roles.statusIndex;
    await h.tick(300_000);
    const sitesSeen = parseLive.mock.calls[1]![1]["sites"]![0]!;
    expect(sitesSeen.length).toBe(sites!.bytes);
    expect(await h.records("feature")).toHaveLength(2);
  }, 60_000);
});
