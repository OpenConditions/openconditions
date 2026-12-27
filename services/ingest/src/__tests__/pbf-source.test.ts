import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { autoOsmSource, pbfExtractSource } from "../pipeline/osm-import.js";

const way = (wayId: number) => ({
  wayId,
  coords: [
    [0, 0],
    [1, 1],
  ] as [number, number][],
  highway: "motorway",
  oneway: false,
});
const region = (pbfUrls?: string[]) => ({
  id: "nl",
  bbox: [0, 0, 1, 1] as [number, number, number, number],
  tz: "T",
  pbfUrls,
});

describe("pbfExtractSource", () => {
  it("downloads + extracts each UNIQUE url and concatenates the ways", async () => {
    const download = vi.fn(async (url: string) => {
      const dir = await mkdtemp(join(tmpdir(), `oc-pbfsrc-test-${url}-`));
      return { dir, path: join(dir, "artifact") };
    });
    const extract = vi.fn(async (path: string) =>
      path.includes("test-A") ? [way(1), way(2)] : [way(3)],
    );

    const ways = await pbfExtractSource({ download, extract }).fetchRegion(region(["A", "B", "A"]));

    expect(download).toHaveBeenCalledTimes(2); // "A" deduped
    for (const result of download.mock.results) {
      await expect(stat((await result.value).dir)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(ways.map((w) => w.wayId).sort()).toEqual([1, 2, 3]);
  });

  it("collects the ways of a country extract, hundreds of thousands of them", async () => {
    const download = vi.fn(async (url: string) => {
      const dir = await mkdtemp(join(tmpdir(), `oc-pbfsrc-test-${url}-`));
      return { dir, path: join(dir, "artifact") };
    });
    // Germany's motorway/trunk/primary network is some 430,000 ways.
    const extract = vi.fn(async () => Array.from({ length: 500_000 }, (_, i) => way(i)));

    const ways = await pbfExtractSource({ download, extract }).fetchRegion(region(["A"]));

    expect(ways).toHaveLength(500_000);
  });

  it("throws for a region that has no pbfUrls", async () => {
    await expect(pbfExtractSource({}).fetchRegion(region(undefined))).rejects.toThrow(
      /requires pbfUrls/,
    );
  });

  it("fails the whole region (throws) if any url's extract fails", async () => {
    const download = vi.fn(async (url: string) => {
      const dir = await mkdtemp(join(tmpdir(), `oc-pbfsrc-test-${url}-`));
      return { dir, path: join(dir, "artifact") };
    });
    const extract = vi.fn(async (path: string) => {
      if (path.includes("test-B")) throw new Error("boom on B");
      return [way(1)];
    });

    await expect(
      pbfExtractSource({ download, extract }).fetchRegion(region(["A", "B"])),
    ).rejects.toThrow(/boom on B/);
    for (const result of download.mock.results) {
      await expect(stat((await result.value).dir)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});

describe("autoOsmSource", () => {
  const overpass = { fetchRegion: vi.fn(async () => [way(1)]) };
  const pbf = { fetchRegion: vi.fn(async () => [way(2)]) };

  it("auto: region with pbfUrls uses pbf, without uses overpass", async () => {
    const src = autoOsmSource(overpass, pbf);
    expect(await src.fetchRegion(region(["u"]))).toEqual([way(2)]);
    expect(await src.fetchRegion(region(undefined))).toEqual([way(1)]);
  });
});
