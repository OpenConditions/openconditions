import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pbfToWays } from "../pipeline/osmium.js";

const RS = "\x1e";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "osmium-"));
});
afterAll(() => rm(work, { recursive: true, force: true }));

// The export is read by the importer itself, which the first read builds.
describe("pbfToWays", { timeout: 60_000 }, () => {
  it("stops an intermediate file at the scratch limit before starting another stage", async () => {
    const bin = join(work, "test-osmium");
    await writeFile(bin, `#!${process.execPath}\nprocess.stdout.write("filtered PBF")\n`, {
      mode: 0o700,
    });
    await expect(
      pbfToWays("/tmp/in.pbf", [0, 0, 1, 1], work, {
        osmiumBin: bin,
        beforeWrite: async (bytes) => {
          if (bytes > 3) throw new Error("scratch limit");
        },
      }),
    ).rejects.toThrow("scratch limit");
  });
  it("runs filter → complete-ways bbox extract → geojsonseq export, then has it read", async () => {
    const calls: string[][] = [];
    const geojson =
      RS +
      JSON.stringify({
        type: "Feature",
        id: "w5",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        properties: { highway: "motorway" },
      });

    const ways = await pbfToWays("/tmp/in.pbf", [4, 50, 7, 53], work, {
      runOsmium: async (args) => {
        calls.push(args);
        if (args[0] === "export") await writeFile(args.at(-1)!, geojson);
      },
    });

    expect(calls[0]).toEqual([
      "tags-filter",
      "-O",
      "/tmp/in.pbf",
      "w/highway=motorway,motorway_link,trunk,trunk_link,primary,primary_link",
      "-o",
      join(work, "filtered.osm.pbf"),
    ]);
    expect(calls[1]).toEqual([
      "extract",
      "-O",
      "--strategy=complete_ways",
      "--bbox",
      "4,50,7,53",
      join(work, "filtered.osm.pbf"),
      "-o",
      join(work, "clipped.osm.pbf"),
    ]);
    expect(calls[2]).toEqual([
      "export",
      "-O",
      join(work, "clipped.osm.pbf"),
      "-f",
      "geojsonseq",
      "--add-unique-id=type_id",
      "--geometry-types=linestring",
      "-o",
      join(work, "roads.geojsonl"),
    ]);
    expect(ways).toEqual([
      {
        wayId: 5,
        coords: [
          [0, 0],
          [1, 1],
        ],
        highway: "motorway",
        oneway: false,
      },
    ]);
  });

  it("propagates a stage failure (e.g. an OOM SIGKILL) and runs no later stage", async () => {
    const seen: string[] = [];
    await expect(
      pbfToWays("/tmp/in.pbf", [0, 0, 1, 1], work, {
        runOsmium: async (args) => {
          seen.push(args[0]!);
          if (args[0] === "extract") throw new Error("osmium extract killed by SIGKILL (OOM ...)");
        },
      }),
    ).rejects.toThrow(/SIGKILL/);
    expect(seen).toEqual(["tags-filter", "extract"]); // never reached export
  });

  it("fails when osmium wrote no export", async () => {
    await expect(
      pbfToWays("/tmp/in.pbf", [0, 0, 1, 1], join(work, "missing"), { runOsmium: async () => {} }),
    ).rejects.toThrow(/ENOENT/);
  });
});
