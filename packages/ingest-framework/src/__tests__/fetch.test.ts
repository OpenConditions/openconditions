import { setImmediate } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import type { SlotDescriptor } from "@openconditions/importer-contract";
import { describe, expect, it, vi } from "vitest";
import type { CatalogResolver, ChildFeed, InterpretRegistry } from "../catalog/resolvers.js";
import type { CatalogFeed, FeedEndpoint } from "../catalog/types.js";
import { digestPayload } from "../digest.js";
import { createFetchState, type FetchOptions, fetchEndpoint } from "../fetch.js";
import { heldBuffer, holdPayload } from "../held.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

/** A feed `id` whose `main` endpoint is `endpoint` (cadence 300 s unless given). */
function makeFeed(
  id: string,
  endpoint: Omit<FeedEndpoint, "cadenceSec"> & { cadenceSec?: number },
  extra: Partial<CatalogFeed> = {},
): CatalogFeed {
  return catalogFeed({
    id,
    format: "autobahn",
    endpoints: { main: { cadenceSec: 300, ...endpoint } },
    ...extra,
  });
}

/** The resolvers here list their children themselves. */
const interpret: InterpretRegistry = async () => [];

/**
 * Builds a feed backed by a one-off catalog resolver that resolves the given
 * URLs into children, so the catalog fan-out (bounded concurrency + per-URL
 * tolerance) can be exercised through `fetchEndpoint`.
 */
function cataloguedFeed(
  id: string,
  urls: string[],
  extra: Partial<CatalogFeed> = {},
): { feed: CatalogFeed; opts: FetchOptions } {
  const resolver: CatalogResolver = {
    id: `res-${id}`,
    family: "registries",
    snapshotPath: "/nonexistent.json",
    snapshot: [],
    resolve: async () =>
      urls.map(
        (url, i): ChildFeed => ({
          qualifier: `c${i}`,
          name: `${id}-${i}`,
          endpoints: { main: { url, cadenceSec: 300 } },
          selectionState: "approved",
        }),
      ),
  };
  const feed = makeFeed(
    id,
    { url: new URL("/index", urls[0] ?? "https://registry.test").href },
    {
      catalog: { resolver: resolver.id },
      ...extra,
    },
  );
  return { feed, opts: { resolvers: [resolver], interpret } };
}

const okFor = (
  body: (url: string) => string,
  fail: (url: string) => boolean = () => false,
): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = String(input);
    if (fail(url)) return new Response("err", { status: 500 });
    return new Response(body(url), { status: 200 });
  }) as unknown as typeof fetch;

/** Fetch and unwrap the buffers, treating an "unchanged" result as no buffers. */
async function fetchBuffers(
  feed: CatalogFeed,
  fetchFn: typeof fetch,
  opts: FetchOptions = {},
): Promise<Buffer[]> {
  const res = await fetchEndpoint(feed, "main", fetchFn, opts);
  return res.status === "fetched" || res.status === "partial" ? res.buffers : [];
}

/**
 * A DataMall-style OData source: `{ value: [...] }` pages of at most `pageSize`
 * rows, addressed by `$skip`. `pageRows[n]` is how many rows page n returns;
 * a page beyond the array returns zero rows.
 */
function pagedODataFetch(
  pageRows: number[],
  pageSize = 500,
): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const skip = Number(new URL(url).searchParams.get("$skip") ?? "0");
    const page = skip / pageSize;
    const n = pageRows[page] ?? 0;
    const value = Array.from({ length: n }, (_, i) => ({ LinkID: skip + i }));
    return new Response(JSON.stringify({ value }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function rowsIn(buffers: Buffer[]): number {
  return buffers.reduce(
    (sum, b) => sum + (JSON.parse(b.toString("utf8")).value as unknown[]).length,
    0,
  );
}

describe("fetchEndpoint — cell reads", () => {
  const cell = { id: "0.25/53/209", west: 13.25, south: 52.25, east: 13.5, north: 52.5 };

  it("fills the cell into url and body and keeps no conditional-GET state", async () => {
    const feed = makeFeed("cell-feed", {
      url: "https://h.test/q?w={west}&s={south}",
      method: "POST",
      body: "({south},{west},{north},{east})",
    });
    const state = createFetchState();
    const seen: { url: string; body: unknown; headers: Headers }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), body: init?.body, headers: new Headers(init?.headers) });
      return new Response("{}", { status: 200, headers: { etag: '"v1"' } });
    }) as unknown as typeof fetch;

    for (let i = 0; i < 2; i++) {
      const res = await fetchEndpoint(feed, "main", fetchFn, { state, cell });
      expect(res.status).toBe("fetched");
    }
    expect(seen.map((s) => s.url)).toEqual([
      "https://h.test/q?w=13.25&s=52.25",
      "https://h.test/q?w=13.25&s=52.25",
    ]);
    expect(seen[0]!.body).toBe("(52.25,13.25,52.5,13.5)");
    expect(seen[1]!.headers.get("if-none-match")).toBeNull();
    expect(state.conditional.size).toBe(0);
    expect(state.sourceConfig.size).toBe(0);
  });
});

describe("fetchEndpoint — offset pagination", () => {
  const pagedFeed = (
    pagination: FeedEndpoint["pagination"] = { skipParam: "$skip", pageSize: 500 },
  ) =>
    makeFeed(
      "paged",
      { url: "https://datamall.test/TrafficSpeedBands", pagination },
      { format: "lta-speedbands" },
    );

  it("follows $skip until a short page, one buffer per page, all rows preserved", async () => {
    const { fetchFn, calls } = pagedODataFetch([500, 500, 200]);
    const bufs = await fetchBuffers(pagedFeed(), fetchFn);
    expect(bufs).toHaveLength(3);
    expect(rowsIn(bufs)).toBe(1200);
    // Stops after the short page — never requests a 4th.
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("$skip=0");
    expect(calls[2]).toContain("$skip=1000");
  });

  it("terminates on an empty page and does not emit an empty buffer", async () => {
    const { fetchFn, calls } = pagedODataFetch([500, 0]);
    const bufs = await fetchBuffers(pagedFeed(), fetchFn);
    expect(bufs).toHaveLength(1);
    expect(rowsIn(bufs)).toBe(500);
    expect(calls).toHaveLength(2);
  });

  it("stops a first short page immediately (single request)", async () => {
    const { fetchFn, calls } = pagedODataFetch([100]);
    const bufs = await fetchBuffers(pagedFeed(), fetchFn);
    expect(bufs).toHaveLength(1);
    expect(rowsIn(bufs)).toBe(100);
    expect(calls).toHaveLength(1);
  });

  it("rejects an incomplete snapshot at maxPages", async () => {
    const { fetchFn, calls } = pagedODataFetch([500, 500, 500, 500, 500]);
    await expect(
      fetchBuffers(pagedFeed({ skipParam: "$skip", pageSize: 500, maxPages: 2 }), fetchFn),
    ).rejects.toThrow(/maxPages/);
    expect(calls).toHaveLength(2);
  });

  it("asks every page of a role of changes for those since the instant given, else for all", async () => {
    const feed = makeFeed(
      "changes",
      {
        url: "https://datamall.test/TrafficSpeedBands?limit=500",
        pagination: { skipParam: "$skip", pageSize: 500 },
        changesSince: { param: "since" },
      },
      { format: "lta-speedbands" },
    );
    const since = Date.parse("2026-10-13T19:38:23.456Z");
    const changed = pagedODataFetch([500, 20]);
    await fetchBuffers(feed, changed.fetchFn, { since });
    expect(changed.calls).toHaveLength(2);
    for (const call of changed.calls) {
      expect(new URL(call).searchParams.get("since")).toBe("2026-10-13T19:38:23Z");
      expect(new URL(call).searchParams.get("limit")).toBe("500");
    }
    const all = pagedODataFetch([20]);
    await fetchBuffers(feed, all.fetchFn);
    expect(new URL(all.calls[0]!).searchParams.has("since")).toBe(false);
  });
});

