import { expect, test, vi } from "vitest";
import { fetchEndpoint as baseFetchEndpoint, createFetchState } from "../fetch.js";
import { geofaDigest } from "../geofa.js";
import { memoryAccounts } from "../provider-account.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

const fetchEndpoint = (...args: Parameters<typeof baseFetchEndpoint>) =>
  baseFetchEndpoint(args[0], args[1], args[2], {
    accounts: memoryAccounts(),
    ...(args[3] ?? { state: createFetchState() }),
  });

test("GeoFA refuses unqualified acquisition before any provider traffic", async () => {
  const fetcher = vi.fn();
  const feed = catalogFeed({
    format: "geofa",
    endpoints: { main: { url: "https://example.org/wfs", cadenceSec: 86400, geofa: {} } },
  });
  await expect(fetchEndpoint(feed, "main", fetcher)).rejects.toThrow(/qualification/);
  expect(fetcher).not.toHaveBeenCalled();
});

test("GeoFA content identity ignores page and object-key order but includes versions", () => {
  const a = { properties: { objekt_id: "a", versions_id: "v1" }, geometry: null };
  const b = { geometry: null, properties: { versions_id: "v2", objekt_id: "b" } };
  expect(geofaDigest([a, b])).toBe(geofaDigest([b, a]));
  expect(geofaDigest([a])).toBe(
    geofaDigest([{ geometry: null, properties: { versions_id: "v1", objekt_id: "a" } }]),
  );
  expect(geofaDigest([a])).not.toBe(
    geofaDigest([{ ...a, properties: { ...a.properties, versions_id: "v2" } }]),
  );
});

const url =
  "https://example.org/wfs?typeNames=fkg%3Afkg.t_5607_ladefacilitet&sortBy=objekt_id&srsName=EPSG%3A4326";
const rows = Array.from({ length: 501 }, (_, i) => ({
  type: "Feature",
  properties: { objekt_id: String(i).padStart(4, "0"), versions_id: "v1" },
  geometry: null,
}));
const qualified = (data: unknown[] = rows) =>
  catalogFeed({
    format: "geofa",
    endpoints: {
      main: {
        url,
        cadenceSec: 86400,
        geofa: { qualification: { count: data.length, sha256: geofaDigest(data) } },
      },
    },
  });
const response = (features: unknown[]) =>
  new Response(JSON.stringify({ type: "FeatureCollection", features }));
test("GeoFA combines the caller cancellation with its own deadline", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel GeoFA");
  let signal: AbortSignal | undefined;
  const poll = fetchEndpoint(
    qualified([]),
    "main",
    async (_, init) => {
      signal = init?.signal ?? undefined;
      // Answers only once it was cancelled, as a slow transport does.
      await new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      return response([]);
    },
    { signal: controller.signal, state: createFetchState() },
  );
  await vi.waitFor(() => expect(signal).toBeDefined());
  controller.abort(reason);
  await expect(poll).rejects.toBe(reason);
  expect(signal?.reason).toBe(reason);
});

test("GeoFA assembles a qualified publication through sorted bounded offsets", async () => {
  const asked: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return response(asked.length === 1 ? rows.slice(0, 500) : rows.slice(500));
  }) as typeof fetch;
  const result = await fetchEndpoint(qualified(), "main", f);
  expect(result.status).toBe("fetched");
  if (result.status !== "fetched") throw new Error("not fetched");
  expect(result.buffers).toHaveLength(2);
  expect(asked.map((u) => new URL(u).searchParams.get("startIndex"))).toEqual(["0", "500"]);
});
test.each(["failed-later", "server-cap", "repeat", "generation", "empty"])(
  "GeoFA rejects %s without releasing a partial publication",
  async (mode) => {
    let calls = 0;
    const f = (async () => {
      calls++;
      if (mode === "server-cap") return response(rows.slice(0, 2));
      if (mode === "empty") return response([]);
      if (calls === 1 || mode === "repeat") return response(rows.slice(0, 500));
      if (mode === "failed-later") return new Response("busy", { status: 503 });
      return response([{ ...rows[500], properties: { objekt_id: "0500", versions_id: "v2" } }]);
    }) as typeof fetch;
    await expect(fetchEndpoint(qualified(), "main", f)).rejects.toThrow(/GeoFA|repeats a record/);
  },
);
test("GeoFA permits only an explicitly qualified empty generation", async () => {
  const result = await fetchEndpoint(qualified([]), "main", (async () =>
    response([])) as typeof fetch);
  expect(result.status).toBe("fetched");
  if (result.status !== "fetched") throw new Error("not fetched");
  expect(result.buffers).toHaveLength(1);
});

