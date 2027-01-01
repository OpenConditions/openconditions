import { describe, expect, it } from "vitest";
import { guardedFetch } from "../egress.js";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

/** A page-numbered API: `rowsByPage[n - first]` rows on page n, none beyond. */
function pagedApi(rowsByPage: number[], first = 1) {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const page = Number(new URL(url).searchParams.get("pageNo"));
    const rows = rowsByPage[page - first] ?? 0;
    return new Response(
      JSON.stringify({
        items: { item: Array.from({ length: rows }, (_, i) => page * 100 + i) },
      }),
      {
        status: 200,
      },
    );
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const feed = (pagination: object) =>
  catalogFeed({
    endpoints: {
      main: {
        url: "https://api.test/chargers?dataType=JSON",
        cadenceSec: 300,
        pagination: { skipParam: "pageNo", pageSize: 3, recordsPath: "items.item", ...pagination },
      },
    },
  });

describe("fetchEndpoint page-number pagination", () => {
  it("counts pages from 1 and stops on a short page", async () => {
    const { fn, calls } = pagedApi([3, 3, 1]);
    const res = await fetchEndpoint(feed({ mode: "page" }), "main", fn, {
      state: createFetchState(),
    });
    expect(res.status === "fetched" && res.buffers).toHaveLength(3);
    expect(calls.map((u) => new URL(u).searchParams.get("pageNo"))).toEqual(["1", "2", "3"]);
  });

  it("starts at firstPage", async () => {
    const { fn, calls } = pagedApi([3, 2], 0);
    await fetchEndpoint(feed({ mode: "page", firstPage: 0 }), "main", fn, {
      state: createFetchState(),
    });
    expect(calls.map((u) => new URL(u).searchParams.get("pageNo"))).toEqual(["0", "1"]);
  });

  it("reads a single-item page and an empty last page the way XML-born JSON writes them", async () => {
    // data.go.kr writes a one-item list as the item, and an empty list as "".
    const row = (id: number) => ({ statId: String(id) });
    const pages = [
      { items: { item: [row(1), row(2), row(3)] } },
      { items: { item: row(4) } },
      { items: { item: [row(5), row(6), row(7)] } },
      { items: "" },
    ];
    const answer = (n: number) =>
      (async (input: string | URL | Request) =>
        new Response(
          JSON.stringify(pages[Number(new URL(String(input)).searchParams.get("pageNo")) - n]),
        )) as unknown as typeof fetch;
    const xml = feed({ mode: "page", xmlLists: true });
    const single = await fetchEndpoint(xml, "main", answer(0), { state: createFetchState() });
    expect(single.status === "fetched" && single.buffers).toHaveLength(1);
    // A total that divides by the page size ends on an empty page.
    const full = await fetchEndpoint(xml, "main", answer(-1), { state: createFetchState() });
    expect(full.status === "fetched" && full.buffers).toHaveLength(1);
    // The first page must still hold the collection.
    await expect(
      fetchEndpoint(xml, "main", answer(-2), { state: createFetchState() }),
    ).rejects.toThrow(/missing collection/);
    // A feed that does not say so keeps the strict reading.
    await expect(
      fetchEndpoint(feed({ mode: "page" }), "main", answer(0), { state: createFetchState() }),
    ).rejects.toThrow(/expected array/);
  });

  it("still fails at maxPages without a terminal page", async () => {
    const { fn } = pagedApi([3, 3, 3, 3]);
    await expect(
      fetchEndpoint(feed({ mode: "page", maxPages: 2 }), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/maxPages/);
  });

  it("keeps offset counting by default", async () => {
    const calls: string[] = [];
    const fn = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ items: { item: calls.length < 2 ? [1, 2, 3] : [4] } }));
    }) as unknown as typeof fetch;
    await fetchEndpoint(feed({}), "main", fn, { state: createFetchState() });
    expect(calls.map((u) => new URL(u).searchParams.get("pageNo"))).toEqual(["0", "3"]);
  });
});

