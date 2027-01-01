import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OsmWay } from "@openconditions/road-network";
import { expect, test } from "vitest";
import { NoRoom, StorageGuard } from "../capacity/guard.js";
import { importOsmRoads, withStagedRoads } from "../pipeline/osm-import.js";
import { buildSegments } from "../pipeline/segment-build.js";

const way = (wayId: number): OsmWay => ({
  wayId,
  coords: [
    [1, 1],
    [2, 2],
  ],
  highway: "primary",
  oneway: false,
});
async function swap(ways: OsmWay[], previous: number) {
  const inserted: unknown[] = [];
  let deleted = false;
  let fetched = false;
  const tx = Object.assign(
    async (sql: TemplateStringsArray) => {
      if (sql[0]?.includes("FETCH")) {
        if (fetched || !previous) return [];
        fetched = true;
        return [{ id: "1" }];
      }
      if (sql[0]?.includes("DELETE FROM")) deleted = true;
      return [{ count: previous }];
    },
    {
      json(batch: unknown[]) {
        inserted.push(...batch);
        return batch;
      },
    },
  );
  const result = await importOsmRoads(
    { begin: (work: (sql: typeof tx) => Promise<void>) => work(tx) } as never,
    {
      regions: [{ id: "border", bbox: [0, 0, 3, 3], tz: "UTC", pbfUrls: ["A", "B"] }],
      source: { fetchRegion: async () => ways },
      now: () => new Date(0).toISOString(),
    },
  );
  return { result, inserted, deleted };
}
test("a region sends one row per way to its upsert, using the last extract's attributes", async () => {
  const { result, inserted } = await swap([way(1), { ...way(1), name: "updated" }], 1);
  expect(result.imported).toBe(1);
  expect(inserted).toEqual([expect.objectContaining({ way_id: 1, name: "updated" })]);
});

test("rechecks the segment build inside a region before a second batch can write", async () => {
  const writes: string[] = [];
  let fetches = 0,
    checks = 0;
  const tx = async (sql: TemplateStringsArray) => {
    const query = sql.join(" ");
    if (query.includes("FETCH")) return ++fetches > 2 ? [] : [{ id: String(fetches) }];
    if (query.includes("DELETE FROM")) writes.push("delete");
    if (query.includes("INSERT INTO")) writes.push("insert");
    return Object.assign([], { count: 1 });
  };
  await expect(
    buildSegments(
      { begin: (work: (sql: typeof tx) => Promise<void>) => work(tx) } as never,
      () => new Date(0).toISOString(),
      {
        region: "border",
        beforeBatch: async () => {
          if (++checks === 2) throw new NoRoom("no_room", "storage withdrawn");
        },
      },
    ),
  ).rejects.toThrow(NoRoom);
  expect(writes).toEqual(["delete", "insert"]);
});
test("duplicate ways in separate batches cannot hide undercoverage", async () => {
  const ways = Array.from({ length: 1000 }, (_, i) => way(i + 1));
  const { result, deleted } = await swap([...ways, ...ways], 2000);
  expect(result.failedRegions).toEqual(["border"]);
  expect(deleted).toBe(false);
});

test("admits every decoded region before starting any graph mutation and cleans up on refusal", async () => {
  const regions = ["a", "b"].map((id) => ({
    id,
    bbox: [0, 0, 3, 3] as [number, number, number, number],
    tz: "UTC",
  }));
  const guard = new StorageGuard(async () => ({
    database: { free: 300 * 2 ** 20, reserve: 100 * 2 ** 20 },
  }));
  const claim = await guard.admit("rebuild", "database", 144 * 2 ** 20);
  let mutated = false;
  let fetched = 0;
  const dir = await mkdtemp(join(tmpdir(), "oc-staged-test-"));
  try {
    await expect(
      withStagedRoads(
        {
          source: {
            async fetchRegion() {
              fetched++;
              return [way(fetched)];
            },
          },
          regions,
          now: () => new Date(0).toISOString(),
        },
        async () => {},
        async (bytes) => {
          // Cold growth is represented by the equivalent number of tiny regions.
          await claim!.resize(144 * 2 ** 20 + bytes * 100000);
        },
        async () => {
          mutated = true;
        },
        dir,
      ),
    ).rejects.toThrow(NoRoom);
    expect(fetched).toBe(2);
    expect(mutated).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await claim!.release();
    await rm(dir, { recursive: true, force: true });
  }
});
