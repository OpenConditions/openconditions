import { SecretsKey } from "@openconditions/core/server";
import { productionRegistry } from "@openconditions/model-registry";
import * as storage from "@openconditions/storage";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAbandonedAttempts } from "../authority/permit.js";
import type { Hold } from "../capacity/reservations.js";
import { FeedStatusStore } from "../feed-status.js";
import { drainBindingQueue } from "../pipeline/bind-records.js";
import { rebindOnBoot } from "../pipeline/rebind.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { pruneSourcePollAttempts } from "../pipeline/source-status.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { evictRawPayloads } from "../raw/evict.js";
import { purgeForbiddenRaw } from "../raw/purge.js";
import { startRecordJobs } from "../record-jobs.js";
import { collectReleases } from "../releases/store.js";
import { startScheduler } from "../scheduler.js";
import { testPlan } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("@openconditions/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openconditions/storage")>()),
  maintainObservationPartitions: vi.fn(async () => ({ created: [], dropped: [], busy: [] })),
  analyzeClosedObservationPartitions: vi.fn(async () => []),
  rollupObservations: vi.fn(async () => ({ rows: 0 })),
  pruneRollups: vi.fn(async () => ({ hourly: 0, daily: 0, retired: 0 })),
  pruneRevisions: vi.fn(async () => 0),
  pruneObservationMetadata: vi.fn(async () => ({})),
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
vi.mock("../pipeline/bind-records.js", () => ({ drainBindingQueue: vi.fn() }));
vi.mock("../pipeline/travel-time-match.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/travel-time-match.js")>()),
  bindTravelTimeRoutes: vi.fn(async () => ({ bound: 0, matched: 0, more: false })),
}));
vi.mock("../pipeline/rebind.js", () => ({ rebindOnBoot: vi.fn(async () => ({ rebound: 0 })) }));
vi.mock("../releases/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../releases/store.js")>()),
  collectReleases: vi.fn(async () => ({ releases: 0, contents: 0 })),
}));
vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  pruneSourcePollAttempts: vi.fn(async () => ({ deleted: 0 })),
}));

// Release retention opens its transaction in the scheduler itself.
const transaction = (parts: TemplateStringsArray) => {
  if (parts[0]?.includes("FROM conditions.ingest_role_lease")) return [{}];
  if (parts[0]?.includes("pg_current_xact_id_if_assigned")) return [{ xid: null, pid: 1 }];
  return [];
};
const sql = { pool: "writer" } as never;
const maintenanceSql = {
  pool: "maintenance",
  begin: async (_options: string, run: (tx: typeof transaction) => unknown) => run(transaction),
} as never;
const maintenancePool = expect.objectContaining({ pool: "maintenance" });
const HOUR_MS = 3_600_000;

