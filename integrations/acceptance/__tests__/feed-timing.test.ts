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
  decoder?: string;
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

/** Bounded concurrency used by ingest-framework for unpaced multi-URL / `each` sweeps. */
const FANOUT_CONCURRENCY = 8;

/**
 * Assumed typical wall-clock latency per concurrent wave of 8 unpaced HTTP
 * requests (not a hard upper bound; per-request fetch timeouts are 60 s+).
 */
const TYPICAL_UNPACED_WAVE_MS = 3_000;

/** Typical allowance for HTTP latency, parsing, database writes and startup overhead. */
const BASE_POLL_OVERHEAD_MS = 60_000;

/**
 * Margin kept below `DEADLINE_MS` to absorb empty-response cache TTLs (up to
 * 120 s on OpenMapX data-source routes) and check retry intervals (15 s).
 */
const DEADLINE_MARGIN_MS = 3 * 60_000;

/**
 * Observed or typical item counts for acceptance feeds whose first poll fans
 * out one request per item (`endpoint.each`). These are deterministic
 * baselines rather than hard upper bounds (for example, `us-nws-alerts` can
 * name 1,000+ zones during a major storm). For `fi-digitraffic-cameras`, the
 * remaining margin below the 17 min budget is roughly 43 s (~43 stations), so
 * Fintraffic station growth past about 850 trips this guard as intended.
 */
const EACH_ROLE_ITEM_COUNTS: Readonly<Record<string, number>> = {
  // Fintraffic Weathercam station list: 808 active stations observed 2026-12-06,
  // paced by `requestLimits.perMinute: 60` (~13.5 min first-poll sweep).
  "fi-digitraffic-cameras:details": 808,
  // Fintraffic road-weather station list: 533 stations observed 2026-12-06,
  // paced by `requestLimits.perMinute: 60` (~8.9 min first-poll sweep).
  "fi-digitraffic-weather:details": 533,
  // Typical NWS active alert zone count, fetched unpaced at concurrency 8.
  "us-nws-alerts:zones": 200,
};

const ATLAS_DIR = fileURLToPath(new URL("../../../atlas", import.meta.url));

/** Mirrors `stableHash` / `feedOffsetSec` in `services/ingest/src/scheduler.ts`. */
function feedOffsetSec(feedId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < feedId.length; i++) {
    h ^= feedId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 60;
}

/** Mirrors `feedHost` in `services/ingest/src/scheduler.ts`. */
function feedHost(feed: AtlasFeed): string {
  for (const endpoint of Object.values(feed.endpoints)) {
    if (endpoint.decoder !== undefined) continue;
    const raw = endpoint.urls?.[0] ?? endpoint.url;
    if (raw === undefined) continue;
    try {
      const { protocol, hostname } = new URL(raw);
      if (
        (protocol === "http:" || protocol === "https:") &&
        hostname &&
        !hostname.includes("{") &&
        !hostname.includes("$")
      ) {
        return hostname.toLowerCase();
      }
    } catch {
      // Unresolvable templates fall through to the shared unresolved group.
    }
  }
  return "";
}

/**
 * Startup catch-up start delay per feed, mirroring `planCatchUps` in
 * `services/ingest/src/scheduler.ts`: each host group starts after a delay of
 * its first feed's per-feed offset seconds (0-59 s) and spaces subsequent feeds
 * at the host's steady-state rate (`sum(1 / cadenceSec)`), capped by each
 * feed's own cadence (when the regular cron fires first).
 */
function catchUpStartDelaysMs(feeds: readonly AtlasFeed[]): Map<string, number> {
  const byHost = new Map<string, AtlasFeed[]>();
  for (const feed of feeds) {
    const host = feedHost(feed);
    const group = byHost.get(host) ?? [];
    group.push(feed);
    byHost.set(host, group);
  }

  const delays = new Map<string, number>();
  for (const group of byHost.values()) {
    const ordered = [...group].sort(
      (a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id),
    );
    const first = ordered[0];
    if (!first) continue;
    const ratePerSec = ordered.reduce((sum, f) => sum + 1 / f.cadenceSec, 0);
    const spacingMs = 1000 / ratePerSec;
    const firstDelayMs = feedOffsetSec(first.id) * 1000;
    ordered.forEach((feed, index) => {
      const spacedMs = Math.round(firstDelayMs + index * spacingMs);
      delays.set(feed.id, Math.min(feed.cadenceSec * 1000, spacedMs));
    });
  }
  return delays;
}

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

function estimatedFirstPollDurationMs(feed: AtlasFeed): number {
  const requests = firstPollRequestCount(feed);
  const perMinute = feed.requestLimits?.perMinute;
  if (perMinute !== undefined) {
    return Math.ceil((requests / perMinute) * 60_000) + BASE_POLL_OVERHEAD_MS;
  }
  const waves = Math.ceil(requests / FANOUT_CONCURRENCY);
  return waves * TYPICAL_UNPACED_WAVE_MS + BASE_POLL_OVERHEAD_MS;
}

function estimatedTimeToFirstRecordsMs(feed: AtlasFeed, catchUpDelayMs?: number): number {
  const startMs = catchUpDelayMs ?? Math.min(feed.cadenceSec * 1000, feedOffsetSec(feed.id) * 1000);
  return startMs + estimatedFirstPollDurationMs(feed);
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
    const configuredFeeds: AtlasFeed[] = [];
    for (const feedId of ACCEPTANCE_FEEDS) {
      const feed = atlas.get(feedId);
      expect(feed, `${feedId} missing from atlas/*.json`).toBeDefined();
      if (feed) configuredFeeds.push(feed);
    }
    const catchUpDelays = catchUpStartDelaysMs(configuredFeeds);

    for (const feed of configuredFeeds) {
      expect(feed.accessMode, `${feed.id} must be polled, not on_demand`).not.toBe("on_demand");
      expect(feed.credentials, `${feed.id} must not require credentials`).toBeUndefined();
      expect(
        feed.auth === undefined || feed.auth.kind === "none",
        `${feed.id} must not require auth`,
      ).toBe(true);

      const estimatedMs = estimatedTimeToFirstRecordsMs(feed, catchUpDelays.get(feed.id));
      expect(
        estimatedMs,
        `${feed.id} estimated time to first records (${Math.round(estimatedMs / 1000)}s) exceeds budget (${Math.round(budgetMs / 1000)}s)`,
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
    expect(estimatedTimeToFirstRecordsMs(slowFeed)).toBeGreaterThan(budgetMs);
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
    expect(() => estimatedTimeToFirstRecordsMs(undocumented)).toThrow(/EACH_ROLE_ITEM_COUNTS/);
  });
});
