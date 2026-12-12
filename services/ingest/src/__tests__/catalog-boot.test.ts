import { fileURLToPath } from "node:url";
import { fetchEndpoint, resolveEndpointUrls } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { formatOf, INGEST_DOMAINS, loadIngestCatalog } from "../domains.js";
import { testFeed } from "./helpers/catalog.js";

const DISABLED_MOUNT = fileURLToPath(new URL("./fixtures/catalog-disabled", import.meta.url));

describe("loadIngestCatalog", () => {
  it("boot loads the repo catalogue", async () => {
    const cat = await loadIngestCatalog({});
    expect(cat.feeds.length + cat.discovered.length + cat.disabled.length).toBeGreaterThanOrEqual(
      86,
    );
    expect(new Set(cat.feeds.map((f) => f.domain))).toEqual(
      new Set([
        "roads",
        "fuel",
        "parking",
        "charging",
        "cameras",
        "hazards",
        "weather",
        "vehicles",
        "border",
      ]),
    );
    expect(cat.feeds.map((f) => f.id)).toEqual(
      expect.arrayContaining([
        "es-minetur-fuel",
        "fr-prixcarburants-fuel",
        "de-bw-mobidata-parking",
        "osm-parking",
        "fi-digitraffic-cameras",
        "osm-cameras",
        "us-nws-alerts",
        "nasa-firms-viirs-fires",
        "fi-digitraffic-weather",
        "fi-digitraffic-maintenance",
        "us-cbp-waits",
        "ca-cbsa-waits",
      ]),
    );
    expect(cat.disabled.map((f) => f.id)).toEqual(
      expect.arrayContaining(["de-ni-braunschweig-parking", "de-bb-potsdam-parking"]),
    );
  });

  it("osm-fuel posts to the Overpass base URL plus /api/interpreter", async () => {
    const cat = await loadIngestCatalog({});
    const osm = cat.feeds.find((f) => f.id === "osm-fuel")!;
    expect(resolveEndpointUrls(osm, "main", {})).toEqual([
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
    ]);
    expect(resolveEndpointUrls(osm, "main", { OVERPASS_URL: "http://overpass:80" })).toEqual([
      "http://overpass:80/api/interpreter",
    ]);
    // A base URL written with a trailing slash queries the same interpreter.
    expect(resolveEndpointUrls(osm, "main", { OVERPASS_URL: "http://overpass:80/" })).toEqual([
      "http://overpass:80/api/interpreter",
    ]);
    // So does the full interpreter URL, OpenMapX's other OVERPASS_URL form.
    expect(
      resolveEndpointUrls(osm, "main", { OVERPASS_URL: "http://overpass:80/api/interpreter" }),
    ).toEqual(["http://overpass:80/api/interpreter"]);
  });

  it.each([
    [503, 200, ["one", "two"]],
    [400, 200, ["one"]],
    [503, 502, ["one", "two"]],
  ] as const)("tries Overpass in order for HTTP %i then %i", async (first, second, attempts) => {
    const feed = (await loadIngestCatalog({})).feeds.find((f) => f.id === "osm-fuel")!;
    const calls: string[] = [];
    const fetch = (async (input) => {
      calls.push(String(input));
      return new Response("answer", { status: calls.length === 1 ? first : second });
    }) as typeof globalThis.fetch;
    const result = fetchEndpoint(feed, "main", fetch, {
      env: {
        OVERPASS_URLS: "http://one, http://two/api/interpreter/",
        OVERPASS_URL: "http://legacy",
      },
      cell: { id: "sample", west: 6.7, south: 51.2, east: 6.8, north: 51.3 },
    });
    if (first === 400 || second !== 200) {
      await expect(result).rejects.toThrow(`HTTP ${first === 400 ? first : second}`);
    } else {
      await expect(result).resolves.toMatchObject({
        status: "fetched",
        urls: ["http://two/api/interpreter"],
        buffers: [Buffer.from("answer")],
      });
    }
    expect(calls).toEqual(attempts.map((host) => `http://${host}/api/interpreter`));
  });

  it("layers an operator's mount over the baked catalogue", async () => {
    const cat = await loadIngestCatalog({ OPENCONDITIONS_FEEDS_DIR: DISABLED_MOUNT });
    const disabled = cat.disabled.find((f) => f.id === "lu-fixture-events");
    expect(disabled?.disabled?.reason).toBe("fixture: upstream retired the endpoint");
    expect(cat.feeds.some((f) => f.id === "lu-fixture-events")).toBe(false);
    expect(cat.feeds.some((f) => f.id === "nl-ndw-events")).toBe(true);
  });
});

describe("formatOf", () => {
  it("finds a feed's format in its domain", () => {
    expect(INGEST_DOMAINS.map((d) => d.id)).toEqual([
      "roads",
      "fuel",
      "parking",
      "charging",
      "cameras",
      "hazards",
      "weather",
      "vehicles",
      "border",
    ]);
    expect(formatOf(testFeed({ format: "datex2-measured", product: "flow" })).kind).toBe(
      "measurements",
    );
    expect(formatOf(testFeed()).kind).toBe("situations");
    expect(formatOf(testFeed({ domain: "fuel", format: "minetur", product: "fuel" })).kind).toBe(
      "features",
    );
    expect(
      formatOf(testFeed({ domain: "parking", format: "geojson", product: "parking" })).kind,
    ).toBe("features");
    expect(
      formatOf(testFeed({ domain: "cameras", format: "overpass", product: "cameras" })).kind,
    ).toBe("features");
    expect(formatOf(testFeed({ domain: "hazards", format: "cap", product: "alerts" })).kind).toBe(
      "situations",
    );
    expect(
      formatOf(testFeed({ domain: "weather", format: "digitraffic-weather", product: "weather" }))
        .kind,
    ).toBe("features");
    expect(
      formatOf(testFeed({ domain: "vehicles", format: "digitraffic", product: "maintenance" }))
        .kind,
    ).toBe("measurements");
    expect(formatOf(testFeed({ domain: "border", format: "cbp-bwt", product: "waits" })).kind).toBe(
      "features",
    );
  });

  it("throws for an unknown domain or format", () => {
    expect(() => formatOf(testFeed({ format: "no-such-format" }))).toThrow(/no-such-format/);
    expect(() => formatOf(testFeed({ domain: "transit" }))).toThrow(/transit/);
  });
});
