import { SecretsKey } from "@openconditions/core/server";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FeedStatusStore } from "../feed-status.js";
import { drainBindingQueue } from "../pipeline/bind-records.js";
import { startScheduler } from "../scheduler.js";
import { InFlight } from "../shutdown.js";
import { repoFeed, testPlan } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/rebind.js", () => ({ rebindOnBoot: async () => ({ rebound: 0 }) }));
vi.mock("../pipeline/bind-records.js", () => ({ drainBindingQueue: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-10-15T00:01:00Z") });
  vi.stubEnv("SEGMENT_REBUILD_CRON", "off");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const secretsKey = SecretsKey.parse(TEST_SECRETS_KEY);
const sql = {} as never;
test("a primary with no polls drains periodically, coalesces requests and stops with work in flight", async () => {
  let finish!: (value: Awaited<ReturnType<typeof drainBindingQueue>>) => void;
  vi.mocked(drainBindingQueue).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const inFlight = new InFlight();
  const scheduler = startScheduler(sql, sql, new FeedStatusStore(), testPlan([]), {
    authority: stubAuthority(),
    secretsKey,
    inFlight,
  });
  try {
    await vi.advanceTimersByTimeAsync(120_000);
    expect(drainBindingQueue).toHaveBeenCalledTimes(1);
    scheduler.stop();
    const ended = vi.fn();
    void inFlight.done.then(ended);
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).not.toHaveBeenCalled();
    finish({
      attempted: 0,
      bound: 0,
      skippedUnchanged: 0,
      cleared: 0,
      writeErrors: 0,
      byStatus: {},
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended).toHaveBeenCalledOnce();
    expect(drainBindingQueue).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
  }
});

test("scheduled JMA polls run without a raw archive, while ordinary polls keep theirs", async () => {
  const archives = new Map<string, boolean>();
  const scheduler = startScheduler(
    sql,
    sql,
    new FeedStatusStore(),
    testPlan(["jp-jma-quakes", "jp-jma-alerts", "pl-granica-waits"].map(repoFeed), {
      role: "heavy",
    }),
    {
      authority: stubAuthority("heavy"),
      secretsKey,
      readStatus: async () => new Map(),
      runSource: async (feed, deps) => {
        archives.set(feed.id, !!deps.raw);
        return { count: 0, durationMs: 1 };
      },
    },
  );
  try {
    await vi.advanceTimersByTimeAsync(120_000);
    expect(Object.fromEntries(archives)).toEqual({
      "jp-jma-alerts": false,
      "jp-jma-quakes": false,
      "pl-granica-waits": true,
    });
    expect(drainBindingQueue).not.toHaveBeenCalled();
  } finally {
    scheduler.stop();
  }
});
