import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardedFetch } from "@openconditions/ingest-framework";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFeeds, runFeedsCheck } from "../feeds-check.js";
import { testDirectory } from "./test-directory.js";

vi.mock("@openconditions/ingest-framework", async (original) => ({
  ...(await original<typeof import("@openconditions/ingest-framework")>()),
  guardedFetch: vi.fn(),
}));
const guarded = vi.mocked(guardedFetch);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function feed(
  operator: string,
  url: string,
  extra = "",
  format = "geojson",
  product = "events",
): string {
  return `{
      "operator": "${operator}",
      "product": "${product}",
      "name": "${operator} ${product}",
      "tier": "authoritative",
      "format": "${format}",
      "endpoints": { "main": { "url": "${url}", "cadenceSec": 300 } },${extra}
      "freshnessWindowSec": 900,
      "license": "CC0-1.0",
      "attribution": "${operator}",
      "privacyUrl": "https://example.org/privacy",
    }`;
}

/** A catalogue directory with `roads/lu.jsonc` holding the given feeds. */
function catalogue(feeds: string[]): { dir: string; file: string } {
  const dir = testDirectory("feeds-check-");
  mkdirSync(join(dir, "roads"));
  const file = join(dir, "roads", "lu.jsonc");
  writeFileSync(
    file,
    `{
  "$schema": "../schema/roads.schema.json",
  "maintainers": [{ "name": "Ada", "github": "ada" }],
  "feeds": [${feeds.join(",")}],
}
`,
  );
  return { dir, file };
}

const GEOJSON = JSON.stringify({
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "1",
      geometry: { type: "Point", coordinates: [6.13, 49.61] },
      properties: { id: "1", headline: "Roadworks" },
    },
  ],
});

/** A well-formed DATEX II situation publication with no situations. */
const EMPTY_DATEX = `<?xml version="1.0" encoding="UTF-8"?>
<d2LogicalModel xmlns="http://datex2.eu/schema/2/2_0" modelBaseVersion="2">
  <exchange><supplierIdentification><country>lu</country><nationalIdentifier>t</nationalIdentifier></supplierIdentification></exchange>
  <payloadPublication lang="en" xsi:type="SituationPublication" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
    <publicationTime>2026-10-03T12:00:00Z</publicationTime>
    <publicationCreator><country>lu</country><nationalIdentifier>t</nationalIdentifier></publicationCreator>
  </payloadPublication>
</d2LogicalModel>`;

const ROUTES = readFileSync(
  new URL(
    "../../packages/roads/src/__tests__/fixtures/ndw-travel-times/routes.xml",
    import.meta.url,
  ),
  "utf8",
);

/**
 * Serves each URL by its host: `down` answers 500, `bad` a body that is
 * neither JSON nor XML, `empty` an empty FeatureCollection, `emptydatex` an
 * empty DATEX publication, anything else GeoJSON with one feature.
 */
const stubFetch = (async (input: string | URL | Request) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (host === "down.example.org") return new Response("unavailable", { status: 500 });
  if (host === "bad.example.org") return new Response("<<< not json >>>");
  if (host === "empty.example.org") {
    return new Response(JSON.stringify({ type: "FeatureCollection", features: [] }));
  }
  if (host === "emptydatex.example.org") return new Response(EMPTY_DATEX);
  if (host === "routes.example.org") return new Response(ROUTES);
  return new Response(GEOJSON);
}) as typeof fetch;

const quiet = () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
};

