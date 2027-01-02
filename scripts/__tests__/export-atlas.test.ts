import { readFileSync } from "node:fs";
import {
  type IngestDomain,
  readCatalogDir,
  readCatalogTexts,
} from "@openconditions/ingest-framework";
import { autobahnIndexResolver } from "@openconditions/roads/resolvers";
import { describe, expect, it } from "vitest";
import { INGEST_DOMAINS } from "../../services/ingest/src/domains.js";
import { interpretWith } from "../../services/ingest/src/importers/auxiliary.js";
import { importers } from "../../services/ingest/src/importers/installed.js";
import { buildAtlas, resolverParent } from "../export-atlas.js";
import { FEEDS_DIR, REPO_ROOT } from "../lib/catalog-paths.js";

const roads = INGEST_DOMAINS.find((d) => d.id === "roads") as IngestDomain;
const repo = readCatalogDir(FEEDS_DIR, INGEST_DOMAINS);
const vendored = new Map((roads.resolvers ?? []).map((r) => [r.id, r.snapshot]));

const ids = (feeds: readonly { id: string }[]) => feeds.map((f) => f.id).sort();

describe("buildAtlas", () => {
  it("holds the domain's region files as written, which load as the catalogue does", () => {
    const atlas = buildAtlas(roads, repo, vendored, REPO_ROOT);
    const texts = new Map(
      Object.entries(atlas.files).map(([key, file]) => [`${key}.jsonc`, JSON.stringify(file)]),
    );
    for (const [key, file] of Object.entries(atlas.files)) {
      if (key !== "credentials") {
        expect(file).toMatchObject({ $schema: "../schema/roads.schema.json" });
      }
    }
    const read = readCatalogTexts("atlas", texts, INGEST_DOMAINS);
    const own = repo.files.filter((file) => file.domain === roads.id);
    expect(read.files.map(({ region, feeds }) => [region, feeds])).toEqual(
      own.map(({ region, feeds }) => [region, feeds]),
    );
    // Every shared credential its feeds read comes with it.
    expect(Object.keys(read.credentials.groups).length).toBeGreaterThan(0);
  });

  it("lists every catalogue child under its parent, by the new child ids", () => {
    const { feeds } = buildAtlas(roads, repo, vendored, REPO_ROOT);
    const children = (parent: string) => feeds.filter((f) => f.parentSourceId === parent);

    const autobahn = children("de-autobahn-events");
    expect(autobahn).toHaveLength(autobahnIndexResolver.snapshot.length);
    expect(autobahn.every((f) => f.id.startsWith("de-autobahn-"))).toBe(true);

    const wzdx = children("us-wzdx-events");
    expect(wzdx.length).toBeGreaterThan(10);
    expect(wzdx.every((f) => f.id.startsWith("us-wzdx-"))).toBe(true);
    expect(wzdx.find((f) => f.id === "us-wzdx-fe9b3423ea03546f-events")).toMatchObject({
      selectionState: "approved",
      parentSourceId: "us-wzdx-events",
    });

    expect(feeds.filter((f) => f.id === "de-autobahn-events")).toHaveLength(1);
    expect(new Set(ids(feeds)).size).toBe(feeds.length);
  });

  it("expands the children it is given, so a live resolve replaces the vendored snapshot", async () => {
    const index = JSON.parse(
      readFileSync(
        new URL(
          "../../packages/roads/src/__tests__/fixtures/autobahn/road-index.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const parent = resolverParent(repo.files, autobahnIndexResolver.id);
    const requested: string[] = [];
    const live = await autobahnIndexResolver.resolve(
      parent!,
      (async (url: string) => {
        requested.push(url);
        return new Response(JSON.stringify(index));
      }) as typeof fetch,
      interpretWith(importers()),
    );
    // The registry is the one the catalogue's parent names.
    expect(requested).toEqual(["https://verkehr.autobahn.de/o/autobahn/"]);
    const { feeds } = buildAtlas(
      roads,
      repo,
      new Map([...vendored, [autobahnIndexResolver.id, live]]),
      REPO_ROOT,
    );
    expect(feeds.filter((f) => f.parentSourceId === "de-autobahn-events")).toHaveLength(
      live.length,
    );
  });

  it("names each feed's region file relative to the repository", () => {
    const { feeds } = buildAtlas(roads, repo, vendored, REPO_ROOT);
    expect(feeds.every((f) => /^feeds\/roads\/[a-z]+\.jsonc$/.test(f.file))).toBe(true);
  });
});
