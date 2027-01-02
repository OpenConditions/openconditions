import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

/** An upstream that records when each request started, in fake time. */
function clockedApi(body: (url: string) => unknown = () => ({ ok: true })) {
  const starts: number[] = [];
  const fn = (async (input: string | URL | Request) => {
    starts.push(Date.now());
    return new Response(JSON.stringify(body(String(input))), { status: 200 });
  }) as unknown as typeof fetch;
  return { fn, starts };
}

/** The most requests that started within any 60 s window. */
function busiestMinute(starts: number[]): number {
  return Math.max(...starts.map((t) => starts.filter((s) => s >= t && s < t + 60_000).length));
}

const SIX = Array.from({ length: 6 }, (_, i) => `https://api.test/city/${i}`);

describe("fetchEndpoint pacing by requestLimits.perMinute", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for all excess starts after a live rate reduction", async () => {
    const { fn, starts } = clockedApi();
    const state = createFetchState();
    const feed = catalogFeed({
      requestLimits: { perMinute: 3 },
      endpoints: { main: { url: SIX[0], cadenceSec: 86400 } },
    });
    for (let i = 0; i < 3; i++) {
      await fetchEndpoint(feed, "main", fn, { state });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const limited = { ...feed, requestLimits: { perMinute: 1 } };
    const pending = fetchEndpoint(limited, "main", fn, { state });
    await vi.runAllTimersAsync();
    await pending;
    expect(starts[3]! - starts[2]!).toBe(60_000);
  });

  it("paces a fan-out so no 60 s window holds more than perMinute requests", async () => {
    const { fn, starts } = clockedApi();
    const feed = catalogFeed({
      requestLimits: { perMinute: 3 },
      endpoints: { main: { urls: SIX, cadenceSec: 86400 } },
    });
    const begun = Date.now();
    const pending = fetchEndpoint(feed, "main", fn, { state: createFetchState() });
    await vi.runAllTimersAsync();
    const res = await pending;

    expect(res.status === "fetched" && res.buffers).toHaveLength(6);
    expect(starts).toHaveLength(6);
    expect(busiestMinute(starts)).toBeLessThanOrEqual(3);
    expect(Math.max(...starts) - begun).toBeGreaterThanOrEqual(60_000);
  });

  it("drops queued turns on failure but charges the started request to the next poll", async () => {
    const feed = catalogFeed({
      requestLimits: { perMinute: 1 },
      endpoints: { main: { urls: SIX, cadenceSec: 86400 } },
    });
    const state = createFetchState();
    const dropped = new Error("dropped");
    const first = clockedApi(() => {
      throw dropped;
    });
    await expect(fetchEndpoint(feed, "main", first.fn, { state })).rejects.toBe(dropped);

    const retry = clockedApi();
    const pending = fetchEndpoint(feed, "main", retry.fn, { state });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ status: "fetched", urls: SIX });
    expect(first.starts).toHaveLength(1);
    expect(retry.starts).toHaveLength(6);
    expect(retry.starts[0]).toBe(first.starts[0]! + 60_000);
    expect(busiestMinute([...first.starts, ...retry.starts])).toBe(1);
  });

  it("paces the pages of a paginated endpoint", async () => {
    const { fn, starts } = clockedApi((url) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return { items: offset < 8 ? [offset, offset + 1] : [offset] };
    });
    const feed = catalogFeed({
      requestLimits: { perMinute: 2 },
      endpoints: {
        main: {
          url: "https://api.test/items",
          cadenceSec: 86400,
          pagination: { skipParam: "offset", pageSize: 2, recordsPath: "items" },
        },
      },
    });
    const pending = fetchEndpoint(feed, "main", fn, { state: createFetchState() });
    await vi.runAllTimersAsync();
    await pending;

    expect(starts).toHaveLength(5);
    expect(busiestMinute(starts)).toBeLessThanOrEqual(2);
  });

  it("shares one feed's budget across its roles and polls", async () => {
    const { fn, starts } = clockedApi();
    const feed = catalogFeed({
      requestLimits: { perMinute: 3 },
      endpoints: {
        main: { urls: SIX.slice(0, 2), cadenceSec: 86400 },
        status: { urls: SIX.slice(2, 4), cadenceSec: 3600 },
      },
    });
    const state = createFetchState();
    const main = fetchEndpoint(feed, "main", fn, { state });
    const status = fetchEndpoint(feed, "status", fn, { state });
    await vi.runAllTimersAsync();
    await Promise.all([main, status]);

    expect(starts).toHaveLength(4);
    expect(busiestMinute(starts)).toBeLessThanOrEqual(3);
  });

  it("waits on timers that never keep a stopping process alive", async () => {
    const { fn } = clockedApi();
    const feed = catalogFeed({
      requestLimits: { perMinute: 2 },
      endpoints: { main: { urls: SIX.slice(0, 3), cadenceSec: 86400 } },
    });
    const timers: { hasRef(): boolean }[] = [];
    const fake = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const timer = fake(...args);
      timers.push(timer);
      return timer;
    }) as typeof setTimeout);
    try {
      const pending = fetchEndpoint(feed, "main", fn, { state: createFetchState() });
      await vi.runAllTimersAsync();
      await pending;
    } finally {
      spy.mockRestore();
    }
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.every((t) => !t.hasRef())).toBe(true);
  });

  it("leaves a feed without perMinute unpaced", async () => {
    const { fn, starts } = clockedApi();
    const feed = catalogFeed({ endpoints: { main: { urls: SIX, cadenceSec: 86400 } } });
    const pending = fetchEndpoint(feed, "main", fn, { state: createFetchState() });
    await vi.runAllTimersAsync();
    await pending;

    expect(starts).toHaveLength(6);
    expect(new Set(starts).size).toBe(1);
  });
});

