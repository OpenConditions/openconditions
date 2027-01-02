import { readFileSync } from "node:fs";
import { type CatalogFeed, DigestTee } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readAs } from "../acquisition/execution.js";
import { WorkSuperseded } from "../authority/permit.js";
import { clearReferenceCaches, loadReference } from "../pipeline/reference.js";
import type { StreamTeeFactory } from "../raw/stream-tee.js";
import { testFeed } from "./helpers/catalog.js";
import { readCompiled, testImporters } from "./helpers/importers.js";

const geojson = JSON.stringify({
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: 1,
      properties: {},
      geometry: { type: "Point", coordinates: [24.9, 60.2] },
    },
  ],
});

const REGISTRY_URL = "https://tie.digitraffic.fi/api/tms/v1/stations";

/** A Fintraffic-shaped flow feed whose `sites` endpoint is the station registry. */
function feed(sites: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  return testFeed({
    id: "f",
    product: "flow",
    format: "fintraffic-tms",
    endpoints: {
      main: { url: "https://example.test/data", cadenceSec: 60 },
      sites: { url: REGISTRY_URL, decoder: "fintraffic-stations", cadenceSec: 21600, ...sites },
    },
    ...over,
  });
}

const okFetch = (async () => new Response(geojson, { status: 200 })) as unknown as typeof fetch;
const badFetch = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
type Sites = Map<string, { geometry?: unknown }>;
const sitesOf = async (table: ReturnType<typeof loadReference>) =>
  readCompiled<Sites>((await table)!);

