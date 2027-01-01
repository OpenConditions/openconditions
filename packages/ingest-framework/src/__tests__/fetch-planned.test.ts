import { expect, it, vi } from "vitest";
import type { CatalogFeed } from "../catalog/types.js";
import {
  createFetchState,
  type FetchOptions,
  fetchEndpoint as fetchRole,
  type PlannedRole,
} from "../fetch.js";
import { withPlannedPort } from "../fetch-planned.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

const at = Date.parse("2026-11-07T15:48:00Z");
const indexUrl = "https://ssl.smn.gob.ar/CAP/AR.php";

const arFeed = (requestLimits?: CatalogFeed["requestLimits"]) =>
  catalogFeed({
    domain: "hazards",
    format: "cap",
    requestLimits,
    endpoints: { alerts: { url: indexUrl, smnRss: "ar", cadenceSec: 180 } },
  });

/** A plan in the place of the reader's: the listing, then every address it names. */
const limits = {
  name: "SMN",
  rounds: 2,
  requests: 10,
  answerBytes: 1_000_000,
  totalBytes: 10_000_000,
  timeoutSec: 120,
};
const planned: PlannedRole = (context) =>
  withPlannedPort(context, limits, async (port, store) => {
    const ask = async (url: string) => {
      const request = { operation: "message", arguments: {}, descriptor: {}, url };
      const answer = await port.perform(request);
      await port.settle([{ request, read: { receipt: 0 } }]);
      return { ...answer, buffer: answer.body!, payload: port.payloadOf(answer) };
    };
    const listing = context.feed.endpoints[context.role]!.url!;
    const index = await ask(listing);
    const links = new Set(
      [...index.buffer.toString().matchAll(/<link>(.*?)<\/link>/g)].map(([, link]) => link!),
    );
    const children = [];
    for (const url of links) children.push(await ask(url));
    const all = [index, ...children];
    return {
      status: "fetched",
      validatedAtNetwork: true,
      bodyFreshness: all.every(({ changed }) => changed) ? "acquired" : "held",
      buffers: children.map(({ buffer }) => buffer),
      urls: [...links],
      payloads: all.map(({ payload }) => payload),
      partitions: { succeeded: all.length, failed: 0, total: all.length },
      accept: () => store?.accept([listing, ...links]),
    };
  });
const fetchEndpoint = (
  feed: CatalogFeed,
  role: string,
  fetch: typeof globalThis.fetch,
  opts: FetchOptions,
) => fetchRole(feed, role, fetch, { planned, ...opts });

it("refuses a planned role without its plan, before any request", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  await expect(fetchRole(arFeed(), "alerts", fetch, { at })).rejects.toThrow(
    "is acquired by its reader's plan alone",
  );
  expect(fetch).not.toHaveBeenCalled();
});

it("revalidates unversioned children even on index 304 and stages validators until acceptance", async () => {
  const childUrl = "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_test.xml";
  const feed = arFeed();
  const index = `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright><item><link>${childUrl}</link></item><item><link>${childUrl}</link></item></channel></rss>`;
  const state = createFetchState();
  const calls: { url: string; conditional: string | null }[] = [];
  let unchanged = false;
  let fail = false;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      conditional: new Headers(init?.headers).get("if-none-match"),
    });
    if (fail && String(input) === childUrl) return new Response("failure", { status: 503 });
    return unchanged
      ? new Response(null, { status: 304 })
      : new Response(String(input) === indexUrl ? index : "CAP bytes", { headers: { etag: "v1" } });
  }) as typeof globalThis.fetch;
  const first = await fetchEndpoint(feed, "alerts", fetch, { state, at });
  expect(first.status).toBe("fetched");
  expect(state.conditional.size).toBe(0);
  if (first.status !== "fetched") throw new Error(first.status);
  first.accept();
  unchanged = true;
  const next = await fetchEndpoint(feed, "alerts", fetch, { state, at: at + 180000 });
  expect(next.status).toBe("fetched");
  expect(calls.map((c) => c.url)).toEqual([indexUrl, childUrl, indexUrl, childUrl]);
  expect(calls.slice(2).every((c) => c.conditional === "v1")).toBe(true);
  if (next.status !== "fetched") throw new Error(next.status);
  expect(next.bodyFreshness).toBe("held");
  expect(next.buffers[0]!.toString()).toBe("CAP bytes");
  fail = true;
  await expect(fetchEndpoint(feed, "alerts", fetch, { state, at: at + 360000 })).rejects.toThrow(
    "503",
  );
  expect(state.conditional.size).toBe(2);

  unchanged = false;
  fail = false;
  const fresh = await fetchEndpoint({ ...feed, rawRetention: "none" }, "alerts", fetch, {
    state,
    at,
  });
  if (fresh.status !== "fetched") throw Error(fresh.status);
  expect(fresh.buffers.map(String)).toEqual(["CAP bytes"]);
  expect(calls.slice(-2)).toEqual([
    { url: indexUrl, conditional: null },
    { url: childUrl, conditional: null },
  ]);
  fresh.accept();
  expect(state.conditional.size).toBe(0);
});

