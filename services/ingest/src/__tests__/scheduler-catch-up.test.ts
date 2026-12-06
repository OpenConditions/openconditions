import { SecretsKey } from "@openconditions/core/server";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedStatusStore } from "../feed-status.js";
import type { SourceOperationalStatus } from "../pipeline/source-status.js";
import { upsertSourceStatus } from "../pipeline/source-status.js";
import {
  feedCron,
  feedOffsetSec,
  needsCatchUp,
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

function statusWithSuccess(source: string, lastNetworkSuccessAt?: string): SourceOperationalStatus {
  return {
    source,
    ...(lastNetworkSuccessAt ? { lastNetworkSuccessAt } : {}),
    publicationRevision: lastNetworkSuccessAt ? 1 : 0,
    consecutiveFailures: 0,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(START_ISO) });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("feedOffsetSec and needsCatchUp", () => {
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

  it("flags never-succeeded and stale feeds while treating recent successes as fresh", () => {
    expect(needsCatchUp(1800, undefined, START_MS)).toBe(true);
    expect(needsCatchUp(1800, new Date(START_MS - 1800_000).toISOString(), START_MS)).toBe(true);
    expect(needsCatchUp(1800, new Date(START_MS - 1801_000).toISOString(), START_MS)).toBe(true);
    expect(needsCatchUp(1800, new Date(START_MS - 1799_000).toISOString(), START_MS)).toBe(false);
    expect(needsCatchUp(1800, new Date(START_MS - 60_000).toISOString(), START_MS)).toBe(false);
  });
});

describe("scheduleFeed startup catch-up", () => {
  it("runs a never-succeeded feed once at its per-feed seconds offset and keeps its regular cron", async () => {
    const granica = repoFeed("pl-granica-waits");
    const offsetSec = feedOffsetSec(granica.id);
    const runTimes: number[] = [];
    const runSource = vi.fn(async () => {
      runTimes.push(Date.now() - START_MS);
      return { count: 3, durationMs: 25 };
    });

    const job = scheduleFeed(granica, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
      catchUp: { lastSuccessAt: undefined },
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
      job?.stop();
    }
  });

  it("runs a stale feed once shortly after start", async () => {
    const granica = repoFeed("pl-granica-waits");
    const offsetSec = feedOffsetSec(granica.id);
    const runSource = vi.fn(async () => ({ count: 2, durationMs: 10 }));

    const job = scheduleFeed(granica, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
      catchUp: { lastSuccessAt: new Date(START_MS - 3600_000).toISOString() },
    });

    try {
      await vi.advanceTimersByTimeAsync(offsetSec * 1000);
      expect(runSource).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      job?.stop();
    }
  });

  it("does not poll a fresh feed extra, waiting for its regular cron slot", async () => {
    const granica = repoFeed("pl-granica-waits");
    const runSource = vi.fn(async () => ({ count: 2, durationMs: 10 }));

    const job = scheduleFeed(granica, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
      catchUp: { lastSuccessAt: new Date(START_MS - 300_000).toISOString() },
    });

    try {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(runSource).not.toHaveBeenCalled();

      // Fires at the regular 00:16:30 slot.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      job?.stop();
    }
  });

  it("skips a redundant catch-up when the regular cron fires at or before the catch-up offset", async () => {
    const granica = repoFeed("pl-granica-waits");
    // Regular cron fires at 00:16:30 (20s away), earlier than the 30s catch-up offset.
    vi.setSystemTime(new Date("2026-10-15T00:16:10.000Z"));
    const runSource = vi.fn(async () => ({ count: 2, durationMs: 10 }));

    const job = scheduleFeed(granica, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
      catchUp: { lastSuccessAt: undefined },
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runSource).toHaveBeenCalledTimes(1);
    } finally {
      job?.stop();
    }
  });

  it("never overlaps a running poll when a catch-up or subsequent cron tick fires", async () => {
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

    const job = scheduleFeed(cameras, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
      catchUp: { lastSuccessAt: undefined },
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
      job?.stop();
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
      catchUp: { lastSuccessAt: undefined },
    });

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
      job?.stop();
    }
  });

  it("cancels a pending catch-up when the job is stopped", async () => {
    const granica = repoFeed("pl-granica-waits");
    const runSource = vi.fn(async () => ({ count: 1, durationMs: 10 }));

    const job = scheduleFeed(granica, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { sql, fetch: vi.fn(), now: () => new Date().toISOString() },
      env: {},
      runSource,
      catchUp: { lastSuccessAt: undefined },
    });

    job!.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runSource).not.toHaveBeenCalled();
  });
});

describe("startScheduler catch-up", () => {
  it("staggers stale feeds across their per-feed seconds offsets and skips fresh feeds", async () => {
    const granica = repoFeed("pl-granica-waits");
    const cameras = repoFeed("fi-digitraffic-cameras");
    const fresh = testFeed({ id: "xx-fresh-feed", cadenceSec: 1800 });
    const calls: { id: string; elapsedMs: number }[] = [];
    const inFlight = new InFlight();
    const readStatus = vi.fn(
      async () =>
        new Map<string, SourceOperationalStatus>([
          [cameras.id, statusWithSuccess(cameras.id, new Date(START_MS - 700_000).toISOString())],
          [fresh.id, statusWithSuccess(fresh.id, new Date(START_MS - 60_000).toISOString())],
        ]),
    );
    const runSource = vi.fn(async (src) => {
      calls.push({ id: src.id, elapsedMs: Date.now() - START_MS });
      return { count: 1, durationMs: 10 };
    });

    const stop = startScheduler(sql, maintenanceSql, new FeedStatusStore(), REPO_CATALOG, {
      feeds: [granica, cameras, fresh],
      primary: false,
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      inFlight,
      readStatus,
      runSource,
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await inFlight.done;
      expect(readStatus).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([
        { id: cameras.id, elapsedMs: feedOffsetSec(cameras.id) * 1000 },
        { id: granica.id, elapsedMs: feedOffsetSec(granica.id) * 1000 },
      ]);
      expect(calls[0]!.elapsedMs).not.toBe(calls[1]!.elapsedMs);
    } finally {
      stop();
    }
  });

  it("cancels pending catch-ups on stop, including before status finishes loading", async () => {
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
