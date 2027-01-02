import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { slotOf } from "../domains.js";
import { withdrawnFrom } from "../instance/basis.js";
import { releaseCatalog } from "../releases/catalog.js";
import { CATALOGUE } from "./helpers/instance.js";
import { memoryRelease, servedBy } from "./helpers/releases.js";

/** The catalogue as a release carries it: every file of `feeds/` that is part of one. */
const FEEDS = fileURLToPath(new URL("../../../../feeds/", import.meta.url));
const files = Object.fromEntries(
  (readdirSync(FEEDS, { recursive: true }) as string[])
    .filter((path) => path.endsWith(".jsonc"))
    .map((path) => [`feeds/${path}`, readFileSync(`${FEEDS}${path}`, "utf8")]),
);
const snapshots = Object.entries(CATALOGUE).filter(([path]) => path.startsWith("snapshots/"));

const reader = (family: string, ...slots: string[]) => ({
  family,
  code: Buffer.from(family),
  slots: servedBy(...slots),
});
const release = memoryRelease(1, {
  readers: [
    reader("charging/irve", "charging/irve"),
    reader("fuel/registers", "fuel/minetur"),
    // Neither reads a feed: the one a registry, the other what the service itself asks for.
    reader("roads/registries"),
    reader("roads/osm"),
  ],
  files: { ...files, ...Object.fromEntries(snapshots), "notices/importers.txt": "MIT" },
});
const view = {
  release: { ...release, voucher: { origin: "image" as const } },
  catalog: await releaseCatalog(release),
};
const { feeds } = view.catalog;
const digestOf = (path: string) => {
  const { manifest } = release;
  const part =
    manifest.files.find((file) => file.path === path) ??
    manifest.artifacts.find(({ family }) => family === path);
  if (part === undefined) throw new Error(`no ${path}`);
  return part.digest;
};
/** What stands still once these were taken back: the feeds, or everything. */
const stopped = (...paths: string[]) => {
  const { whole, feed } = withdrawnFrom(
    view,
    new Map(paths.map((path) => [digestOf(path), "a mistake"])),
  );
  return whole ? "all" : feeds.filter(feed).map(({ id }) => id);
};
const children = (parent: (id: string) => boolean) =>
  feeds.filter((feed) => feed.parentSourceId && parent(feed.parentSourceId)).map(({ id }) => id);

describe("what its publisher takes back of a release stops", () => {
  const listed = children(() => true);

  it("the feeds of an importer, and no other", () => {
    const irve = feeds.filter((f) => f.domain === "charging" && slotOf(f).family === "irve");
    expect(irve.length).toBeGreaterThan(0);
    expect(stopped("charging/irve")).toEqual(irve.map(({ id }) => id));
  });

  it("the feeds a region's file defines, those its registries list included", () => {
    const defined = feeds.filter((f) => `${f.domain}/${f.region}` === "roads/us");
    expect(listed.length).toBeGreaterThan(0);
    expect(stopped("feeds/roads/us.jsonc")).toEqual(
      expect.arrayContaining([...defined.map(({ id }) => id), ...listed]),
    );
    expect(stopped("feeds/fuel/es.jsonc")).toEqual(["es-minetur-fuel"]);
  });

  it("the feeds a registry's snapshot lists", () => {
    expect(stopped("snapshots/wzdx-registry.json")).toEqual(listed);
    expect(stopped("snapshots/autobahn-index.json")).toEqual(["de-autobahn-events"]);
  });

  it("the feeds of every registry its reader was for", () => {
    const registries = stopped("roads/registries");
    expect(registries).toEqual(expect.arrayContaining([...listed, "de-autobahn-events"]));
    expect(registries).toHaveLength(listed.length + 1);
  });

  it.each(["feeds/credentials.jsonc", "notices/importers.txt"])(
    "everything, where %s may be part of any feed",
    (path) => expect(stopped(path)).toBe("all"),
  );

  it("no feed where none rests on it: its importer is refused where it would run", () => {
    expect(stopped("roads/osm")).toEqual([]);
    expect(stopped()).toEqual([]);
  });

  it("everything of the release itself", () => {
    expect(withdrawnFrom(view, new Map([[release.digest, "a mistake"]])).whole).toBe(true);
  });
});