/**
 * An OCPI 2.2.1 server holding `total` locations that returns at most `cap`
 * per page whatever limit is asked, with `X-Limit`, `X-Total-Count` and a
 * `Link` to the next page while one remains. `next` rewrites the link it
 * would send (undefined: none).
 */
function ocpiServer(
  total: number,
  cap: number,
  opts: {
    next?: (offset: number, limit: number) => string | undefined;
    totalCount?: (offset: number) => number | undefined;
  } = {},
) {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Math.min(Number(url.searchParams.get("limit") ?? cap), cap);
    const data = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({
      id: String(offset + i),
    }));
    const headers = new Headers({ "X-Limit": String(cap) });
    const count = opts.totalCount ? opts.totalCount(offset) : total;
    if (count !== undefined) headers.set("X-Total-Count", String(count));
    const nextOffset = offset + data.length;
    const next = opts.next
      ? opts.next(offset, limit)
      : nextOffset < total
        ? `https://ocpi.test/ocpi/2.2.1/locations?offset=${nextOffset}&limit=${limit}`
        : undefined;
    if (next !== undefined) headers.set("Link", `<${next}>; rel="next"`);
    return new Response(
      JSON.stringify({ data, status_code: 1000, timestamp: "2026-10-16T00:00:00Z" }),
      { headers },
    );
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const linkFeed = (pagination: object = {}) =>
  catalogFeed({
    endpoints: {
      main: {
        url: "https://ocpi.test/ocpi/2.2.1/locations?limit=1000",
        cadenceSec: 300,
        pagination: { mode: "link", ...pagination },
      },
    },
  });

const recordsIn = (buffers: Buffer[]) =>
  buffers.flatMap((b) => (JSON.parse(b.toString("utf8")) as { data: { id: string }[] }).data);