describe("loadReference — station registries", () => {
  // The module-level cache is shared across `it`s; clear it so each starts
  // cold and one test's warm map cannot bleed into another's assertions.
  beforeEach(() => clearReferenceCaches());

  it("parses a fintraffic-stations registry into its sites", async () => {
    const map = await sitesOf(loadReference(feed(), "sites", okFetch));
    expect(map?.get("1")?.geometry).toEqual({ type: "Point", coordinates: [24.9, 60.2] });
  });

  it("returns undefined (never throws) on a cold fetch failure", async () => {
    expect(await loadReference(feed(), "sites", badFetch)).toBeUndefined();
  });

  it("serves the stale good map when a later fetch fails (cache survives failure)", async () => {
    const warm = await sitesOf(loadReference(feed(), "sites", okFetch));
    expect(warm?.get("1")).toBeDefined();
    // Past the endpoint's cadence the registry is due again; that fetch fails.
    const later = () => Date.now() + 21_601_000;
    const retry = vi.fn(badFetch);
    const out = await sitesOf(loadReference(feed(), "sites", retry, later));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(out?.get("1")?.geometry).toEqual({ type: "Point", coordinates: [24.9, 60.2] });
  });

  it("keeps the whole table when its publisher sends part of one, another or an empty one", async () => {
    const table = readFileSync(
      new URL(
        "../../../../packages/roads/src/__tests__/fixtures/ndw-flow/measurement_site_table.xml",
        import.meta.url,
      ),
      "utf8",
    );
    const url = "https://example.test/sites.xml";
    const measured = feed(
      { url, decoder: "datex2-sites" },
      { format: "datex2-measured", product: "flow" },
    );
    const answer = (body: string) =>
      vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const runner = testImporters();
    onTestFinished(() => runner.close());
    const load = (fetchFn: typeof fetch, now: () => number) =>
      loadReference(measured, "sites", fetchFn, now, undefined, {}, runner);
    const whole = await load(answer(table), Date.now);
    expect(whole).toBeDefined();
    let days = 1;
    for (const body of [
      table.slice(0, table.length * 0.9),
      table.slice(0, table.length * 0.6),
      table.replace("http://datex2.eu/schema/2/2_0", "urn:wrong"),
      table.replace("MeasurementSiteTablePublication", "SituationPublication"),
      table.replace(/<measurementSiteRecord[\s\S]*<\/measurementSiteRecord>/, ""),
    ]) {
      const fetched = answer(body);
      const later = Date.now() + days++ * 86_400_000;
      expect(await load(fetched, () => later)).toBe(whole);
      expect(fetched).toHaveBeenCalledOnce();
    }
  });

  it("keeps no table of a poll that lost its authority on the way", async () => {
    const lost = new WorkSuperseded({ sourceId: "f", attemptId: 1 }, "gone");
    const superseded = vi.fn(async () => Promise.reject(lost));
    const load = (fetchFn: typeof fetch, permitted?: () => Promise<void>) =>
      loadReference(feed(), "sites", fetchFn, Date.now, undefined, {}, undefined, permitted);
    await expect(load(okFetch, superseded)).rejects.toBe(lost);
    expect(superseded).toHaveBeenCalledOnce();
    // Nothing was kept, so the next poll asks again, and a failure has nothing to fall back on.
    expect(await load(badFetch)).toBeUndefined();
  });

  it("falls back on no table once its poll has ended, and lets the next one ask again", async () => {
    const warm = await loadReference(feed(), "sites", okFetch);
    expect(warm).toBeDefined();
    const ended = new AbortController();
    const reason = new Error("the feed was paused");
    const cut = vi.fn(async (_url: unknown, init?: RequestInit) => {
      ended.abort(reason);
      init?.signal?.throwIfAborted();
      return new Response();
    }) as unknown as typeof fetch;
    const later = () => Date.now() + 86_400_000;
    const load = (fetchFn: typeof fetch, signal?: AbortSignal) =>
      loadReference(
        ...([feed(), "sites", fetchFn, later] as const),
        ...([undefined, {}, undefined, undefined, undefined, undefined, signal] as const),
      );
    await expect(load(cut, ended.signal)).rejects.toBe(reason);
    expect(await load(badFetch)).toBe(warm);
  });

  it("shares equivalent public tables but never carries one across an account or approval change", async () => {
    const fetched = vi.fn(okFetch);
    const load = (src: CatalogFeed, fetchFn: typeof fetch = fetched, approvalEpoch = 1) =>
      loadReference(src, "sites", fetchFn, Date.now, undefined, {}, undefined, undefined, {
        approvalEpoch,
        generation: 1,
      });
    const publicTable = await load(feed());
    expect(publicTable).toBeDefined();
    expect(await load(feed({}, { id: "second" }))).toBe(publicTable);
    expect(fetched).toHaveBeenCalledTimes(1);
    const privateFeed = feed(
      {},
      {
        auth: { kind: "mtls", cert: "client", key: "key" },
        credentials: { client: { title: "certificate" }, key: { title: "key" } },
      },
    );
    const first = await load(privateFeed);
    expect(first).toBeDefined();
    expect(first).not.toBe(publicTable);
    const other = readAs(privateFeed, { f: 1 });
    expect(await load(other, badFetch)).toBeUndefined();
    const next = await load(other);
    expect(next).toBeDefined();
    expect(next).not.toBe(first);
    expect(await load(other, badFetch, 2)).toBeUndefined();
    expect(await load({ ...other, rawRetention: "none" }, badFetch)).toBeUndefined();
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it("cannot fall back to a public table under a different policy or retain a forbidden table", async () => {
    const publicFeed = feed();
    expect(await loadReference(publicFeed, "sites", okFetch)).toBeDefined();
    const scoped = { ...publicFeed, policyIds: ["new-policy"] };
    expect(await loadReference(scoped, "sites", badFetch)).toBeUndefined();
    const forbidden = { ...scoped, rights: { ...scoped.rights, retention: false } };
    expect(await loadReference(forbidden, "sites", okFetch)).toBeDefined();
    expect(await loadReference(forbidden, "sites", badFetch)).toBeUndefined();
  });

  it.each([0, 24 * 3600_000])(
    "checks authority before returning a hit or fallback after %i ms",
    async (delay) => {
      const denied = new WorkSuperseded({ sourceId: "f", attemptId: 2 }, "revoked");
      expect(await loadReference(feed(), "sites", okFetch, () => 0)).toBeDefined();
      await expect(
        loadReference(
          feed(),
          "sites",
          badFetch,
          () => delay,
          undefined,
          {},
          undefined,
          async () => {
            throw denied;
          },
        ),
      ).rejects.toBe(denied);
      expect(await loadReference(feed(), "sites", badFetch, () => delay)).toBeUndefined();
    },
  );

  it("does not restore a superseded representation when its download completes late", async () => {
    let arrive!: (response: Response) => void;
    const waiting = new Promise<Response>((resolve) => {
      arrive = resolve;
    });
    const fetch = vi.fn(async () => waiting);
    const slow = loadReference(feed(), "sites", fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const newer = feed({ headers: { "Accept-Version": "new" } });
    const latest = await loadReference(newer, "sites", okFetch);
    arrive(new Response(geojson));
    expect(await slow).toBeUndefined();
    expect(await loadReference(newer, "sites", badFetch)).toBe(latest);
    expect(await loadReference(feed(), "sites", badFetch)).toBeUndefined();
  });

  it("archives the registry byte for byte as it was fetched", async () => {
    // A byte-order mark and a byte that is not UTF-8: decoding to text and back changes both.
    const sent = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(geojson),
      Buffer.from([0x0a, 0xff]),
    ]);
    const fetchFn = (async () =>
      new Response(new Uint8Array(sent), { status: 200 })) as unknown as typeof fetch;
    const archived: Buffer[] = [];
    let kept: boolean | undefined;
    const teeFor: StreamTeeFactory = async (url) => {
      const tee = new DigestTee(url, {
        write: (chunk) => void archived.push(chunk),
        commit: async () => ({ storageKey: "", bytesStored: 0, created: true }),
        abort: async () => {},
      });
      return {
        tee,
        finish: async (ok) => {
          kept = ok;
        },
      };
    };
    await loadReference(feed(), "sites", fetchFn, Date.now, teeFor);
    expect(kept).toBe(true);
    expect(Buffer.concat(archived).equals(sent)).toBe(true);
  });

  it("gives a registry no reader before it is there, and a small one only a small reader", async () => {
    const runner = testImporters();
    onTestFinished(() => runner.close());
    let arrive = () => {};
    const slow = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              arrive = () => {
                controller.enqueue(Buffer.from(geojson));
                controller.close();
              };
            },
          }),
        ),
    );
    const began = vi.fn();
    const table = loadReference(
      feed(),
      "sites",
      slow as unknown as typeof fetch,
      Date.now,
      undefined,
      {},
      {
        ...runner,
        run: (artifact, request) => {
          began(request.bytes);
          return runner.run(artifact, request);
        },
      },
    );
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(began).not.toHaveBeenCalled();
    arrive();
    expect((await sitesOf(table)).size).toBe(1);
    expect(began).toHaveBeenCalledExactlyOnceWith(geojson.length);
    expect(runner.children()).toMatchObject({ small: [{}], large: [], stream: [] });
  });

  it("sends the endpoint's headers on the registry fetch", async () => {
    const seen = vi.fn();
    const capturingFetch = (async (_url: string, init?: RequestInit) => {
      seen(init?.headers);
      return new Response(geojson, { status: 200 });
    }) as unknown as typeof fetch;
    const map = await sitesOf(
      loadReference(
        feed({ headers: { "Digitraffic-User": "OpenConditions/1.0" } }),
        "sites",
        capturingFetch,
      ),
    );
    expect(map?.get("1")).toBeDefined();
    expect(seen).toHaveBeenCalledWith({ "Digitraffic-User": "OpenConditions/1.0" });
  });

  it("sends no headers for an endpoint that declares none", async () => {
    const seen = vi.fn();
    const capturingFetch = (async (_url: string, init?: RequestInit) => {
      seen(init);
      return new Response(geojson, { status: 200 });
    }) as unknown as typeof fetch;
    await loadReference(feed(), "sites", capturingFetch);
    expect(seen).toHaveBeenCalledWith(undefined);
  });

  it("scrubs a path-embedded secret out of the load-failure warn log", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const src = feed(
        { url: "https://registry.test/subscription/${reg_secret}/sites" },
        { credentials: { reg_secret: { title: "Registry subscription id" } } },
      );
      const held = { [`${src.id}.reg_secret`]: "999999secretid" };
      expect(
        await loadReference(src, "sites", badFetch, Date.now, undefined, held),
      ).toBeUndefined();
      const logged = warnSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).not.toContain("999999secretid");
      expect(logged).toContain("***");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
