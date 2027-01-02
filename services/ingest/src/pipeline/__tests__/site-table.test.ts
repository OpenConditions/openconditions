import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { TravelTimeRoutes } from "@openconditions/roads";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testFeed } from "../../__tests__/helpers/catalog.js";
import { readCompiled } from "../../__tests__/helpers/importers.js";
import { importers } from "../../importers/installed.js";
import type { ImporterRunner } from "../../importers/runner.js";
import { clearReferenceCaches, loadReference, referenceOutdated } from "../reference.js";

const SITES = readFileSync(
  new URL(
    "../../../../../packages/roads/src/__tests__/fixtures/ndw-travel-times/routes.xml",
    import.meta.url,
  ),
);

function flowFeed(sites: Record<string, unknown>) {
  return testFeed({
    id: "lu-test-flow",
    product: "traveltimes",
    format: "datex2-travel-times",
    endpoints: {
      main: { url: "https://example.test/measured.xml", cadenceSec: 60 },
      sites: { decoder: "datex2-travel-time-routes", cadenceSec: 60, ...sites },
    },
  });
}

function countingFetch() {
  return vi.fn(async () => new Response(new Uint8Array(SITES), { status: 200 }));
}

describe("loadReference — a DATEX route table", () => {
  beforeEach(() => clearReferenceCaches());

  it("the site table refreshes on its endpoint cadence", async () => {
    const feed = flowFeed({ url: "https://example.test/sites.xml" });
    const fetchFn = countingFetch();
    const t0 = Date.parse("2026-10-03T00:00:00Z");

    const first = await loadReference(feed, "sites", fetchFn as never, () => t0);
    expect(readCompiled<TravelTimeRoutes>(first!).routes.size).toBeGreaterThan(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await loadReference(feed, "sites", fetchFn as never, () => t0 + 30_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await loadReference(feed, "sites", fetchFn as never, () => t0 + 61_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("loads an outdated table before its cadence is up, but not on every poll", async () => {
    const feed = flowFeed({ url: "https://example.test/sites.xml", cadenceSec: 3600 });
    let answer = () => new Response(new Uint8Array(SITES), { status: 200 });
    const fetchFn = vi.fn(async () => answer());
    const minute = 60_000;
    const t0 = Date.parse("2026-10-03T00:00:00Z");
    const at = (minutes: number) =>
      loadReference(feed, "sites", fetchFn as never, () => t0 + minutes * minute);
    const table = await at(0);

    await at(30);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    referenceOutdated(feed, "sites");
    await at(35);
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // The publisher's documents still disagree: the next load waits its turn.
    referenceOutdated(feed, "sites");
    await at(40);
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // A failed load keeps the table, and waits as well.
    answer = () => new Response("down", { status: 503 });
    expect(await at(65)).toEqual(table);
    expect(await at(70)).toEqual(table);
    expect(fetchFn).toHaveBeenCalledTimes(3);

    answer = () => new Response(new Uint8Array(SITES), { status: 200 });
    await at(95);
    await at(100);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("asks less and less often for a table that stays as it was", async () => {
    const feed = flowFeed({ url: "https://example.test/sites.xml", cadenceSec: 6 * 3600 });
    let body = SITES.toString();
    const fetchFn = vi.fn(async () => new Response(body, { status: 200 }));
    const t0 = Date.parse("2026-10-03T00:00:00Z");
    const loadsAt: number[] = [];
    const pollUntil = async (from: number, to: number) => {
      for (let minute = from; minute < to; minute += 5) {
        const before = fetchFn.mock.calls.length;
        await loadReference(feed, "sites", fetchFn as never, () => t0 + minute * 60_000);
        if (fetchFn.mock.calls.length > before) loadsAt.push(minute);
        referenceOutdated(feed, "sites");
      }
    };

    await pollUntil(0, 240);
    expect(loadsAt).toEqual([0, 15, 45, 105, 225]);

    // Another table may hold what was missing, and the one after it soon as well.
    body = body.replaceAll(/ version="(\d+)"/g, ' version="1$1"');
    await pollUntil(240, 485);
    expect(loadsAt.slice(5)).toEqual([465, 480]);
  });

  it("keeps the last whole route table when a download breaks off", async () => {
    const feed = flowFeed({ url: "https://example.test/routes.xml.gz", gzip: true });
    let body = gzipSync(SITES);
    const fetchFn = async () => new Response(new Uint8Array(body));
    const t0 = Date.parse("2026-12-29T19:00:00Z");
    const load = (ms: number) => loadReference(feed, "sites", fetchFn as never, () => t0 + ms);
    const routes = await load(0);
    expect(readCompiled<TravelTimeRoutes>(routes!).routes.size).toBe(5);
    // Whole for gzip, half for XML.
    body = gzipSync(SITES.subarray(0, SITES.length / 2));
    expect(await load(61_000)).toBe(routes);
  });

  it("keeps apart what one URL answers under other headers", async () => {
    const later = SITES.toString("utf8").replaceAll('version="', 'version="1');
    const answers = { v2: SITES, v3: Buffer.from(later) };
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const version = new Headers(init?.headers).get("Accept-Version") as keyof typeof answers;
      return new Response(new Uint8Array(answers[version]));
    });
    const load = (version: string) =>
      loadReference(
        flowFeed({
          url: "https://example.test/sites.xml",
          headers: { "Accept-Version": version },
        }),
        "sites",
        fetchFn as never,
        () => 0,
      );
    const [first, second] = [await load("v2"), await load("v3")];
    expect(second?.digest).not.toBe(first?.digest);
    // The last user moved to v3. A return to v2 needs a fresh table.
    expect((await load("v2"))?.digest).toBe(first?.digest);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("loads the table again for a replaced reader, whose own bytes it must be", async () => {
    const feed = flowFeed({ url: "https://example.test/sites.xml" });
    const fetchFn = countingFetch();
    const runner = importers();
    const load = (over: Partial<ImporterRunner> = {}) =>
      loadReference(
        feed,
        "sites",
        fetchFn as never,
        () => 0,
        undefined,
        {},
        { ...runner, ...over },
      );
    await load();
    await load();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const artifact = async (family: string) => ({
      ...(await runner.artifact(family)),
      digest: "0".repeat(64),
    });
    // The host asks which reader is installed before it trusts what it holds.
    await load({
      artifact,
      run: (_replaced, request) =>
        runner.artifact("roads/datex2-travel-times").then((a) => runner.run(a, request)),
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("downloads again when the connection drops on the way", async () => {
    const drop = () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new Uint8Array(SITES.subarray(0, 2000))),
          pull: (controller) => controller.error(new Error("other side closed")),
        }),
      );
    const fetchFn = vi
      .fn(async () => new Response(new Uint8Array(SITES)))
      .mockImplementationOnce(async () => drop());
    const feed = flowFeed({ url: "https://example.test/sites.xml" });
    const table = await loadReference(feed, "sites", fetchFn as never, () => 0);
    expect(readCompiled<TravelTimeRoutes>(table!).routes.size).toBeGreaterThan(0);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("returns undefined (dormant) when the URL names an unset credential", async () => {
    const feed = flowFeed({ url: "https://example.test/${verortung_id}/sites.xml" });
    const fetchFn = countingFetch();
    const dormant = testFeed({
      ...feed,
      credentials: { verortung_id: { title: "Verortung subscription id" } },
    });
    expect(await loadReference(dormant, "sites", fetchFn as never, Date.now)).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