describe("fetchEndpoint link pagination refused by the publisher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const feed = catalogFeed({
    endpoints: {
      main: {
        url: "https://api.test/items?page=0",
        cadenceSec: 86400,
        pagination: { mode: "link", recordsPath: "items", nextPath: "next", totalPath: "total" },
      },
    },
  });

  /** Three linked pages of one record; `refusals` are answered to the first requests of page 1. */
  function refusingApi(refusals: (() => Response)[]) {
    const calls: { page: number; at: number }[] = [];
    const left = [...refusals];
    const fn = (async (input: string | URL | Request) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      calls.push({ page, at: Date.now() });
      const refusal = page === 1 ? left.shift() : undefined;
      if (refusal) return refusal();
      const next = page < 2 ? `https://api.test/items?page=${page + 1}` : undefined;
      return new Response(JSON.stringify({ items: [page], total: 3, next }));
    }) as unknown as typeof fetch;
    return { fn, calls };
  }
  const refused = (status: number, retryAfter?: string) => () =>
    new Response("busy", { status, headers: retryAfter ? { "Retry-After": retryAfter } : {} });

  /** Runs the fetch to its end; the outcome is caught before the timers run. */
  async function settle(fn: typeof fetch) {
    const pending = fetchEndpoint(feed, "main", fn, { state: createFetchState() }).catch(
      (error: unknown) => error as Error,
    );
    await vi.runAllTimersAsync();
    return pending;
  }

  it("asks a refused page again after a growing delay and keeps the pages before it", async () => {
    const { fn, calls } = refusingApi([refused(429), refused(429)]);
    expect(await settle(fn)).toMatchObject({ status: "fetched", buffers: { length: 3 } });
    expect(calls.map((c) => c.page)).toEqual([0, 1, 1, 1, 2]);
    expect(calls[2]!.at - calls[1]!.at).toBe(30_000);
    expect(calls[3]!.at - calls[2]!.at).toBe(60_000);
  });

  it("asks a refused page of a walk by time again too", async () => {
    vi.setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const walked = catalogFeed({
      endpoints: {
        main: {
          url: "https://api.test/status?from=2020-01-01T00:00:00Z",
          cadenceSec: 300,
          pagination: { mode: "since", param: "from", timePath: "at", pageSize: 2 },
        },
      },
    });
    const record = (minute: string) => ({ at: `2026-12-29T09:${minute}:00Z` });
    const answers = [
      () => new Response(JSON.stringify({ data: [record("10"), record("20")] })),
      refused(429),
      () => new Response(JSON.stringify({ data: [record("20")] })),
    ];
    const asked: (string | null)[] = [];
    const fn = (async (input: string | URL | Request) => {
      asked.push(new URL(String(input)).searchParams.get("from"));
      return answers[asked.length - 1]!();
    }) as unknown as typeof fetch;
    const pending = fetchEndpoint(walked, "main", fn, { state: createFetchState() });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ status: "fetched", buffers: { length: 2 } });
    expect(asked).toEqual(["2020-01-01T00:00:00Z", "2026-12-29T09:19:00Z", "2026-12-29T09:19:00Z"]);
  });

  it("waits the Retry-After of a 429 or 503, in seconds or as a date", async () => {
    vi.setSystemTime(new Date("2026-12-28T10:00:00Z"));
    const { fn, calls } = refusingApi([
      refused(429, "7"),
      refused(503, "Mon, 28 Dec 2026 10:00:20 GMT"),
    ]);
    expect(await settle(fn)).toMatchObject({ status: "fetched" });
    expect(calls[2]!.at - calls[1]!.at).toBe(7_000);
    expect(calls[3]!.at - calls[2]!.at).toBe(13_000);
  });

  it.each([
    ["a publisher that keeps refusing", Array.from({ length: 9 }, () => refused(429)), 5, "429"],
    ["a wait too long for a poll", [refused(429, "3600")], 1, "429"],
    ["a 503 that names no wait", [refused(503)], 1, "503"],
    ["any other error", [refused(500, "5")], 1, "500"],
  ])("fails on %s", async (_name, refusals, asked, status) => {
    const { fn, calls } = refusingApi(refusals);
    expect(String(await settle(fn))).toContain(`HTTP ${status}`);
    expect(calls.filter((c) => c.page === 1)).toHaveLength(asked);
  });

  it("shares one waiting budget of ten minutes between the pages", async () => {
    // Every page is refused once for 4 min and would answer the second time.
    const asked = new Set<string>();
    const answers = refusingApi([]);
    const fn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (asked.has(url)) return answers.fn(input);
      asked.add(url);
      return refused(429, "240")();
    }) as unknown as typeof fetch;
    const begun = Date.now();
    expect(String(await settle(fn))).toContain("HTTP 429");
    expect(answers.calls.map((c) => c.page)).toEqual([0, 1]);
    expect(Date.now() - begun).toBe(480_000);
  });

  /** Two paged roles and an unpaged one on one origin; `answer` decides each response. */
  function rolesApi(answer: (n: number) => Response | undefined, method?: "POST") {
    const pagination = { mode: "link" as const, recordsPath: "items", nextPath: "next" };
    const shared = { cadenceSec: 300, pagination, ...(method ? { method, body: "{}" } : {}) };
    const roles = catalogFeed({
      endpoints: {
        status: { url: "https://api.test/evses?role=status", ...shared },
        changes: { url: "https://api.test/evses?role=changes", ...shared },
        sources: { url: "https://api.test/sources", cadenceSec: 300 },
      },
    });
    const state = createFetchState();
    const starts: number[] = [];
    const fn = (async () => {
      starts.push(Date.now());
      return answer(starts.length) ?? new Response(JSON.stringify({ items: [1] }));
    }) as unknown as typeof fetch;
    const run = async (role: string) => {
      const pending = fetchEndpoint(roles, role, fn, { state }).then(
        (r) => r.status as string,
        (error: unknown) => String(error),
      );
      await vi.runAllTimersAsync();
      return pending;
    };
    return { run, starts };
  }

  it("holds the next role and the next poll off until a long Retry-After has passed", async () => {
    const { run, starts } = rolesApi((n) => (n === 1 ? refused(429, "3600")() : undefined));
    const begun = Date.now();
    expect(await run("status")).toContain("HTTP 429");
    // The poll's other roles, paged or not, then the poll five minutes later.
    expect(await run("changes")).toContain("not asked");
    expect(await run("sources")).toContain("not asked");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await run("status")).toContain("not asked");
    expect(starts).toEqual([begun]);
    // Near its end the wait is short enough to sit out.
    await vi.advanceTimersByTimeAsync(3_200_000);
    expect(await run("status")).toBe("fetched");
    expect(await run("changes")).toBe("fetched");
    expect(starts).toEqual([begun, begun + 3_600_000, begun + 3_600_000]);
  });

  it("holds the next role off after the last retry is refused", async () => {
    const { run, starts } = rolesApi((n) => (n <= 5 ? refused(429, "20")() : undefined));
    expect(await run("status")).toContain("HTTP 429");
    expect(starts).toHaveLength(5);
    expect(await run("changes")).toBe("fetched");
    expect(starts[5]! - starts[4]!).toBe(20_000);
  });

  it("never replays a refused POST, but holds the next request off", async () => {
    const { run, starts } = rolesApi((n) => (n === 1 ? refused(429, "20")() : undefined), "POST");
    expect(await run("status")).toContain("HTTP 429");
    expect(starts).toHaveLength(1);
    expect(await run("status")).toBe("fetched");
    expect(starts[1]! - starts[0]!).toBe(20_000);
  });

  it("stops waiting when the poll is cancelled", async () => {
    const { fn, calls } = refusingApi([refused(429)]);
    const controller = new AbortController();
    const pending = fetchEndpoint(feed, "main", fn, {
      state: createFetchState(),
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    const reason = new Error("shutting down");
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(calls).toHaveLength(2);
  });
});