describe("fetchEndpoint — Open511 offset pagination", () => {
  /**
   * DriveBC's shape: `{ events: [...] }` addressed by `offset`, capped at the
   * requested `limit`. Without pagination the endpoint's own default page is 50
   * of the ~250 events it holds.
   */
  function pagedOpen511Fetch(
    pageRows: number[],
    pageSize = 500,
  ): { fetchFn: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
      const n = pageRows[offset / pageSize] ?? 0;
      const events = Array.from({ length: n }, (_, i) => ({ id: `drivebc/${offset + i}` }));
      return new Response(JSON.stringify({ events, pagination: { offset } }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
  }

  it("follows `offset` across pages and preserves every event", async () => {
    const { fetchFn, calls } = pagedOpen511Fetch([500, 261]);
    const bufs = await fetchBuffers(
      makeFeed(
        "ca-bc-drivebc-events",
        {
          url: "https://api.open511.gov.bc.ca/events?format=json&limit=500",
          pagination: { skipParam: "offset", pageSize: 500, recordsPath: "events" },
        },
        { format: "open511" },
      ),
      fetchFn,
    );

    expect(bufs).toHaveLength(2);
    const total = bufs.reduce(
      (sum, b) => sum + (JSON.parse(b.toString("utf8")).events as unknown[]).length,
      0,
    );
    expect(total).toBe(761);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("offset=0");
    expect(calls[1]).toContain("offset=500");
    // The upstream `limit` survives the offset rewrite.
    for (const c of calls) expect(c).toContain("limit=500");
  });
});

describe("fetchEndpoint — catalog fan-out", () => {
  it("fetches every URL the catalog resolver returns", async () => {
    const urls = ["https://x.test/1", "https://x.test/2", "https://x.test/3"];
    const { feed, opts } = cataloguedFeed("disc", urls);
    const bufs = await fetchBuffers(
      feed,
      okFor((u) => `body:${u}`),
      opts,
    );
    expect(bufs.map((b) => b.toString("utf8")).sort()).toEqual(urls.map((u) => `body:${u}`).sort());
  });

  it("hands the resolver the parent, whose main endpoint names the registry", async () => {
    const resolve = vi.fn(async (): Promise<ChildFeed[]> => []);
    const resolver: CatalogResolver = {
      id: "parented",
      family: "registries",
      snapshotPath: "/x",
      snapshot: [],
      resolve,
    };
    const feed = makeFeed(
      "parented",
      { url: "https://registry.test/index" },
      { catalog: { resolver: "parented" } },
    );
    const fetchFn = okFor(() => "{}");
    await fetchEndpoint(feed, "main", fetchFn, { resolvers: [resolver], interpret });
    expect(resolve).toHaveBeenCalledWith(feed, expect.any(Function), interpret);
  });

  it("prefers the catalog over the parent's own url", async () => {
    const { feed, opts } = cataloguedFeed("both", ["https://x.test/a"], {
      endpoints: { main: { url: "https://x.test/should-not-be-used", cadenceSec: 300 } },
    });
    const bufs = await fetchBuffers(
      feed,
      okFor((u) => u),
      opts,
    );
    expect(bufs).toHaveLength(1);
    expect(bufs[0]!.toString("utf8")).toBe("https://x.test/a");
  });

  it("fans out the children's urls of the requested role", async () => {
    const resolver: CatalogResolver = {
      id: "roles",
      family: "registries",
      snapshotPath: "/nonexistent.json",
      snapshot: [],
      resolve: async (): Promise<ChildFeed[]> => [
        {
          qualifier: "a",
          name: "a",
          endpoints: {
            main: { urls: ["https://a.test/1", "https://a.test/2"], cadenceSec: 60 },
            detail: { url: "https://a.test/detail", cadenceSec: 60 },
          },
          selectionState: "approved",
        },
        {
          qualifier: "b",
          name: "b",
          endpoints: { detail: { url: "https://b.test/detail", cadenceSec: 60 } },
          selectionState: "approved",
        },
      ],
    };
    const feed = makeFeed(
      "roles",
      { url: "https://a.test" },
      {
        catalog: { resolver: "roles" },
      },
    );
    const seen: string[] = [];
    const fetchFn = (async (u: string) => {
      seen.push(String(u));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await fetchEndpoint(feed, "main", fetchFn, { resolvers: [resolver], interpret });
    expect(seen.sort()).toEqual(["https://a.test/1", "https://a.test/2"]);
  });

  it("applies catalog.filter to the resolved children, fetching only the matches", async () => {
    const resolver: CatalogResolver = {
      id: "filtered-registry",
      family: "registries",
      snapshotPath: "/nonexistent.json",
      snapshot: [],
      resolve: async () => [
        {
          qualifier: "us",
          name: "us",
          endpoints: { main: { url: "https://registry.test/us", cadenceSec: 300 } },
          selectionState: "approved",
          attribution: "US",
        },
        {
          qualifier: "ca",
          name: "ca",
          endpoints: { main: { url: "https://ca.example/f", cadenceSec: 300 } },
          selectionState: "approved",
          attribution: "CA",
        },
      ],
    };
    const seen: string[] = [];
    const fetchFn = vi.fn(async (u: string) => {
      seen.push(String(u));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const feed = makeFeed(
      "wzdx",
      { url: "https://registry.test" },
      {
        catalog: { resolver: "filtered-registry", filter: { attribution: "US" } },
      },
    );
    const result = await fetchEndpoint(feed, "main", fetchFn, { resolvers: [resolver], interpret });
    expect(result.status).toBe("fetched");
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.buffers).toHaveLength(1);
    expect(seen).toEqual(["https://registry.test/us"]);
  });

  it("fetches no child its resolver has not approved", async () => {
    const { feed, opts } = cataloguedFeed("listed", ["https://x.test/a", "https://x.test/b"]);
    const [resolver] = opts.resolvers!;
    const listed = await resolver!.resolve(feed, fetch, interpret);
    resolver!.resolve = async () => [
      listed[0]!,
      { ...listed[1]!, selectionState: "discovered" as const },
    ];
    const bufs = await fetchBuffers(
      feed,
      okFor((u) => u),
      opts,
    );
    expect(bufs.map(String)).toEqual(["https://x.test/a"]);
  });

  it("asks no host but the one its registry was reviewed at", async () => {
    const { feed, opts } = cataloguedFeed("elsewhere", ["https://x.test/a", "https://y.test/b"], {
      auth: { kind: "bearer", credential: "key" },
      credentials: { key: { title: "Key" } },
    });
    const fetchFn = vi.fn(okFor((u) => u));
    const credentials = { "elsewhere.key": "secret" };
    await expect(fetchEndpoint(feed, "main", fetchFn, { ...opts, credentials })).rejects.toThrow(
      /names https:\/\/y\.test\/b, which is not on its own host/,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("needs an importer to read the registry", async () => {
    const { feed, opts } = cataloguedFeed("unread", ["https://x.test/a"]);
    await expect(
      fetchEndpoint(feed, "main", vi.fn() as unknown as typeof fetch, {
        resolvers: opts.resolvers!,
      }),
    ).rejects.toThrow(/no importer to read the registry/);
  });

  it("throws for a feed referencing a resolver it was not given", async () => {
    const feed = makeFeed(
      "x",
      { url: "https://registry.test" },
      { catalog: { resolver: "ghost" } },
    );
    await expect(
      fetchEndpoint(feed, "main", vi.fn() as unknown as typeof fetch, { resolvers: [] }),
    ).rejects.toThrow(/ghost/);
  });

  it("reports the partial-failure signal (failures/total) alongside the surviving buffers", async () => {
    const urls = ["https://x.test/ok1", "https://x.test/bad", "https://x.test/ok2"];
    const { feed, opts } = cataloguedFeed("tol-signal", urls);
    const res = await fetchEndpoint(
      feed,
      "main",
      okFor(
        (u) => `body:${u}`,
        (u) => u.endsWith("/bad"),
      ),
      opts,
    );
    expect(res.status).toBe("partial");
    if (res.status !== "partial") throw new Error("unreachable");
    expect(res.buffers.map(String).sort()).toEqual([
      "body:https://x.test/ok1",
      "body:https://x.test/ok2",
    ]);
    expect(res.partitions).toEqual({ succeeded: 2, failed: 1, total: 3 });
  });

  it("drops a sub-feed that returns an HTML block/error page (200) and keeps the JSON ones", async () => {
    const urls = ["https://x.test/json", "https://x.test/html"];
    const { feed, opts } = cataloguedFeed("html", urls);
    const bufs = await fetchBuffers(
      feed,
      okFor((u) =>
        u.endsWith("/html")
          ? "  <!DOCTYPE html><html>blocked</html>"
          : `{"feed":${JSON.stringify(u)}}`,
      ),
      opts,
    );
    expect(bufs).toHaveLength(1);
    expect(bufs[0]!.toString("utf8")).toContain('"feed"');
  });

  it("throws when every resolved sub-feed fails (preserves last-good upstream)", async () => {
    const { feed, opts } = cataloguedFeed("allbad", ["https://x.test/1", "https://x.test/2"]);
    await expect(
      fetchEndpoint(
        feed,
        "main",
        okFor(
          (u) => u,
          () => true,
        ),
        opts,
      ),
    ).rejects.toThrow(/all .*sub-feed/);
  });

  it("returns nothing (no throw) when the catalog yields zero URLs", async () => {
    const { feed, opts } = cataloguedFeed("empty", []);
    const res = await fetchEndpoint(
      feed,
      "main",
      okFor((u) => u),
      opts,
    );
    expect(res).toEqual({
      status: "no-endpoint",
      reason: "missing-configuration",
      validatedAtNetwork: false,
    });
  });
});

describe("fetchEndpoint — static url forms (regression)", () => {
  it("reports complete partition coverage on the non-fanout static path", async () => {
    const feed = makeFeed("s-no-partial", { url: "https://x.test/one" });
    const res = await fetchEndpoint(
      feed,
      "main",
      okFor((u) => `body:${u}`),
    );
    expect(res.status).toBe("fetched");
    if (res.status !== "fetched") throw new Error("unreachable");
    expect(res.buffers.map(String)).toEqual(["body:https://x.test/one"]);
    expect(res.partitions).toEqual({ succeeded: 1, failed: 0, total: 1 });
  });

  it("fetches every url of a urls list", async () => {
    const feed = makeFeed("arr", { urls: ["https://x.test/a", "https://x.test/b"] });
    const bufs = await fetchBuffers(
      feed,
      okFor((u) => u),
    );
    expect(bufs.map((b) => b.toString("utf8")).sort()).toEqual([
      "https://x.test/a",
      "https://x.test/b",
    ]);
  });

  it("does not HTML-filter the single-url path (XML feeds like NDW pass through)", async () => {
    const feed = makeFeed("xml", { url: "https://x.test/ndw.xml" });
    const bufs = await fetchBuffers(
      feed,
      okFor(() => '<?xml version="1.0"?><d2:payload/>'),
    );
    expect(bufs).toHaveLength(1);
    expect(bufs[0]!.toString("utf8")).toContain("<?xml");
  });

  it("passes recognizable HTML through the single static URL path", async () => {
    const html = "<!DOCTYPE html><html><body>listing</body></html>";
    const buffers = await fetchBuffers(
      makeFeed("single-html", { url: "https://x.test/index" }),
      okFor(() => html),
    );
    expect(buffers.map(String)).toEqual([html]);
  });

  it("fetches the requested role", async () => {
    const feed = catalogFeed({
      endpoints: {
        main: { url: "https://x.test/main", cadenceSec: 60 },
        detail: { url: "https://x.test/detail", cadenceSec: 300 },
      },
    });
    const res = await fetchEndpoint(
      feed,
      "detail",
      okFor((u) => u),
    );
    expect(res.status === "fetched" && res.buffers.map(String)).toEqual(["https://x.test/detail"]);
  });

  it("throws for an unknown role or a reference endpoint", async () => {
    const feed = catalogFeed({
      endpoints: {
        main: { url: "https://x.test/main", cadenceSec: 60 },
        sites: {
          reference: { kind: "mobilithek", offerId: "1", fileNamePrefix: "x" },
          decoder: "datex2-sites",
          cadenceSec: 3600,
        },
      },
    });
    await expect(
      fetchEndpoint(
        feed,
        "nope",
        okFor((u) => u),
      ),
    ).rejects.toThrow(/no endpoint nope/);
    await expect(
      fetchEndpoint(
        feed,
        "sites",
        okFor((u) => u),
      ),
    ).rejects.toThrow(/reference/);
  });
});

it.each([
  { name: "catalog", create: (urls: string[]) => cataloguedFeed("conc", urls) },
  {
    name: "strict static",
    create: (urls: string[]) => ({ feed: makeFeed("conc-static", { urls }), opts: {} }),
  },
])("bounds concurrency to 8 in-flight $name requests", async ({ create }) => {
  const urls = Array.from({ length: 20 }, (_, i) => `https://x.test/${i}`);
  const { feed, opts } = create(urls);
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchFn: typeof fetch = async (input) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    return new Response(String(input));
  };
  const bufs = await fetchBuffers(feed, fetchFn, { ...opts, state: createFetchState() });
  expect(bufs.map(String).sort()).toEqual([...urls].sort());
  expect(maxInFlight).toBe(8);
});

describe("fetchEndpoint — caller cancellation", () => {
  it("cancels the catalogue request before starting any children", async () => {
    const { feed, opts } = cataloguedFeed("cancel-registry", []);
    const resolver = opts.resolvers![0]!;
    resolver.resolve = async (_, fetchFn) => {
      await fetchFn("https://registry.test/index");
      return [];
    };
    const controller = new AbortController();
    const reason = new Error("cancel registry");
    const calls: RequestInit[] = [];
    const result = fetchEndpoint(
      feed,
      "main",
      async (_, init = {}) => {
        calls.push(init);
        await setImmediate();
        return new Response("[]");
      },
      { ...opts, state: createFetchState(), signal: controller.signal },
    );
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(calls.map((init) => init.signal?.reason)).toEqual([reason]);
  });

  it("propagates cancellation without sharing token failures across tolerant siblings", async () => {
    const feed = makeFeed(
      "token",
      { urls: ["https://h.test/a", "https://h.test/b"], fanout: "tolerant" },
      {
        auth: {
          kind: "oauth2-client-credentials",
          tokenUrl: "https://h.test/token",
          clientId: "id",
          clientSecret: "secret",
        },
      },
    );
    const caller = new AbortController();
    let attempts = 0;
    const result = await fetchEndpoint(
      feed,
      "main",
      async (input, init) => {
        if (String(input).endsWith("/token")) {
          const n = ++attempts;
          await setImmediate();
          return n === 1
            ? new Response(null, { status: 503 })
            : Response.json({ access_token: "access" });
        }
        expect(init?.signal).toBeDefined();
        return new Response("ok");
      },
      {
        signal: caller.signal,
        credentials: { "token.id": "id", "token.secret": "secret" },
        state: createFetchState(),
      },
    );
    expect(result).toMatchObject({
      status: "partial",
      urls: ["https://h.test/b"],
      failedUrls: ["https://h.test/a"],
    });
  });

  it("never dispatches a pre-aborted singleton", async () => {
    const error = new Error("cancelled");
    const upstream = vi.fn(async () => new Response("late"));
    await expect(
      fetchEndpoint(catalogFeed(), "main", upstream, {
        state: createFetchState(),
        signal: AbortSignal.abort(error),
      }),
    ).rejects.toBe(error);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["ordinary", "paced", "tolerant", "pagination", "follow"])(
    "interrupts the %s request and cancels a stalled body",
    async (mode) => {
      const feed = makeFeed(
        "cancel",
        mode === "tolerant"
          ? { urls: ["https://h.test/a", "https://h.test/b"], fanout: "tolerant" }
          : {
              url: "https://h.test/a",
              ...(mode === "pagination" ? { pagination: { skipParam: "start", pageSize: 1 } } : {}),
              ...(mode === "follow" ? { follow: { path: "target" } } : {}),
            },
        mode === "paced" ? { requestLimits: { perMinute: 60 } } : {},
      );
      const controller = new AbortController();
      const reason = new Error("cancel during read");
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({ cancel });
      let signal: AbortSignal | null | undefined;
      const upstream: typeof fetch = async (input, init) => {
        if (mode === "follow" && String(input).endsWith("/a"))
          return Response.json({ target: "https://h.test/b" });
        if (mode === "tolerant" && String(input).endsWith("/a")) return new Response("ok");
        signal = init?.signal;
        return new Response(stream);
      };
      const pending = fetchEndpoint(feed, "main", upstream, {
        signal: controller.signal,
        state: createFetchState(),
      });
      await setImmediate();
      const rejected = expect(pending).rejects.toBe(reason);
      controller.abort(reason);
      await rejected;
      expect(signal?.reason).toBe(reason);
      expect(cancel).toHaveBeenCalledWith(reason);
    },
  );
});

describe("fetchEndpoint — strict multi-URL cancellation", () => {
  const urls = Array.from({ length: 16 }, (_, i) => `https://api.test/${i}`);
  const feed = makeFeed("strict", { urls });

  async function acceptedState() {
    const state = createFetchState();
    const seed = await fetchEndpoint(
      feed,
      "main",
      async () => new Response("old", { headers: { etag: "v1" } }),
      { state },
    );
    if (seed.status !== "fetched") throw new Error("expected first snapshot");
    seed.accept();
    return state;
  }

  it("aborts siblings on a body error and stops taking URLs even if a transport ignores abort", async () => {
    const state = await acceptedState();
    const dropped = new Error("connection dropped");
    const body = new TransformStream<Uint8Array>();
    const writer = body.writable.getWriter();
    const caller = new AbortController();
    const starts: string[] = [];
    let aborted = 0;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = fetchEndpoint(
      feed,
      "main",
      async (url, init) => {
        starts.push(String(url));
        if (url === urls[0]) return new Response(body.readable);
        if (url !== urls[1]) {
          init?.signal?.addEventListener("abort", () => aborted++);
          await delayed;
        }
        return new Response("new", { headers: { etag: "v2" } });
      },
      { state, signal: caller.signal },
    );
    await writer.write(Buffer.from("partial"));
    await setImmediate();
    const beforeDrop = starts.length;
    const failed = expect(pending).rejects.toBe(dropped);
    await writer.abort(dropped);
    await failed;
    release();
    await setImmediate();
    expect(beforeDrop).toBeLessThan(urls.length);
    expect(starts).toHaveLength(beforeDrop);
    expect(aborted).toBe(beforeDrop - 2);
    expect(caller.signal.aborted).toBe(false);
    expect(state.conditional.size).toBe(urls.length);
    expect([...state.conditional.values()].every((entry) => entry.etag === "v1")).toBe(true);
  });

  it("preserves the first rejection even when it is not an Error", async () => {
    for (const reason of [undefined, { code: "dropped" }]) {
      const fn: typeof fetch = (url) =>
        Promise.reject(url === urls[0] ? reason : new Error("sibling failed"));
      await expect(fetchEndpoint(feed, "main", fn, { state: createFetchState() })).rejects.toBe(
        reason,
      );
    }
  });

  it.each([1, 15])(
    "stops a mixed batch cancelled during the first of %i cached reads",
    async (count) => {
      const state = await acceptedState();
      const caller = new AbortController();
      const stop = new Error("cancel during reconstruction");
      let reads = 0;
      for (const { body } of state.conditional.values()) {
        const data = body!.data;
        Object.defineProperty(body, "data", {
          get: () => {
            if (++reads === 1) queueMicrotask(() => caller.abort(stop));
            return data;
          },
        });
      }
      const unchanged = new Set(urls.slice(0, count));
      const pending = fetchEndpoint(
        feed,
        "main",
        async (url) =>
          unchanged.has(String(url)) ? new Response(null, { status: 304 }) : new Response("new"),
        { state, signal: caller.signal },
      );
      await expect(pending).rejects.toBe(stop);
      await setImmediate();
      expect(reads).toBe(Math.min(count, 8));
    },
  );

  it("honors caller cancellation between starts and before an unpaced poll", async () => {
    const caller = new AbortController();
    const opts = { state: createFetchState(), signal: caller.signal };
    const stop = new Error("stop poll");
    const signals: RequestInit["signal"][] = [];
    const fn: typeof fetch = async (_, init) => {
      signals.push(init?.signal);
      await setImmediate();
      return new Response("ok");
    };
    const pending = fetchEndpoint(feed, "main", fn, opts);
    const started = signals.length;
    caller.abort(stop);
    await expect(pending).rejects.toBe(stop);
    await expect(fetchEndpoint(feed, "main", fn, opts)).rejects.toBe(stop);
    await setImmediate();
    expect(started).toBeGreaterThan(0);
    expect(signals).toHaveLength(started);
    expect(signals.every((signal) => signal?.reason === stop)).toBe(true);
  });
});

describe("fetchEndpoint — tolerant fan-out of a urls list", () => {
  /**
   * The tolerant fetcher was written for JSON registry feeds and rejected any
   * payload starting with "<" as an HTML error page. XML feeds start with an
   * XML declaration, so opting one into the tolerant fan-out silently failed every
   * sub-feed — the whole publisher, on a path meant to survive partial failure.
   */
  it("accepts XML sub-feeds, which are not HTML error pages", async () => {
    const urls = ["https://x.test/a.xml", "https://x.test/b.xml"];
    const feed = makeFeed("fanout-xml", { urls, fanout: "tolerant" });
    const bufs = await fetchBuffers(
      feed,
      okFor(() => '<?xml version="1.0" encoding="UTF-8"?><d2LogicalModel/>'),
    );
    expect(bufs).toHaveLength(2);
  });

  it("still rejects an HTML page served in place of data", async () => {
    const urls = ["https://x.test/a", "https://x.test/b"];
    const feed = makeFeed("fanout-html", { urls, fanout: "tolerant" });
    await expect(
      fetchBuffers(
        feed,
        okFor(() => "<!DOCTYPE html><html><body>Sign in</body></html>"),
      ),
    ).rejects.toThrow(/sub-feeds failed/);
  });

  it("sends the endpoint's headers on every sub-feed", async () => {
    // The tolerant path dropped the RequestInit the static path builds, so a
    // feed's headers (and any POST body) went missing once it fanned out.
    const seen: (HeadersInit | undefined)[] = [];
    const feed = makeFeed("fanout-headers", {
      urls: ["https://x.test/a", "https://x.test/b"],
      fanout: "tolerant",
      headers: { "Accept-Encoding": "gzip" },
    });
    await fetchBuffers(feed, (async (_u: string, init?: RequestInit) => {
      seen.push(init?.headers);
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch);

    expect(seen).toHaveLength(2);
    for (const h of seen) expect(new Headers(h).get("Accept-Encoding")).toBe("gzip");
  });

  it("reports the partial-failure signal for a tolerant urls list", async () => {
    const urls = ["https://x.test/ok1", "https://x.test/bad", "https://x.test/ok2"];
    const feed = makeFeed("fanout-tol-signal", { urls, fanout: "tolerant" });
    const res = await fetchEndpoint(
      feed,
      "main",
      okFor(
        (u) => `body:${u}`,
        (u) => u.endsWith("/bad"),
      ),
    );
    expect(res.status).toBe("partial");
    if (res.status !== "partial") throw new Error("unreachable");
    expect(res.buffers.map(String).sort()).toEqual([
      "body:https://x.test/ok1",
      "body:https://x.test/ok2",
    ]);
    expect(res.partitions).toEqual({ succeeded: 2, failed: 1, total: 3 });
  });

  it("tolerates a failing item of an expanded url", async () => {
    const feed = makeFeed(
      "fanout-expand",
      { url: "https://x.test/${sub}", expand: "sub", fanout: "tolerant" },
      { credentials: { sub: { title: "Subscriptions" } } },
    );
    const res = await fetchEndpoint(
      feed,
      "main",
      okFor(
        (u) => u,
        (u) => u.endsWith("/bad"),
      ),
      { credentials: { "fanout-expand.sub": "ok,bad" } },
    );
    expect(res).toMatchObject({ status: "partial", partitions: { succeeded: 1, total: 2 } });
  });

  it("does not affect a urls list fetched all-or-nothing (one failure still throws)", async () => {
    const urls = ["https://x.test/ok1", "https://x.test/bad", "https://x.test/ok2"];
    for (const feed of [
      makeFeed("no-fanout-tol", { urls }),
      makeFeed("fanout-all", { urls, fanout: "all" }),
    ]) {
      await expect(
        fetchEndpoint(
          feed,
          "main",
          okFor(
            (u) => `body:${u}`,
            (u) => u.endsWith("/bad"),
          ),
        ),
      ).rejects.toThrow();
    }
  });
});

describe("fetchEndpoint — url templates", () => {
  it("interpolates a ${field} url from the feed's credential", async () => {
    const feed = makeFeed(
      "tpl",
      { url: "https://h.test/f?k=${key}" },
      { credentials: { key: { title: "Key" } } },
    );
    const seen: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    await fetchEndpoint(feed, "main", fetchFn, { credentials: { "tpl.key": "secret" } });
    expect(seen).toEqual(["https://h.test/f?k=secret"]);
  });

  it("expands a Mobilithek-style endpoint to one url per subscription id", async () => {
    const feed = makeFeed(
      "mob",
      { url: "https://m.test/subscription/${sub}/pull?subscriptionID=${sub}", expand: "sub" },
      { credentials: { sub: { title: "Subscriptions" } } },
    );
    const seen: string[] = [];
    await fetchEndpoint(
      feed,
      "main",
      (async (input: string) => {
        seen.push(String(input));
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
      { credentials: { "mob.sub": "a, b" } },
    );
    expect(seen.sort()).toEqual([
      "https://m.test/subscription/a/pull?subscriptionID=a",
      "https://m.test/subscription/b/pull?subscriptionID=b",
    ]);
  });
});

describe("fetchEndpoint — POST body template", () => {
  it("sends an interpolated body on a POST endpoint", async () => {
    const feed = makeFeed(
      "post",
      {
        method: "POST",
        url: "https://api.test/query",
        body: '<REQUEST authenticationkey="${my_key}"><QUERY/></REQUEST>',
        headers: { "Content-Type": "application/xml" },
      },
      { credentials: { my_key: { title: "Key" } } },
    );
    let captured: RequestInit | undefined;
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      captured = init;
      return new Response("<ok/>", { status: 200 });
    }) as unknown as typeof fetch;
    await fetchEndpoint(feed, "main", fetchFn, { credentials: { "post.my_key": "sekret" } });
    expect(captured?.method).toBe("POST");
    expect(captured?.body).toBe('<REQUEST authenticationkey="sekret"><QUERY/></REQUEST>');
    expect(new Headers(captured?.headers).get("Content-Type")).toBe("application/xml");
  });

  it("rejects a body naming something that is not a credential of the feed", async () => {
    const feed = makeFeed("post-leaky", {
      method: "POST",
      url: "https://api.test/query",
      // The feed declares no DATABASE_URL credential — the template-exfiltration
      // guard must reject this even though the var happens to be set.
      body: '<REQUEST secret="${DATABASE_URL}"/>',
    });
    await expect(
      fetchEndpoint(
        feed,
        "main",
        (async () => new Response("<ok/>", { status: 200 })) as unknown as typeof fetch,
        { credentials: { DATABASE_URL: "postgres://leak" } },
      ),
    ).rejects.toThrow(/DATABASE_URL.*not a credential/);
  });
});

describe("fetchEndpoint — redaction", () => {
  it("scrubs a path-embedded secret out of the fan-out sub-feed warn log", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { feed, opts } = cataloguedFeed(
        "path-secret",
        ["https://mobilithek.test/subscription/999999secretid/clientPullService"],
        {
          credentials: { subscription_id: { title: "Subscription" } },
          endpoints: {
            main: {
              url: "https://mobilithek.test/index",
              headers: { "X-Subscription": "${subscription_id}" },
              cadenceSec: 300,
            },
          },
        },
      );
      await expect(
        fetchEndpoint(
          feed,
          "main",
          (async () => new Response("err", { status: 500 })) as unknown as typeof fetch,
          { ...opts, credentials: { "path-secret.subscription_id": "999999secretid" } },
        ),
      ).rejects.toThrow();
      const logged = warnSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).not.toContain("999999secretid");
      expect(logged).toContain("***");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("fetchEndpoint — conditional GET", () => {
  it("measures a due role without discarding the accepted validators before publication", async () => {
    const feed = makeFeed(
      "measured",
      { url: "https://h.test/base" },
      {
        endpoints: {
          main: { url: "https://h.test/base", cadenceSec: 86400 },
          status: { url: "https://h.test/live", cadenceSec: 600 },
        },
      },
    );
    const state = createFetchState();
    const seen: (string | null)[] = [];
    const send: typeof fetch = async (_, init) => {
      const prior = new Headers(init?.headers).get("If-None-Match");
      seen.push(prior);
      return prior
        ? new Response(null, { status: 304 })
        : new Response("payload", { headers: { etag: `"${seen.length}"` } });
    };
    for (const role of ["main", "status"]) {
      const first = await fetchEndpoint(feed, role, send, { state });
      if (first.status !== "fetched") throw Error(first.status);
      first.accept();
    }
    // Nothing accepts the measurement. Both validators must still be usable.
    const trial = await fetchEndpoint(feed, "status", send, { state, forceBody: true });
    expect(trial.status).toBe("fetched");
    for (const role of ["main", "status"]) await fetchEndpoint(feed, role, send, { state });
    expect(seen).toEqual([null, null, null, '"1"', '"2"']);
  });

  it.each([
    {
      name: "a plain URL",
      feed: makeFeed("cond", { url: "https://h.test/f.xml" }),
      credentials: {},
    },
    {
      name: "one expanded tolerant subscription",
      feed: makeFeed(
        "fanout-tol-single",
        { url: "https://h.test/${sub}", expand: "sub", fanout: "tolerant" },
        { credentials: { sub: { title: "Subscriptions" } } },
      ),
      credentials: { "fanout-tol-single.sub": "f.xml" },
    },
  ])("returns unchanged on a validated 304 for $name", async ({ feed, credentials }) => {
    const state = createFetchState();
    const validators: (string | null)[] = [];
    const fetchFn: typeof fetch = async (_, init) => {
      validators.push(new Headers(init?.headers).get("If-None-Match"));
      return validators.length === 1
        ? new Response("payload-v1", { headers: { ETag: 'W/"v1"' } })
        : new Response(null, { status: 304 });
    };
    const first = await fetchEndpoint(feed, "main", fetchFn, { state, credentials });
    if (first.status !== "fetched") throw Error(first.status);
    expect(first.buffers.map(String)).toEqual(["payload-v1"]);
    first.accept();
    const second = await fetchEndpoint(feed, "main", fetchFn, { state, credentials });
    expect(second).toEqual({ status: "not-modified", validatedAtNetwork: true });
    expect(validators).toEqual([null, 'W/"v1"']);
  });

  it("keeps validators but does NOT retain the body for a single-url endpoint", async () => {
    // The off-heap-memory fix: a single-url feed skips whole on 304, so its body
    // is never re-read and must not be cached (it was ~1 GB across all feeds).
    const url = "https://h.test/single.xml";
    const feed = makeFeed("single-nobody", { url });
    const state = createFetchState();
    const fetchFn = (async () =>
      new Response("payload", {
        status: 200,
        headers: { ETag: 'W/"v1"' },
      })) as unknown as typeof fetch;

    const res = await fetchEndpoint(feed, "main", fetchFn, { state });
    if (res.status === "fetched") res.accept();
    expect(res.status).toBe("fetched");
    const entry = state.conditional.get(`${feed.id}#main\0${url}`);
    expect(entry?.etag).toBe('W/"v1"'); // validators kept → conditional GET still works
    expect(entry?.body).toBeUndefined(); // body NOT retained
  });

  it("retains bodies for a multi-url endpoint and re-parses a 304 url beside a changed sibling", async () => {
    const a = "https://h.test/a.xml";
    const b = "https://h.test/b.xml";
    const feed = makeFeed("multi", { urls: [a, b] });
    const state = createFetchState();
    let round = 0;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (round === 0) {
        return new Response(`${url}-v1`, { status: 200, headers: { ETag: `"${url}-v1"` } });
      }
      if (url === a) {
        expect(new Headers(init?.headers).get("If-None-Match")).toBe(`"${a}-v1"`);
        return new Response(null, { status: 304 }); // A unchanged
      }
      return new Response(`${url}-v2`, { status: 200, headers: { ETag: `"${url}-v2"` } }); // B changed
    }) as unknown as typeof fetch;

    const first = await fetchEndpoint(feed, "main", fetchFn, { state });
    if (first.status === "fetched") first.accept();
    expect(first.status).toBe("fetched");
    const kept = async (url: string) => {
      const body = state.conditional.get(`${feed.id}#main\0${url}`)?.body;
      return body === undefined ? undefined : (await heldBuffer(body)).toString();
    };
    expect(await kept(a)).toBe(`${a}-v1`); // both retained (multi-url)
    expect(await kept(b)).toBe(`${b}-v1`);

    round = 1;
    const second = await fetchEndpoint(feed, "main", fetchFn, { state });
    // A comes from cache (304), B is fresh — the full source is re-parsed, in order.
    const bodies = second.status === "fetched" ? second.buffers.map((x) => x.toString()) : [];
    expect(bodies).toEqual([`${a}-v1`, `${b}-v2`]);
  });

  it("leaves compressed bodies unread when every URL replies 304", async () => {
    const urls = ["https://h.test/a", "https://h.test/b"];
    const feed = makeFeed("unchanged", { urls });
    const state = createFetchState();
    const large = "x".repeat(2 * 1024 * 1024);
    const initial = async () => new Response(large, { headers: { etag: '"v1"' } });
    const seed = await fetchEndpoint(feed, "main", initial, { state });
    if (seed.status !== "fetched") throw new Error("expected first snapshot");
    seed.accept();
    let reads = 0;
    for (const url of urls) {
      const body = state.conditional.get(`${feed.id}#main\0${url}`)!.body!;
      expect(body.gzipped).toBe(true);
      const data = body.data;
      Object.defineProperty(body, "data", {
        get: () => {
          reads++;
          return data;
        },
      });
    }

    const validators: (string | null)[] = [];
    const result = await fetchEndpoint(
      feed,
      "main",
      async (_, init) => {
        validators.push(new Headers(init?.headers).get("if-none-match"));
        return new Response(null, { status: 304 });
      },
      { state },
    );
    expect(result).toEqual({ status: "not-modified", validatedAtNetwork: true });
    expect(validators).toEqual(['"v1"', '"v1"']);
    expect(reads).toBe(0);
  });

  it("uses the body validated by a 304 even if a duplicate URL supplies a new version", async () => {
    const url = "https://h.test/a?token=SECRET";
    const feed = makeFeed("duplicate", { urls: [url, url] });
    const state = createFetchState();
    const initial = async () => new Response("old", { headers: { etag: '"v1"' } });
    const seed = await fetchEndpoint(feed, "main", initial, { state });
    if (seed.status !== "fetched") throw new Error("expected first snapshot");
    seed.accept();
    // Exercise digest reconstruction from the original bytes, including URL redaction.
    const prior = state.conditional.get(`${feed.id}#main\0${url}`)!;
    delete prior.payload;
    let requests = 0;
    const mixed = await fetchEndpoint(
      feed,
      "main",
      async (_, init) => {
        expect(new Headers(init?.headers).get("if-none-match")).toBe('"v1"');
        return ++requests === 1
          ? new Response(null, { status: 304 })
          : new Response("new", { headers: { etag: '"v2"' } });
      },
      { state },
    );
    if (mixed.status !== "fetched") throw new Error("expected mixed snapshot");
    expect(mixed.buffers.map(String)).toEqual(["old", "new"]);
    expect(mixed.payloads).toEqual(
      ["old", "new"].map((body) => digestPayload("https://h.test/a?token=***", Buffer.from(body))),
    );
  });

  it("keeps a large multi-url body gzipped until a 304 needs it again", async () => {
    const a = "https://h.test/a.csv";
    const b = "https://h.test/b.csv";
    const feed = makeFeed("multi-large", { urls: [a, b] });
    const state = createFetchState();
    const large = "id,status\n".repeat(200_000);
    let round = 0;
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (round === 1 && url === a) return new Response(null, { status: 304 });
      return new Response(url === a ? large : `${url}-v${round}`, {
        status: 200,
        headers: { ETag: `"${url}-v${round}"` },
      });
    }) as unknown as typeof fetch;

    const first = await fetchEndpoint(feed, "main", fetchFn, { state });
    if (first.status === "fetched") first.accept();
    const body = state.conditional.get(`${feed.id}#main\0${a}`)?.body;
    expect(body).toMatchObject({ gzipped: true, bytes: large.length });
    expect(body!.data.length).toBeLessThan(large.length / 10);

    round = 1;
    const second = await fetchEndpoint(feed, "main", fetchFn, { state });
    const bodies = second.status === "fetched" ? second.buffers.map((x) => x.toString()) : [];
    expect(bodies).toEqual([large, `${b}-v1`]);
  });

  it("holds a large body that came gzipped as the bytes it came in", async () => {
    const large = Buffer.from("id,status\n".repeat(200_000));
    const received = gzipSync(large);
    const feed = makeFeed("gzipped-large", { url: "https://h.test/a.csv.gz" });
    const fetchFn = (async () =>
      new Response(new Uint8Array(received), { status: 200 })) as unknown as typeof fetch;

    const result = await fetchEndpoint(feed, "main", fetchFn, { state: createFetchState() });
    expect(result.status).toBe("fetched");
    if (result.status !== "fetched") return;
    expect(result.payloads[0]).toEqual(digestPayload("https://h.test/a.csv.gz", large));
    const held = await holdPayload(result.buffers[0]!);
    expect(held).toMatchObject({ gzipped: true, bytes: large.length });
    expect(held.data.equals(received)).toBe(true);
    expect((await heldBuffer(held)).equals(large)).toBe(true);
  });

  it("keeps each role's validators apart, even for one shared url", async () => {
    const url = "https://h.test/shared";
    const feed = catalogFeed({
      id: "roles",
      endpoints: {
        main: { url, cadenceSec: 60 },
        detail: { url, cadenceSec: 300 },
      },
    });
    const state = createFetchState();
    const seen: (string | null)[] = [];
    const fetchFn = (async (_input: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("If-None-Match"));
      return new Response("body", { status: 200, headers: { ETag: '"v1"' } });
    }) as unknown as typeof fetch;

    const main = await fetchEndpoint(feed, "main", fetchFn, { state });
    if (main.status === "fetched") main.accept();
    await fetchEndpoint(feed, "detail", fetchFn, { state });
    expect(seen).toEqual([null, null]);
    expect([...state.conditional.keys()]).toEqual([`roles#main\0${url}`]);
  });

  it.each([
    ["a", "a,b"],
    ["a,b", "a"],
    ["a,b", "a,c"],
  ])(
    "refetches strict subscriptions when membership changes from %s to %s",
    async (before, after) => {
      const feed = makeFeed(
        "dynamic",
        { url: "https://h.test/${sub}", expand: "sub" },
        { credentials: { sub: { title: "Subscriptions" } } },
      );
      const state = createFetchState();
      const headers: (string | null)[] = [];
      const upstream: typeof fetch = async (input, init) => {
        const validator = new Headers(init?.headers).get("If-None-Match");
        headers.push(validator);
        return validator
          ? new Response(null, { status: 304 })
          : new Response(new URL(String(input)).pathname, { headers: { etag: '"v1"' } });
      };
      const poll = (items: string) =>
        fetchEndpoint(feed, "main", upstream, { state, credentials: { "dynamic.sub": items } });
      const first = await poll(before);
      if (first.status !== "fetched") throw Error(first.status);
      first.accept();
      const old = new Map(state.conditional);
      headers.length = 0;
      const next = await poll(after);
      if (next.status !== "fetched") throw Error(next.status);
      expect(next.buffers.map(String)).toEqual(after.split(",").map((s) => `/${s}`));
      expect(headers).toEqual(after.split(",").map(() => null));
      expect(state.conditional).toEqual(old);
      // A refused publication leaves the previous set authoritative.
      expect((await poll(before)).status).toBe("not-modified");
      next.accept();
      expect(state.conditional.size).toBe(after.split(",").length);
      expect((await poll(after)).status).toBe("not-modified");
    },
  );

  it("drops a feed's validators when its definition changes", async () => {
    const url = "https://h.test/f.xml";
    const state = createFetchState();
    const seen: (string | null)[] = [];
    const fetchFn = (async (_input: string, init?: RequestInit) => {
      const inm = new Headers(init?.headers).get("If-None-Match");
      seen.push(inm);
      return inm
        ? new Response(null, { status: 304 })
        : new Response("body", { status: 200, headers: { ETag: '"v1"' } });
    }) as unknown as typeof fetch;

    const first = await fetchEndpoint(makeFeed("cfg", { url }), "main", fetchFn, { state });
    if (first.status === "fetched") first.accept();
    const changed = makeFeed("cfg", { url }, { format: "datex2" });
    const second = await fetchEndpoint(changed, "main", fetchFn, { state });
    expect(second.status).toBe("fetched");
    expect(seen).toEqual([null, null]);
  });
});

describe("fetchEndpoint — operational outcomes", () => {
  it("reports an endpoint whose expand value is empty as missing configuration", async () => {
    const result = await fetchEndpoint(
      makeFeed(
        "dormant",
        { url: "https://h.test/${endpoint}", expand: "endpoint" },
        { credentials: { endpoint: { title: "Endpoint" } } },
      ),
      "main",
      vi.fn() as unknown as typeof fetch,
      { state: createFetchState(), credentials: {} },
    );

    expect(result).toEqual({
      status: "no-endpoint",
      reason: "missing-configuration",
      validatedAtNetwork: false,
    });
  });

  it("reports a tolerant fan-out with a failed partition as partial", async () => {
    const result = await fetchEndpoint(
      makeFeed("partial-static", {
        urls: ["https://h.test/ok", "https://h.test/fail"],
        fanout: "tolerant",
      }),
      "main",
      (async (input: string | URL | Request) =>
        String(input).endsWith("/fail")
          ? new Response("bad", { status: 503 })
          : new Response("ok", { status: 200 })) as typeof fetch,
      { state: createFetchState() },
    );

    expect(result).toMatchObject({
      status: "partial",
      validatedAtNetwork: false,
      partitions: { succeeded: 1, failed: 1, total: 2 },
    });
  });
});

describe("snapshot acceptance", () => {
  it.each([{}, { value: null }, { value: {} }])(
    "rejects a malformed terminal collection: %j",
    async (terminal) => {
      let page = 0;
      const fetch = (async () =>
        new Response(
          JSON.stringify(++page === 1 ? { value: [{}] } : terminal),
        )) as typeof globalThis.fetch;
      await expect(
        fetchEndpoint(
          makeFeed("malformed-page", {
            url: "https://pages.test/data",
            pagination: { skipParam: "offset", pageSize: 1 },
          }),
          "main",
          fetch,
        ),
      ).rejects.toThrow(/pagination/);
    },
  );

  it("does not publish validators for an unaccepted mixed 200/304 snapshot", async () => {
    const state = createFetchState();
    const feed = makeFeed("accept-mixed", {
      urls: ["https://accept.test/a", "https://accept.test/b"],
    });
    let revision = 1;
    const seen: Array<[string, string | null]> = [];
    const fetch = (async (url, init) => {
      const tag = new Headers(init?.headers).get("if-none-match");
      seen.push([String(url), tag]);
      const current = String(url).endsWith("/a") ? "1" : String(revision);
      return tag === current
        ? new Response(null, { status: 304 })
        : new Response(current, { headers: { etag: current } });
    }) as typeof globalThis.fetch;
    const first = await fetchEndpoint(feed, "main", fetch, { state });
    if (first.status !== "fetched") throw new Error("expected first snapshot");
    expect(state.conditional.size).toBe(0);
    first.accept();
    revision = 2;
    const failed = await fetchEndpoint(feed, "main", fetch, { state });
    expect(failed.status).toBe("fetched");
    // Publication fails: the caller intentionally does not accept this result.
    const retry = await fetchEndpoint(feed, "main", fetch, { state });
    expect(seen.slice(-2)).toEqual([
      ["https://accept.test/a", "1"],
      ["https://accept.test/b", "1"],
    ]);
    if (retry.status !== "fetched") throw new Error("expected retry snapshot");
    expect(retry.buffers.map(String)).toEqual(["1", "2"]);
    retry.accept();
    expect((await fetchEndpoint(feed, "main", fetch, { state })).status).toBe("not-modified");
  });
});

describe("payload digests", () => {
  it("returns one credential-free digest per buffer, in buffer order", async () => {
    const src = makeFeed("digests", {
      urls: ["https://a.test/x?apikey=SECRET", "https://b.test/y"],
    });
    const res = await fetchEndpoint(
      src,
      "main",
      okFor((url) => `body:${new URL(url).host}`),
      { state: createFetchState() },
    );
    expect(res.status).toBe("fetched");
    if (res.status !== "fetched") return;
    expect(res.payloads.map((p) => p.sha256)).toEqual(
      res.buffers.map((b) => digestPayload("", b).sha256),
    );
    expect(res.payloads.map((p) => p.bytes)).toEqual(res.buffers.map((b) => b.length));
    expect(res.payloads[0]!.url).not.toContain("SECRET");
    expect(res.payloads[1]!.url).toBe("https://b.test/y");
  });
});

/** A slot whose records may be shown no longer than their answer counts as fresh. */
const aged: SlotDescriptor = {
  id: "aged",
  family: "aged",
  kind: "features",
  products: ["signs"],
  modes: ["full"],
  roles: { main: { required: true } },
  shownWhile: "http-fresh",
};

describe("records shown while their answer is fresh", () => {
  const at = Date.parse("2026-11-07T08:00:00Z");
  const feed = makeFeed(
    "caltrans-age",
    { url: "https://example.test/cms" },
    { freshnessWindowSec: 900 },
  );
  it.each([
    [{ age: "900" }, "stale response"],
    [{ age: "86400" }, "stale response"],
    [{ age: "-1" }, "malformed Age"],
    [{ age: "1.5" }, "malformed Age"],
    [{ age: "wat" }, "malformed Age"],
    [{ age: "999999999999999999999999" }, "malformed Age"],
    [{ date: "Fri, 06 Nov 2026 08:00:00 GMT" }, "stale response"],
    [{ date: "bad" }, "malformed Date"],
  ])("cancels the body for %j without accepting validators", async (headers, reason) => {
    const state = createFetchState();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(new ReadableStream({ cancel }), {
      headers: { ...headers, etag: '"old"' },
    });
    await expect(
      fetchEndpoint(feed, "main", async () => response, { slot: aged, state, at }),
    ).rejects.toThrow(new Error(`HTTP freshness: ${reason}`));
    expect(cancel).toHaveBeenCalledOnce();
    expect(state.conditional.size).toBe(0);
  });
  it("preserves the freshness error when there is no body", async () => {
    const response = new Response(null, { headers: { age: "bad" } });
    await expect(
      fetchEndpoint(feed, "main", async () => response, {
        slot: aged,
        state: createFetchState(),
        at,
      }),
    ).rejects.toThrow(new Error("HTTP freshness: malformed Age"));
  });
  it("requests revalidation and caps accepted age without using Last-Modified", async () => {
    let request: RequestInit | undefined;
    const result = await fetchEndpoint(
      feed,
      "main",
      (async (_url, init) => {
        request = init;
        return new Response("current", {
          headers: {
            age: "120",
            date: "Sat, 07 Nov 2026 07:57:00 GMT",
            "last-modified": "Wed, 01 Jan 2020 00:00:00 GMT",
          },
        });
      }) as typeof fetch,
      { slot: aged, state: createFetchState(), at },
    );
    expect(new Headers(request?.headers).get("cache-control")).toBe("no-cache");
    expect(result).toMatchObject({
      publicationExpiresAt: "2026-11-07T08:12:00.000Z",
      buffers: [Buffer.from("current")],
    });
  });
});

it.each([
  [{ age: "0" }, "2026-11-07T08:15:00.000Z"],
  [{ age: "899" }, "2026-11-07T08:00:01.000Z"],
  [{ date: "Sat, 07 Nov 2026 09:00:00 GMT" }, "2026-11-07T08:15:00.000Z"],
  [{ "last-modified": "Wed, 01 Jan 2020 00:00:00 GMT" }, "2026-11-07T08:15:00.000Z"],
])("bounds an aged response %j", async (headers, expiry) => {
  const result = await fetchEndpoint(
    makeFeed("age-bound", { url: "https://example.test/cms" }),
    "main",
    (async () => new Response("ok", { headers })) as typeof fetch,
    { slot: aged, state: createFetchState(), at: Date.parse("2026-11-07T08:00:00Z") },
  );
  expect(result.status).toBe("fetched");
  if (result.status === "fetched")
    expect(Math.abs(Date.parse(result.publicationExpiresAt!) - Date.parse(expiry))).toBeLessThan(
      100,
    );
});
it("keeps that policy to the slots that ask for it", async () => {
  const result = await fetchEndpoint(
    makeFeed("other-feed", { url: "https://example.test/other" }),
    "main",
    (async () => new Response("ok", { headers: { age: "86400", date: "bad" } })) as typeof fetch,
    { state: createFetchState() },
  );
  expect(result.status).toBe("fetched");
});

it.each(["ordinary", "tolerant"] as const)(
  "rejects a sparse %s URL array before dispatch",
  async (mode) => {
    const urls = new Array<string>(2);
    urls[0] = "https://example.test/a";
    const fetchFn = vi.fn(async () => new Response("ok"));
    const feed = makeFeed(`sparse-${mode}`, {
      urls,
      ...(mode === "tolerant" ? { fanout: mode } : {}),
    });
    await expect(
      fetchEndpoint(feed, "main", fetchFn, { state: createFetchState() }),
    ).rejects.toThrow("missing URL at index 1");
    expect(fetchFn).not.toHaveBeenCalled();
  },
);

describe("fetchEndpoint: an answer another reader decoded", () => {
  const state = () => createFetchState();
  const conditional = (calls: (string | null)[]) =>
    (async (_url: unknown, init?: RequestInit) => {
      const held = new Headers(init?.headers).get("if-none-match");
      calls.push(held);
      return held
        ? new Response(null, { status: 304 })
        : new Response("body", { headers: { etag: '"1"' } });
    }) as typeof fetch;

  it("is asked for as a whole where nobody holds it, and accepted for the reader that decodes it", async () => {
    const feed = makeFeed("read-again", { url: "https://example.test/a" });
    const calls: (string | null)[] = [];
    const shared = state();
    const ask = (reader: string, holdsAnswer = false) =>
      fetchEndpoint(feed, "main", conditional(calls), { state: shared, reader, holdsAnswer });
    const first = await ask("a");
    if (first.status !== "fetched") throw new Error("expected a body");
    first.accept("a");
    expect(await ask("a")).toEqual({ status: "not-modified", validatedAtNetwork: true });
    expect(await ask("b")).toMatchObject({ status: "fetched" });
    // Nothing was accepted for b: a's answer still stands, and b may read a held copy of it.
    const held = await ask("b", true);
    if (held.status !== "not-modified") throw new Error("expected no body");
    held.unread?.accept("b");
    expect(await ask("b")).toEqual({ status: "not-modified", validatedAtNetwork: true });
    expect(calls).toEqual([null, '"1"', null, '"1"', '"1"']);
  });
});
