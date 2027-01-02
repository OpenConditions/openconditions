import { memoryAccounts } from "@openconditions/ingest-framework";
import { expect, test, vi } from "vitest";
import { CachePacing } from "../pipeline/cache-pacing.js";

test("receipt-time cache deadlines account for Date, Age, response delay and 304", async () => {
  let now = Date.parse("2026-11-09T14:00:00Z");
  const policy = new CachePacing(() => now);
  let calls = 0;
  const upstream = (async () => {
    calls++;
    now += 2000;
    return new Response(calls === 1 ? "body" : null, {
      status: calls === 1 ? 200 : 304,
      headers: {
        date: "Mon, 09 Nov 2026 14:00:00 GMT",
        age: "100",
        "cache-control": "max-age=600",
      },
    });
  }) as typeof fetch;
  const request = policy.wrap(upstream);
  await request("https://example.com/data");
  expect(policy.ready(["https://example.com/data"], now + 497999)).toBe(false);
  expect(policy.ready(["https://example.com/data"], now + 498000)).toBe(true);
  await expect(request("https://example.com/data")).rejects.toThrow(/deadline/);
  expect(calls).toBe(1);
  now += 498000;
  await request("https://example.com/data");
  expect(calls).toBe(2);
  expect(policy.ready(["https://example.com/data"], now + 100000)).toBe(true);
});

test.each(["1200", "Mon, 09 Nov 2026 14:20:00 GMT"])(
  "source-wide backoff honors Retry-After %s and blocks sibling fanout",
  async (retryAfter) => {
    let now = Date.parse("2026-11-09T14:00:00Z");
    const policy = new CachePacing(() => now);
    let calls = 0;
    const upstream = (async () => {
      calls++;
      return new Response("busy", { status: 503, headers: { "retry-after": retryAfter } });
    }) as typeof fetch;
    const request = policy.wrap(upstream);
    await request("https://example.com/1");
    await expect(request("https://example.com/2")).rejects.toThrow(/deadline/);
    expect(calls).toBe(1);
    expect(policy.ready(["https://example.com/2"], now + 1199999)).toBe(false);
    now += 1200000;
    expect(policy.ready(["https://example.com/2"], now)).toBe(true);
  },
);

test("network failure backs off", async () => {
  const now = Date.parse("2026-11-09T14:00:00Z");
  const policy = new CachePacing(() => now);
  await expect(
    policy.wrap((async () => {
      throw new Error("network");
    }) as typeof fetch)("https://example.com/data"),
  ).rejects.toThrow("network");
  expect(policy.ready(["https://example.com/data"], now + 599999)).toBe(false);
});

test.each([200, 304])(
  "HTTP-stale %s remains a source candidate but grants no reusable lease",
  async (status) => {
    const now = Date.parse("2026-11-09T14:54:44Z");
    const policy = new CachePacing(() => now);
    const request = policy.wrap(
      (async () =>
        new Response(status === 200 ? "captured" : null, {
          status,
          headers: {
            date: "Mon, 09 Nov 2026 14:23:38 GMT",
            age: "1866",
            "cache-control": "max-age=600",
          },
        })) as typeof fetch,
    );
    expect((await request("https://example.com/data")).status).toBe(status);
    expect(policy.ready(["https://example.com/data"], now)).toBe(true);
  },
);

test("concurrent fanout is serialized and cumulative deadline stops subsequent requests", async () => {
  let now = 1000;
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const policy = new CachePacing(() => now);
  const request = policy.wrap(
    (async () => {
      calls++;
      active++;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      now += 70000;
      active--;
      return new Response("data", { headers: { "cache-control": "no-store" } });
    }) as typeof fetch,
    121000,
  );
  const results = await Promise.allSettled([
    request("https://example.com/1"),
    request("https://example.com/2"),
    request("https://example.com/3"),
  ]);
  expect(maximum).toBe(1);
  expect(calls).toBe(2);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
});

test("429 without Retry-After applies bounded exponential backoff", async () => {
  let now = 1000;
  const policy = new CachePacing(() => now);
  const request = policy.wrap((async () => new Response("busy", { status: 429 })) as typeof fetch);
  await request("https://example.com/1");
  expect(policy.ready([], now + 599999)).toBe(false);
  now += 600000;
  await request("https://example.com/1");
  expect(policy.ready([], now + 1199999)).toBe(false);
});

test("revalidation preserves conditional headers and caller cancellation", async () => {
  const abort = new AbortController();
  let options: RequestInit | undefined;
  const request = new CachePacing().wrap((async (_url, init) => {
    options = init;
    init?.signal?.throwIfAborted();
    return new Response("body");
  }) as typeof fetch);
  abort.abort();
  await expect(
    request("https://example.com/data", {
      headers: {
        "if-none-match": '"published"',
        "if-modified-since": "Mon, 09 Nov 2026 14:00:00 GMT",
      },
      signal: abort.signal,
    }),
  ).rejects.toBe(abort.signal.reason);
  const headers = new Headers(options?.headers);
  expect(headers.get("cache-control")).toBe("no-cache");
  expect(headers.get("if-none-match")).toBe('"published"');
  expect(headers.get("if-modified-since")).toBe("Mon, 09 Nov 2026 14:00:00 GMT");
  expect(options?.signal).toBe(abort.signal);
});

test("a new process keeps the hold and the growing backoff of the one before", async () => {
  let now = Date.parse("2026-11-09T14:00:00Z");
  const accounts = memoryAccounts();
  const start = async () => {
    const pacing = new CachePacing(() => now, accounts("se-smhi-weather"));
    await pacing.restore();
    return pacing;
  };
  const refuse = (async () => new Response("busy", { status: 429 })) as typeof fetch;
  await (await start()).wrap(refuse)("https://example.com/1");
  const second = await start();
  expect(second.ready([], now + 599999)).toBe(false);
  now += 600000;
  await second.wrap(refuse)("https://example.com/1");
  const third = await start();
  expect(third.ready([], now + 1199999)).toBe(false);
  now += 1200000;
  await third.wrap((async () => new Response("ok")) as typeof fetch)("https://example.com/1");
  expect(await accounts("se-smhi-weather").read()).toMatchObject({ notBefore: 0, failures: 0 });
});

test.each([
  [503, 1_200_000],
  [500, 1_200_000],
  [200, 0],
])(
  "a count that cannot be stored after a %i is made once and leaves no body open",
  async (status, waitMs) => {
    const now = Date.parse("2026-11-09T14:00:00Z");
    const pause = vi.fn(async () => {
      throw new Error("the database is away");
    });
    const policy = new CachePacing(() => now, {
      read: async () => ({ notBefore: 0, failures: 1, requests: 0, bytes: 0 }),
      pause,
      charge: async () => {},
      refund: async () => {},
    });
    await policy.restore();
    const cancelled = vi.fn();
    const headers = { "cache-control": "max-age=600" };
    const send = policy.wrap(
      (async () =>
        new Response(new ReadableStream({ cancel: cancelled }), {
          status,
          headers,
        })) as typeof fetch,
    );
    await expect(send("https://example.com/data")).rejects.toThrow("the database is away");
    expect(pause).toHaveBeenCalledOnce();
    expect(cancelled).toHaveBeenCalledOnce();
    // The second refusal in a row waits for 20 minutes, a third would for 40.
    const other = ["https://example.com/other"];
    expect(policy.ready(other, now + waitMs)).toBe(true);
    expect(policy.ready(other, now + waitMs - 1)).toBe(waitMs === 0);
    // An answer keeps its own time whatever became of the count.
    expect(policy.ready(["https://example.com/data"], now + 599_999)).toBe(false);
  },
);
