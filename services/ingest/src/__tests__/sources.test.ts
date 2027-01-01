import { fileURLToPath } from "node:url";
import {
  assembleCatalog,
  feedCredentialNames,
  readCatalogDir,
} from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { sourcesOf } from "../api/sources.js";
import { INGEST_DOMAINS } from "../domains.js";
import { catalogueSources } from "../sources.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";

describe("catalogueSources", () => {
  it("lists every feed the catalogue states rights for once, active while it offers it", () => {
    const sources = catalogueSources(REPO_CATALOG);
    const { feeds, discovered, disabled } = REPO_CATALOG;
    const parents = feeds.flatMap((feed) => feed.parentSourceId ?? []);
    expect(sources.map((s) => s.id).sort()).toEqual(
      [
        ...new Set([...[...feeds, ...discovered, ...disabled].map((feed) => feed.id), ...parents]),
      ].sort(),
    );
    expect(sources.filter((s) => s.active).map((s) => s.id)).toHaveLength(feeds.length);
    expect(sources.find((s) => s.id === "ca-eccc-alerts")).toMatchObject({ active: false });
    expect(sources.find((s) => s.id === "nl-ndw-events")).toMatchObject({
      domain: "roads",
      product: "events",
      tier: "authoritative",
      format: "datex2",
      country: "NL",
    });
    expect(sources.find((s) => s.id === "nl-ndw-flow")).toMatchObject({ product: "flow" });
    expect(sources.every((s) => s.tier !== undefined && s.rights !== undefined)).toBe(true);
  });
});

const FEEDS = fileURLToPath(new URL("../../../../feeds", import.meta.url));

describe("the rights of what the catalogue no longer offers", () => {
  const PARENT = "us-wzdx-events";
  const child = REPO_CATALOG.feeds.find((f) => f.parentSourceId === PARENT)!;
  const parent = REPO_CATALOG.sources.find((f) => f.id === PARENT)!;
  const inherited = REPO_CATALOG.discovered.filter((f) => f.license === parent.license);

  it("are its current ones for a disabled feed", () => {
    const feed = { ...repoFeed("nl-ndw-events"), restricted: true };
    const sources = catalogueSources({
      ...REPO_CATALOG,
      feeds: REPO_CATALOG.feeds.filter((f) => f.id !== feed.id),
      disabled: [{ ...feed, disabled: { reason: "withdrawn", since: "2026-12-30" } }],
    });
    expect(sources.find((s) => s.id === feed.id)).toMatchObject({
      active: false,
      restricted: true,
    });
  });

  it("are those of a child whose approval ended, also when its whole registry is disabled", () => {
    // The parent tightens its terms as it goes: a child without its own follows.
    const release = readCatalogDir(FEEDS, INGEST_DOMAINS);
    const registry = release.files
      .flatMap((file) => file.feeds)
      .find((feed) => feed.operator === "wzdx" && feed.catalog !== undefined)!;
    Object.assign(registry, {
      terms: { ...registry.terms, redistribution: false },
      catalog: { ...registry.catalog, approvedChildren: [child.id] },
      disabled: { reason: "withdrawn", since: "2026-12-30" },
    });
    const sources = catalogueSources(assembleCatalog(INGEST_DOMAINS, release));
    const of = (id: string) => sources.find((s) => s.id === id);
    expect(of(child.id)).toMatchObject({ active: false, parentSourceId: PARENT });
    expect(inherited.length).toBeGreaterThan(0);
    for (const { id } of inherited) expect(of(id), id).toMatchObject({ active: false });
    expect(sources.filter((s) => s.parentSourceId === PARENT)).toHaveLength(
      REPO_CATALOG.discovered.length + 1,
    );
  });

  it("are not made up for a source no layer holds", () => {
    const sources = catalogueSources({
      ...REPO_CATALOG,
      feeds: REPO_CATALOG.feeds.filter((f) => f.id !== "nl-ndw-events"),
      sources: REPO_CATALOG.sources.filter((f) => f.id !== "nl-ndw-events"),
    });
    expect(sources.some((s) => s.id === "nl-ndw-events")).toBe(false);
  });
});

describe("the repo catalogue's sources", () => {
  const sources = new Map(sourcesOf(REPO_CATALOG).map((s) => [s.id, s]));

  it("serves the image hosts a camera feed declares, and none for one that declares none", () => {
    expect(sources.get("gb-eng-tfl-cameras")?.imageHosts).toEqual([
      "s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/",
    ]);
    expect(sources.get("tw-tdx-cameras")?.imageHosts).toEqual(["*.thb.gov.tw"]);
    // OpenStreetMap's stills sit on any host a mapper wrote: none is declared.
    expect(sources.get("osm-cameras")).toBeDefined();
    expect(sources.get("osm-cameras")).not.toHaveProperty("imageHosts");
    // A feed of another domain has none either.
    expect(sources.get("nl-ndw-events")).not.toHaveProperty("imageHosts");
  });

  it("reads one account's credentials from one variable for every feed that shares it", () => {
    const envOf = (id: string) => feedCredentialNames(repoFeed(id)).map((c) => c.env);
    expect(envOf("tw-tdx-charging")).toEqual(["TW_TDX_CLIENT_ID", "TW_TDX_CLIENT_SECRET"]);
    expect(envOf("tw-tdx-cameras")).toEqual(["TW_TDX_CLIENT_ID", "TW_TDX_CLIENT_SECRET"]);
    for (const id of [
      "au-nsw-livetraffic-events",
      "au-nsw-tfnsw-parking",
      "au-nsw-livetraffic-cameras",
    ]) {
      expect(envOf(id), id).toEqual(["AU_NSW_TFNSW_API_KEY"]);
    }
    for (const id of [
      "ca-on-511-events",
      "ca-on-511-construction-events",
      "ca-on-511-conditions",
      "ca-on-511-cameras",
    ]) {
      expect(envOf(id), id).toEqual(["CA_ON_511_API_KEY"]);
    }
  });
});

it("persists the canonical parent credit metadata when only its child is polled", () => {
  const base = repoFeed("nl-ndw-flow");
  const parent = {
    ...base,
    id: "parent-credit",
    name: "Parent credit",
    homepage: "https://example.org/parent",
    terms: { ...base.terms, notice: "Parent notice" },
  };
  const child = { ...base, id: "child-credit", parentSourceId: parent.id };
  const entries = catalogueSources({ ...REPO_CATALOG, feeds: [child], sources: [parent] });
  expect(entries.find((entry) => entry.id === parent.id)).toMatchObject({
    active: false,
    name: "Parent credit",
    homepage: "https://example.org/parent",
    terms: { notice: "Parent notice" },
  });
});