test("GeoFA backs off a failed qualified generation for a day without provider traffic", async () => {
  const accounts = memoryAccounts();
  // Each poll is a new process: only the account is shared.
  const poll = (feed: ReturnType<typeof qualified>, at: number) =>
    fetchEndpoint(feed, "main", fetcher, { state: createFetchState(), accounts, at });
  const fetcher = vi.fn(async () => new Response("busy", { status: 503 }));
  await expect(poll(qualified(), 0)).rejects.toThrow(/HTTP 503/);
  await expect(poll(qualified(), 3600000)).rejects.toThrow(/backoff/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  // Another reviewed generation is another question.
  await expect(poll(qualified(rows.slice(1)), 3600000)).rejects.toThrow(/HTTP 503/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await expect(poll(qualified(), 86400000)).rejects.toThrow(/HTTP 503/);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test.each([false, true])(
  "GeoFA non-withdrawing traversal checks hits and rejects count drift=%s",
  async (drift) => {
    const feed = qualified();
    feed.endpoints["main"]!.geofa = { nonWithdrawing: true } as never;
    let hits = 0;
    const asked: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      asked.push(u.toString());
      if (u.searchParams.get("resultType") === "hits")
        return new Response(
          `<wfs:FeatureCollection numberMatched="${++hits === 2 && drift ? 500 : 501}"/>`,
        );
      return response(
        u.searchParams.get("startIndex") === "0" ? rows.slice(0, 500) : rows.slice(500),
      );
    }) as typeof fetch;
    if (drift) await expect(fetchEndpoint(feed, "main", fetcher)).rejects.toThrow(/count/);
    else {
      expect((await fetchEndpoint(feed, "main", fetcher)).status).toBe("fetched");
      expect(hits).toBe(2);
      expect(asked).toHaveLength(4);
    }
  },
);

test("GeoFA reconciles the qualified 2000-row page size and rejects a server cap", async () => {
  const data = Array.from({ length: 2001 }, (_, i) => ({
    properties: { objekt_id: String(i).padStart(5, "0") },
  }));
  const feed = qualified(data);
  feed.endpoints["main"]!.geofa = { ...feed.endpoints["main"]!.geofa, pageSize: 2000 } as never;
  const asked: number[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    const offset = Number(u.searchParams.get("startIndex"));
    asked.push(Number(u.searchParams.get("count")));
    return response(data.slice(offset, offset + Number(u.searchParams.get("count"))));
  }) as typeof fetch;
  expect((await fetchEndpoint(feed, "main", fetcher)).status).toBe("fetched");
  expect(asked).toEqual([2000, 2000]);
  await expect(
    fetchEndpoint(feed, "main", (async () => response(data.slice(0, 500))) as typeof fetch),
  ).rejects.toThrow(/incomplete/);
});

test("non-withdrawing offsets accept repeated IDs for parser integrity reconciliation", async () => {
  const data = [
    rows[0]!,
    { ...rows[0]!, properties: { ...rows[0]!.properties, versions_id: "v2" } },
  ];
  const feed = qualified(data);
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true } as never;
  const fetcher = (async (input: RequestInfo | URL) =>
    new URL(String(input)).searchParams.has("resultType")
      ? new Response('<wfs:FeatureCollection numberMatched="2"/>')
      : response(data)) as typeof fetch;
  expect((await fetchEndpoint(feed, "main", fetcher)).status).toBe("fetched");
});

test("GeoFA refuses a qualified facility an earlier page gave already", async () => {
  const data = [...rows.slice(0, 500), rows[499]!];
  let calls = 0;
  const fetcher = (async () =>
    response(calls++ === 0 ? data.slice(0, 500) : data.slice(500))) as typeof fetch;
  await expect(fetchEndpoint(qualified(data), "main", fetcher)).rejects.toThrow(/repeats a record/);
});

test("non-withdrawing acquisition parses each short page once and counts repeated IDs in offsets", async () => {
  const feed = qualified();
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true, pageSize: 500 };
  const pages = [[rows[0], rows[1]], [rows[1]], [rows[2], rows[3]]].map((features) =>
    JSON.stringify({ type: "FeatureCollection", features }),
  );
  const offsets: number[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.searchParams.has("resultType"))
      return new Response('<wfs:FeatureCollection numberMatched="5"/>');
    offsets.push(Number(u.searchParams.get("startIndex")));
    return new Response(pages[offsets.length - 1]);
  }) as typeof fetch;
  const parse = vi.spyOn(JSON, "parse");
  try {
    const result = await fetchEndpoint(feed, "main", fetcher);
    expect(result.status).toBe("fetched");
    expect(offsets).toEqual([0, 2, 3]);
    expect(parse.mock.calls.map(([text]) => text).filter((text) => pages.includes(text))).toEqual(
      pages,
    );
  } finally {
    parse.mockRestore();
  }
});

test("GeoFA refuses a page that is no collection", async () => {
  const body = JSON.stringify({ type: "Feature", features: [] });
  await expect(
    fetchEndpoint(qualified([]), "main", (async () => new Response(body)) as typeof fetch),
  ).rejects.toThrow(/invalid collection/);
});

test.each([
  { failure: "empty page", next: [], error: /generation count changed/ },
  { failure: "too many rows", next: rows.slice(2, 4), error: /generation count changed/ },
])("GeoFA rejects a later short page with $failure", async ({ next, error }) => {
  const feed = qualified();
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true, pageSize: 500 };
  const fetcher = (async (input: RequestInfo | URL) => {
    const params = new URL(String(input)).searchParams;
    if (params.has("resultType")) return new Response('<wfs:FeatureCollection numberMatched="3"/>');
    return response(params.get("startIndex") === "0" ? rows.slice(0, 2) : next);
  }) as typeof fetch;
  await expect(fetchEndpoint(feed, "main", fetcher)).rejects.toThrow(error);
});

test.each(["hits", "page"])("GeoFA gives up the body of a refused %s request", async (what) => {
  const cancelled = vi.fn();
  const fetcher = (async (input) => {
    if (what === "page" && String(input).includes("resultType=hits"))
      return new Response('<c numberMatched="1"/>');
    return new Response(new ReadableStream({ cancel: cancelled }), { status: 500 });
  }) as typeof fetch;
  const open = catalogFeed({
    format: "geofa",
    endpoints: { main: { url, cadenceSec: 86400, geofa: { nonWithdrawing: true } } },
  });
  await expect(fetchEndpoint(open, "main", fetcher)).rejects.toThrow(/HTTP 500/);
  expect(cancelled).toHaveBeenCalledOnce();
});