describe("feeds:check", () => {
  it("allows a slow endpoint its own timeoutSec, as the service does", async () => {
    vi.stubEnv("OPENCONDITIONS_FETCH_TIMEOUT_MS", "60000");
    const limits: Record<string, number | undefined> = {};
    guarded.mockImplementation(((_base, opts) => (input: string | URL | Request, init) => {
      limits[new URL(String(input)).hostname] = opts?.timeoutMs;
      return stubFetch(input, init);
    }) as typeof guardedFetch);
    const own = (operator: string, timeoutSec: number) =>
      feed(operator, `https://${operator}.example.org/feed`).replace(
        '"cadenceSec": 300 }',
        `"cadenceSec": 300, "timeoutSec": ${timeoutSec} }`,
      );
    const { dir } = catalogue([
      own("slow", 600),
      own("brief", 30),
      feed("usual", "https://usual.example.org/feed"),
    ]);
    const results = await checkFeeds({ feedsDir: dir });
    expect(results.map((r) => r.level)).toEqual(["ok", "ok", "ok"]);
    expect(limits).toEqual({
      "slow.example.org": 600_000,
      "brief.example.org": 60_000,
      "usual.example.org": 60_000,
    });
  });

  it("keeps explicitly configured manual checks distinct from keyless monitoring", async () => {
    quiet();
    const { dir } = catalogue([
      feed(
        "keyed",
        "https://keyed.example.org/feed",
        '"credentials": { "api_key": { "title": "Key" } }, "auth": { "kind": "query-key", "param": "key", "credential": "api_key" },',
      ),
    ]);
    const report = join(dir, "manual.md");
    const result = join(dir, "manual.json");
    expect(
      await runFeedsCheck(["--report", report, "--result", result], {
        feedsDir: dir,
        fetch: stubFetch,
        env: {},
        credentialsFor: () => ({ "lu-keyed-events.api_key": "fixture-key" }),
      }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
      keylessOnly: false,
      coverage: { checked: 1, skipped: { keyed: 0 } },
    });
    expect(readFileSync(report, "utf8")).not.toContain("Keyed and skipped feeds were not assessed");
  });
  it("keyless mode excludes shared secrets used in URL templates without changing public settings", async () => {
    quiet();
    const { dir } = catalogue([
      feed("keyed", `https://keyed.example.org/?key=\${@account.api_key}`),
      feed("keyed2", `https://keyed2.example.org/?key=\${@account.api_key}`),
      feed("public", `\${@public.url}`, '"homepage": "https://good.example.org/",'),
    ]);
    writeFileSync(
      join(dir, "credentials.jsonc"),
      JSON.stringify({
        credentials: {
          account: { api_key: { title: "Key" } },
          public: { url: { title: "URL", default: "https://good.example.org/feed" } },
        },
      }),
    );
    const requests: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      requests.push(String(input));
      return stubFetch(input);
    }) as typeof fetch;
    const code = await runFeedsCheck(["--keyless"], {
      feedsDir: dir,
      fetch: fetchFn,
      env: {},
      credentialsFor: () => ({ "account.api_key": "NEVER_USE_THIS_KEY" }),
    });
    expect(console.error).not.toHaveBeenCalled();
    expect(code).toBe(0);
    expect(requests).toEqual(["https://good.example.org/feed"]);
  });
  it("records complete healthy coverage and provenance even without failing feeds", async () => {
    quiet();
    const { dir } = catalogue([feed("good", "https://good.example.org/feed")]);
    const result = join(dir, "check.json");
    const report = join(dir, "report.md");
    const env = {
      GITHUB_SHA: "a".repeat(40),
      GITHUB_REPOSITORY: "OpenConditions/openconditions",
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "2",
    };
    expect(
      await runFeedsCheck(["--keyless", "--report", report, "--result", result], {
        feedsDir: dir,
        fetch: stubFetch,
        env,
      }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
      version: 1,
      complete: true,
      checksComplete: true,
      reportComplete: true,
      selection: "catalogue",
      keylessOnly: true,
      providerOutcome: "healthy",
      recoveryReview: true,
      context: {
        sourceSha: "a".repeat(40),
        repository: "OpenConditions/openconditions",
        runId: "123",
        runAttempt: "2",
      },
      coverage: {
        planned: 1,
        completed: 1,
        checked: 1,
        skipped: { keyed: 0, disabled: 0, unprobed: 0, configuration: 0 },
      },
    });
    expect(readFileSync(report, "utf8")).toContain("No automatic issue state change");
  });

  it("leaves catalogue failure explicitly incomplete rather than a missing found output", async () => {
    quiet();
    const { dir, file } = catalogue([]);
    writeFileSync(file, "{invalid");
    const result = join(dir, "check.json");
    expect(
      await runFeedsCheck(["--report", join(dir, "report.md"), "--result", result], {
        feedsDir: dir,
        env: {},
      }),
    ).toBe(1);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
      complete: false,
      checksComplete: false,
      failureStage: "catalogue",
      providerOutcome: "unknown",
      recoveryReview: false,
      coverage: { planned: null, completed: 0 },
    });
  });

  it("records report filesystem failure separately from healthy provider results", async () => {
    quiet();
    const { dir } = catalogue([feed("good", "https://good.example.org/feed")]);
    const report = join(dir, "roads");
    const result = join(dir, "check.json");
    expect(
      await runFeedsCheck(["--report", report, "--result", result], {
        feedsDir: dir,
        fetch: stubFetch,
        env: {},
      }),
    ).toBe(1);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
      complete: false,
      checksComplete: true,
      reportComplete: false,
      failureStage: "report",
      providerOutcome: "healthy",
      recoveryReview: false,
    });
  });

  it("explicit keyless mode never fetches keyed feeds even when a credential is present", async () => {
    quiet();
    const key =
      '"credentials": { "api_key": { "title": "Key" } }, "auth": { "kind": "query-key", "param": "key", "credential": "api_key" },';
    const { dir } = catalogue([
      feed("good", "https://good.example.org/feed"),
      feed("keyed", "https://keyed.example.org/feed", key),
    ]);
    const result = join(dir, "check.json");
    const requests: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      requests.push(String(input));
      return stubFetch(input);
    }) as typeof fetch;
    expect(
      await runFeedsCheck(["--keyless", "--result", result], {
        feedsDir: dir,
        fetch: fetchFn,
        env: {},
        credentialsFor: () => ({ "lu-keyed-events.api_key": "do-not-use-or-report-this-value" }),
      }),
    ).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toContain("keyed");
    expect(readFileSync(result, "utf8")).not.toContain("do-not-use-or-report-this-value");
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
      complete: true,
      coverage: { planned: 2, completed: 2, checked: 1, skipped: { keyed: 1 } },
    });
  });

  it("complete warnings stay nonfatal while parse failures remain fatal and diagnostics survive", async () => {
    quiet();
    const { dir } = catalogue([
      feed("down", "https://down.example.org/feed"),
      feed("bad", "https://bad.example.org/feed"),
    ]);
    const result = join(dir, "check.json");
    const report = join(dir, "report.md");
    expect(
      await runFeedsCheck(["--report", report, "--result", result], {
        feedsDir: dir,
        fetch: stubFetch,
        env: {},
      }),
    ).toBe(1);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
      complete: true,
      checksComplete: true,
      providerOutcome: "unhealthy",
      outcomes: { warning: 1, error: 1 },
      recoveryReview: false,
    });
    expect(readFileSync(report, "utf8")).toContain(
      "Automated feed-liveness check found 2 failing feed(s).",
    );
    expect(readFileSync(report, "utf8")).toContain("@ada");
  });

  it("fails on a parse error and warns on a network error", async () => {
    quiet();
    const { dir, file } = catalogue([
      feed("down", "https://down.example.org/feed"),
      feed("bad", "https://bad.example.org/feed"),
    ]);

    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: stubFetch, env: {} });
    expect(results.map((r) => [r.feedId, r.level])).toEqual([
      ["lu-down-events", "warning"],
      ["lu-bad-events", "error"],
    ]);
    expect(results[0]?.message).toMatch(/HTTP 500/);
    expect(results[1]?.message).toMatch(/is not JSON/);

    const code = await runFeedsCheck([file], { feedsDir: dir, fetch: stubFetch, env: {} });
    expect(code).toBe(1);
  });

  it("warns, without failing, on a well-formed payload with no records", async () => {
    quiet();
    const { dir, file } = catalogue([
      feed("empty", "https://empty.example.org/feed"),
      feed("emptydatex", "https://emptydatex.example.org/feed", "", "datex2"),
    ]);

    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: stubFetch, env: {} });
    expect(results.map((r) => [r.feedId, r.level, r.records])).toEqual([
      ["lu-empty-events", "warning", 0],
      ["lu-emptydatex-events", "warning", 0],
    ]);
    expect(await runFeedsCheck([file], { feedsDir: dir, fetch: stubFetch, env: {} })).toBe(0);
  });

  it("streams a streaming format: a body that will not open warns, one that will not read fails", async () => {
    quiet();
    const times = (operator: string) =>
      feed(
        operator,
        `https://${operator}.example.org/times`,
        "",
        "datex2-travel-times",
        "traveltimes",
      ).replace(
        '"cadenceSec": 300 } }',
        '"cadenceSec": 300 }, "sites": { "url": "https://routes.example.org/", "decoder": "datex2-travel-time-routes", "cadenceSec": 3600 } }',
      );
    // A situation publication is not the measured-data publication the format reads.
    const { dir, file } = catalogue([times("down"), times("emptydatex")]);
    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: stubFetch, env: {} });
    expect(results.map((r) => [r.feedId, r.level])).toEqual([
      ["lu-down-traveltimes", "warning"],
      ["lu-emptydatex-traveltimes", "error"],
    ]);
    expect(results[0]?.message).toMatch(/HTTP 500/);
    expect(results[1]?.message).toMatch(/a SituationPublication is no Measured/);
  });

  it("fails on a payload of another kind", async () => {
    quiet();
    const plain = (async () => new Response("Service temporarily moved")) as typeof fetch;
    const { dir, file } = catalogue([feed("plain", "https://plain.example.org/feed")]);
    const [result] = await checkFeeds({ feedsDir: dir, files: [file], fetch: plain, env: {} });
    expect(result).toMatchObject({ level: "error" });
    expect(result?.message).toMatch(/is not JSON/);
  });

  it("warns on a web page where the format reads none, as it does on an HTTP error", async () => {
    quiet();
    // What Kiel's map server answered with status 200 while it was maintained.
    const page = "<html>\n<head><title>Landeshauptstadt Kiel</title></head><body>Wartung</body>";
    const html = (async (input: string | URL | Request) =>
      String(input).includes("routes") ? new Response(ROUTES) : new Response(page)) as typeof fetch;
    const streamed = feed(
      "streamed",
      "https://streamed.example.org/times",
      "",
      "datex2-travel-times",
      "traveltimes",
    ).replace(
      '"cadenceSec": 300 } }',
      '"cadenceSec": 300 }, "sites": { "url": "https://routes.example.org/", "decoder": "datex2-travel-time-routes", "cadenceSec": 3600 } }',
    );
    const { dir, file } = catalogue([
      feed("page", "https://page.example.org/feed"),
      feed("xmlpage", "https://page.example.org/feed.xml", "", "datex2"),
      streamed,
    ]);
    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: html, env: {} });
    expect(results.map((r) => [r.feedId, r.level])).toEqual([
      ["lu-page-events", "warning"],
      ["lu-xmlpage-events", "warning"],
      ["lu-streamed-traveltimes", "warning"],
    ]);
    for (const { message } of results) expect(message).toMatch(/with a web page, not feed data/);
    expect(await runFeedsCheck([file], { feedsDir: dir, fetch: html, env: {} })).toBe(0);
  });

  it("fails on a web page the format should have read, and on another document in its place", async () => {
    quiet();
    const dir = testDirectory("feeds-check-");
    mkdirSync(join(dir, "border"));
    const border = join(dir, "border", "pl.jsonc");
    copyFileSync(join(import.meta.dirname, "../../feeds/border/pl.jsonc"), border);
    const page = (async () =>
      new Response("<!DOCTYPE html><html><body><p>Nowa strona</p></body></html>")) as typeof fetch;
    const [waits] = await checkFeeds({ feedsDir: dir, files: [border], fetch: page, env: {} });
    expect(waits).toMatchObject({ feedId: "pl-granica-waits", level: "error" });

    const xml = (async () => new Response("<?xml version='1.0'?><html/>")) as typeof fetch;
    const { dir: roads, file } = catalogue([feed("xml", "https://xml.example.org/feed")]);
    const [moved] = await checkFeeds({ feedsDir: roads, files: [file], fetch: xml, env: {} });
    expect(moved).toMatchObject({ level: "error" });
  });

  it("passes when every feed parses, and skips a feed whose credentials are not set", async () => {
    quiet();
    const keyed = `
      "credentials": { "api_key": { "title": "Key" } },
      "auth": { "kind": "query-key", "param": "key", "credential": "api_key" },`;
    const { dir, file } = catalogue([
      feed("good", "https://good.example.org/feed"),
      feed("keyed", "https://good.example.org/keyed", keyed),
    ]);

    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: stubFetch, env: {} });
    expect(results.map((r) => [r.feedId, r.level])).toEqual([
      ["lu-good-events", "ok"],
      ["lu-keyed-events", "skipped"],
    ]);
    expect(results[0]?.records).toBe(1);
    expect(results[1]?.message).toBe("missing configuration: lu-keyed-events.api_key");
    expect(await runFeedsCheck([file], { feedsDir: dir, fetch: stubFetch, env: {} })).toBe(0);
  });

  it("checks an on-demand feed by fetching the cell of its probe", async () => {
    quiet();
    const dir = testDirectory("feeds-check-");
    mkdirSync(join(dir, "fuel"));
    const file = join(dir, "fuel", "lu.jsonc");
    writeFileSync(
      file,
      `{
  "$schema": "../schema/fuel.schema.json",
  "feeds": [{
    "operator": "osm",
    "product": "fuel",
    "name": "OSM fuel",
    "tier": "authoritative",
    "format": "overpass",
    "endpoints": { "main": { "url": "https://cells.example.org/?bbox={west},{south},{east},{north}", "cadenceSec": 3600 } },
    "freshnessWindowSec": 86400,
    "accessMode": "on_demand",
    "onDemand": { "cellDeg": 0.1, "ttlSec": 3600, "maxCellsPerRead": 4, "probe": [6.13, 49.61] },
    "coverage": { "bbox": [5.7, 49.4, 6.6, 50.2] },
    "license": "ODbL-1.0",
    "attribution": "© OpenStreetMap contributors",
    "privacyUrl": "https://example.org/privacy",
  }],
}
`,
    );
    const asked: string[] = [];
    const cellFetch = (async (input: string | URL | Request) => {
      asked.push(input instanceof Request ? input.url : String(input));
      const station = { type: "node", id: 1, lat: 49.61, lon: 6.13, tags: { amenity: "fuel" } };
      return new Response(JSON.stringify({ elements: [station] }));
    }) as typeof fetch;

    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: cellFetch, env: {} });
    expect(results.map((r) => [r.feedId, r.level, r.records])).toEqual([["lu-osm-fuel", "ok", 1]]);
    // The 0.1° cell holding the probe, its placeholders filled.
    expect(asked).toEqual(["https://cells.example.org/?bbox=6.1,49.6,6.2,49.7"]);
  });

  it("parses an on-demand answer for its cell, so what lies outside is not counted", async () => {
    quiet();
    const dir = testDirectory("feeds-check-");
    mkdirSync(join(dir, "charging"));
    const file = join(dir, "charging", "lu.jsonc");
    writeFileSync(
      file,
      `{
  "$schema": "../schema/charging.schema.json",
  "feeds": [{
    "operator": "ocm",
    "product": "charging",
    "name": "OCM charging",
    "tier": "community",
    "format": "ocm",
    "endpoints": { "main": { "url": "https://ocm.example.org/poi?boundingbox=({south},{west}),({north},{east})", "cadenceSec": 3600 } },
    "freshnessWindowSec": 86400,
    "accessMode": "on_demand",
    "onDemand": { "cellDeg": 0.1, "ttlSec": 3600, "maxCellsPerRead": 4, "probe": [6.13, 49.61] },
    "coverage": { "bbox": [5.7, 49.4, 6.6, 50.2] },
    "license": "CC-BY-4.0",
    "attribution": "Open Charge Map",
    "privacyUrl": "https://example.org/privacy",
  }],
}
`,
    );
    // OCM answers a radius around the box, so it reaches past the cell.
    const poi = (id: number, lat: number) => ({
      ID: id,
      AddressInfo: { Title: `Site ${id}`, Latitude: lat, Longitude: 6.13 },
      Connections: [],
      DataProvider: {
        ID: 1,
        Title: "Open Charge Map Contributors",
        IsOpenDataLicensed: true,
        License: "Licensed under Creative Commons Attribution 4.0 International (CC BY 4.0)",
      },
    });
    const ocm = (async () =>
      new Response(JSON.stringify([poi(1, 49.61), poi(2, 49.75)]))) as unknown as typeof fetch;
    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: ocm, env: {} });
    expect(results.map((r) => [r.feedId, r.level, r.records])).toEqual([
      ["lu-ocm-charging", "ok", 1],
    ]);
  });

  it("fetches a per-item endpoint once per id of its source role, after that role", async () => {
    quiet();
    const dir = testDirectory("feeds-check-");
    mkdirSync(join(dir, "cameras"));
    const file = join(dir, "cameras", "fi.jsonc");
    writeFileSync(
      file,
      `{
  "$schema": "../schema/cameras.schema.json",
  "feeds": [{
    "operator": "digitraffic",
    "product": "cameras",
    "name": "Weather cameras",
    "tier": "authoritative",
    "format": "digitraffic",
    "endpoints": {
      "details": {
        "url": "https://cams.example.org/stations/{item}",
        "each": { "role": "sites", "records": "features", "field": "id" },
        "cadenceSec": 86400,
      },
      "sites": { "url": "https://cams.example.org/stations", "cadenceSec": 86400 },
      "status": { "url": "https://cams.example.org/data", "cadenceSec": 600 },
    },
    "freshnessWindowSec": 1800,
    "license": "CC-BY-4.0",
    "attribution": "Fintraffic",
    "privacyUrl": "https://example.org/privacy",
    "cameras": { "imageHosts": ["weathercam.digitraffic.fi"] },
  }],
}
`,
    );
    const station = (id: string, extra: Record<string, unknown> = {}) => ({
      type: "Feature",
      id,
      geometry: { type: "Point", coordinates: [24, 60] },
      properties: { id, presets: [{ id: `${id}01`, inCollection: true }], ...extra },
    });
    const asked: string[] = [];
    const cams = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url.pathname);
      if (url.pathname === "/stations") {
        return new Response(JSON.stringify({ features: [station("C1"), station("C2")] }));
      }
      if (url.pathname === "/data") return new Response(JSON.stringify({ stations: [] }));
      const id = url.pathname.split("/").at(-1)!;
      return new Response(JSON.stringify(station(id, { names: { en: `Station ${id}` } })));
    }) as typeof fetch;

    const results = await checkFeeds({ feedsDir: dir, files: [file], fetch: cams, env: {} });
    expect(results.map((r) => [r.feedId, r.level])).toEqual([["fi-digitraffic-cameras", "ok"]]);
    expect([...asked].sort()).toEqual(["/data", "/stations", "/stations/C1", "/stations/C2"]);
    for (const detail of ["/stations/C1", "/stations/C2"]) {
      expect(asked.indexOf(detail)).toBeGreaterThan(asked.indexOf("/stations"));
    }
  });

  it("asks nothing of the Canadian Datamart, whichever feed names it", async () => {
    quiet();
    const asked = vi.fn();
    const root = join(import.meta.dirname, "../..");
    const [alerts] = await checkFeeds({
      feedsDir: join(root, "feeds"),
      files: [join(root, "feeds/hazards/ca.jsonc")],
      fetch: asked,
      env: {},
      keylessOnly: true,
    });
    expect(alerts).toMatchObject({
      feedId: "ca-eccc-alerts",
      level: "skipped",
      skipReason: "disabled",
      message: expect.stringContaining("usage-policy"),
    });

    const { dir, file } = catalogue([
      feed("mirror", "https://dd.meteo.gc.ca/today/alerts/cap/"),
      feed("good", "https://good.example.org/feed"),
    ]);
    const receipt = join(dir, "check.json");
    expect(
      await runFeedsCheck([file, "--keyless", "--result", receipt], {
        feedsDir: dir,
        fetch: asked,
        env: {},
      }),
    ).toBe(1);
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({
      complete: false,
      failureStage: "catalogue",
      results: [],
    });
    expect(asked).not.toHaveBeenCalled();
  });

  it("walks a directory listing from where it was listed, and reports what the parse kept and left", async () => {
    quiet();
    const dir = testDirectory("feeds-check-");
    mkdirSync(join(dir, "hazards"));
    const file = join(dir, "hazards", "ca.jsonc");
    writeFileSync(
      file,
      `{
  "$schema": "../schema/hazards.schema.json",
  "feeds": [{
    "operator": "eccc",
    "product": "alerts",
    "name": "Alerts",
    "tier": "authoritative",
    "format": "cap",
    "endpoints": {
      "index": { "url": "https://dd.example.org/cap/", "cadenceSec": 120 },
      "alerts": {
        "url": "{item}",
        "cadenceSec": 120,
        "each": { "role": "index", "links": ["href=\\"([A-Z]{4}/)\\"", "href=\\"([^\\"]+\\\\.cap)\\""] },
      },
    },
    "snapshot": { "completeness": "complete" },
    "freshnessWindowSec": 900,
    "license": "CC0-1.0",
    "attribution": "ECCC",
    "privacyUrl": "https://example.org/privacy",
  }],
}
`,
    );
    const cap = readFileSync(
      join(
        import.meta.dirname,
        "../../packages/hazards/src/__tests__/fixtures/eccc-datamart/T_WHCN13_C_CWTO_202610081959_1129882422.cap",
      ),
    );
    const asked: string[] = [];
    const datamart = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      asked.push(url);
      if (url === "https://dd.example.org/cap/") return new Response('<a href="CWTO/">CWTO/</a>');
      if (url === "https://dd.example.org/cap/CWTO/") {
        return new Response('<a href="a.cap">a.cap</a> <a href="b.cap">b.cap</a>');
      }
      if (url.endsWith("/a.cap")) return new Response(cap);
      return new Response("<rss><channel/></rss>");
    }) as typeof fetch;

    const [result] = await checkFeeds({ feedsDir: dir, files: [file], fetch: datamart, env: {} });
    expect(asked).toContain("https://dd.example.org/cap/CWTO/b.cap");
    // The capture expired before today's poll: it is terminal, and the other file is rejected.
    expect(result).toMatchObject({
      level: "warning",
      records: 0,
      rejected: 1,
      terminal: 1,
      bytes: expect.any(Number),
      parseMs: expect.any(Number),
    });
    expect(result!.bytes).toBeGreaterThan(cap.length);
  });

  it("leaves a feed that takes too long, and holds no other publisher up for it", async () => {
    quiet();
    const { dir, file } = catalogue([
      feed("slow", "https://slow.example.org/feed"),
      feed("good", "https://good.example.org/feed"),
    ]);
    let ended: unknown;
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("slow")) return stubFetch(input, init);
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          ended = init.signal?.reason;
          reject(ended);
        });
      });
    }) as typeof globalThis.fetch;
    const came: string[] = [];
    const results = await checkFeeds({
      feedsDir: dir,
      files: [file],
      fetch,
      env: {},
      feedTimeoutMs: 3_000,
      onProgress: (event) => event.kind === "result" && came.push(event.result.feedId),
    });
    expect(came).toEqual(["lu-good-events", "lu-slow-events"]);
    // In the catalogue's order, whichever came first.
    expect(results.map(({ feedId, level }) => [feedId, level])).toEqual([
      ["lu-slow-events", "warning"],
      ["lu-good-events", "ok"],
    ]);
    expect(results[0]?.message).toMatch(/^not finished after 3 s/);
    expect(ended).toBeInstanceOf(Error);
  });

  it("checks every region file of a domain directory, and still fails on a directory of no domain", async () => {
    quiet();
    const { dir } = catalogue([feed("good", "https://good.example.org/feed")]);
    writeFileSync(
      join(dir, "roads", "be.jsonc"),
      `{ "$schema": "../schema/roads.schema.json", "feeds": [${feed("other", "https://other.example.org/feed")}] }`,
    );
    const results = await checkFeeds({
      feedsDir: dir,
      files: [join(dir, "roads")],
      fetch: stubFetch,
      env: {},
    });
    expect(results.map((r) => [r.feedId, r.level]).sort()).toEqual([
      ["be-other-events", "ok"],
      ["lu-good-events", "ok"],
    ]);
    // A count is printed even when the parse rejected nothing.
    expect(results[0]?.rejected).toBe(0);
    mkdirSync(join(dir, "nowhere"));
    await expect(
      checkFeeds({ feedsDir: dir, files: [join(dir, "nowhere")], fetch: stubFetch, env: {} }),
    ).rejects.toThrow(/not a region file/);
  });

  it("fails on a catalogue the schema rejects", async () => {
    quiet();
    const { dir, file } = catalogue([feed("good", "https://good.example.org/feed")]);
    writeFileSync(file, readFileSync(file, "utf8").replace('"tier": "authoritative"', '"tier": 1'));
    expect(await runFeedsCheck([file], { feedsDir: dir, fetch: stubFetch, env: {} })).toBe(1);
  });

  it("fails naming a file argument that is no region file of the catalogue", async () => {
    quiet();
    const { dir, file } = catalogue([feed("good", "https://good.example.org/feed")]);
    const typo = join(dir, "roads", "lx.jsonc");
    const shared = join(dir, "credentials.jsonc");
    writeFileSync(shared, `{ "credentials": {} }`);
    expect(
      await runFeedsCheck([file, typo, shared], { feedsDir: dir, fetch: stubFetch, env: {} }),
    ).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(typo));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(shared));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("lu-good-events"));
  });

  it("is a usage error to give --report without a path", async () => {
    quiet();
    const { dir, file } = catalogue([feed("good", "https://good.example.org/feed")]);
    const deps = { feedsDir: dir, fetch: stubFetch, env: {} };
    expect(await runFeedsCheck(["--report"], deps)).toBe(2);
    expect(await runFeedsCheck(["--report", join(dir, "out.md"), file], deps)).toBe(0);
    expect(await runFeedsCheck([file, "--report"], deps)).toBe(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/usage: feeds:check/));
  });

  it("checks only the feeds of the files it is given", async () => {
    quiet();
    const { dir } = catalogue([feed("down", "https://down.example.org/feed")]);
    expect(await checkFeeds({ feedsDir: dir, files: [], fetch: stubFetch, env: {} })).toEqual([]);
  });

  it("checks every file when given none, and writes the liveness report of the failing feeds", async () => {
    quiet();
    const { dir } = catalogue([
      feed("down", "https://down.example.org/feed"),
      feed("good", "https://good.example.org/feed"),
    ]);
    const report = join(dir, "out", "liveness.md");
    const code = await runFeedsCheck(["--report", report], {
      feedsDir: dir,
      fetch: stubFetch,
      env: {},
    });
    expect(code).toBe(0);
    const md = readFileSync(report, "utf8");
    expect(md).toContain("`lu-down-events`");
    expect(md).toContain("@ada");
    expect(md).not.toContain("lu-good-events");
  });
});

