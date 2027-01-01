import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { makeAuthorizedFetch } from "../auth.js";
import { guardedFetch } from "../egress.js";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

const auth = {
  kind: "oauth2-client-credentials",
  tokenUrl: "https://issuer.test/token",
  clientId: "client_id",
  clientSecret: "client_secret",
} as const;
const credentials = { "xx-test-events.client_id": "id", "xx-test-events.client_secret": "secret" };
const feed = catalogFeed({ auth });
const urls = Array.from({ length: 6 }, (_, i) => `https://api.test/${i}`);

function provider(reply: (n: number, init: RequestInit) => Response | Promise<Response>) {
  const posts: RequestInit[] = [];
  const bearers: (string | null)[] = [];
  const fetch: typeof globalThis.fetch = async (url, init = {}) => {
    if (url === auth.tokenUrl) {
      posts.push(init);
      return reply(posts.length, init);
    }
    bearers.push(new Headers(init.headers).get("authorization"));
    return new Response("ok");
  };
  return { fetch, posts, bearers };
}

describe("OAuth client credentials", () => {
  it("shares each acquisition and refreshes 30 seconds before expiry", async () => {
    let now = 0;
    const api = provider((n) => Response.json({ access_token: `t${n}`, expires_in: 60 }));
    const get = makeAuthorizedFetch(feed, api.fetch, credentials, () => now);
    const signal = new AbortController().signal;
    const pair = () => Promise.all(urls.slice(0, 2).map((url) => get(url, { signal })));
    await pair();
    now = 29_999;
    await get(urls[0]!, { signal });
    now = 30_000;
    await pair();
    expect(api.posts).toHaveLength(2);
    expect(api.bearers).toEqual(["Bearer t1", "Bearer t1", "Bearer t1", "Bearer t2", "Bearer t2"]);
  });

  it("keeps client identities and scopes separate even with the same cancellation signal", async () => {
    const api = provider((_, init) => {
      const body = new URLSearchParams(String(init.body));
      return Response.json({ access_token: `${body.get("client_id")}.${body.get("scope")}` });
    });
    const signal = new AbortController().signal;
    const request = (id: string, scope: string) =>
      makeAuthorizedFetch(catalogFeed({ auth: { ...auth, scope } }), api.fetch, {
        ...credentials,
        "xx-test-events.client_id": id,
      })(urls[0]!, { signal });
    await Promise.all([request("a", "sites"), request("b", "sites"), request("a", "rates")]);
    expect(api.bearers.sort()).toEqual(["Bearer a.rates", "Bearer a.sites", "Bearer b.sites"]);
  });

  it("isolates an individual timeout and ignores a late token from an uncooperative transport", async () => {
    const body = new TransformStream<Uint8Array>();
    const writer = body.writable.getWriter();
    const api = provider((n) =>
      n === 1 ? new Response(body.readable) : Response.json({ access_token: "live" }),
    );
    const get = makeAuthorizedFetch(feed, api.fetch, credentials);
    const short = new AbortController();
    const timeout = new DOMException("deadline", "TimeoutError");
    const first = get(urls[0]!, { signal: short.signal }).catch((error: unknown) => error);
    const other = get(urls[1]!, { signal: new AbortController().signal });
    await writer.write(Buffer.from('{"access_token":"late"}'));
    short.abort(timeout);
    await setImmediate();
    const result = await Promise.race([first, "still waiting"]);
    await writer.close();
    await other;
    await setImmediate();
    expect(result).toBe(timeout);
    expect(api.posts[0]!.signal?.aborted).toBe(true);
    await expect(get(urls[2]!, { signal: short.signal })).rejects.toBe(timeout);
    await get(urls[3]!);
    expect(api.posts).toHaveLength(2);
    expect(api.bearers).toEqual(["Bearer live", "Bearer live"]);
  });

  it.each([
    ["rejected", () => new Response("denied", { status: 401 })],
    ["unreadable", () => new Response("{")],
    ["missing", () => Response.json({})],
    ["oversized", () => new Response(`${" ".repeat(1024 * 1024)}{"access_token":"padded"}`)],
    ["malformed", () => Response.json({ access_token: {} })],
    ["invalid header", () => Response.json({ access_token: "bad\nvalue" })],
    ["expired", () => Response.json({ access_token: "expired", expires_in: 0 })],
  ] as const)("clears the pending request after token failure (%s)", async (_, fail) => {
    const api = provider((n) => (n === 1 ? fail() : Response.json({ access_token: "fresh" })));
    const get = makeAuthorizedFetch(feed, api.fetch, credentials);
    const signal = new AbortController().signal;
    const results = await Promise.allSettled(urls.slice(0, 2).map((url) => get(url, { signal })));
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(api.bearers).toEqual([]);
    await get(urls[2]!, { signal });
    expect(api.posts).toHaveLength(2);
    expect(api.bearers).toEqual(["Bearer fresh"]);
  });

  it("releases a stalled token body at the guard deadline and allows a retry", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const stalled = new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      });
      const api = provider((n) =>
        n === 1 ? new Response(stalled) : Response.json({ access_token: "fresh" }),
      );
      const guarded = guardedFetch(
        api.fetch,
        { timeoutMs: 100, maxBytes: 1024, maxRedirects: 0 },
        {},
        async () => [{ address: "93.184.216.34", family: 4 }],
      );
      const get = makeAuthorizedFetch(feed, guarded, credentials);
      const signal = new AbortController().signal;
      const pair = Promise.allSettled(urls.slice(0, 2).map((url) => get(url, { signal })));
      await vi.advanceTimersByTimeAsync(100);
      const failure = { status: "rejected", reason: { message: "fetch timed out after 100ms" } };
      expect(await pair).toMatchObject([failure, failure]);
      expect(cancelled).toBe(true);
      expect(signal.aborted).toBe(false);
      const retry = await get(urls[0]!, { signal });
      expect(await retry.text()).toBe("ok");
      expect(api.posts).toHaveLength(2);
      expect(api.bearers).toEqual(["Bearer fresh"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the feed's pacing turns and acquires a fresh token on a strict retry", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const src = catalogFeed({
        auth,
        requestLimits: { perMinute: 3 },
        endpoints: { main: { urls, cadenceSec: 300 } },
      });
      const state = createFetchState();
      const tokens: number[] = [];
      const data: number[] = [];
      const drop = new Error("dropped");
      const poll = () =>
        fetchEndpoint(
          src,
          "main",
          async (url) => {
            if (url === auth.tokenUrl) {
              tokens.push(Date.now());
              await new Promise((resolve) => setTimeout(resolve, 10));
              return Response.json({ access_token: "fresh" });
            }
            data.push(Date.now());
            if (data.length === 1) throw drop;
            return new Response("ok");
          },
          { credentials, state },
        );
      const first = expect(poll()).rejects.toBe(drop);
      await vi.advanceTimersByTimeAsync(10);
      await first;
      const retry = poll();
      await vi.runAllTimersAsync();
      expect(await retry).toMatchObject({ status: "fetched", urls });
      expect(tokens).toEqual([0, 60_000]);
      expect(data.map((t) => Math.floor(t / 60_000))).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a tolerant sibling when the first token request fails", async () => {
    const src = catalogFeed({
      auth,
      requestLimits: { perMinute: 5 },
      endpoints: { main: { urls: urls.slice(0, 2), cadenceSec: 300, fanout: "tolerant" } },
    });
    const denied = new Response("busy", { status: 503 });
    const api = provider((n) => (n === 1 ? denied : Response.json({ access_token: "ok" })));
    const result = await fetchEndpoint(src, "main", api.fetch, {
      credentials,
      state: createFetchState(),
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ status: "partial", urls: [urls[1]], failedUrls: [urls[0]] });
    expect(denied.bodyUsed).toBe(true);
    expect(api.bearers).toEqual(["Bearer ok"]);
  });
});
