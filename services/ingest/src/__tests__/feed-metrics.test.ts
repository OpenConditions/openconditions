import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLACES } from "../capacity/reservations.js";
import { scheduleFeed } from "../feed-job.js";
import { FeedMetrics } from "../feed-metrics.js";
import { runFeedOnce } from "../feed-poll.js";
import { FeedStatusStore } from "../feed-status.js";
import { ATTENTION, type Attention } from "../instance/attention.js";
import {
  createMetricsServer,
  metricsListenerFromEnv,
  startStatusRefresh,
} from "../metrics-server.js";
import type { RunResult } from "../pipeline/run.js";
import { POLL_OUTCOMES, type SourceOperationalStatus } from "../pipeline/source-status.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";
import { heldFor } from "./helpers/credentials.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  recordUnpolled: vi.fn(async () => {}),
}));

const TOKEN = "t".repeat(32);
const feed = testFeed({ id: "demo" });
const labels = 'feed="demo",domain="roads"';
const deps = {
  authority: stubAuthority(),
  sql: {} as never,
  fetch: vi.fn(),
  now: () => "2026-12-28T00:00:00.000Z",
  env: {},
};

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
    const keyed = repoFeed("us-oh-ohgo-flow");
    const job = scheduleFeed(keyed, {
      sql: {} as never,
      statusStore: new FeedStatusStore(),
      deps,
      unprovided: heldFor([keyed], {}).unprovided,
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

describe("what needs an operator", () => {
  const waiting = async (metrics: FeedMetrics) =>
    (await samples(metrics)).filter((line) => line.startsWith("openconditions_feed_waiting"));
  const waits = (id: string, reason: string) =>
    `openconditions_feed_waiting{feed="${id}",reason="${reason}"} 1`;
  const needing = (...feeds: [string, Attention][]) =>
    [async () => new Map<string, SourceOperationalStatus>(), async () => new Map(feeds)] as const;

  it("is said of a feed that is polled no more, until it goes on", async () => {
    const metrics = scheduled();
    metrics.unschedule(feed);
    await metrics.refreshStatus(...needing(["demo", "review"], ["other", "credentials"]));
    expect(await waiting(metrics)).toEqual([
      waits("demo", "review"),
      waits("other", "credentials"),
    ]);
    await metrics.refreshStatus(...needing(["demo", "problem"]));
    expect(await waiting(metrics)).toEqual([waits("demo", "problem")]);
    await metrics.refreshStatus(...needing());
    expect(await waiting(metrics)).toEqual([]);
  });

  it("is a poll that was held, as long as the feed is polled here", async () => {
    const metrics = scheduled();
    const held = async () =>
      new Map(
        ["demo", "elsewhere"].map((source) => [
          source,
          status({ source, lastOutcome: "held", heldReason: "no_limit" }),
        ]),
      );
    await metrics.refreshStatus(held, async () => new Map());
    expect(await waiting(metrics)).toEqual([waits("demo", "held")]);
    await metrics.refreshStatus(held, async () => new Map([["demo", "credentials"]]));
    expect(await waiting(metrics)).toEqual([waits("demo", "credentials")]);
    metrics.unschedule(feed);
    await metrics.refreshStatus(held, async () => new Map());
    expect(await waiting(metrics)).toEqual([]);
  });

  it("is an instance that is held, or whose importers stand still, as it is when scraped", async () => {
    const metrics = new FeedMetrics();
    const now = { held: false, halted: false };
    metrics.watchInstance({ recovering: () => now.held, halted: () => now.halted });
    const said = async () =>
      (await samples(metrics)).filter((line) => /importers_halted|recovery_held/.test(line));
    expect(await said()).toEqual([
      "openconditions_importers_halted 0",
      "openconditions_recovery_held 0",
    ]);
    now.halted = true;
    expect(await said()).toContain("openconditions_importers_halted 1");
    now.held = true;
    expect(await said()).toContain("openconditions_recovery_held 1");
  });
});

it("says nothing more of a place whose limit was taken back", async () => {
  const metrics = new FeedMetrics();
  let places = [
    { place: "database" as const, pressure: "full" as const, free: 1 },
    { place: "raw" as const, pressure: "none" as const, free: 2 },
  ];
  metrics.watchStorage({ places: () => places });
  const said = async () => (await samples(metrics)).filter((line) => line.includes("database"));
  expect(await said()).toHaveLength(2);
  places = places.slice(1);
  expect(await said()).toEqual([]);
});

describe("the monitoring guide", () => {
  const guide = readFileSync(new URL("../../../../docs/monitoring.md", import.meta.url), "utf8");
  const rules = guide
    .slice(guide.indexOf("groups:"))
    .split("- alert: ")
    .slice(1)
    .map((rule) => ({
      name: /^\w+/.exec(rule)![0],
      expr: /^ +expr: (.+)$/m.exec(rule)![1]!,
      labels: [...rule.matchAll(/\$labels\.(\w+)/g)].map((match) => match[1]!),
    }));

  /** Every metric with every value a label of its own can have. */
  async function everything() {
    const metrics = scheduled();
    for (const outcome of [...POLL_OUTCOMES, "superseded"] as const) {
      metrics.startPoll(feed)({
        count: 0,
        durationMs: 1,
        ...(outcome === "superseded" ? { superseded: true } : { outcome }),
      });
    }
    metrics.watchInstance({ recovering: () => true, halted: () => true });
    metrics.watchStorage({
      places: () => PLACES.map((place) => ({ place, pressure: "full" as const, free: 0 })),
    });
    const at = "2026-12-28T00:00:00.000Z";
    await metrics.refreshStatus(
      async () => new Map([["demo", status({ lastNetworkSuccessAt: at, freshnessDeadline: at })]]),
      async () => new Map(ATTENTION.map((reason) => [`a-${reason}`, reason])),
    );
    return metrics;
  }
  const parsed = (line: string) => {
    const [, name, labels = ""] = /^(\w+)(?:\{(.*)\})? /.exec(line)!;
    const own = [...labels.matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value]);
    return { name: name!, labels: Object.fromEntries(own) as Record<string, string> };
  };

  it("has a rule for everything that needs an operator", () => {
    expect(rules.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "OpenConditionsFeedWaiting",
        "OpenConditionsFeedHeld",
        "OpenConditionsFeedNeverFresh",
        "OpenConditionsImportersHalted",
        "OpenConditionsRecoveryHeld",
      ]),
    );
  });

  it.each(rules)("$name goes by metrics and labels there are", async ({ expr, labels }) => {
    const exposed = (await samples(await everything())).map(parsed);
    const selectors = [...expr.matchAll(/\b(up|openconditions_\w+)(?:\{([^}]*)\})?/g)];
    expect(selectors).not.toEqual([]);
    for (const [, name, matchers = ""] of selectors) {
      // The scraper's own, which every target has.
      if (name === "up") continue;
      const wanted = [...matchers.matchAll(/(\w+)(!?=)"([^"]*)"/g)];
      const found = exposed.filter(
        (sample) =>
          sample.name === name &&
          wanted.every(
            ([, key, how, value]) =>
              key! in sample.labels && (sample.labels[key!] === value) === (how === "="),
          ),
      );
      expect(found, `${name}{${matchers}}`).not.toEqual([]);
      // Prometheus adds `instance` and `job` to each.
      const known = ["instance", "job", ...Object.keys(found[0]!.labels)];
      expect(labels.filter((label) => !known.includes(label))).toEqual([]);
    }
  });

  it("lists every metric, outcome and reason there is, and no other metric", async () => {
    const registered = (await (await everything()).registry.getMetricsAsJSON()).map((m) => m.name);
    const listed = [...guide.matchAll(/^\| `(openconditions_\w+)`/gm)].map((match) => match[1]!);
    expect(listed.sort()).toEqual(registered.sort());
    for (const word of [...POLL_OUTCOMES, "superseded", ...ATTENTION]) {
      expect(guide).toContain(`\`${word}\``);
    }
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
