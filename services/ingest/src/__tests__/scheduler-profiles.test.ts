import { SecretsKey } from "@openconditions/core/server";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, expect, it, vi } from "vitest";
import { NoRoom, StorageGuard } from "../capacity/guard.js";
import { jobCheckpoint } from "../capacity/jobs.js";
import { FeedStatusStore } from "../feed-status.js";
import { deriveSegmentProfiles } from "../pipeline/segment-profile.js";
import { runSegmentRebuild } from "../pipeline/segment-rebuild.js";
import { startScheduler } from "../scheduler.js";
import { testPlan } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../authority/auxiliary.js", () => ({
  runJob: async (_deps: unknown, _job: unknown, run: (work: object) => unknown) => run({}),
}));
vi.mock("../pipeline/rebind.js", () => ({ rebindOnBoot: async () => ({ rebound: 0 }) }));
vi.mock("../pipeline/segment-rebuild.js", () => ({ runSegmentRebuild: vi.fn() }));
vi.mock("../pipeline/segment-profile.js", () => ({ deriveSegmentProfiles: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("rechecks WAL across job transactions before admitting the next batch", async () => {
  const hold = vi.fn(async () => {});
  const authority = stubAuthority();
  let wal = 0;
  const seen: unknown[] = [];
  const store = async (_query: TemplateStringsArray, from: unknown) => {
    seen.push(from);
    return [
      {
        capacity: { databaseBytes: 1000, maintenanceBytes: 50, reserveBytes: 100 },
        used: "800",
        lsn: "0/123",
        wal: String(wal),
      },
    ];
  };
  const check = jobCheckpoint({ hold }, { ...authority, store: store as never }, () => 100);
  const tx = {} as never;
  await check(tx);
  wal = 150;
  await check(tx);
  wal++;
  await expect(check({} as never)).rejects.toThrow(NoRoom);
  expect(hold).toHaveBeenCalledTimes(2);
  expect(seen).toEqual([null, "0/123", "0/123"]);
});

it.each([
  { schedule: "", graphReady: true, profiles: 1 },
  { schedule: "", graphReady: false, profiles: 0 },
  { schedule: "off", graphReady: true, profiles: 0 },
  { schedule: "12 2 * * *", graphReady: true, profiles: 0 },
])(
  "derives once after graph activation unless independently scheduled (%j)",
  async ({ schedule, graphReady, profiles }) => {
    vi.useFakeTimers({ now: new Date("2026-10-15T00:00:55Z") });
    vi.stubEnv("SEGMENT_REBUILD_CRON", "* * * * *");
    vi.stubEnv("SEGMENT_PROFILE_CRON", schedule);
    vi.mocked(runSegmentRebuild).mockResolvedValue({
      imported: 1,
      built: 1,
      encoded: 1,
      matched: 0,
      rebound: 0,
      graphReady,
    });
    vi.mocked(deriveSegmentProfiles).mockResolvedValue({ upserted: 0 });
    const scheduler = startScheduler(
      {} as never,
      {} as never,
      new FeedStatusStore(),
      testPlan([]),
      {
        authority: stubAuthority(),
        secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(6000);
      expect(runSegmentRebuild).toHaveBeenCalledOnce();
      expect(deriveSegmentProfiles).toHaveBeenCalledTimes(profiles);
      if (profiles)
        expect(runSegmentRebuild).toHaveBeenCalledBefore(vi.mocked(deriveSegmentProfiles));
    } finally {
      scheduler.stop();
    }
  },
);

it("holds graph space until the rebuild settles even if a stage fails", async () => {
  vi.useFakeTimers({ now: new Date("2026-10-15T00:00:55Z") });
  vi.stubEnv("SEGMENT_REBUILD_CRON", "* * * * *");
  const guard = new StorageGuard(async () => ({
    database: { free: 300 * 2 ** 20, reserve: 100 * 2 ** 20 },
  }));
  let held = false;
  vi.mocked(runSegmentRebuild).mockImplementation(async (_sql, deps) => {
    await deps.recheck?.();
    held = guard.lacks("database", 100 * 2 ** 20) !== undefined;
    throw new Error("stage failed");
  });
  const sql = async () => [{ bytes: "1000" }];
  const scheduler = startScheduler({} as never, sql as never, new FeedStatusStore(), testPlan([]), {
    authority: stubAuthority(),
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    guard,
  });
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(held).toBe(true);
    await guard.look();
    expect(guard.places()[0]?.free).toBe(300 * 2 ** 20);
  } finally {
    scheduler.stop();
  }
});

it("waits for bulk work to release the weekly profile's room, then settles the profile claim", async () => {
  vi.useFakeTimers({ now: new Date("2026-10-15T00:00:55Z") });
  vi.stubEnv("SEGMENT_REBUILD_CRON", "off");
  vi.stubEnv("SEGMENT_PROFILE_CRON", "* * * * *");
  const mib = 2 ** 20;
  const guard = new StorageGuard(async () => ({
    database: { free: 300 * mib, reserve: 100 * mib },
  }));
  const bulk = await guard.admit("bulk", "database", 150 * mib);
  let profileHadRoom = false;
  vi.mocked(deriveSegmentProfiles).mockImplementation(async () => {
    await guard.look();
    profileHadRoom = guard.lacks("database", 100 * mib) !== undefined;
    return { upserted: 0 };
  });
  const sql = async () => [{ bytes: String(16 * mib) }];
  const scheduler = startScheduler({} as never, sql as never, new FeedStatusStore(), testPlan([]), {
    authority: stubAuthority(),
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    guard,
  });
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(deriveSegmentProfiles).not.toHaveBeenCalled();
    await (await guard.admit("events", "database", 60 * mib))!.release();
    await bulk!.release();
    await guard.look();
    await vi.advanceTimersByTimeAsync(1);
    expect(profileHadRoom).toBe(true);
    expect(deriveSegmentProfiles).toHaveBeenCalledOnce();
    await guard.look();
    expect(guard.places()[0]?.free).toBe(300 * mib);
  } finally {
    scheduler.stop();
  }
});

it("keeps the active graph untouched when the PBF scratch device cannot fit the download", async () => {
  vi.useFakeTimers({ now: new Date("2026-10-15T00:00:55Z") });
  vi.stubEnv("SEGMENT_REBUILD_CRON", "* * * * *");
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([
      { id: "nl", tz: "UTC", bbox: [1, 1, 2, 2], pbfUrls: ["https://example.invalid/nl.osm.pbf"] },
    ]),
  );
  vi.stubEnv("OPENCONDITIONS_DOWNLOAD_MAX_BYTES", String(8 * 2 ** 30));
  const guard = new StorageGuard(async () => ({
    database: { free: 40 * 2 ** 30, reserve: 2 ** 30 },
    scratch: { free: 4 * 2 ** 30, reserve: 2 ** 30 },
  }));
  const sql = async () => [{ bytes: "1000" }];
  const scheduler = startScheduler({} as never, sql as never, new FeedStatusStore(), testPlan([]), {
    authority: stubAuthority(),
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    guard,
  });
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(runSegmentRebuild).not.toHaveBeenCalled();
    await guard.look();
    expect(guard.places().map((r) => r.free)).toEqual([40 * 2 ** 30, 4 * 2 ** 30]);
  } finally {
    scheduler.stop();
  }
});
