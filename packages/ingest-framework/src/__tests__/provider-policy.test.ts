import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { makeAuthorizedFetch } from "../auth.js";
import { credentialEnvName } from "../catalog/credentials.js";
import { loadCatalog } from "../catalog/load.js";
import type { CatalogFeed, FeedDefinition } from "../catalog/types.js";
import { guardedFetch, type LookupFn } from "../egress.js";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import { guardedImpersonatingFetch } from "../impersonate.js";
import { forbiddenMethod, ProviderMethodError, providerMethodIssues } from "../provider-policy.js";
import { testDomain } from "./helpers/catalog-domain.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

const LISTING = "https://dd.weather.gc.ca/{utcDate}/WXO-DD/alerts/cap/{utcDate}/";
const FILE = "https://dd.weather.gc.ca/today/alerts/cap/20261230/CWTO/18/a.cap";

const walk = (index: object): FeedDefinition["endpoints"] =>
  ({
    index: { cadenceSec: 120, ...index },
    alerts: {
      url: "{item}",
      cadenceSec: 120,
      each: { role: "index", links: ['href="([^"]+\\.cap)"'] },
    },
  }) as FeedDefinition["endpoints"];

describe("forbiddenMethod", () => {
  test.each([
    "https://dd.weather.gc.ca/today/alerts/cap/",
    "http://dd.meteo.gc.ca/today/alerts/cap/?C=M;O=D",
    "https://DD.Weather.GC.ca.:443/",
    "https://dd1.weather.gc.ca/bulletins/",
    "https://dd.alpha.meteo.gc.ca/alerts/",
    "https://hpfx.collab.science.gc.ca/20261230/WXO-DD/alerts/cap/",
    "https://x@dd.weather.gc.ca/alerts/./",
  ])("%s is a Datamart directory", (url) => {
    expect(forbiddenMethod(url)).toMatch(/AMQPS/);
  });

  test.each([
    FILE,
    "https://api.weather.gc.ca/collections/swob-realtime/items/",
    "https://weather.gc.ca/",
    "https://dd.weather.gc.ca.example.org/alerts/",
    "https://dd.example.org/alerts/",
    "not a url",
  ])("%s is not", (url) => {
    expect(forbiddenMethod(url)).toBeUndefined();
  });

  test("an answer read for links is a listing whatever its path", () => {
    expect(forbiddenMethod("https://dd.weather.gc.ca/today/index.html", true)).toMatch(/AMQPS/);
    expect(forbiddenMethod("https://dd.example.org/today/index.html", true)).toBeUndefined();
  });
});

describe("providerMethodIssues", () => {
  const issues = (endpoints: FeedDefinition["endpoints"], credentials = {}, shared = {}) =>
    providerMethodIssues({ endpoints, credentials } as never, shared);

  test("reads every URL of a list, a template and its defaults", () => {
    expect(issues(walk({ url: LISTING }))).toHaveLength(1);
    expect(issues(walk({ urls: ["https://dd.example.org/a/", LISTING] }))).toHaveLength(1);
    // Named only by a file, but walked.
    expect(issues(walk({ url: "https://dd.meteo.gc.ca/{utcDate}/index.html" }))).toHaveLength(1);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue placeholder
    const templated = walk({ url: "${base}/alerts/cap/" });
    expect(
      issues(templated, { base: { title: "Base", default: "https://dd.weather.gc.ca" } }),
    ).toHaveLength(1);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue placeholder
    const shared = walk({ url: "${@msc.urls}/alerts/cap/", expand: "@msc.urls" });
    expect(
      issues(
        shared,
        {},
        {
          msc: {
            urls: {
              title: "Servers",
              default: "https://dd.example.org, https://hpfx.collab.science.gc.ca",
            },
          },
        },
      ),
    ).toHaveLength(1);
  });

  test("a followed page is searched for links; a named file is not", () => {
    const page = { main: { url: "https://dd.weather.gc.ca/latest.html", cadenceSec: 60 } };
    expect(issues(page)).toEqual([]);
    expect(issues({ main: { ...page.main, follow: { pattern: 'href="([^"]+)"' } } })).toHaveLength(
      1,
    );
  });
});

