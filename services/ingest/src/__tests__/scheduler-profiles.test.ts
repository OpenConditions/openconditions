import { SecretsKey } from "@openconditions/core/server";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, expect, it, vi } from "vitest";
import { StorageGuard } from "../capacity/guard.js";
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
