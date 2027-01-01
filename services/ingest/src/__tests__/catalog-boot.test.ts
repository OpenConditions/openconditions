import { fetchEndpoint, resolveEndpointUrls } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { INGEST_DOMAINS, loadCheckoutCatalog, slotOf } from "../domains.js";
import { testFeed } from "./helpers/catalog.js";

describe("the catalogue of a checkout", () => {
  it("binds the NSW account limit to parking, cameras and road events", () => {
    const { feeds } = loadCheckoutCatalog();
    const shared = feeds.filter((feed) => feed.dailyByAccount?.["au-nsw-tfnsw"] !== undefined);
    expect(shared.map(({ domain }) => domain).sort()).toEqual(["cameras", "parking", "roads"]);
    expect(shared.map((feed) => feed.dailyByAccount?.["au-nsw-tfnsw"])).toEqual([
      60_000, 60_000, 60_000,
    ]);
  });

  it("holds every domain's feeds", async () => {
    const cat = loadCheckoutCatalog();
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
    const cat = loadCheckoutCatalog();
    const osm = cat.feeds.find((f) => f.id === "osm-fuel")!;
    expect(resolveEndpointUrls(osm, "main", {})).toEqual([
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
    ]);
    expect(resolveEndpointUrls(osm, "main", { "overpass.urls": "http://overpass:80" })).toEqual([
      "http://overpass:80/api/interpreter",
    ]);
    // A base URL written with a trailing slash queries the same interpreter.
    expect(resolveEndpointUrls(osm, "main", { "overpass.urls": "http://overpass:80/" })).toEqual([
      "http://overpass:80/api/interpreter",
    ]);
    // So does the full interpreter URL, the other form it may be written in.
    expect(
      resolveEndpointUrls(osm, "main", { "overpass.urls": "http://overpass:80/api/interpreter" }),
    ).toEqual(["http://overpass:80/api/interpreter"]);
  });

  it.each([
    [503, 200, ["one", "two"]],
    [400, 200, ["one"]],
    [503, 502, ["one", "two"]],
  ] as const)("tries Overpass in order for HTTP %i then %i", async (first, second, attempts) => {
    const feed = loadCheckoutCatalog().feeds.find((f) => f.id === "osm-fuel")!;
    const calls: string[] = [];
    const fetch = (async (input) => {
      calls.push(String(input));
      return new Response("answer", { status: calls.length === 1 ? first : second });
    }) as typeof globalThis.fetch;
    const result = fetchEndpoint(feed, "main", fetch, {
      credentials: { "overpass.urls": "http://one, http://two/api/interpreter/" },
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
});

describe("slotOf", () => {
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
    expect(slotOf(testFeed({ format: "datex2-measured", product: "flow" })).kind).toBe(
      "measurements",
    );
    expect(slotOf(testFeed()).kind).toBe("situations");
    expect(slotOf(testFeed({ domain: "fuel", format: "minetur", product: "fuel" })).kind).toBe(
      "features",
    );
    expect(
      slotOf(testFeed({ domain: "parking", format: "geojson", product: "parking" })).kind,
    ).toBe("features");
    expect(
      slotOf(testFeed({ domain: "cameras", format: "overpass", product: "cameras" })).kind,
    ).toBe("features");
    expect(slotOf(testFeed({ domain: "hazards", format: "cap", product: "alerts" })).kind).toBe(
      "situations",
    );
    expect(
      slotOf(testFeed({ domain: "weather", format: "digitraffic-weather", product: "weather" }))
        .kind,
    ).toBe("features");
    expect(
      slotOf(testFeed({ domain: "vehicles", format: "digitraffic", product: "maintenance" })).kind,
    ).toBe("measurements");
    expect(slotOf(testFeed({ domain: "border", format: "cbp-bwt", product: "waits" })).kind).toBe(
      "features",
    );
  });

  it("throws for an unknown domain or format", () => {
    expect(() => slotOf(testFeed({ format: "no-such-format" }))).toThrow(/no-such-format/);
    expect(() => slotOf(testFeed({ domain: "transit" }))).toThrow(/transit/);
  });
});