describe("the catalogue refuses the method under any id and in any layer", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "oc-policy-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const DISABLED = { reason: "directory polling is forbidden", since: "2026-12-30" };
  const definition = (over: object = {}) => ({
    operator: "eccc",
    product: "events",
    name: "Alerts",
    format: "datex2",
    tier: "authoritative",
    endpoints: { main: { url: LISTING, cadenceSec: 120 } },
    freshnessWindowSec: 900,
    license: "CC0-1.0",
    attribution: "ECCC",
    homepage: "https://weather.gc.ca/",
    privacyUrl: "https://example.test/privacy",
    ...over,
  });
  const regionFile = (feed: object) => ({ $schema: "../schema/roads.schema.json", feeds: [feed] });
  const layer = async (name: string, feed: object) => {
    await mkdir(path.join(dir, name, "roads"), { recursive: true });
    await writeFile(path.join(dir, name, "roads", "ca.jsonc"), JSON.stringify(regionFile(feed)));
    return path.join(dir, name);
  };

  test("a disabled definition loads and stays disabled", async () => {
    const baked = await layer("baked", definition({ disabled: DISABLED }));
    const catalog = await loadCatalog([testDomain], { baked });
    expect(catalog.feeds).toEqual([]);
    expect(catalog.disabled.map((f) => f.id)).toEqual(["ca-eccc-events"]);
  });

  test("a mount that enables it, or copies it under another id, fails the start", async () => {
    const baked = await layer("baked", definition({ disabled: DISABLED }));
    for (const over of [{}, { operator: "mirror" }]) {
      const mount = await layer("mount", definition(over));
      await expect(loadCatalog([testDomain], { baked, mount })).rejects.toThrow(/AMQPS/);
    }
  });

  test("a remote bundle that enables it is rejected for the last good one", async () => {
    const baked = await layer("baked", definition({ disabled: DISABLED }));
    const remote = {
      url: "https://atlas.example.test/b.json",
      snapshotPath: path.join(dir, "snapshot.json"),
    };
    for (const over of [{}, { operator: "mirror" }]) {
      const text = JSON.stringify({ files: { "roads/ca": regionFile(definition(over)) } });
      const catalog = await loadCatalog(
        [testDomain],
        { baked, remote },
        { remoteFetch: async () => new Response(text) },
      );
      expect(catalog.feeds).toEqual([]);
      expect(catalog.disabled).toHaveLength(1);
    }
  });
});

describe("no request path opens a Datamart directory", () => {
  const lookup: LookupFn = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
  const options = { timeoutMs: 5000, maxBytes: 1_000_000, maxRedirects: 3 };

  const feedOf = (endpoints: FeedDefinition["endpoints"], over: Partial<CatalogFeed> = {}) =>
    catalogFeed({ endpoints, ...over });

  test("a listing named only by the environment is refused before any request", async () => {
    const fetchFn = vi.fn();
    const feed = feedOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue placeholder
      walk({ urls: ["https://dd.example.org/a/", "${base}/cap/"], fanout: "tolerant" }),
      { credentials: { base: { title: "Base" } } },
    );
    const key = credentialEnvName(feed.id, "base");
    await expect(
      fetchEndpoint(feed, "index", fetchFn, {
        state: createFetchState(),
        env: { [key]: "https://dd.weather.gc.ca/today" },
      }),
    ).rejects.toThrow(ProviderMethodError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("a held listing is not walked further", async () => {
    const fetchFn = vi.fn();
    await expect(
      fetchEndpoint(feedOf(walk({ url: "https://dd.example.org/a/" })), "alerts", fetchFn, {
        state: createFetchState(),
        eachSource: [Buffer.from('<a href="a.cap">')],
        eachSourceUrls: ["https://dd.weather.gc.ca/today/alerts/"],
      }),
    ).rejects.toThrow(ProviderMethodError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("a page elsewhere cannot lead to one", async () => {
    const fetchFn = vi.fn(
      async () => new Response('{"next":"https://dd.weather.gc.ca/today/alerts/"}'),
    );
    const feed = feedOf({
      main: { url: "https://dd.example.org/latest", follow: { path: "next" }, cadenceSec: 60 },
    });
    await expect(
      fetchEndpoint(feed, "main", fetchFn as never, { state: createFetchState() }),
    ).rejects.toThrow(ProviderMethodError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test("a redirect cannot lead to one, nor a walked listing to any Datamart page", async () => {
    const targets: string[] = [];
    const redirecting = (to: string) =>
      (async (url: string) => {
        targets.push(url);
        return new Response(null, { status: 302, headers: { location: to } });
      }) as never;
    await expect(
      guardedFetch(
        redirecting("https://dd.weather.gc.ca/today/"),
        options,
        {},
        lookup,
      )("https://mirror.example.org/x"),
    ).rejects.toThrow(ProviderMethodError);
    const guarded = guardedFetch(
      redirecting("https://dd.weather.gc.ca/today/index.html"),
      options,
      {},
      lookup,
    );
    await expect(
      fetchEndpoint(feedOf(walk({ url: "https://mirror.example.org/a/" })), "index", guarded, {
        state: createFetchState(),
      }),
    ).rejects.toThrow(ProviderMethodError);
    expect(targets).toEqual(["https://mirror.example.org/x", "https://mirror.example.org/a/"]);
  });

  test("an impersonated request is refused before DNS", async () => {
    const resolve = vi.fn();
    const client = { fetch: vi.fn() };
    await expect(
      guardedImpersonatingFetch({ guard: options, client, lookup: resolve } as never)(
        "https://dd.weather.gc.ca/today/",
      ),
    ).rejects.toThrow(ProviderMethodError);
    expect(resolve).not.toHaveBeenCalled();
    expect(client.fetch).not.toHaveBeenCalled();
  });

  test("no access token is asked for a forbidden request", async () => {
    const fetchFn = vi.fn();
    const feed = feedOf(
      { main: { url: "https://dd.weather.gc.ca/a.xml", cadenceSec: 60 } },
      {
        auth: {
          kind: "oauth2-client-credentials",
          tokenUrl: "https://login.example.org/token",
          clientId: "id",
          clientSecret: "secret",
        },
        credentials: {
          id: { title: "Id", default: "a" },
          secret: { title: "Secret", default: "b" },
        },
      },
    );
    await expect(
      makeAuthorizedFetch(feed, fetchFn, {})("https://dd.weather.gc.ca/today/"),
    ).rejects.toThrow(ProviderMethodError);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
