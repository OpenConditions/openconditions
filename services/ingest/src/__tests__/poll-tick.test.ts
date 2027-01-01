import { describe, expect, it, vi } from "vitest";
import { scheduleFeed } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { createRoleState, runSource } from "../pipeline/run.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

describe("a feed slower than an hour", () => {
  it("is scheduled on an hourly tick, which cron can express", () => {
    const vienna = repoFeed("at-9-vienna-parking");
    expect(vienna.cadenceSec).toBe(604_800);
    const sql = {} as never;
    const job = scheduleFeed(vienna, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        authority: stubAuthority(),
        sql,
        fetch: vi.fn(),
        now: () => "2026-10-05T00:00:00.000Z",
      },
      env: {},
    });
    try {
      expect(job).toBeDefined();
      const start = new Date("2026-10-05T00:00:00Z");
      const [first, second] = job!.nextRuns(2, start);
      expect(first!.getTime() - start.getTime()).toBeLessThanOrEqual(HOUR_MS);
      expect(second!.getTime() - first!.getTime()).toBe(HOUR_MS);
    } finally {
      job?.stop();
    }
  });

  it("is not polled again on a tick before its cadence ends", async () => {
    const vienna = repoFeed("at-9-vienna-parking");
    const now = Date.parse("2026-10-05T12:00:00.000Z");
    const roles = createRoleState();
    roles.lastFetchedAt["main"] = now - 4 * DAY_MS;
    const fetch = vi.fn();
    const result = await runSource(vienna, {
      authority: stubAuthority(),
      sql: {} as never,
      fetch,
      now: () => new Date(now).toISOString(),
      roles,
    });
    expect(result).toEqual({ count: 0, durationMs: 0, notDue: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("allows timer jitter at the weekly boundary but never polls a minute early", async () => {
    const vienna = repoFeed("at-9-vienna-parking");
    const now = Date.parse("2026-10-05T12:00:00.000Z");
    const roles = createRoleState();
    roles.lastFetchedAt["main"] = now - 7 * DAY_MS + 60_000;
    const begin = vi.fn(() => {
      throw new Error("polled");
    });
    const poll = (elapsed: number) =>
      runSource(vienna, {
        authority: { ...stubAuthority(), store: { begin } as never },
        sql: {} as never,
        fetch: vi.fn(),
        now: () => new Date(now + elapsed).toISOString(),
        roles,
      });
    expect(await poll(0)).toMatchObject({ notDue: true });
    expect(begin).not.toHaveBeenCalled();
    await expect(poll(55_000)).rejects.toThrow(/^polled$/);
    expect(begin).toHaveBeenCalledOnce();
  });
});