describe("fetchEndpoint link pagination (OCPI)", () => {
  it("follows the Link header past a server that caps the page size", async () => {
    const { fn, calls } = ocpiServer(250, 100);
    const res = await fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() });
    if (res.status !== "fetched") throw new Error(res.status);
    expect(recordsIn(res.buffers).map((r) => r.id)).toEqual(
      Array.from({ length: 250 }, (_, i) => String(i)),
    );
    expect(calls).toEqual([
      "https://ocpi.test/ocpi/2.2.1/locations?limit=1000",
      "https://ocpi.test/ocpi/2.2.1/locations?offset=100&limit=100",
      "https://ocpi.test/ocpi/2.2.1/locations?offset=200&limit=100",
    ]);
    expect(res.urls).toEqual(calls);
  });

  it("ends on a page without a next link and takes short pages before it", async () => {
    // A server may return fewer objects than its limit on any page, none
    // even, and still link on; its links may be relative.
    const pages = [["a", "b", "c"], ["d"], [], ["e", "f"]];
    const calls: string[] = [];
    const fn = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      const page = Number(url.searchParams.get("page") ?? "0");
      const headers = new Headers({ "X-Total-Count": "6" });
      if (page < pages.length - 1)
        headers.set("Link", `</ocpi/2.2.1/locations?page=${page + 1}>; rel="next"`);
      return new Response(JSON.stringify({ data: pages[page]!.map((id) => ({ id })) }), {
        headers,
      });
    }) as unknown as typeof fetch;
    const res = await fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() });
    if (res.status !== "fetched") throw new Error(res.status);
    expect(recordsIn(res.buffers).map((r) => r.id)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toBe("https://ocpi.test/ocpi/2.2.1/locations?page=3");
    // The empty page is not passed on.
    expect(res.buffers).toHaveLength(3);
  });

  it("fails rather than publish fewer records than X-Total-Count reports", async () => {
    // The server stops linking after the first page of three.
    const { fn } = ocpiServer(250, 100, { next: () => undefined });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/100 of the 250 records/);
  });

  it("does not certify a list that changed while paging even if it reached the new total", async () => {
    const { fn } = ocpiServer(250, 100, { totalCount: (offset) => (offset < 200 ? 240 : 250) });
    const res = await fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() });
    expect(res).toMatchObject({ incomplete: expect.stringMatching(/total changed/) });
  });

  it("rejects a shortfall reported only by the last linked page", async () => {
    const { fn } = ocpiServer(250, 100, { totalCount: (offset) => (offset < 200 ? 250 : 251) });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/received 250 of the 251 records reported/);
  });

  it("refuses a total that fell while paging: a record left, and may have moved another past the reader", async () => {
    const { fn } = ocpiServer(250, 100, { totalCount: (offset) => (offset < 200 ? 251 : 250) });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/received 250 of the 251 records reported/);
  });

  it("refuses a total only some pages report", async () => {
    const { fn } = ocpiServer(250, 100, {
      totalCount: (offset) => (offset < 200 ? 250 : undefined),
    });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/total on some pages only/);
  });

  it("does not certify a linked list when no page states its total", async () => {
    const { fn } = ocpiServer(250, 100, { totalCount: () => undefined });
    const res = await fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() });
    expect(res).toMatchObject({ incomplete: expect.stringMatching(/no total/) });
  });

  it("refuses a next link that repeats a page already fetched", async () => {
    const { fn, calls } = ocpiServer(250, 100, {
      next: (offset) =>
        `https://ocpi.test/ocpi/2.2.1/locations?offset=${offset === 0 ? 100 : 0}&limit=100`,
    });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/repeats/);
    // limit=1000, then offset=100; offset=0 is the first page again.
    expect(calls).toHaveLength(2);
  });

  it("stops at maxPages while a next link remains", async () => {
    const { fn, calls } = ocpiServer(250, 100);
    await expect(
      fetchEndpoint(linkFeed({ maxPages: 2 }), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/maxPages=2/);
    expect(calls).toHaveLength(2);
  });

  it("never follows a link to another origin", async () => {
    const { fn, calls } = ocpiServer(250, 100, {
      next: () => "https://elsewhere.test/ocpi/2.2.1/locations?offset=100",
    });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/another origin/);
    expect(calls).toHaveLength(1);
  });

  it("fails on a Link header it cannot read instead of taking it for the last page", async () => {
    const fn = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        headers: { Link: '<https://ocpi.test/next; rel="next"' },
      })) as unknown as typeof fetch;
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/malformed Link header/);
  });

  it("reads the next page and the total from the body where the publisher puts them there", async () => {
    // OCPDB: `{ items, total_count, next_path }`, next_path absent on the last page.
    const calls: string[] = [];
    const fn = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const items = Array.from({ length: Math.min(2, 5 - offset) }, (_, i) => offset + i);
      const next = offset + 2 < 5 ? `${url.pathname}?limit=2&offset=${offset + 2}` : undefined;
      return new Response(JSON.stringify({ items, total_count: 5, next_path: next }));
    }) as unknown as typeof fetch;
    const feed = catalogFeed({
      endpoints: {
        main: {
          url: "https://ocpdb.test/ocpi/2.2/tariffs?limit=2",
          cadenceSec: 300,
          pagination: {
            mode: "link",
            recordsPath: "items",
            nextPath: "next_path",
            totalPath: "total_count",
          },
        },
      },
    });
    const res = await fetchEndpoint(feed, "main", fn, { state: createFetchState() });
    expect(res.status === "fetched" && res.buffers).toHaveLength(3);
    expect(calls.map((u) => new URL(u).searchParams.get("offset"))).toEqual([null, "2", "4"]);
  });
});

