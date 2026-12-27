import { SecretsKey } from "@openconditions/core/server";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedStatusStore } from "../feed-status.js";
import type { SourceOperationalStatus } from "../pipeline/source-status.js";
import { upsertSourceStatus } from "../pipeline/source-status.js";
import {
  feedCron,
  feedHost,
  feedOffsetSec,
  needsCatchUp,
  planCatchUps,
  scheduleCatchUp,
  scheduleFeed,
  startScheduler,
} from "../scheduler.js";
import { InFlight } from "../shutdown.js";
import { REPO_CATALOG, repoFeed, testFeed } from "./helpers/catalog.js";

vi.mock("../pipeline/rebind.js", () => ({ rebindOnBoot: vi.fn(async () => ({ rebound: 0 })) }));
vi.mock("../pipeline/segment-speed.js", () => ({ refreshSegmentSpeed: vi.fn(async () => {}) }));
vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  pruneSourcePollAttempts: vi.fn(async () => ({ deleted: 0 })),
  upsertSourceStatus: vi.fn(async () => {}),
}));

const START_ISO = "2026-10-15T00:02:00.000Z";
const START_MS = Date.parse(START_ISO);
const sql = {} as never;
const maintenanceSql = {} as never;

const ACCEPTANCE_FEED_IDS = [
  "fi-digitraffic-events",
  "fi-digitraffic-cameras",
  "fi-digitraffic-weather",
  "fi-digitraffic-maintenance",
  "fi-digitraffic-charging",
  "fr-prixcarburants-fuel",
  "pl-granica-waits",
  "ch-bs-basel-parking",
  "us-ca-caltrans-d04-signs",
  "eu-meteoalarm-alerts",
  "us-nws-alerts",
  "usgs-quakes",
] as const;

function operationalStatus(
  source: string,
  timestamps: { lastNetworkSuccessAt?: string; lastAttemptAt?: string } = {},
): SourceOperationalStatus {
  return {
    source,
    ...(timestamps.lastAttemptAt ? { lastAttemptAt: timestamps.lastAttemptAt } : {}),
    ...(timestamps.lastNetworkSuccessAt
      ? { lastNetworkSuccessAt: timestamps.lastNetworkSuccessAt }
      : {}),
    publicationRevision: timestamps.lastNetworkSuccessAt ? 1 : 0,
    consecutiveFailures: timestamps.lastAttemptAt && !timestamps.lastNetworkSuccessAt ? 1 : 0,
  };
}

function placeholder(name: string): string {
  return `$${"{"}${name}}`;
}

