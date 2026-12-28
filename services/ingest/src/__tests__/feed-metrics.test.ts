import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedMetrics } from "../feed-metrics.js";
import { FeedStatusStore } from "../feed-status.js";
import {
  createMetricsServer,
  metricsListenerFromEnv,
  startStatusRefresh,
} from "../metrics-server.js";
import type { RunResult } from "../pipeline/run.js";
import type { SourceOperationalStatus } from "../pipeline/source-status.js";
import { runFeedOnce, scheduleFeed } from "../scheduler.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  upsertSourceStatus: vi.fn(async () => {}),
}));

const TOKEN = "t".repeat(32);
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

describe("aggregator metrics", () => {
  const report = { records: 5, unplaced: 1, contradicted: 2, newestAt: "2026-12-28T00:00:00.000Z" };
  const polled = async (metrics: FeedMetrics, aggregators?: RunResult["aggregators"]) => {
    await poll(metrics, async () => ({
      count: 0,
      durationMs: 1,
      outcome: "changed",
      ...(aggregators ? { aggregators } : {}),
    }));
    return (await samples(metrics)).filter((l) => l.startsWith("openconditions_feed_aggregator"));
  };
  const line = (metric: string, aggregator: string, value: number) =>
    `openconditions_feed_aggregator_${metric}{${labels},aggregator="${aggregator}"} ${value}`;

  it("reports what each aggregator contributed, and none once it is gone from the payload", async () => {
    const metrics = scheduled();
    const at = Date.parse(report.newestAt) / 1000;
    const first = [
      line("records", "gireve", 5),
      line("unplaced_records", "gireve", 1),
      line("contradicted_subjects", "gireve", 2),
      line("newest_record_timestamp_seconds", "gireve", at),
    ];
    expect(await polled(metrics, { gireve: report })).toEqual(first);
    // A poll that parsed nothing says nothing of the aggregators.
    expect(await polled(metrics)).toEqual(first);
    expect(
      await polled(metrics, { "ze-watt": { records: 3, unplaced: 3, contradicted: 0 } }),
    ).toEqual([
      line("records", "gireve", 0),
      line("records", "ze-watt", 3),
      line("unplaced_records", "gireve", 0),
      line("unplaced_records", "ze-watt", 3),
      line("contradicted_subjects", "gireve", 0),
      line("contradicted_subjects", "ze-watt", 0),
      line("newest_record_timestamp_seconds", "gireve", at),
    ]);
  });

  it("bounds the names the source may add", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `a${String(i).padStart(2, "0")}`);
    const reports = Object.fromEntries(
      ["https://x.test/?key=1", "", "x".repeat(41), ...names].map((n) => [n, report]),
    );
    const metrics = scheduled();
    await polled(metrics, reports);
    const records = (await polled(metrics, reports)).filter((l) => l.includes("_records{"));
    const reported = new Set(records.map((l) => /aggregator="([^"]*)"/.exec(l)?.[1]));
    expect([...reported]).toEqual(names.slice(0, 20));
  });
});

const status = (over: Partial<SourceOperationalStatus>): SourceOperationalStatus => ({
  source: "demo",
  publicationRevision: 1,
  consecutiveFailures: 0,
  ...over,
});

describe("feed health", () => {
  it("restates what the last parsed poll rejected and skipped, back to 0 when it reads again", async () => {
    const metrics = scheduled();
    const refresh = async (over: Partial<SourceOperationalStatus>) => {
      await metrics.refreshStatus(async () => new Map([["demo", status(over)]]));
      return samples(metrics);
    };
    expect((await refresh({})).join("\n")).not.toContain("last_rejected_records");
    const lines = await refresh({ lastRejected: 7, lastSkipped: { malformed: 2 } });
    expect(lines).toContain(`openconditions_feed_last_rejected_records{${labels}} 7`);
    expect(lines).toContain(
      `openconditions_feed_last_skipped_records{${labels},reason="malformed"} 2`,
    );
    expect(await refresh({ lastRejected: 0 })).toContain(
      `openconditions_feed_last_skipped_records{${labels},reason="malformed"} 0`,
    );
  });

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

  it("answers only the bearer of its token, when it has one", async () => {
    const app = createMetricsServer(scheduled(), TOKEN);
    const get = (authorization?: string) =>
      app.inject({ url: "/metrics", headers: authorization ? { authorization } : {} });
    try {
      for (const refused of [undefined, "Bearer", `Bearer ${TOKEN}x`, `Basic ${TOKEN}`]) {
        const res = await get(refused);
        expect(res.statusCode, refused).toBe(401);
        expect(res.body).not.toContain("openconditions_feed");
      }
      const res = await get(`Bearer ${TOKEN}`);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("openconditions_feed_poll_total");
    } finally {
      await app.close();
    }
  });
});

describe("where metrics listen", () => {
  const listener = (env: Record<string, string>) => metricsListenerFromEnv(4100, env);
  const PORT = { OPENCONDITIONS_METRICS_PORT: "9464" };

  it("is nowhere without a port, and refuses a bad one or the API's own", () => {
    expect(listener({})).toBeUndefined();
    expect(listener({ OPENCONDITIONS_METRICS_PORT: "" })).toBeUndefined();
    for (const bad of ["0", "65536", "9464x", "-1", "1e3"]) {
      expect(() => listener({ OPENCONDITIONS_METRICS_PORT: bad }), bad).toThrow("is not a port");
    }
    expect(() => listener({ OPENCONDITIONS_METRICS_PORT: "4100" })).toThrow("the API's port");
  });

  it("is the loopback address by default, whatever address the API listens on", () => {
    expect(listener({ ...PORT, HOST: "0.0.0.0" })).toEqual({ host: "127.0.0.1", port: 9464 });
    expect(listener({ ...PORT, OPENCONDITIONS_METRICS_HOST: "" })?.host).toBe("127.0.0.1");
  });

  it("is another address only with a token", () => {
    for (const host of ["0.0.0.0", "::", "10.0.0.5", "127.example.test", "metrics.internal"]) {
      const env = { ...PORT, OPENCONDITIONS_METRICS_HOST: host };
      expect(() => listener(env), host).toThrow("set OPENCONDITIONS_METRICS_TOKEN");
      expect(listener({ ...env, OPENCONDITIONS_METRICS_TOKEN: TOKEN })).toEqual({
        host,
        port: 9464,
        token: TOKEN,
      });
    }
    for (const name of ["localhost", "LOCALHOST"]) {
      expect(listener({ ...PORT, OPENCONDITIONS_METRICS_HOST: name })?.host).toBe("127.0.0.1");
    }
    for (const host of ["::1", "127.0.0.2"]) {
      expect(listener({ ...PORT, OPENCONDITIONS_METRICS_HOST: host })).toEqual({
        host,
        port: 9464,
      });
    }
  });

  it("refuses a token short enough to guess", () => {
    expect(() => listener({ ...PORT, OPENCONDITIONS_METRICS_TOKEN: "short" })).toThrow(
      "at least 32 characters",
    );
  });
});