beforeEach(() => {
  // Cron runs in local time. Keep this hour clear of the nightly jobs.
  vi.useFakeTimers({ now: new Date(2026, 9, 15, 0, 0, 30) });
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
    expect(storage.analyzeClosedObservationPartitions).toHaveBeenCalled();
    expect(storage.rollupObservations).toHaveBeenCalled();
    expect(storage.sweepRecords).toHaveBeenCalled();
    expect(storage.pruneObservationMetadata).toHaveBeenCalled();
    expect(storage.refreshFlippedFusions).toHaveBeenCalled();
    expect(evictRawPayloads).toHaveBeenCalledWith(
      maintenancePool,
      expect.objectContaining({ dir: "/data/raw" }),
    );
    expect(purgeForbiddenRaw).toHaveBeenCalledWith(
      maintenancePool,
      expect.objectContaining({ dir: "/data/raw", role: "primary" }),
    );
  });

  it("come back soon to a closing or an expired day that a poll kept them from, not an hour later", async () => {
    vi.mocked(storage.rollupObservations).mockResolvedValueOnce({ rows: 0, waiting: true });
    vi.mocked(storage.maintainObservationPartitions).mockResolvedValueOnce({
      created: [],
      dropped: [],
      busy: ["observation_r1_d20261013"],
    });
    const at = { rollup: [] as number[], partitions: [] as number[] };
    const noting =
      <T>(times: number[], answer: T) =>
      async () => {
        times.push(Date.now());
        return answer;
      };
    vi.mocked(storage.rollupObservations).mockImplementation(noting(at.rollup, { rows: 0 }));
    vi.mocked(storage.maintainObservationPartitions).mockImplementation(
      noting(at.partitions, { created: [], dropped: [], busy: [] }),
    );
    await anHourOf(() =>
      startRecordJobs(sql, maintenanceSql, { ...options, authority: stubAuthority("primary") }),
    );
    // The first try of each answered from the queue above: this is the second, and then the cron's.
    const minute = (t: number) => new Date(t).getMinutes();
    expect([at.rollup.map(minute), at.partitions.map(minute)]).toEqual([
      [0, 5],
      [0, 5],
    ]);
  });

  it("see to the history at the start, its partitions before its hours, also where one of the two fails", async () => {
    const order: string[] = [];
    vi.mocked(storage.maintainObservationPartitions).mockImplementation(async () => {
      order.push("partitions");
      throw new Error("no right to");
    });
    vi.mocked(storage.rollupObservations).mockImplementation(async (_sql, { period }) => {
      order.push(period);
      return { rows: 0 };
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = startRecordJobs(sql, maintenanceSql, {
      ...options,
      authority: stubAuthority("primary"),
    });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(order).toEqual(["partitions", "hourly"]);
    expect(logged).toHaveBeenCalledWith(expect.stringMatching(/history failed/), expect.anything());
    logged.mockRestore();
  });

  it("see to the history at once where a poll finds it behind, never twice at a time nor over and over", async () => {
    const at: number[] = [];
    let running = 0;
    vi.mocked(storage.maintainObservationPartitions).mockResolvedValue({
      created: [],
      dropped: [],
      busy: [],
    });
    vi.mocked(storage.rollupObservations).mockImplementation(async () => {
      expect(++running).toBe(1);
      at.push(new Date().getMinutes());
      await new Promise((done) => setTimeout(done, 90_000));
      running--;
      return { rows: 0 };
    });
    let look = () => {};
    const guard = {
      onLook: (tell: () => void) => {
        look = tell;
        return () => {};
      },
      holds: vi.fn((): Hold | undefined => undefined),
    };
    const stop = startRecordJobs(sql, maintenanceSql, {
      ...options,
      authority: stubAuthority("primary"),
      guard,
    });
    /** Looks every half minute, as the guard does. */
    const pass = async (minutes: number) => {
      for (let i = 0; i < minutes * 2; i++) {
        look();
        await vi.advanceTimersByTimeAsync(30_000);
      }
    };
    await pass(10);
    expect(at).toEqual([0, 5]);
    guard.holds.mockReturnValue({ reason: "no_room", message: "held" });
    await pass(5);
    expect(at).toEqual([0, 5]);
    // The run asked for does not help, and is not repeated before the next one is due.
    guard.holds.mockReturnValue({ reason: "rollups", message: "held" });
    await pass(20);
    expect(at).toEqual([0, 5, 15]);
    await pass(35);
    expect(at).toEqual([0, 5, 15, 5]);
    stop();
  });

  it("leave a heavy process only the eviction of its own archive", async () => {
    await anHourOf(() =>
      startRecordJobs(sql, maintenanceSql, { ...options, authority: stubAuthority("heavy") }),
    );
    expect(storage.maintainObservationPartitions).not.toHaveBeenCalled();
    expect(storage.analyzeClosedObservationPartitions).not.toHaveBeenCalled();
    expect(storage.rollupObservations).not.toHaveBeenCalled();
    expect(storage.sweepRecords).not.toHaveBeenCalled();
    expect(storage.pruneObservationMetadata).not.toHaveBeenCalled();
    expect(storage.refreshFlippedFusions).not.toHaveBeenCalled();
    expect(purgeForbiddenRaw).toHaveBeenCalledWith(
      maintenancePool,
      expect.objectContaining({ dir: "/data/raw", role: "heavy" }),
    );
    expect(evictRawPayloads).toHaveBeenCalledWith(
      maintenancePool,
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
    expect(drainBindingQueue).toHaveBeenCalled();
    expect(collectReleases).toHaveBeenCalledOnce();
    expect(refreshSegmentSpeed).toHaveBeenCalled();
    expect(closeAbandonedAttempts).toHaveBeenCalled();
    expect(pruneSourcePollAttempts).toHaveBeenCalled();
  });

  it.each([undefined, "", "false", "1", "ture"])(
    "neither matches nor routes on travel times with TRAVEL_TIME_ROUTING=%j",
    async (value) => {
      vi.stubEnv("TRAVEL_TIME_ROUTING", value);
      await anHourOf(start(true));
      expect(bindTravelTimeRoutes).not.toHaveBeenCalled();
      expect(refreshSegmentSpeed).toHaveBeenCalled();
      for (const [, , options] of vi.mocked(refreshSegmentSpeed).mock.calls)
        expect(options).toEqual({ travelTimes: false, beforeBatch: undefined });
    },
  );

  it("matches travel-time routes apart from the refresh once opted in", async () => {
    vi.stubEnv("TRAVEL_TIME_ROUTING", " True ");
    await anHourOf(start(true));
    expect(bindTravelTimeRoutes).toHaveBeenCalledWith(maintenancePool, expect.any(Function), {
      beforeBatch: undefined,
    });
    expect(refreshSegmentSpeed).toHaveBeenLastCalledWith(sql, expect.any(Function), {
      travelTimes: true,
      beforeBatch: undefined,
    });
    vi.clearAllMocks();
    await anHourOf(start(false));
    expect(bindTravelTimeRoutes).not.toHaveBeenCalled();
  });

  it("runs none of them on a heavy process", async () => {
    await anHourOf(start(false));
    expect(rebindOnBoot).not.toHaveBeenCalled();
    expect(drainBindingQueue).not.toHaveBeenCalled();
    expect(collectReleases).not.toHaveBeenCalled();
    expect(refreshSegmentSpeed).not.toHaveBeenCalled();
    expect(closeAbandonedAttempts).not.toHaveBeenCalled();
    expect(pruneSourcePollAttempts).not.toHaveBeenCalled();
  });
});
