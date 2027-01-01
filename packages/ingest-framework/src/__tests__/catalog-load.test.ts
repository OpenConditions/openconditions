import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { missingCredentials } from "../auth.js";
import {
  InvalidCatalog,
  type LocalFeed,
  loadCatalog,
  localFeedId,
  readCatalogDir,
} from "../catalog/load.js";
import type { ChildFeed } from "../catalog/resolvers.js";
import { resolveEndpointUrls } from "../catalog/templates.js";
import { fixture, otherDomain, testDomain, testDomainWith } from "./helpers/catalog-domain.js";

const feed = (operator: string, name = operator) => ({
  operator,
  product: "events",
  name,
  format: "datex2",
  tier: "authoritative",
  endpoints: { main: { url: `https://example.test/${operator}`, cadenceSec: 300 } },
  freshnessWindowSec: 900,
  license: "CC0-1.0",
  attribution: operator,
  privacyUrl: "https://example.test/privacy",
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "oc-catalog-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("readCatalogDir", () => {
  test("comments and trailing commas parse", () => {
    const { files, credentials } = readCatalogDir(fixture("comments"), [testDomain]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ domain: "roads", region: "de", maintainers: [] });
    expect(files[0]?.feeds.map((f) => f.name)).toEqual(["Commented feed"]);
    expect(credentials.groups).toEqual({});
  });

  test("a syntax error names file, line and column", () => {
    expect(() => readCatalogDir(fixture("broken-syntax"), [testDomain])).toThrow(
      /roads\/de\.jsonc:4:\d+/,
    );
  });

  test("one id in two files fails naming both", () => {
    expect(() => readCatalogDir(fixture("duplicate-id"), [testDomain, otherDomain])).toThrow(
      /x-op-events.*roads\/xx\.jsonc.*other\/xx\.jsonc/s,
    );
  });

  test("a schema error names the file and the feed's path", async () => {
    // A stray file beside the domain directories is not read.
    await writeFile(path.join(dir, "roads.jsonc"), "{");
    await mkdir(path.join(dir, "roads"));
    await writeFile(
      path.join(dir, "roads", "de.jsonc"),
      JSON.stringify({ feeds: [feed("ok"), { ...feed("bad"), endpoints: {} }] }),
    );
    expect(() => readCatalogDir(dir, [testDomain])).toThrow(
      /roads\/de\.jsonc feeds\[1\]\.endpoints/,
    );
  });

  test("an unknown domain directory is an error; the schema directory is not", async () => {
    await mkdir(path.join(dir, "schema"));
    await mkdir(path.join(dir, "parking"));
    expect(() => readCatalogDir(dir, [testDomain])).toThrow(/unknown domain directory.*parking/);
    await rmdir(path.join(dir, "parking"));
    expect(readCatalogDir(dir, [testDomain]).files).toEqual([]);
  });

  test("a reader of some domains can leave the other domains' directories unread", async () => {
    await mkdir(path.join(dir, "roads"));
    await writeFile(
      path.join(dir, "roads", "de.jsonc"),
      JSON.stringify({ $schema: "../schema/roads.schema.json", feeds: [feed("ok")] }),
    );
    await mkdir(path.join(dir, "fuel"));
    // Not a roads region file: it would not parse as one, and is never read.
    await writeFile(path.join(dir, "fuel", "es.jsonc"), JSON.stringify({ feeds: [{ x: 1 }] }));
    expect(() => readCatalogDir(dir, [testDomain])).toThrow(/unknown domain directory.*fuel/);
    const { files } = readCatalogDir(dir, [testDomain], { otherDomains: "ignore" });
    expect(files.map((f) => [f.domain, f.region])).toEqual([["roads", "de"]]);
  });

  test("a file in a domain directory that is not .jsonc is an error naming it", async () => {
    await mkdir(path.join(dir, "roads"));
    await writeFile(path.join(dir, "roads", "de.jsonc"), JSON.stringify({ feeds: [] }));
    await writeFile(path.join(dir, "roads", "nl.json5"), "{ feeds: [] }");
    expect(() => readCatalogDir(dir, [testDomain])).toThrow(/roads\/nl\.json5: not a region file/);
  });

  test("a hidden file in a domain directory is skipped", async () => {
    await mkdir(path.join(dir, "roads"));
    await writeFile(path.join(dir, "roads", "de.jsonc"), JSON.stringify({ feeds: [feed("ok")] }));
    await writeFile(path.join(dir, "roads", ".DS_Store"), "\u0000Bud1");
    await writeFile(path.join(dir, "roads", ".nl.jsonc.swp"), "{");
    const { files } = readCatalogDir(dir, [testDomain]);
    expect(files.map((f) => path.basename(f.path))).toEqual(["de.jsonc"]);
  });

  test("a file name must be a region", async () => {
    await mkdir(path.join(dir, "roads"));
    await writeFile(path.join(dir, "roads", "germany.jsonc"), JSON.stringify({ feeds: [] }));
    expect(() => readCatalogDir(dir, [testDomain])).toThrow(/germany\.jsonc/);
  });

  test("shared credentials are read by group", () => {
    const { credentials } = readCatalogDir(fixture("lone-group"), [testDomain]);
    expect(credentials.groups).toEqual({ lone: { token: { title: "Token" } } });
  });
});

