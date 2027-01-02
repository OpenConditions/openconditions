import { describe, expect, it, vi } from "vitest";
import { scheduleFeed } from "../feed-job.js";
import { createBindingDrain, runFeedOnce } from "../feed-poll.js";
import { FeedStatusStore } from "../feed-status.js";
import { saveAcquisitionCache } from "../pipeline/acquisition-cache.js";
import { recordUnpolled } from "../pipeline/source-status.js";
import { InFlight } from "../shutdown.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";
import { heldFor } from "./helpers/credentials.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  recordUnpolled: vi.fn(async () => {}),
}));

vi.mock("../pipeline/acquisition-cache.js", () => ({
  loadAcquisitionCache: vi.fn(async () => undefined),
  saveAcquisitionCache: vi.fn(async () => 0),
}));

const feed = testFeed({ id: "demo" });

describe("scheduleFeed", () => {
  it("tracks the DWD cache save through shutdown", async () => {
    let finish!: () => void;
    const writing = new Promise<number>((resolve) => {
      finish = () => resolve(0);
    });
    vi.mocked(saveAcquisitionCache).mockReturnValueOnce(writing);
    // Nothing forbids to keep what the source sent: the save runs within that answer.
    const tx = Object.assign(
      async (query: TemplateStringsArray) =>
        query.join("").includes("instance_recovery")
          ? []
          : [{ generation: null, cacheGeneration: null }],
      { unsafe: () => "" },
    );
    const sql = { begin: (work: (tx: unknown) => unknown) => work(tx) } as never;
    const inFlight = new InFlight();
    const job = scheduleFeed(
      testFeed({ id: "test-dwd", domain: "weather", format: "dwd-cdc-10min" }),
      {
        sql,
        statusStore: new FeedStatusStore(),
        inFlight,
        deps: { authority: stubAuthority(), sql, fetch, now: () => new Date().toISOString() },
        runSource: async () => ({ count: 0, durationMs: 1 }),
      },
    );
    try {
      const run = job!.trigger();
      await vi.waitFor(() => expect(saveAcquisitionCache).toHaveBeenCalledOnce());
      const drained = vi.fn();
      void inFlight.done.then(drained);
      await new Promise((resolve) => setImmediate(resolve));
      expect(drained).not.toHaveBeenCalled();
      finish();
      await run;
      await inFlight.done;
      expect(drained).toHaveBeenCalledOnce();
    } finally {
      finish();
      job?.stop();
    }
  });
  it("schedules qualified PUN by default while a disabled entry always wins", () => {
    const feed = repoFeed("it-agid-pun-charging");
    const sql = {} as never;
    const fetch = vi.fn();
    const context = {
      sql,
      statusStore: new FeedStatusStore(),
      deps: { authority: stubAuthority(), sql, fetch, now: () => "2026-11-09T02:00:00Z" },
      env: {},
    };
    const job = scheduleFeed(feed, context);
    try {
      expect(job).toBeDefined();
    } finally {
      job?.stop();
    }
    expect(
      scheduleFeed(
        { ...feed, disabled: { reason: "operator stop", since: "2026-11-09" } },
        context,
      ),
    ).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("a feed without its credential is skipped, and its status names it", async () => {
    const ohgo = repoFeed("us-oh-ohgo-flow");
    const fetchSpy = vi.fn();
    const sql = {} as never;
    const job = scheduleFeed(ohgo, {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        authority: stubAuthority(),
        sql,
        fetch: fetchSpy,
        now: () => "2026-10-03T00:00:00.000Z",
      },
      unprovided: heldFor([ohgo], {}).unprovided,
    });

    expect(job).toBeUndefined();
    expect(recordUnpolled).toHaveBeenCalledWith(
      sql,
      stubAuthority().owner,
      "us-oh-ohgo-flow",
      expect.objectContaining({
        outcome: "missing_configuration",
        error: "missing credentials: us-oh-ohgo.api_key",
      }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("never polls an on-demand feed: reads fetch its cells", () => {
    const sql = {} as never;
    const fetchSpy = vi.fn();
    const job = scheduleFeed(repoFeed("osm-fuel"), {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        authority: stubAuthority(),
        sql,
        fetch: fetchSpy,
        now: () => "2026-10-03T00:00:00.000Z",
      },
      env: {},
    });
    expect(job).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("schedules a feed once its credential is set", () => {
    const sql = {} as never;
    const job = scheduleFeed(repoFeed("us-oh-ohgo-flow"), {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        authority: stubAuthority(),
        sql,
        fetch: vi.fn(),
        now: () => "2026-10-03T00:00:00.000Z",
      },
      unprovided: new Map(),
    });
    try {
      expect(job).toBeDefined();
    } finally {
      job?.stop();
    }
  });

  it("tracks each poll in flight, so shutdown waits for it", async () => {
    const sql = {} as never;
    const inFlight = new InFlight();
    const track = vi.spyOn(inFlight, "track");
    const job = scheduleFeed(repoFeed("us-oh-ohgo-flow"), {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        authority: stubAuthority(),
        sql,
        fetch: vi.fn(),
        now: () => "2026-10-03T00:00:00.000Z",
      },
      unprovided: new Map(),
      inFlight,
    });
    try {
      await job!.trigger();
      expect(track).toHaveBeenCalledOnce();
      await inFlight.done;
    } finally {
      job?.stop();
    }
  });
});

describe("runFeedOnce", () => {
  it("records success with the run's row count + duration", async () => {
    const store = new FeedStatusStore();
    const runSource = vi.fn(async () => ({ count: 7, durationMs: 500 }));
    await runFeedOnce(
      feed,
      {
        authority: stubAuthority(),
        sql: {} as never,
        fetch,
        now: () => "2026-07-01T00:00:00.000Z",
      },
      store,
      {
        runSource,
        now: () => "2026-07-01T00:00:00.000Z",
      },
    );
    expect(store.get("demo")).toMatchObject({
      lastRowCount: 7,
      lastDurationMs: 500,
      lastSuccessAt: "2026-07-01T00:00:00.000Z",
    });
  });

  it("records nothing when no endpoint was due, success or otherwise", async () => {
    const store = new FeedStatusStore();
    const bindingDrain = { request: vi.fn() };
    await runFeedOnce(
      feed,
      { authority: stubAuthority(), sql: {} as never, fetch, now: () => "x" },
      store,
      {
        runSource: vi.fn(async () => ({ count: 0, durationMs: 0, notDue: true as const })),
        bindingDrain,
        now: () => "2026-07-01T00:00:00.000Z",
      },
    );
    expect(store.get("demo")).toBeUndefined();
    expect(bindingDrain.request).not.toHaveBeenCalled();
  });

  it("records an error when the run throws", async () => {
    const store = new FeedStatusStore();
    const runSource = vi.fn(async () => {
      throw new Error("boom");
    });
    await runFeedOnce(
      feed,
      { authority: stubAuthority(), sql: {} as never, fetch, now: () => "x" },
      store,
      {
        runSource,
        now: () => "2026-07-01T00:05:00.000Z",
      },
    );
    expect(store.get("demo")).toMatchObject({
      lastError: "boom",
      lastErrorAt: "2026-07-01T00:05:00.000Z",
    });
    expect(store.get("demo")?.lastSuccessAt).toBeUndefined();
  });

  it("records an error when the run swallows a genuine failure (result.error set)", async () => {
    const store = new FeedStatusStore();
    const runSource = vi.fn(async () => ({ count: 0, durationMs: 100, error: "HTTP 503" }));
    await runFeedOnce(
      feed,
      { authority: stubAuthority(), sql: {} as never, fetch, now: () => "x" },
      store,
      {
        runSource,
        now: () => "2026-07-01T00:10:00.000Z",
      },
    );
    expect(store.get("demo")?.lastError).toBe("HTTP 503");
    expect(store.get("demo")?.lastSuccessAt).toBeUndefined();
  });

  it("records per-source skip counts and clears them when the next run drops nothing", async () => {
    const store = new FeedStatusStore();
    const deps = { authority: stubAuthority(), sql: {} as never, fetch, now: () => "x" };
    await runFeedOnce(feed, deps, store, {
      runSource: vi.fn(async () => ({
        count: 40,
        durationMs: 120,
        skipped: { no_geometry: 11, unknown_value: 3 },
      })),
      now: () => "2026-07-01T00:10:00.000Z",
    });
    expect(store.get("demo")?.lastSkipped).toEqual({ no_geometry: 11, unknown_value: 3 });
    await runFeedOnce(feed, deps, store, {
      runSource: vi.fn(async () => ({ count: 51, durationMs: 130 })),
      now: () => "2026-07-01T00:15:00.000Z",
    });
    expect(store.get("demo")?.lastSkipped).toBeUndefined();
  });

  it("asks for the binding queue's drain after a validated unchanged event poll", async () => {
    const store = new FeedStatusStore();
    const bindingDrain = { request: vi.fn() };
    await runFeedOnce(
      feed,
      { authority: stubAuthority(), sql: {} as never, fetch, now: () => "x" },
      store,
      {
        runSource: vi.fn(async () => ({
          count: 0,
          durationMs: 8,
          outcome: "validated_unchanged" as const,
        })),
        bindingDrain,
        now: () => "2026-09-11T10:00:00.000Z",
      },
    );
    expect(bindingDrain.request).toHaveBeenCalledOnce();
  });
});

describe("createBindingDrain", () => {
  /** A drain that runs until the test lets it finish. */
  function controlled() {
    const finish: (() => void)[] = [];
    let running = 0;
    let most = 0;
    const drain = vi.fn(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => finish.push(resolve));
      running--;
    });
    const next = async () => {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(0));
      finish.shift()!();
    };
    return { drain, next, most: () => most };
  }

  it("drains one at a time, and serves the requests made meanwhile with one more drain", async () => {
    const { drain, next, most } = controlled();
    const inFlight = new InFlight();
    const bindingDrain = createBindingDrain(drain, inFlight);
    bindingDrain.request();
    bindingDrain.request();
    bindingDrain.request();
    await next();
    await next();
    await inFlight.done;
    expect(drain).toHaveBeenCalledTimes(2);
    expect(most()).toBe(1);
  });

  it("keeps draining on request after a drain fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const inFlight = new InFlight();
    const failure = new Error("deadlock detected");
    const drain = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    const bindingDrain = createBindingDrain(drain, inFlight);
    try {
      bindingDrain.request();
      await inFlight.done;
      bindingDrain.request();
      await inFlight.done;
      expect(drain).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith("[scheduler] binding queue drain failed", failure);
    } finally {
      warn.mockRestore();
    }
  });

  it("starts no drain once stopped, the one under way finishing", async () => {
    const { drain, next } = controlled();
    const inFlight = new InFlight();
    const bindingDrain = createBindingDrain(drain, inFlight);
    bindingDrain.request();
    bindingDrain.request();
    bindingDrain.stop();
    await next();
    await inFlight.done;
    bindingDrain.request();
    await inFlight.done;
    expect(drain).toHaveBeenCalledOnce();
  });
});