describe("what a page sequence proves (OCPDB)", () => {
  const EXCLUDE = "exclude_source_uid=opendata_swiss";
  const base = `https://ocpdb.test/ocpi/2.2/locations?${EXCLUDE}&limit=2`;
  const pagedFeed = (over: object = {}, url = base) =>
    catalogFeed({
      endpoints: {
        main: {
          url,
          cadenceSec: 300,
          pagination: {
            mode: "link",
            recordsPath: "items",
            nextPath: "next_path",
            totalPath: "total_count",
            idPath: "id",
          },
          ...over,
        },
      },
    });

  /** The same of a publisher that reports no total. */
  const silentFeed = (url = base) =>
    pagedFeed(
      { pagination: { mode: "link", recordsPath: "items", nextPath: "next_path", idPath: "id" } },
      url,
    );

  /** Pages of ids, each with the total it reports and the query of the page after it. */
  function server(pages: { ids: string[]; total?: number; next?: string }[]) {
    const calls: string[] = [];
    const fn = (async (input: string | URL | Request) => {
      calls.push(String(input));
      const page = pages[calls.length - 1]!;
      return Response.json({
        items: page.ids.map((id) => ({ id, page: calls.length })),
        total_count: page.total,
        next_path: page.next === undefined ? null : `/ocpi/2.2/locations?${page.next}`,
      });
    }) as unknown as typeof fetch;
    return { fn, calls };
  }
  const fetched = (feed: ReturnType<typeof pagedFeed>, fn: typeof fetch) =>
    fetchEndpoint(feed, "main", fn, { state: createFetchState() });
  const NEXT = `${EXCLUDE}&limit=2&offset=2`;

  it("takes a sequence that keeps its filter, counts up to its total and repeats nothing", async () => {
    const { fn, calls } = server([
      { ids: ["a", "b"], total: 3, next: NEXT },
      { ids: ["c"], total: 3 },
    ]);
    expect((await fetched(pagedFeed(), fn)).status).toBe("fetched");
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["drops the exclusion", "limit=2&offset=2"],
    ["repeats the exclusion", `${NEXT}&${EXCLUDE}`],
    ["changes the exclusion", "exclude_source_uid=other&limit=2&offset=2"],
    ["widens the exclusion's values", `${EXCLUDE}&exclude_source_uid=other&limit=2&offset=2`],
    ["adds a filter", `${NEXT}&country=DE`],
    ["names its place twice", `${NEXT}&offset=4`],
  ])("sends no request for a next page that %s", async (_what, next) => {
    const { fn, calls } = server([
      { ids: ["a", "b"], total: 3, next },
      { ids: ["c"], total: 3 },
    ]);
    await expect(fetched(pagedFeed(), fn)).rejects.toThrow(/next page link/);
    expect(calls).toHaveLength(1);
  });

  it("sends no request for a next page of another resource", async () => {
    const calls: string[] = [];
    const fn = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({
        items: [{ id: "a" }],
        total_count: 2,
        next_path: `/ocpi/2.2/evses?${NEXT}`,
      });
    }) as unknown as typeof fetch;
    await expect(fetched(pagedFeed(), fn)).rejects.toThrow(/another resource/);
    expect(calls).toHaveLength(1);
  });

  it.each([1, 2])(
    "refuses a redirect on linked page %i before it can drop a filter",
    async (page) => {
      const calls: string[] = [];
      const transport = guardedFetch(
        (async (input) => {
          calls.push(String(input));
          if (calls.length === page)
            return Response.redirect("https://ocpdb.test/ocpi/2.2/locations?limit=2", 302);
          return Response.json({
            items: [{ id: "a" }, { id: "b" }],
            total_count: 3,
            next_path: `?${NEXT}`,
          });
        }) as typeof fetch,
        { maxBytes: 1000, timeoutMs: 1000, maxRedirects: 3 },
        {},
        async () => [{ address: "93.184.216.34", family: 4 }],
      );
      await expect(fetched(pagedFeed(), transport)).rejects.toThrow(/redirect/);
      expect(calls).toEqual([base, `${base}&offset=2`].slice(0, page));
    },
  );

  it.each(["A", "A,B,B", "A,B,C"])("does not send a changed status set (%s)", async (statuses) => {
    const { fn, calls } = server([
      { ids: ["a", "b"], total: 3, next: `${NEXT}&statuses=${statuses}` },
      { ids: ["c"], total: 3 },
    ]);
    const url = `${base}&statuses=A,B`;
    await expect(fetched(pagedFeed({}, url), fn)).rejects.toThrow(/statuses/);
    expect(calls).toEqual([url]);
  });

  it("takes the same filter in another spelling", async () => {
    const url = `${base}&statuses=A,B&since=2026-12-30T00:00:00Z`;
    const { fn } = server([
      {
        ids: ["a", "b"],
        total: 3,
        next: `offset=2&statuses=B&statuses=A&since=2026-12-30T00%3A00%3A00%2B00%3A00&limit=2&${EXCLUDE}`,
      },
      { ids: ["c"], total: 3 },
    ]);
    expect((await fetched(pagedFeed({}, url), fn)).status).toBe("fetched");
  });

  it.each([
    [
      "repeats a page",
      [
        ["a", "b"],
        ["a", "b"],
      ],
      4,
      `${EXCLUDE}&limit=2&offset=0`,
      /repeats/,
    ],
    ["skips records", [["a", "b"], ["e"]], 3, `${EXCLUDE}&limit=2&offset=4`, /skips records/],
  ] as const)("sends no request for a next page that %s", async (_what, ids, total, next, why) => {
    const { fn, calls } = server([
      { ids: [...ids[0]], total, next },
      { ids: [...ids[1]], total },
    ]);
    await expect(fetched(pagedFeed(), fn)).rejects.toThrow(why);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a repeated record that hides a missing one", ["a"], 3, 3, /repeats a record/],
    ["a total that fell", ["c"], 42, 3, /3 of the 42 records/],
    ["a page that never came", ["c"], 42, 42, /3 of the 42 records/],
    ["more records than the total", ["c", "d"], 3, 3, /4 records where 3 were reported/],
  ])("does not replace a snapshot over %s", async (_what, last, first, final, why) => {
    const { fn } = server([
      { ids: ["a", "b"], total: first, next: NEXT },
      { ids: last, total: final },
    ]);
    await expect(fetched(pagedFeed(), fn)).rejects.toThrow(why);
  });

  it("refuses a repeated record where the publisher reports no total", async () => {
    const { fn } = ocpiServer(3, 2, {
      totalCount: () => undefined,
      next: (offset) =>
        offset === 0 ? "https://ocpi.test/ocpi/2.2.1/locations?offset=1&limit=2" : undefined,
    });
    await expect(
      fetchEndpoint(linkFeed(), "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/repeats a record/);
  });

  const changes = pagedFeed({ changesSince: { param: "last_updated_since" } });
  const since = "last_updated_since=2026-12-30T00%3A00%3A00Z";
  const askChanges = (fn: typeof fetch) =>
    fetchEndpoint(changes, "main", fn, {
      state: createFetchState(),
      since: Date.parse("2026-12-30T00:00:00Z"),
    });

  it("takes changes whose pages overlap, which a snapshot may not", async () => {
    const { fn } = server([
      { ids: ["a", "b"], total: 3, next: `${NEXT}&${since}` },
      { ids: ["b", "c"], total: 3 },
    ]);
    const res = await askChanges(fn);
    expect(res.status === "fetched" && res.buffers).toHaveLength(2);
  });

  it("does not close a gap over changes whose overlap hides a missing one", async () => {
    const { fn } = server([
      { ids: ["a", "b"], total: 3, next: `${NEXT}&${since}` },
      { ids: ["a"], total: 3 },
    ]);
    await expect(askChanges(fn)).rejects.toThrow(/2 of the 3 records/);
  });

  it("does not follow changes that lose the time they were asked from", async () => {
    const { fn, calls } = server([
      { ids: ["a", "b"], total: 3, next: NEXT },
      { ids: ["c"], total: 3 },
    ]);
    await expect(askChanges(fn)).rejects.toThrow(/last_updated_since/);
    expect(calls).toHaveLength(1);
  });

  it("does not take a repetition inside one page for the record that is missing", async () => {
    // Four are reported, and the fourth is the third again.
    const { fn } = server([{ ids: ["a", "b", "c", "c"], total: 4 }]);
    expect(await fetched(pagedFeed(), fn)).toMatchObject({
      status: "fetched",
      incomplete: "1 of its 4 records came twice, so others may be missing",
    });
    const short = server([{ ids: ["a", "b", "b"], total: 4 }]);
    await expect(fetched(pagedFeed(), short.fn)).rejects.toThrow(/2 of the 4 records/);
    // A terminal page alone cannot establish that the list is whole.
    const silent = server([{ ids: ["a", "a"] }]);
    expect(await fetched(silentFeed(), silent.fn)).toHaveProperty("incomplete");
    expect(await fetched(pagedFeed(), server([{ ids: ["a", "a"], total: 1 }]).fn)).toHaveProperty(
      "incomplete",
    );
  });

  it("tells records by everything that makes their id one in the list", async () => {
    const answer = (ids: object[]) =>
      (async () => Response.json({ items: ids, total_count: 2 })) as unknown as typeof fetch;
    const parties = [
      { country_code: "GB", party_id: "AAA", id: "1" },
      { country_code: "GB", party_id: "BBB", id: "1" },
    ];
    const scoped = pagedFeed({
      pagination: {
        mode: "link",
        recordsPath: "items",
        nextPath: "next_path",
        totalPath: "total_count",
        idPath: ["country_code", "party_id", "id"],
      },
    });
    expect(await fetched(scoped, answer(parties))).not.toHaveProperty("incomplete");
    expect(await fetched(pagedFeed(), answer(parties))).toMatchObject({
      incomplete: expect.stringMatching(/came twice/),
    });
    expect(await fetched(scoped, answer([parties[0]!, { id: "2" }]))).toMatchObject({
      incomplete: "1 records came without the id to tell them by",
    });
  });

  it.each([
    ["an offset that is no number", "offset=bad", /its offset no whole number/],
    ["a negative offset", "offset=-2", /its offset no whole number/],
    ["an offset with a fraction", "offset=2.5", /its offset no whole number/],
    ["an offset past what came, with no limit to explain it", "offset=200", /skips records/],
    ["a page far off", "page=99", /skips pages/],
    ["a page that is no number", "page=next", /its page no whole number/],
    ["a limit that is no number", "limit=all&offset=1", /its limit no whole number/],
  ])("follows no link with %s", async (_what, place, why) => {
    const url = "https://ocpi.test/ocpi/2.2/evses?region=x";
    const calls: string[] = [];
    const fn = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({
        items: [{ id: "a" }],
        next_path: `/ocpi/2.2/evses?region=x&${place}`,
      });
    }) as unknown as typeof fetch;
    await expect(fetched(silentFeed(url), fn)).rejects.toThrow(why);
    expect(calls).toHaveLength(1);
  });

  it("follows pages by number, from the first one on", async () => {
    const url = "https://ocpi.test/ocpi/2.2/evses?region=x";
    const pages = [["a"], ["b"], ["c"]];
    let at = 0;
    const fn = (async () => {
      const ids = pages[at++]!;
      const next = at < pages.length ? `/ocpi/2.2/evses?region=x&page=${at + 1}` : undefined;
      return Response.json({ items: ids.map((id) => ({ id })), next_path: next });
    }) as unknown as typeof fetch;
    const res = await fetched(silentFeed(url), fn);
    expect(res.status === "fetched" && res.buffers).toHaveLength(3);
    expect(res).toHaveProperty("incomplete");
  });

  it("does not know what a page shorter than its limit left out, unless a total says", async () => {
    const pages = (total?: number) =>
      server([
        { ids: ["a"], ...(total === undefined ? {} : { total }), next: NEXT },
        { ids: ["c"], ...(total === undefined ? {} : { total }) },
      ]);
    expect(await fetched(silentFeed(), pages().fn)).toMatchObject({
      incomplete: "its pages pass over 1 places and it reports no total",
    });
    expect(await fetched(pagedFeed(), pages(2).fn)).not.toHaveProperty("incomplete");
  });
});

