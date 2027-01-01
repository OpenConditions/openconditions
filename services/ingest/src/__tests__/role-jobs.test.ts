import { SecretsKey } from "@openconditions/core/server";
import { productionRegistry } from "@openconditions/model-registry";
import * as storage from "@openconditions/storage";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAbandonedAttempts } from "../authority/permit.js";
import { FeedStatusStore } from "../feed-status.js";
import { rebindOnBoot } from "../pipeline/rebind.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { pruneSourcePollAttempts } from "../pipeline/source-status.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { evictRawPayloads } from "../raw/evict.js";
import { purgeForbiddenRaw } from "../raw/purge.js";
import { startRecordJobs } from "../record-jobs.js";
import { startScheduler } from "../scheduler.js";
import { testPlan } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("@openconditions/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openconditions/storage")>()),
  maintainObservationPartitions: vi.fn(async () => ({ created: [], dropped: [] })),
  rollupObservations: vi.fn(async () => ({ rows: 0 })),
  pruneRollups: vi.fn(async () => ({ hourly: 0, daily: 0, retired: 0 })),
  pruneRevisions: vi.fn(async () => 0),
  sweepRecords: vi.fn(async () => ({})),
  refreshFlippedFusions: vi.fn(async () => 0),
}));
vi.mock("../raw/evict.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../raw/evict.js")>()),
  evictRawPayloads: vi.fn(async () => ({ evict: [], purged: 0, rung: 0, hotEvicted: [] })),
}));
vi.mock("../authority/permit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../authority/permit.js")>()),
  closeAbandonedAttempts: vi.fn(async () => 0),
}));
vi.mock("../raw/purge.js", () => ({
  purgeForbiddenRaw: vi.fn(async () => ({ removed: new Map(), pending: [] })),
}));
vi.mock("../pipeline/segment-speed.js", () => ({ refreshSegmentSpeed: vi.fn(async () => {}) }));
vi.mock("../pipeline/travel-time-match.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/travel-time-match.js")>()),
  bindTravelTimeRoutes: vi.fn(async () => ({ bound: 0, matched: 0, more: false })),
}));
vi.mock("../pipeline/rebind.js", () => ({ rebindOnBoot: vi.fn(async () => ({ rebound: 0 })) }));
vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  pruneSourcePollAttempts: vi.fn(async () => ({ deleted: 0 })),
}));

const sql = {} as never;
const maintenanceSql = {} as never;
const HOUR_MS = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-10-15T00:00:30Z") });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Runs the jobs `start` starts through an hour, then stops them. */
async function anHourOf(start: () => () => void): Promise<void> {
  const stop = start();
  try {
    await vi.advanceTimersByTimeAsync(HOUR_MS);
  } finally {
    stop();
  }
}

describe("the record jobs", () => {
  const env = { OPENCONDITIONS_RAW_DIR: "/data/raw" };
  const options = { registry: productionRegistry(), instanceId: "local", env };

  it("all run on the primary, raw eviction of its own archive included", async () => {
    await anHourOf(() =>
      startRecordJobs(sql, maintenanceSql, { ...options, authority: stubAuthority("primary") }),
    );
    expect(storage.maintainObservationPartitions).toHaveBeenCalled();
    expect(storage.rollupObservations).toHaveBeenCalled();
    expect(storage.sweepRecords).toHaveBeenCalled();
    expect(storage.refreshFlippedFusions).toHaveBeenCalled();
    expect(evictRawPayloads).toHaveBeenCalledWith(
      maintenanceSql,
      expect.objectContaining({ dir: "/data/raw" }),
    );
    expect(purgeForbiddenRaw).toHaveBeenCalledWith(
      maintenanceSql,
      expect.objectContaining({ dir: "/data/raw", role: "primary" }),
    );
  });

  it("leave a heavy process only the eviction of its own archive", async () => {
    await anHourOf(() =>
      startRecordJobs(sql, maintenanceSql, { ...options, authority: stubAuthority("heavy") }),
    );
    expect(storage.maintainObservationPartitions).not.toHaveBeenCalled();
    expect(storage.rollupObservations).not.toHaveBeenCalled();
    expect(storage.sweepRecords).not.toHaveBeenCalled();
    expect(storage.refreshFlippedFusions).not.toHaveBeenCalled();
    expect(purgeForbiddenRaw).toHaveBeenCalledWith(
      maintenanceSql,
      expect.objectContaining({ dir: "/data/raw", role: "heavy" }),
    );
    expect(evictRawPayloads).toHaveBeenCalledWith(
      maintenanceSql,
      expect.objectContaining({ dir: "/data/raw" }),
    );
  });
});

describe("the scheduler", () => {
  const start = (primary: boolean) => () => {
    const scheduler = startScheduler(
      sql,
      maintenanceSql,
      new FeedStatusStore(),
      testPlan([], { role: primary ? "primary" : "heavy" }),
      {
        authority: stubAuthority(primary ? "primary" : "heavy"),
        secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      },
    );
    return () => scheduler.stop();
  };

  it("runs the segment refresh, poll-history pruning and boot rebind on the primary", async () => {
    await anHourOf(start(true));
    expect(rebindOnBoot).toHaveBeenCalledOnce();
    expect(refreshSegmentSpeed).toHaveBeenCalled();
    expect(closeAbandonedAttempts).toHaveBeenCalled();
    expect(pruneSourcePollAttempts).toHaveBeenCalled();
  });

  it("neither matches nor routes on travel times unless the operator says so", async () => {
    for (const value of [undefined, "", "false", "1", "ture"]) {
      vi.stubEnv("TRAVEL_TIME_ROUTING", value);
      await anHourOf(start(true));
    }
    expect(bindTravelTimeRoutes).not.toHaveBeenCalled();
    expect(refreshSegmentSpeed).toHaveBeenCalled();
    for (const [, , options] of vi.mocked(refreshSegmentSpeed).mock.calls)
      expect(options).toEqual({ travelTimes: false });
  });

  it("matches travel-time routes apart from the refresh once opted in", async () => {
    vi.stubEnv("TRAVEL_TIME_ROUTING", " True ");
    await anHourOf(start(true));
    expect(bindTravelTimeRoutes).toHaveBeenCalledWith(maintenanceSql, expect.any(Function));
    expect(refreshSegmentSpeed).toHaveBeenLastCalledWith(sql, expect.any(Function), {
      travelTimes: true,
    });
    vi.clearAllMocks();
    await anHourOf(start(false));
    expect(bindTravelTimeRoutes).not.toHaveBeenCalled();
  });

  it("runs none of them on a heavy process", async () => {
    await anHourOf(start(false));
    expect(rebindOnBoot).not.toHaveBeenCalled();
    expect(refreshSegmentSpeed).not.toHaveBeenCalled();
    expect(pruneSourcePollAttempts).not.toHaveBeenCalled();
  });
});