it("keeps enabled JMA probes off the network outside the shared durable acquisition path", async () => {
  const fetch = vi.fn(async () => {
    throw new Error("must not duplicate JMA downloads");
  });
  const results = await checkFeeds({
    feedsDir: join(import.meta.dirname, "../../feeds"),
    files: [join(import.meta.dirname, "../../feeds/hazards/jp.jsonc")],
    fetch,
  });
  expect(results).toHaveLength(2);
  expect(results.map((r) => r.level)).toEqual(["warning", "warning"]);
  expect(results.every((r) => r.message?.includes("incomplete"))).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

describe("checks GeoNet by its whole reconciliation", () => {
  const fixture = `${process.cwd()}/packages/hazards/src/__tests__/fixtures/geonet/`;
  const api = JSON.stringify({
    type: "FeatureCollection",
    features: [JSON.parse(readFileSync(`${fixture}history.geojson`, "utf8")).features[0]],
  });
  const xml = readFileSync(`${fixture}event.xml`);
  const list =
    "#EventID | Time | Magnitude | EventType\n2026p837394|2026-11-06T20:03:41|2.1|earthquake\n";
  const answer = (url: string) =>
    new Response(url.includes("format=text") ? list : url.includes("service.geonet") ? xml : api);
  const check = async (fetch: (url: string) => Response | Promise<Response>) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T12:00:00Z"));
    // Its own catalogue: the clock is older than what other region files date.
    const feedsDir = testDirectory("feeds-check-");
    mkdirSync(join(feedsDir, "hazards"));
    const file = join(feedsDir, "hazards", "nz.jsonc");
    copyFileSync(`${process.cwd()}/feeds/hazards/nz.jsonc`, file);
    try {
      const results = await checkFeeds({
        feedsDir,
        files: [file],
        fetch: (async (url) => fetch(String(url))) as typeof globalThis.fetch,
      });
      expect(results).toHaveLength(1);
      return results[0];
    } finally {
      vi.useRealTimers();
    }
  };

  it("reads the coverage rather than the capped list", async () => {
    const calls: string[] = [];
    const result = await check((url) => {
      calls.push(url);
      return answer(url);
    });
    expect(result).toMatchObject({ level: "ok", records: 1 });
    expect(calls.filter((u) => u.includes("starttime="))).toHaveLength(1);
    expect(calls.some((u) => u.includes("/history/"))).toBe(true);
  });

  it.each([
    ["is down", () => new Response("busy", { status: 503 }), "HTTP 503"],
    ["cannot be reached", () => Promise.reject(new TypeError("fetch failed")), "fetch failed"],
    [
      "takes too long",
      () => Promise.reject(new DOMException("aborted due to timeout", "TimeoutError")),
      "timeout",
    ],
  ])("warns when the publisher %s", async (_, history, message) => {
    quiet();
    expect(
      await check((url) => (url.includes("/history/") ? history() : answer(url))),
    ).toMatchObject({ level: "warning", message: expect.stringContaining(message) });
  });

  it("warns of a list its reader could not read", async () => {
    quiet();
    const result = await check((url) =>
      url.includes("starttime=") ? new Response("no list") : answer(url),
    );
    expect(result).toMatchObject({
      level: "warning",
      message: expect.stringContaining("could not be read"),
    });
  });

  it("counts an event it could not read, and the time of the reading alone", async () => {
    const started = performance.now();
    const result = await check(async (url) => {
      await new Promise((done) => setTimeout(done, 150));
      return url.includes("/history/") ? new Response("{}") : answer(url);
    });
    expect(result).toMatchObject({
      level: "ok",
      records: 0,
      rejected: 1,
      skipped: { malformed: 1 },
    });
    // At least three of its requests follow one another.
    expect(performance.now() - started - (result?.parseMs ?? 0)).toBeGreaterThan(300);
  });

  it("fails on an answer its reader refuses", async () => {
    quiet();
    const result = await check((url) =>
      url.includes("/quake?") ? new Response("{}") : answer(url),
    );
    expect(result).toMatchObject({ level: "error" });
  });
});

describe("checks the SMN bulletin by what its index lists", () => {
  const smn = join(import.meta.dirname, "../../packages/hazards/src/__tests__/fixtures/smn");
  const cap = readFileSync(join(smn, "cap-1.xml"), "utf8");
  const check = async (index: string | Response) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-02T02:01:24Z"));
    const feedsDir = testDirectory("feeds-check-");
    mkdirSync(join(feedsDir, "hazards"));
    const file = join(feedsDir, "hazards", "ar.jsonc");
    copyFileSync(join(import.meta.dirname, "../../feeds/hazards/ar.jsonc"), file);
    const asked: string[] = [];
    try {
      const fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        asked.push(url);
        if (url.endsWith("AR.php")) return index instanceof Response ? index : new Response(index);
        const id = url.split("/").at(-1)!;
        return new Response(
          cap
            .replace(/<identifier>.*?</, `<identifier>${id}<`)
            .replaceAll("2026-11-07T", "2027-01-01T"),
        );
      }) as typeof globalThis.fetch;
      const results = await checkFeeds({ feedsDir, files: [file], fetch, env: {} });
      return { result: results.find((r) => r.feedId === "ar-smn-alerts"), asked };
    } finally {
      vi.useRealTimers();
    }
  };
  const index = readFileSync(join(smn, "generation-20270102/ar.xml"), "utf8");

  it("reads the reviewed warnings, and warns of those it leaves out", async () => {
    quiet();
    const { result, asked } = await check(index);
    expect(result).toMatchObject({
      level: "warning",
      message: expect.stringContaining("9 of 12 listed warnings are left out"),
    });
    expect(asked).toHaveLength(4);
    expect(asked.slice(1).every((url) => url.includes("/CAP/xml_generados/CAP_"))).toBe(true);
  });

  it("fails on an index its reader refuses, and warns on a web page or an HTTP error", async () => {
    quiet();
    const moved = await check(index.replaceAll("xml_generados", "nuevo"));
    expect(moved.result).toMatchObject({
      level: "error",
      message: expect.stringContaining("unreviewed CAP link"),
    });
    const page = await check("<html><body>Mantenimiento</body></html>");
    expect(page.result).toMatchObject({
      level: "warning",
      message: expect.stringContaining("web page"),
    });
    const down = await check(new Response("busy", { status: 503 }));
    expect(down.result).toMatchObject({
      level: "warning",
      message: expect.stringContaining("HTTP 503"),
    });
  });
});

