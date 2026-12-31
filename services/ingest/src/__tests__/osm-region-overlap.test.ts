import type { OsmWay } from "@openconditions/road-network";
import { expect, test } from "vitest";
import { importOsmRoads } from "../pipeline/osm-import.js";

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
  const tx = Object.assign(
    async (sql: TemplateStringsArray) => {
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
test("duplicate ways in separate batches cannot hide undercoverage", async () => {
  const ways = Array.from({ length: 1000 }, (_, i) => way(i + 1));
  const { result, deleted } = await swap([...ways, ...ways], 2000);
  expect(result.failedRegions).toEqual(["border"]);
  expect(deleted).toBe(false);
});
