import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedMetrics } from "../feed-metrics.js";
import { FeedStatusStore } from "../feed-status.js";
import { createMetricsServer, metricsPortFromEnv, startStatusRefresh } from "../metrics-server.js";
import type { RunResult } from "../pipeline/run.js";
import type { SourceOperationalStatus } from "../pipeline/source-status.js";
import { runFeedOnce, scheduleFeed } from "../scheduler.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  upsertSourceStatus: vi.fn(async () => {}),
}));

const feed = testFeed({ id: "demo" });
const labels = 'feed="demo",domain="roads"';
const deps = { sql: {} as never, fetch: vi.fn(), now: () => "2026-12-28T00:00:00.000Z", env: {} };

function scheduled(): FeedMetrics {
  const metrics = new FeedMetrics();
  metrics.schedule(feed);
  return metrics;
}

const poll = (metrics: FeedMetrics, runSource: () => Promise<RunResult>) =>
  runFeedOnce(feed, deps, new FeedStatusStore(), { metrics, runSource });

/** The exposition's sample lines, without help, types and buckets. */
async function samples(metrics: FeedMetrics): Promise<string[]> {
  const text = await metrics.registry.metrics();
  return text.split("\n").filter((l) => l !== "" && !l.startsWith("#") && !l.includes("_bucket"));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("poll metrics", () => {
  it("counts each poll by outcome, with its duration and the records it wrote", async () => {
    const metrics = scheduled();
    await poll(metrics, async () => ({ count: 3, durationMs: 1, outcome: "changed" }));
    await poll(metrics, async () => ({ count: 2, durationMs: 1, outcome: "changed" }));
    await poll(metrics, async () => ({ count: 0, durationMs: 1, outcome: "partial", error: "x" }));
    const lines = await samples(metrics);
    expect(lines).toContain(`openconditions_feed_poll_total{${labels},outcome="changed"} 2`);
    expect(lines).toContain(`openconditions_feed_poll_total{${labels},outcome="partial"} 1`);
    expect(lines).toContain(`openconditions_feed_poll_total{${labels},outcome="failed"} 0`);
    expect(lines).toContain(`openconditions_feed_records_written_total{${labels}} 5`);
    expect(lines).toContain(`openconditions_feed_poll_duration_seconds_count{${labels}} 3`);
  });

  it("counts a thrown and a swallowed failure as failed, without the message", async () => {
    const metrics = scheduled();
    await poll(metrics, async () => {
      throw new Error("GET https://user:hunter2@example.test/?key=hunter2 failed");
    });
    await poll(metrics, async () => ({ count: 0, durationMs: 1, error: "hunter2" }));
    const text = await metrics.registry.metrics();
    expect(text).toContain(`openconditions_feed_poll_total{${labels},outcome="failed"} 2`);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("example.test");
  });

  it("does not count a tick that had no endpoint due", async () => {
    const metrics = scheduled();
    const before = await samples(metrics);
    await poll(metrics, async () => ({ count: 0, durationMs: 0, notDue: true }));
    expect(await samples(metrics)).toEqual(before);
  });

  it("shows a running poll, and counts the ticks it overlaps", async () => {
    vi.useFakeTimers();
    const metrics = new FeedMetrics();
    let finish = (_: RunResult) => {};
    const job = scheduleFeed(feed, {
      sql: {} as never,
      statusStore: new FeedStatusStore(),
      deps,
      env: {},
      metrics,
      runSource: () => new Promise((resolve) => (finish = resolve)),
    });
    try {
      void job?.trigger();
      await job?.trigger();
      expect(await samples(metrics)).toEqual(
        expect.arrayContaining([
          `openconditions_feed_poll_in_progress{${labels}} 1`,
          `openconditions_feed_poll_total{${labels},outcome="skipped_overlap"} 1`,
        ]),
      );
      finish({ count: 1, durationMs: 1, outcome: "changed" });
      await vi.advanceTimersByTimeAsync(0);
      expect(await samples(metrics)).toContain(`openconditions_feed_poll_in_progress{${labels}} 0`);
    } finally {
      job?.stop();
    }
  });

  it("leaves out a feed that is not scheduled for want of a credential", async () => {
    const metrics = new FeedMetrics();
    const job = scheduleFeed(repoFeed("us-oh-ohgo-flow"), {
      sql: {} as never,
      statusStore: new FeedStatusStore(),
      deps,
      env: {},
      metrics,
    });
    expect(job).toBeUndefined();
    expect(await metrics.registry.metrics()).not.toContain("us-oh-ohgo-flow");
  });
});

const status = (over: Partial<SourceOperationalStatus>): SourceOperationalStatus => ({
  source: "demo",
  publicationRevision: 1,
  consecutiveFailures: 0,
  ...over,
});

describe("feed health", () => {
  it("restates the durable status of the scheduled feeds only", async () => {
    const metrics = scheduled();
    await metrics.refreshStatus(
      async () =>
        new Map([
          [
            "demo",
            status({
              consecutiveFailures: 4,
              lastNetworkSuccessAt: "2026-12-28T00:00:00.000Z",
              freshnessDeadline: "2026-12-28T00:15:00.000Z",
              lastError: "hunter2",
            }),
          ],
          ["other-process", status({ source: "other-process" })],
        ]),
    );
    const text = await metrics.registry.metrics();
    const at = Date.parse("2026-12-28T00:00:00.000Z") / 1000;
    expect(text).toContain(`openconditions_feed_consecutive_failures{${labels}} 4`);
    expect(text).toContain(`openconditions_feed_last_success_timestamp_seconds{${labels}} ${at}`);
    expect(text).toContain(
      `openconditions_feed_freshness_deadline_timestamp_seconds{${labels}} ${at + 900}`,
    );
    expect(text).not.toContain("other-process");
    expect(text).not.toContain("hunter2");
  });

  it("gives a feed that never succeeded no success or deadline sample", async () => {
    const metrics = scheduled();
    await metrics.refreshStatus(
      async () => new Map([["demo", status({ consecutiveFailures: 1 })]]),
    );
    const lines = await samples(metrics);
    expect(lines).toContain(`openconditions_feed_consecutive_failures{${labels}} 1`);
    expect(lines.filter((l) => /last_success|freshness_deadline/.test(l))).toEqual([]);
  });

  it("is read on a timer, never by a scrape, and keeps its values when a read fails", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-28T00:00:00Z") });
    const metrics = scheduled();
    const read = vi
      .fn(async () => new Map([["demo", status({ consecutiveFailures: 2 })]]))
      .mockResolvedValueOnce(new Map([["demo", status({ consecutiveFailures: 1 })]]))
      .mockRejectedValueOnce(new Error("database down"));
    const failures = async () =>
      (await samples(metrics)).find((l) => l.includes("consecutive_failures"))?.split(" ")[1];
    const stop = startStatusRefresh(metrics, read);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) expect(await failures()).toBe("1");
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await failures()).toBe("1");
    expect(await samples(metrics)).toContain(
      `openconditions_feed_status_refresh_timestamp_seconds ${Date.parse("2026-12-28T00:00:00Z") / 1000}`,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await failures()).toBe("2");
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe("the metrics server", () => {
  it("serves /metrics in the Prometheus text format, and nothing else", async () => {
    const app = createMetricsServer(scheduled());
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      const res = await fetch(`${origin}/metrics`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(await res.text()).toContain("# TYPE openconditions_feed_poll_total counter");
      expect((await fetch(`${origin}/feeds/status`)).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("is off without a port, and refuses a bad one or the API's own", () => {
    const port = (value?: string) =>
      metricsPortFromEnv(4100, value === undefined ? {} : { OPENCONDITIONS_METRICS_PORT: value });
    expect(port()).toBeUndefined();
    expect(port("")).toBeUndefined();
    expect(port("9464")).toBe(9464);
    for (const bad of ["0", "65536", "9464x", "-1", "1e3"]) {
      expect(() => port(bad), bad).toThrow("is not a port");
    }
    expect(() => port("4100")).toThrow("the API's port");
  });
});
