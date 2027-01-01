import type postgres from "postgres";
import type { BeforeBatch } from "../capacity/jobs.js";

/** Read keys once, including any rows this transaction subsequently replaces.
 * The region still commits as a unit. The orphan sweep uses segment keys. */
export async function* graphIds(
  tx: postgres.TransactionSql,
  scope: { region: string } | "orphans",
  beforeBatch?: BeforeBatch,
) {
  if (scope === "orphans") {
    await tx`DECLARE graph_ids NO SCROLL CURSOR FOR
      SELECT s.segment_id AS id FROM conditions.road_segment s
      WHERE NOT EXISTS (SELECT 1 FROM conditions.osm_road r WHERE r.way_id = s.way_id)`;
  } else {
    await tx`DECLARE graph_ids NO SCROLL CURSOR FOR
      SELECT way_id::text AS id FROM conditions.osm_road WHERE region = ${scope.region}`;
  }
  for (;;) {
    const rows = await tx<{ id: string }[]>`FETCH FORWARD 1000 FROM graph_ids`;
    if (!rows.length) break;
    await beforeBatch?.(tx);
    yield rows.map((row) => row.id);
  }
  await tx`CLOSE graph_ids`;
}
