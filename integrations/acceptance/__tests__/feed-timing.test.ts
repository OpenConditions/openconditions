import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACCEPTANCE_FEEDS, HAZARD_FEEDS, ROAD_EVENTS, SITE_DOMAINS } from "../src/boxes.js";
import { DEADLINE_MS } from "../src/checks.js";

interface AtlasEndpoint {
  url?: string;
  urls?: readonly string[];
  each?: { role: string };
}

interface AtlasFeed {
  id: string;
  cadenceSec: number;
  accessMode?: string;
  credentials?: Record<string, unknown>;
  auth?: { kind: string };
  requestLimits?: { perMinute?: number };
  endpoints: Record<string, AtlasEndpoint>;
}

/**
 * Ingest schedules a startup catch-up for stale or never-succeeded feeds at
 * their per-feed seconds offset within the next minute (0-59 s).
 */
const MAX_CATCH_UP_START_MS = 60_000;

/** Bounded concurrency used by ingest-framework for unpaced multi-URL / `each` sweeps. */
const FANOUT_CONCURRENCY = 8;

/** Conservative wall-clock allowance per concurrent wave of unpaced HTTP requests. */
const UNPACED_WAVE_MS = 3_000;

/** Allowance for HTTP latency, parsing, database writes and startup overhead. */
const BASE_POLL_OVERHEAD_MS = 60_000;

/**
 * Margin kept below `DEADLINE_MS` to absorb empty-response cache TTLs (up to
 * 120 s on OpenMapX data-source routes) and check retry intervals (15 s).
 */
const DEADLINE_MARGIN_MS = 3 * 60_000;

/**
 * Upper-bound item counts for acceptance feeds whose first poll fans out one
 * request per item (`endpoint.each`). Counts come from live station/zone
 * inventories because the static catalogue does not carry them.
 */
const EACH_ROLE_ITEM_COUNTS: Readonly<Record<string, number>> = {
  // Fintraffic Weathercam station list: 808 active stations observed 2026-12-06,
  // paced by `requestLimits.perMinute: 60` (~13.5 min first-poll sweep).
  "fi-digitraffic-cameras:details": 808,
  // Fintraffic road-weather station list: 533 stations observed 2026-12-06,
  // paced by `requestLimits.perMinute: 60` (~8.9 min first-poll sweep).
  "fi-digitraffic-weather:details": 533,
  // NWS active alert zone polygons, fetched unpaced at concurrency 8.
  "us-nws-alerts:zones": 200,
};

const ATLAS_DIR = fileURLToPath(new URL("../../../atlas", import.meta.url));

function loadAtlasFeeds(): Map<string, AtlasFeed> {
  const feeds = new Map<string, AtlasFeed>();
  for (const name of readdirSync(ATLAS_DIR)) {
    if (!name.endsWith(".json")) continue;
    const raw = JSON.parse(readFileSync(join(ATLAS_DIR, name), "utf8")) as {
      feeds?: AtlasFeed[];
    };
    for (const feed of raw.feeds ?? []) {
      feeds.set(feed.id, feed);
    }
  }
  return feeds;
}

function firstPollRequestCount(feed: AtlasFeed): number {
  let requests = 0;
  for (const [role, endpoint] of Object.entries(feed.endpoints)) {
    if (endpoint.each !== undefined) {
      const key = `${feed.id}:${role}`;
      const count = EACH_ROLE_ITEM_COUNTS[key];
      if (count === undefined) {
        throw new Error(
          `Acceptance feed "${feed.id}" has per-item role "${role}" with no documented item count in EACH_ROLE_ITEM_COUNTS`,
        );
      }
      requests += count;
    } else if (endpoint.urls !== undefined) {
      requests += endpoint.urls.length;
    } else if (endpoint.url !== undefined) {
      requests += 1;
    }
  }
  return requests;
}

function worstCaseFirstPollDurationMs(feed: AtlasFeed): number {
  const requests = firstPollRequestCount(feed);
  const perMinute = feed.requestLimits?.perMinute;
  if (perMinute !== undefined) {
    return Math.ceil((requests / perMinute) * 60_000) + BASE_POLL_OVERHEAD_MS;
  }
  const waves = Math.ceil(requests / FANOUT_CONCURRENCY);
  return waves * UNPACED_WAVE_MS + BASE_POLL_OVERHEAD_MS;
}

function worstCaseTimeToFirstRecordsMs(feed: AtlasFeed): number {
  const catchUpStartMs = Math.min(feed.cadenceSec * 1000, MAX_CATCH_UP_START_MS);
  return catchUpStartMs + worstCaseFirstPollDurationMs(feed);
}

describe("acceptance feed time-to-first-records budget", () => {
  const atlas = loadAtlasFeeds();
  const reliedFeeds = [
    ...ROAD_EVENTS.feeds,
    ...Object.values(SITE_DOMAINS).flatMap((domain) => domain.feeds),
    ...HAZARD_FEEDS,
  ];
  const budgetMs = DEADLINE_MS - DEADLINE_MARGIN_MS;

  it("includes every road-event, site-domain and hazard feed in ACCEPTANCE_FEEDS", () => {
    const configured = new Set(ACCEPTANCE_FEEDS);
    for (const feedId of reliedFeeds) {
      expect(configured.has(feedId), `${feedId} missing from ACCEPTANCE_FEEDS`).toBe(true);
    }
    expect(configured.size).toBe(new Set(reliedFeeds).size);
  });

  it("keeps every acceptance feed polled, unkeyed and within the deadline margin on first boot", () => {
    for (const feedId of ACCEPTANCE_FEEDS) {
      const feed = atlas.get(feedId);
      expect(feed, `${feedId} missing from atlas/*.json`).toBeDefined();
      expect(feed!.accessMode, `${feedId} must be polled, not on_demand`).not.toBe("on_demand");
      expect(feed!.credentials, `${feedId} must not require credentials`).toBeUndefined();
      expect(
        feed!.auth === undefined || feed!.auth.kind === "none",
        `${feedId} must not require auth`,
      ).toBe(true);

      const worstMs = worstCaseTimeToFirstRecordsMs(feed!);
      expect(
        worstMs,
        `${feedId} worst-case time to first records (${Math.round(worstMs / 1000)}s) exceeds budget (${Math.round(budgetMs / 1000)}s)`,
      ).toBeLessThan(budgetMs);
    }
  });

  it("rejects a paced per-item feed whose first poll would breach the budget", () => {
    const slowFeed: AtlasFeed = {
      id: "fi-digitraffic-cameras",
      cadenceSec: 600,
      requestLimits: { perMinute: 30 },
      endpoints: {
        sites: { url: "https://example.test/sites" },
        details: { url: "https://example.test/sites/{item}", each: { role: "sites" } },
      },
    };
    expect(worstCaseTimeToFirstRecordsMs(slowFeed)).toBeGreaterThan(budgetMs);
  });

  it("fails if an acceptance feed introduces an undocumented per-item fan-out role", () => {
    const undocumented: AtlasFeed = {
      id: "xx-new-sweep",
      cadenceSec: 300,
      endpoints: {
        sites: { url: "https://example.test/sites" },
        details: { url: "https://example.test/sites/{item}", each: { role: "sites" } },
      },
    };
    expect(() => worstCaseTimeToFirstRecordsMs(undocumented)).toThrow(/EACH_ROLE_ITEM_COUNTS/);
  });
});