describe("what counted pages prove", () => {
  const answers = (pages: unknown[][], extra: object = {}) => {
    let at = 0;
    return (async () =>
      Response.json({ items: { item: pages[at++] ?? [] }, ...extra })) as unknown as typeof fetch;
  };
  const run = (pagination: object, fn: typeof fetch) =>
    fetchEndpoint(feed(pagination), "main", fn, { state: createFetchState() });

  it("refuses a record an earlier page gave: the list moved while it was read", async () => {
    await expect(run({}, answers([[1, 2, 3], [3]]))).rejects.toThrow(/repeats a record/);
    await expect(
      run({ idPath: "id" }, answers([[{ id: 1 }, { id: 2 }, { id: 3 }], [{ id: 3, at: 2 }]])),
    ).rejects.toThrow(/repeats a record/);
  });

  it("holds a short page to the total the publisher reports", async () => {
    const total = { totalPath: "totalCount" };
    await expect(run(total, answers([[1, 2]], { totalCount: 5 }))).rejects.toThrow(
      /2 of the 5 records/,
    );
    expect(
      (
        await run(
          total,
          answers(
            [
              [1, 2, 3],
              [4, 5],
            ],
            { totalCount: 5 },
          ),
        )
      ).status,
    ).toBe("fetched");
  });
});