function feedOnHost(id: string, url: string, cadenceSec: number) {
  return testFeed({
    id,
    cadenceSec,
    homepage: "https://example.test",
    endpoints: { main: { url, cadenceSec } },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(START_ISO) });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("feedOffsetSec, feedHost and needsCatchUp", () => {
  it("matches the seconds field of feedCron and spreads feeds across the minute", () => {
    const granica = repoFeed("pl-granica-waits");
    const cronSecond = Number(feedCron(granica.id, granica.cadenceSec).split(" ")[0]);
    expect(feedOffsetSec(granica.id)).toBe(cronSecond);

    const offsets = new Set(Array.from({ length: 40 }, (_, i) => feedOffsetSec(`xx-catchup-${i}`)));
    expect(offsets.size).toBeGreaterThan(20);
    for (const sec of offsets) {
      expect(sec).toBeGreaterThanOrEqual(0);
      expect(sec).toBeLessThan(60);
    }
  });

  it("derives the lowercase host from configured data endpoints and returns undefined for unresolvable hosts", () => {
    expect(feedHost(repoFeed("pl-granica-waits"))).toBe("granica.gov.pl");
    expect(feedHost(repoFeed("fi-digitraffic-cameras"))).toBe("tie.digitraffic.fi");
    expect(
      feedHost(feedOnHost("xx-upper-host", "HTTPS://API.Example.TEST:8443/v1/feed", 300)),
    ).toBe("api.example.test");
    expect(
      feedHost(
        feedOnHost(
          "xx-path-template",
          `https://mobilithek.info/api/${placeholder("sub_id")}/data`,
          300,
        ),
      ),
    ).toBe("mobilithek.info");
    expect(
      feedHost(
        feedOnHost("xx-templated-host", `${placeholder("@overpass.url")}/api/interpreter`, 300),
      ),
    ).toBeUndefined();
    expect(
      feedHost(
        feedOnHost("xx-host-placeholder", `https://${placeholder("custom_host")}/feed`, 300),
      ),
    ).toBeUndefined();
  });

  it("flags never-attempted and stale feeds while skipping recent successes and recent failed attempts", () => {
    // Never attempted
    expect(needsCatchUp(1800, undefined, START_MS)).toBe(true);
    expect(needsCatchUp(1800, {}, START_MS)).toBe(true);

    // Durable network success at and across the cadence boundary
    expect(
      needsCatchUp(
        1800,
        { lastNetworkSuccessAt: new Date(START_MS - 1800_000).toISOString() },
        START_MS,
      ),
    ).toBe(true);
    expect(
      needsCatchUp(
        1800,
        { lastNetworkSuccessAt: new Date(START_MS - 1801_000).toISOString() },
        START_MS,
      ),
    ).toBe(true);
    expect(
      needsCatchUp(
        1800,
        { lastNetworkSuccessAt: new Date(START_MS - 1799_000).toISOString() },
        START_MS,
      ),
    ).toBe(false);
    expect(
      needsCatchUp(
        1800,
        { lastNetworkSuccessAt: new Date(START_MS - 60_000).toISOString() },
        START_MS,
      ),
    ).toBe(false);

    // Failed attempt younger than cadence skips catch-up (crash-loop protection)
    expect(
      needsCatchUp(1800, { lastAttemptAt: new Date(START_MS - 30_000).toISOString() }, START_MS),
    ).toBe(false);
    expect(
      needsCatchUp(
        1800,
        {
          lastNetworkSuccessAt: new Date(START_MS - 3600_000).toISOString(),
          lastAttemptAt: new Date(START_MS - 1799_000).toISOString(),
        },
        START_MS,
      ),
    ).toBe(false);

    // Stale failed attempt (at least one cadence old) still catches up
    expect(
      needsCatchUp(1800, { lastAttemptAt: new Date(START_MS - 1800_000).toISOString() }, START_MS),
    ).toBe(true);
    expect(
      needsCatchUp(
        1800,
        {
          lastNetworkSuccessAt: new Date(START_MS - 7200_000).toISOString(),
          lastAttemptAt: new Date(START_MS - 1801_000).toISOString(),
        },
        START_MS,
      ),
    ).toBe(true);
  });
});

describe("planCatchUps per-host spacing", () => {
  it("spaces many feeds on one host at its steady-state rate and keeps single-host feeds in the first minute", () => {
    const busyFeeds = Array.from({ length: 20 }, (_, i) =>
      feedOnHost(`xx-busy-${i}`, `https://busy.example.test/feeds/${i}`, 300),
    );
    const soloFeed = feedOnHost("xx-solo", "https://solo.example.test/feed", 1800);

    const delays = planCatchUps([...busyFeeds, soloFeed], new Map(), START_MS);

    // Solo host fires at its per-feed seconds offset within the first minute.
    expect(delays.get(soloFeed.id)).toBe(feedOffsetSec(soloFeed.id) * 1000);
    expect(delays.get(soloFeed.id)!).toBeLessThan(60_000);

    // 20 feeds @ 300 s -> steady-state rate = 20/300 polls/s -> 15 s spacing.
    const orderedBusy = [...busyFeeds].sort(
      (a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id),
    );
    const firstBusyMs = feedOffsetSec(orderedBusy[0]!.id) * 1000;
    expect(firstBusyMs).toBeLessThan(60_000);

    const scheduledBusy = orderedBusy
      .map((feed) => ({ feed, delayMs: delays.get(feed.id) }))
      .filter((entry): entry is { feed: (typeof busyFeeds)[number]; delayMs: number } => {
        return entry.delayMs !== undefined;
      });
    expect(scheduledBusy[0]!.delayMs).toBe(firstBusyMs);
    for (let i = 1; i < scheduledBusy.length; i++) {
      expect(scheduledBusy[i]!.delayMs - scheduledBusy[i - 1]!.delayMs).toBe(15_000);
    }
    for (const { feed, delayMs } of scheduledBusy) {
      expect(delayMs).toBeLessThan(feed.cadenceSec * 1000);
    }
    // Every skipped feed on the busy host would have reached or exceeded its cadence.
    for (let i = 0; i < orderedBusy.length; i++) {
      const feed = orderedBusy[i]!;
      const expected = firstBusyMs + i * 15_000;
      if (expected >= feed.cadenceSec * 1000) {
        expect(delays.has(feed.id)).toBe(false);
      } else {
        expect(delays.get(feed.id)).toBe(expected);
      }
    }
  });

  it("uses sum(1/cadence) for mixed cadences on one host and skips feeds whose spacing reaches their cadence", () => {
    // 2 feeds @ 300 s + 2 feeds @ 900 s -> rate = 2/300 + 2/900 = 8/900 / s -> spacing = 112.5 s.
    const feeds = [
      feedOnHost("xx-mix-a", "https://mixed.example.test/a", 300),
      feedOnHost("xx-mix-b", "https://mixed.example.test/b", 300),
      feedOnHost("xx-mix-c", "https://mixed.example.test/c", 900),
      feedOnHost("xx-mix-d", "https://mixed.example.test/d", 900),
    ];
    const ordered = [...feeds].sort(
      (a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id),
    );
    const firstMs = feedOffsetSec(ordered[0]!.id) * 1000;
    const spacingMs = 1000 / (2 / 300 + 2 / 900);

    const delays = planCatchUps(feeds, new Map(), START_MS);
    ordered.forEach((feed, i) => {
      const expected = Math.round(firstMs + i * spacingMs);
      if (expected >= feed.cadenceSec * 1000) {
        expect(delays.has(feed.id)).toBe(false);
      } else {
        expect(delays.get(feed.id)).toBe(expected);
      }
    });
  });

  it("groups feeds without a resolvable host into their own group separate from resolved hosts", () => {
    const unresolvedA = feedOnHost("xx-unres-a", `${placeholder("@custom.url")}/a`, 600);
    const unresolvedB = feedOnHost("xx-unres-b", `${placeholder("@custom.url")}/b`, 600);
    const resolved = feedOnHost("xx-resolved", "https://resolved.example.test/feed", 600);

    const delays = planCatchUps([unresolvedA, unresolvedB, resolved], new Map(), START_MS);

    expect(delays.get(resolved.id)).toBe(feedOffsetSec(resolved.id) * 1000);

    const orderedUnresolved = [unresolvedA, unresolvedB].sort(
      (a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id),
    );
    const firstMs = feedOffsetSec(orderedUnresolved[0]!.id) * 1000;
    // Two 600 s feeds in the unresolved group -> spacing = 300 s.
    expect(delays.get(orderedUnresolved[0]!.id)).toBe(firstMs);
    expect(delays.get(orderedUnresolved[1]!.id)).toBe(firstMs + 300_000);
  });

  it("spaces partial catch-ups using the host's full scheduled steady-state rate", () => {
    // 10 scheduled feeds @ 300 s -> steady rate = 10/300 / s -> 30 s spacing even when only 2 are stale.
    const feeds = Array.from({ length: 10 }, (_, i) =>
      feedOnHost(`xx-partial-${i}`, `https://partial.example.test/feeds/${i}`, 300),
    );
    const freshTs = new Date(START_MS - 60_000).toISOString();
    const statuses = new Map<string, SourceOperationalStatus>(
      feeds.slice(2).map((f) => [f.id, operationalStatus(f.id, { lastNetworkSuccessAt: freshTs })]),
    );
    const delays = planCatchUps(feeds, statuses, START_MS);
    expect(delays.size).toBe(2);

    const orderedDue = feeds
      .slice(0, 2)
      .sort((a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id));
    const firstMs = feedOffsetSec(orderedDue[0]!.id) * 1000;
    expect(delays.get(orderedDue[0]!.id)).toBe(firstMs);
    expect(delays.get(orderedDue[1]!.id)).toBe(firstMs + 30_000);
  });

  it("keeps single-host acceptance feeds in the first minute and spaces shared-host Digitraffic feeds at steady rate", () => {
    const acceptanceFeeds = ACCEPTANCE_FEED_IDS.map((id) => repoFeed(id));
    const delays = planCatchUps(acceptanceFeeds, new Map(), START_MS);

    for (const feed of acceptanceFeeds) {
      const delayMs = delays.get(feed.id);
      expect(delayMs, `${feed.id} should receive a catch-up`).toBeDefined();
      expect(delayMs!).toBeLessThan(feed.cadenceSec * 1000);

      if (feedHost(feed) !== "tie.digitraffic.fi") {
        expect(delayMs!, `${feed.id} on single host should fire in the first minute`).toBeLessThan(
          60_000,
        );
      }
    }

    const digitraffic = acceptanceFeeds
      .filter((f) => feedHost(f) === "tie.digitraffic.fi")
      .sort((a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id));
    const rate = digitraffic.reduce((sum, f) => sum + 1 / f.cadenceSec, 0);
    const spacingMs = 1000 / rate;
    const firstMs = feedOffsetSec(digitraffic[0]!.id) * 1000;
    expect(firstMs).toBeLessThan(60_000);
    digitraffic.forEach((feed, i) => {
      expect(delays.get(feed.id)).toBe(Math.round(firstMs + i * spacingMs));
    });
  });
});

describe("startScheduler startup catch-up", () => {
  it("runs a never-attempted feed once after its offset delay and keeps its regular cron", async () => {
    const granica = repoFeed("pl-granica-waits");
    const offsetSec = feedOffsetSec(granica.id);
    const runTimes: number[] = [];
    const runSource = vi.fn(async () => {
      runTimes.push(Date.now() - START_MS);
      return { count: 3, durationMs: 25 };
    });

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () => new Map(),
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync((offsetSec - 1) * 1000);
      expect(runSource).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      expect(runSource).toHaveBeenCalledTimes(1);
      expect(runTimes).toEqual([offsetSec * 1000]);

      // Still only the one catch-up run before the first regular cron slot (00:16:30).
      await vi.advanceTimersByTimeAsync(13 * 60_000);
      expect(runSource).toHaveBeenCalledTimes(1);

      // The regular cron schedule continues unchanged.
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(runSource).toHaveBeenCalledTimes(2);
      const firstRegularMs = Date.parse("2026-10-15T00:16:30.000Z") - START_MS;
      expect(runTimes[1]).toBe(firstRegularMs);
    } finally {
      stop();
    }
  });

  it("runs a stale feed once shortly after start", async () => {
    const granica = repoFeed("pl-granica-waits");
    const offsetSec = feedOffsetSec(granica.id);
    const runSource = vi.fn(async () => ({ count: 2, durationMs: 10 }));

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () =>
        new Map([
          [
            granica.id,
            operationalStatus(granica.id, {
              lastNetworkSuccessAt: new Date(START_MS - 3600_000).toISOString(),
              lastAttemptAt: new Date(START_MS - 3600_000).toISOString(),
            }),
          ],
        ]),
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync(offsetSec * 1000);
      expect(runSource).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("does not poll a fresh feed extra, waiting for its regular cron slot", async () => {
    const granica = repoFeed("pl-granica-waits");
    const runSource = vi.fn(async () => ({ count: 2, durationMs: 10 }));

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () =>
        new Map([
          [
            granica.id,
            operationalStatus(granica.id, {
              lastNetworkSuccessAt: new Date(START_MS - 300_000).toISOString(),
              lastAttemptAt: new Date(START_MS - 300_000).toISOString(),
            }),
          ],
        ]),
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(runSource).not.toHaveBeenCalled();

      // Fires at the regular 00:16:30 slot.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("skips a catch-up when a feed's last failed attempt is younger than its cadence, and catches up once stale", async () => {
    const recentFail = feedOnHost("xx-recent-fail", "https://recent-fail.example.test/feed", 1800);
    const staleFail = feedOnHost("xx-stale-fail", "https://stale-fail.example.test/feed", 1800);
    const called: string[] = [];
    const runSource = vi.fn(async (src) => {
      called.push(src.id);
      return { count: 0, durationMs: 10 };
    });

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [recentFail, staleFail],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () =>
        new Map([
          [
            recentFail.id,
            operationalStatus(recentFail.id, {
              lastAttemptAt: new Date(START_MS - 45_000).toISOString(),
            }),
          ],
          [
            staleFail.id,
            operationalStatus(staleFail.id, {
              lastAttemptAt: new Date(START_MS - 1800_000).toISOString(),
            }),
          ],
        ]),
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(called).toEqual([staleFail.id]);
    } finally {
      stop();
    }
  });

  it("skips a redundant catch-up when the regular cron fires at or before the catch-up delay", async () => {
    const granica = repoFeed("pl-granica-waits");
    // Regular cron fires at 00:16:30 (20 s away), earlier than the 30 s catch-up delay.
    vi.setSystemTime(new Date("2026-10-15T00:16:10.000Z"));
    const runSource = vi.fn(async () => ({ count: 2, durationMs: 10 }));

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () => new Map(),
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync(19_999);
      expect(runSource).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(runSource).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("never overlaps a running catch-up when a subsequent cron tick fires", async () => {
    const cameras = repoFeed("fi-digitraffic-cameras");
    const offsetSec = feedOffsetSec(cameras.id);
    let releaseFirst!: () => void;
    let active = 0;
    let maxActive = 0;
    const runSource = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      active -= 1;
      return { count: 1, durationMs: 500 };
    });

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [cameras],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () => new Map(),
      runSource,
    });

    try {
      // Catch-up starts at 00:02:28 and stays running past the 00:10:28 regular cron slot.
      await vi.advanceTimersByTimeAsync(offsetSec * 1000);
      expect(runSource).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
      expect(maxActive).toBe(1);
      expect(upsertSourceStatus).toHaveBeenCalledWith(
        sql,
        cameras.id,
        expect.objectContaining({ outcome: "skipped_overlap", networkValidated: false }),
      );

      releaseFirst();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      stop();
    }
  });

  it("skips a catch-up when an earlier poll of the same feed is already running", async () => {
    const granica = repoFeed("pl-granica-waits");
    const offsetSec = feedOffsetSec(granica.id);
    let release!: () => void;
    const runSource = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { count: 1, durationMs: 50 };
    });

    const job = scheduleFeed(granica, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
    });
    const cancel = scheduleCatchUp(granica, job!);

    try {
      const manual = job!.trigger();
      await vi.advanceTimersByTimeAsync(offsetSec * 1000);
      expect(runSource).toHaveBeenCalledTimes(1);
      expect(upsertSourceStatus).toHaveBeenCalledWith(
        sql,
        granica.id,
        expect.objectContaining({ outcome: "skipped_overlap", networkValidated: false }),
      );
      release();
      await manual;
    } finally {
      cancel?.();
      job?.stop();
    }
  });

  it("staggers stale feeds across hosts, spaces shared hosts at their steady rate, and skips fresh feeds", async () => {
    const granica = repoFeed("pl-granica-waits");
    const hostA1 = feedOnHost("xx-host-a-1", "https://shared.example.test/1", 600);
    const hostA2 = feedOnHost("xx-host-a-2", "https://shared.example.test/2", 600);
    const fresh = feedOnHost("xx-fresh-feed", "https://fresh.example.test/feed", 1800);
    const calls: { id: string; elapsedMs: number }[] = [];
    const inFlight = new InFlight();
    const readStatus = vi.fn(
      async () =>
        new Map<string, SourceOperationalStatus>([
          [
            hostA1.id,
            operationalStatus(hostA1.id, {
              lastNetworkSuccessAt: new Date(START_MS - 700_000).toISOString(),
            }),
          ],
          [
            fresh.id,
            operationalStatus(fresh.id, {
              lastNetworkSuccessAt: new Date(START_MS - 60_000).toISOString(),
            }),
          ],
        ]),
    );
    const runSource = vi.fn(async (src) => {
      calls.push({ id: src.id, elapsedMs: Date.now() - START_MS });
      return { count: 1, durationMs: 10 };
    });

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica, hostA1, hostA2, fresh],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      inFlight,
      readStatus,
      runSource,
    });

    try {
      const orderedShared = [hostA1, hostA2].sort(
        (a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id),
      );
      const sharedFirstMs = feedOffsetSec(orderedShared[0]!.id) * 1000;
      const sharedSecondMs = sharedFirstMs + 300_000;

      // Within the first minute, granica and the first shared-host feed run.
      await vi.advanceTimersByTimeAsync(60_000);
      await inFlight.done;
      expect(readStatus).toHaveBeenCalledTimes(1);
      expect(calls.map((c) => c.id).sort()).toEqual([granica.id, orderedShared[0]!.id].sort());
      expect(calls.find((c) => c.id === granica.id)!.elapsedMs).toBe(
        feedOffsetSec(granica.id) * 1000,
      );
      expect(calls.find((c) => c.id === orderedShared[0]!.id)!.elapsedMs).toBe(sharedFirstMs);

      // The second shared-host feed waits for the 300 s steady-state spacing (2 feeds @ 600 s).
      await vi.advanceTimersByTimeAsync(sharedSecondMs - 60_000);
      await inFlight.done;
      expect(calls.find((c) => c.id === orderedShared[1]!.id)?.elapsedMs).toBe(sharedSecondMs);
      expect(calls.some((c) => c.id === fresh.id)).toBe(false);
    } finally {
      stop();
    }
  });

  it("cancels pending catch-ups on stop before status finishes loading", async () => {
    const granica = repoFeed("pl-granica-waits");
    let resolveStatus!: (map: Map<string, SourceOperationalStatus>) => void;
    const readStatus = vi.fn(
      () =>
        new Promise<Map<string, SourceOperationalStatus>>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const runSource = vi.fn(async () => ({ count: 1, durationMs: 10 }));

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus,
      runSource,
    });

    stop();
    resolveStatus(new Map());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runSource).not.toHaveBeenCalled();
  });

  it("clears armed catch-up timers on stop after status resolves so no poll runs", async () => {
    const granica = repoFeed("pl-granica-waits");
    const offsetSec = feedOffsetSec(granica.id);
    const baselineTimers = vi.getTimerCount();
    const runSource = vi.fn(async () => ({ count: 1, durationMs: 10 }));

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () => new Map(),
      runSource,
    });

    // Let readStatus resolve so the catch-up timer is armed, without reaching the offset.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offsetSec).toBeGreaterThan(1);
    expect(runSource).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(baselineTimers + 1);

    stop();
    expect(vi.getTimerCount()).toBe(baselineTimers);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(runSource).not.toHaveBeenCalled();
  });

  it("catches up only the feeds this process schedules and skips status reads when given none", async () => {
    const granica = repoFeed("pl-granica-waits");
    const readStatus = vi.fn(async () => new Map<string, SourceOperationalStatus>());
    const runSource = vi.fn(async () => ({ count: 1, durationMs: 10 }));

    const stopEmpty = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [],
      primary: true,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus,
      runSource,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readStatus).not.toHaveBeenCalled();
      expect(runSource).not.toHaveBeenCalled();
    } finally {
      stopEmpty();
    }

    const stopPrimary = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: true,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus,
      runSource,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readStatus).toHaveBeenCalledTimes(1);
      expect(runSource).toHaveBeenCalledTimes(1);
      expect(runSource).toHaveBeenCalledWith(granica, expect.anything());
    } finally {
      stopPrimary();
    }
  });

  it("keeps the regular cron running if reading persisted status fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const granica = repoFeed("pl-granica-waits");
    const readStatus = vi.fn(async () => {
      throw new Error("db unreachable");
    });
    const runSource = vi.fn(async () => ({ count: 1, durationMs: 10 }));

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus,
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runSource).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "[scheduler] startup catch-up check failed",
        expect.any(Error),
      );

      // Regular cron still fires at 00:16:30.
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      warn.mockRestore();
    }
  });
});