it("refuses a final child that overruns the shared deadline", async () => {
  const state = createFetchState();
  const feed = arFeed();
  let clock = at;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const signals: (AbortSignal | null | undefined)[] = [];
  try {
    await expect(
      fetchEndpoint(
        feed,
        "alerts",
        (async (input, init) => {
          signals.push(init?.signal);
          clock += 59000;
          return new Response(
            String(input).endsWith("AR.php")
              ? `<rss version="2.0"><channel><lastBuildDate>${new Date(at).toUTCString()}</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${[1, 2].map((n) => `<item><link>https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_${n}.xml</link></item>`).join("")}</channel></rss>`
              : "CAP",
            { headers: { etag: "late" } },
          );
        }) as typeof fetch,
        { state, at },
      ),
    ).rejects.toThrow("time budget");
    expect(signals).toHaveLength(3);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(state.conditional.size).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

for (const stalled of ["index", "child", "body"] as const) {
  it(`aborts an in-flight ${stalled} at the shared deadline without accepting validators`, async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const state = createFetchState();
    const feed = arFeed();
    const child = "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_test.xml";
    const index = `<rss version="2.0"><channel><lastBuildDate>${new Date(at).toUTCString()}</lastBuildDate><copyright>Licencia CC BY 4.0</copyright><item><link>${child}</link></item></channel></rss>`;
    const signals: AbortSignal[] = [];
    let cancelled = false;
    try {
      const pending = fetchEndpoint(
        feed,
        "alerts",
        (async (input, init) => {
          const signal = init!.signal!;
          signals.push(signal);
          const isIndex = String(input).endsWith("AR.php");
          if (stalled === "index" || (!isIndex && stalled === "child"))
            return new Promise<Response>((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
          if (!isIndex)
            return new Response(
              new ReadableStream({
                cancel() {
                  cancelled = true;
                },
              }),
            );
          return new Response(index, { headers: { etag: "unaccepted" } });
        }) as typeof fetch,
        { state, at },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(120000);
      expect(await pending).toBeInstanceOf(Error);
      expect(String(await pending)).toContain("time budget");
      expect(signals.every((s) => s.aborted)).toBe(true);
      if (stalled === "body") expect(cancelled).toBe(true);
      expect(state.conditional.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
}

it("cancels pacing waits and queued turns without late requests or poisoning the next poll", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(at);
  const state = createFetchState();
  const feed = arFeed({ perMinute: 1 });
  const links = [1, 2, 3].map((n) => `https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_${n}.xml`);
  const index = () =>
    `<rss version="2.0"><channel><lastBuildDate>${new Date(Date.now()).toUTCString()}</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${links.map((link) => `<item><link>${link}</link></item>`).join("")}</channel></rss>`;
  const calls: string[] = [];
  const fetch = (async (input) => {
    calls.push(String(input));
    return new Response(String(input).endsWith("AR.php") ? index() : "CAP", {
      headers: { etag: "unaccepted" },
    });
  }) as typeof globalThis.fetch;
  try {
    const first = fetchEndpoint(feed, "alerts", fetch, { state, at }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    const queued = fetchEndpoint(feed, "alerts", fetch, { state, at }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(121000);
    expect(String(await first)).toContain("time budget");
    expect(String(await queued)).toContain("time budget");
    const count = calls.length;
    await vi.advanceTimersByTimeAsync(180000);
    expect(calls).toHaveLength(count);
    expect(state.conditional.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // The same pacer must still be usable after its cancelled queue drains.
    links.splice(1);
    const next = fetchEndpoint(feed, "alerts", fetch, { state, at: Date.now() });
    await vi.advanceTimersByTimeAsync(60000);
    const result = await next;
    expect(result.status).toBe("fetched");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
