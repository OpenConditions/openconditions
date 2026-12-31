import type { OsmWay, SpineSubgraph } from "@openconditions/road-network";
import type postgres from "postgres";

/**
 * Convert the frozen directed spine into the `OsmWay` rows the importer
 * consumes: one forward segment per way. `oneway` is inferred false only where
 * the capture also holds the paired backward segment.
 */
export function spineToWays(subgraph: SpineSubgraph): OsmWay[] {
  const backward = new Set(
    subgraph.segments.filter((s) => s.dir === "b").map((s) => String(s.wayId)),
  );
  const ways: OsmWay[] = [];
  for (const segment of subgraph.segments) {
    if (segment.dir !== "f") continue;
    ways.push({
      wayId: segment.wayId,
      coords: segment.coords as [number, number][],
      highway: segment.highway,
      oneway: !backward.has(String(segment.wayId)),
      ...(segment.ref ? { ref: segment.ref } : {}),
    });
  }
  return ways;
}

/** Live situations of the feed: a withdrawn or expired one is tombstoned, not deleted. */
export async function liveSituationIds(sql: postgres.Sql, source: string): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM conditions.situation
     WHERE source_id = ${source} AND tombstoned_at IS NULL ORDER BY id`;
  return rows.map((r) => r.id);
}

export async function storedSituation(sql: postgres.Sql, id: string) {
  const [row] = await sql<
    {
      content_hash: string;
      revision: number;
      tombstone_reason: string | null;
      record: Record<string, unknown>;
    }[]
  >`SELECT content_hash, revision, tombstone_reason, record FROM conditions.situation
     WHERE id = ${id}`;
  return row;
}