describe("loadCatalog", () => {
  describe("a feed the instance defines itself", () => {
    const own = (over: object, region = "de") => ({
      domain: "roads",
      region,
      definition: { ...feed("ndw", "own"), ...over },
    });
    const load = (...local: LocalFeed[]) => loadCatalog([testDomain], fixture("baked"), { local });

    test("is added, or stands in for the release's, whose terms still count", () => {
      const catalog = load(own({}), own({ operator: "extra" }, "lu"));
      expect(catalog.feeds.find((f) => f.id === "de-ndw-events")?.name).toBe("own");
      expect(catalog.feeds.find((f) => f.id === "lu-extra-events")?.country).toBe("LU");
      expect(catalog.feeds.filter((f) => f.id === "de-ndw-events")).toHaveLength(1);
      expect(catalog.overridden.map((f) => [f.id, f.name])).toEqual([["de-ndw-events", "baked"]]);
      expect(load().overridden).toEqual([]);
    });

    test("is held to the schema, the lint and the domains like any other", () => {
      expect(() => load(own({ endpoints: {} }))).toThrow(/local\/roads\/de\.jsonc feeds\[0\]/);
      expect(() => load(own({ license: "Some-Licence" }))).toThrow(/unknown licence/);
      const inner = { main: { url: "http://169.254.169.254/latest", cadenceSec: 300 } };
      expect(() => load(own({ operator: "inner", endpoints: inner }))).toThrow(/de-inner-events/);
      expect(() => load({ ...own({}), domain: "space" })).toThrow(/of no known domain/);
      expect(() => load(own({}), own({}))).toThrow(/de-ndw-events/);
      expect(() => load(own({}, "germany"))).toThrow(/germany/);
    });

    test("asks no publisher more than the release established, and enables nothing it disabled", () => {
      const faster = { main: { url: "https://example.test/ndw", cadenceSec: 10 } };
      expect(() => load(own({ endpoints: faster }))).toThrow(
        /de-ndw-events: its main polled more often than every/,
      );
      expect(() => load(own({ operator: "dead" }))).toThrow(
        /de-dead-events: the release keeps it disabled \(endpoint gone\)/,
      );
    });

    test("is held to the release's interval of each endpoint, and to its quota a day", async () => {
      const at = (cadenceSec: number, decoder?: string) => ({
        url: "https://example.test/x",
        cadenceSec,
        ...(decoder ? { decoder } : {}),
      });
      const endpoints = { main: at(600), sites: at(86_400, "datex2-sites") };
      const requestLimits = { perMinute: 10, perDay: 100 };
      await mkdir(path.join(dir, "roads"));
      await writeFile(
        path.join(dir, "roads", "de.jsonc"),
        JSON.stringify({
          $schema: "../schema/roads.schema.json",
          feeds: [{ ...feed("ndw"), endpoints, requestLimits }],
        }),
      );
      const over = (given: object) => () =>
        loadCatalog([testDomain], dir, {
          local: [own({ endpoints, requestLimits, ...given })],
        });
      expect(over({})).not.toThrow();
      expect(over({ endpoints: { ...endpoints, main: at(3600) } })).not.toThrow();
      // Its data comes no more often, and its reference would.
      expect(over({ endpoints: { ...endpoints, sites: at(3600, "datex2-sites") } })).toThrow(
        /de-ndw-events: its sites polled more often than every 86400 s/,
      );
      expect(over({ requestLimits: { perMinute: 10, perDay: 101 } })).toThrow(
        /more than its publisher's 100 requests a day/,
      );
      expect(over({ requestLimits: { perMinute: 10 } })).toThrow(/100 requests a day/);
      expect(over({ requestLimits: { perDay: 100 } })).toThrow(/10 requests a minute/);
      expect(over({ requestLimits: undefined })).toThrow(InvalidCatalog);
    });

    test("has the id its region file would give it", () => {
      expect(localFeedId(own({ operator: "extra" }, "lu"), [testDomain])).toBe("lu-extra-events");
      expect(() => localFeedId(own({ operator: "No" }), [testDomain])).toThrow(/operator/);
    });
  });

  test("a disabled feed is not scheduled but kept", async () => {
    const cat = loadCatalog([testDomain], fixture("baked"));
    expect(cat.feeds.map((f) => f.id)).not.toContain("de-dead-events");
    expect(cat.disabled.map((f) => [f.id, f.disabled?.reason])).toEqual([
      ["de-dead-events", "endpoint gone"],
    ]);
  });

  test("a feed loads with region, country, rights and cadence", async () => {
    const cat = loadCatalog([testDomain], fixture("baked"));
    const f = cat.feeds.find((x) => x.id === "de-hh-autobahn-flow");
    expect([f?.region, f?.country, f?.cadenceSec, f?.rights.redistribution]).toEqual([
      "de",
      "DE",
      60,
      true,
    ]);
    expect(f?.coverage).toEqual({ countries: ["DE"] });
    expect(f?.maintainers).toEqual([{ name: "Test", github: "test" }]);
    expect(f?.file).toMatch(/baked\/roads\/de\.jsonc$/);
  });

  test("a shared field's default fills the feeds that read it, so none of them misses it", async () => {
    await mkdir(path.join(dir, "roads"));
    await writeFile(
      path.join(dir, "credentials.jsonc"),
      JSON.stringify({
        credentials: {
          overpass: { url: { title: "Overpass", default: "https://overpass.test/api" } },
        },
      }),
    );
    await writeFile(
      path.join(dir, "roads", "de.jsonc"),
      JSON.stringify({
        $schema: "../schema/roads.schema.json",
        feeds: [
          {
            ...feed("osm"),
            homepage: "https://www.openstreetmap.org/copyright",
            endpoints: { main: { url: "${@overpass.url}", cadenceSec: 300 } },
          },
        ],
      }),
    );
    const cat = loadCatalog([testDomain], dir);
    const osm = cat.feeds.find((f) => f.id === "de-osm-events")!;
    expect(missingCredentials(osm, {})).toEqual([]);
    expect(resolveEndpointUrls(osm, "main", {})).toEqual(["https://overpass.test/api"]);
    expect(resolveEndpointUrls(osm, "main", { "overpass.url": "http://own/api" })).toEqual([
      "http://own/api",
    ]);
  });

  test("a catalogue that fails the lint does not load", async () => {
    await mkdir(path.join(dir, "roads"));
    await writeFile(
      path.join(dir, "roads", "de.jsonc"),
      JSON.stringify({
        $schema: "../schema/roads.schema.json",
        feeds: [{ ...feed("bad"), license: "Some-Licence" }],
      }),
    );
    expect(() => loadCatalog([testDomain], dir)).toThrow(/de-bad-events.*unknown licence/s);
  });

  test("approved catalogue children replace their parent; discovered ones are kept apart", async () => {
    const child = (qualifier: string, approved: boolean): ChildFeed => ({
      qualifier,
      name: qualifier,
      endpoints: { main: { url: `https://example.test/${qualifier}`, cadenceSec: 60 } },
      selectionState: approved ? "approved" : "discovered",
      ...(approved ? { terms: { note: "reviewed", reviewedAt: "2026-09-11" } } : {}),
    });
    const domain = testDomainWith([
      {
        id: "registry",
        family: "registries",
        snapshotPath: "/unused",
        snapshot: [child("a", true), child("b", false)],
        resolve: async () => [],
      },
    ]);
    await mkdir(path.join(dir, "roads"));
    await writeFile(
      path.join(dir, "roads", "us.jsonc"),
      JSON.stringify({
        $schema: "../schema/roads.schema.json",
        feeds: [
          {
            ...feed("reg"),
            catalog: { resolver: "registry", approvedChildren: ["us-reg-a-events"] },
          },
        ],
      }),
    );
    const cat = loadCatalog([domain], dir);
    expect(cat.feeds.map((f) => f.id)).toEqual(["us-reg-a-events"]);
    expect(cat.discovered.map((f) => f.id)).toEqual(["us-reg-b-events"]);
    // Credited through the parent: the parent is a source, its children are not.
    expect(cat.sources.map((f) => f.id)).toEqual(["us-reg-events"]);
  });

  test("nothing may take the id of an approved catalogue child", async () => {
    const domain = testDomainWith([
      {
        id: "registry",
        family: "registries",
        snapshotPath: "/unused",
        resolve: async () => [],
        snapshot: [
          {
            qualifier: "a",
            name: "approved",
            selectionState: "approved",
            endpoints: feed("a").endpoints,
            terms: { note: "reviewed", reviewedAt: "2026-09-11" },
          },
        ],
      },
    ]);
    const parent = {
      ...feed("reg"),
      catalog: { resolver: "registry", approvedChildren: ["de-reg-a-events"] },
    };
    const rival = { ...feed("reg", "ordinary"), qualifier: "a" };
    await mkdir(path.join(dir, "roads"));
    await writeFile(
      path.join(dir, "roads", "de.jsonc"),
      JSON.stringify({ $schema: "../schema/roads.schema.json", feeds: [parent] }),
    );
    const load = (definition: object) =>
      loadCatalog([domain], dir, { local: [{ domain: "roads", region: "de", definition }] });
    expect(() => load(rival)).toThrow(/duplicate ids: de-reg-a-events/);
    const retired = { ...rival, disabled: { reason: "retired", since: "2020-01-01" } };
    expect(load(retired).feeds.map((f) => f.name)).toEqual(["approved"]);
  });

  test("sources are the enabled feeds as written", async () => {
    const cat = loadCatalog([testDomain], fixture("baked"));
    expect(cat.sources.map((f) => f.id).sort()).toEqual(["de-hh-autobahn-flow", "de-ndw-events"]);
  });
});