it("loads the checker without a compiled storage package", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { registerHooks } from "node:module";
       registerHooks({ resolve(specifier, context, nextResolve) {
         if (specifier === "@openconditions/storage") throw new Error("storage build unavailable");
         return nextResolve(specifier, context);
       }});
       await import("./scripts/feeds-check.ts");`,
    ],
    { cwd: new URL("../../", import.meta.url), encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

it("checks the enabled qualified FMI acquisition through the ordinary checker", async () => {
  const dir = testDirectory("fmi-check-");
  mkdirSync(join(dir, "weather"));
  const { readCatalogDir } = await import("@openconditions/ingest-framework");
  const { INGEST_DOMAINS } = await import("../../services/ingest/src/domains.js");
  const definition = readCatalogDir(join(import.meta.dirname, "../../feeds"), INGEST_DOMAINS)
    .files.flatMap((f) => f.feeds)
    .find((f) => f.operator === "fmi")!;
  delete definition.disabled;
  writeFileSync(
    join(dir, "weather/fi.jsonc"),
    JSON.stringify({ $schema: "../schema/weather.schema.json", feeds: [definition] }),
  );
  const fetch = vi.fn(async () => new Response("unexpected"));
  const results = await checkFeeds({ feedsDir: dir, fetch: fetch as typeof globalThis.fetch });
  expect(fetch).toHaveBeenCalled();
  expect(results).toHaveLength(1);
  expect(results[0]?.message).not.toMatch(/qualification/);
});