const resultOffsetFeed = (pageSize: number) =>
  catalogFeed({
    endpoints: {
      main: {
        url: "https://example.test/query",
        cadenceSec: 300,
        pagination: { skipParam: "resultOffset", pageSize, recordsPath: "features" },
      },
    },
  });

it.each([true, false])(
  "rejects ArcGIS short pages reporting transfer limits (nested=%s)",
  async (nested) => {
    const endpoint = resultOffsetFeed(2000);
    const fn = (async () =>
      new Response(
        JSON.stringify({
          type: "FeatureCollection",
          features: [],
          ...(nested
            ? { properties: { exceededTransferLimit: true } }
            : { exceededTransferLimit: true }),
        }),
      )) as typeof fetch;
    await expect(
      fetchEndpoint(endpoint, "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(/transfer limit/);
  },
);

it.each([
  ['{"features":[]}', /expected a GeoJSON FeatureCollection/],
  ['{"error":{"code":500},"features":[]}', /provider returned an error page/],
  [
    '{"type":"FeatureCollection","error":{"code":500},"features":[]}',
    /provider returned an error page/,
  ],
  ['{"error":{"code":500}}', /expected array at features/],
  ['{"type":"FeatureCollection","features":[', /page body is not valid JSON/],
] as const)(
  "rejects error and truncated GeoJSON pages before publishing %s",
  async (payload, diagnostic) => {
    const endpoint = resultOffsetFeed(2000);
    const fn = (async () => new Response(payload)) as typeof fetch;
    await expect(
      fetchEndpoint(endpoint, "main", fn, { state: createFetchState() }),
    ).rejects.toThrow(diagnostic);
  },
);

it("continues a full transfer-limited page and accepts a genuine empty terminal page", async () => {
  const endpoint = resultOffsetFeed(2);
  const offsets: string[] = [];
  const fn = (async (url: string | URL | Request) => {
    offsets.push(new URL(String(url)).searchParams.get("resultOffset")!);
    return new Response(
      JSON.stringify({
        type: "FeatureCollection",
        features: offsets.length === 1 ? [1, 2] : [],
        exceededTransferLimit: offsets.length === 1,
      }),
    );
  }) as typeof fetch;
  const out = await fetchEndpoint(endpoint, "main", fn, { state: createFetchState() });
  expect(out.status === "fetched" && out.buffers).toHaveLength(1);
  expect(offsets).toEqual(["0", "2"]);
});
