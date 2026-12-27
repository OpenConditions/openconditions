import { expect, test } from "vitest";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

for (const none of [false, true]) {
  test(`multi-URL raw caches respect none=${none}, including inherited state`, async () => {
    const feed = catalogFeed({
      endpoints: {
        main: {
          urls: ["https://example.test/a", "https://example.test/b"],
          cadenceSec: 300,
        },
      },
    });
    const state = createFetchState();
    const validators: (string | null)[][] = [];
    const upstream: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      validators.push([headers.get("If-None-Match"), headers.get("If-Modified-Since")]);
      return new Response(String(input), {
        headers: { etag: "v1", "Last-Modified": "Wed, 01 Jan 2025 00:00:00 GMT" },
      });
    };
    const poll = async () => {
      const result = await fetchEndpoint(feed, "main", upstream, { state });
      if (result.status !== "fetched") throw Error(result.status);
      expect(result.buffers.map(String)).toEqual([
        "https://example.test/a",
        "https://example.test/b",
      ]);
      result.accept();
    };
    await poll();
    expect(state.conditional.size).toBe(2);
    for (const entry of state.conditional.values()) {
      expect(entry.body).toBeDefined();
      expect(entry.payload).toBeDefined();
    }
    if (none) feed.rawRetention = "none";
    await poll();
    const expected = none ? [null, null] : ["v1", "Wed, 01 Jan 2025 00:00:00 GMT"];
    expect(validators).toEqual([[null, null], [null, null], expected, expected]);
    expect(state.conditional.size).toBe(none ? 0 : 2);
    for (const entry of state.conditional.values()) {
      expect(entry.body).toBeDefined();
      expect(entry.payload).toBeDefined();
    }
  });
}

test("none ignores inherited per-item bodies and does not return kept caches", async () => {
  const feed = catalogFeed({
    endpoints: {
      main: {
        url: "https://example.test/{item}",
        cadenceSec: 300,
        each: { role: "list", records: "ids", field: "id", keepSec: 86400 },
      },
    },
  });
  const opts = {
    eachSource: [Buffer.from('{"ids":[{"id":"a"}]}')],
    state: createFetchState(),
    at: 1000,
  };
  const first = await fetchEndpoint(feed, "main", async () => new Response("old"), opts);
  expect(first.status).toBe("fetched");
  if (first.status !== "fetched") throw new Error("expected items");
  expect(first.kept?.size).toBe(1);
  feed.rawRetention = "none";
  const result = await fetchEndpoint(feed, "main", async () => new Response("fresh"), {
    ...opts,
    kept: first.kept,
  });
  expect(result.status).toBe("fetched");
  if (result.status === "fetched") {
    expect(result.kept).toBeUndefined();
    expect(result.buffers.map((b) => b.toString())).toEqual(["fresh"]);
  }
});

test("none retries unexpected 304 without retaining validators or bodies", async () => {
  const feed = catalogFeed({ rawRetention: "none" });
  const state = createFetchState();
  let attempts = 0;
  const result = await fetchEndpoint(
    feed,
    "main",
    async () =>
      ++attempts === 1
        ? new Response(null, { status: 304 })
        : new Response("complete", { headers: { etag: "v1" } }),
    { state },
  );
  expect(result.status).toBe("fetched");
  if (result.status === "fetched") {
    result.accept();
    expect(result.buffers[0]?.toString()).toBe("complete");
  }
  expect(state.conditional.size).toBe(0);
});
