import { randomUUID } from "node:crypto";
import { OSM_WAY_VERSION } from "@openconditions/road-network";
import { isLockTimeout } from "@openconditions/storage";
import type postgres from "postgres";
import { loadHighwayClasses } from "./highway-classes.js";
import { loadOsmRegions, osmRegionImportFingerprint } from "./osm-import.js";

type Sql = postgres.Sql;

/** Queues the binding of every live road situation at its current revision. */
async function enqueueLiveSituations(tx: postgres.TransactionSql): Promise<void> {
  await tx`
    INSERT INTO conditions.binding_queue
      (record_class, record_id, effect_id, record_revision, attempts, next_attempt_at, updated_at)
    SELECT 'situation', s.id, '', s.revision, 0, now(), now()
      FROM conditions.situation s
     WHERE s.tombstoned_at IS NULL AND s.domain = 'roads'
    ON CONFLICT (record_class, record_id, effect_id) DO UPDATE SET
      record_revision = excluded.record_revision, attempts = 0,
      next_attempt_at = excluded.next_attempt_at, last_error = NULL,
      updated_at = excluded.updated_at`;
}

/**
 * Attempts of a graph-wide binding transaction that Postgres ends as a
 * deadlock victim, or that waits past lock_timeout for a binding being written.
 */
const GRAPH_WIDE_ATTEMPTS = 5;

/**
 * Runs a transaction over the binding work of every live situation. Feed
 * polls queue their own situations' work and the binder writes bindings
 * meanwhile, each in an order of its own. Postgres breaks such a cycle by
 * ending one of the transactions, and the maintenance pool ends a long wait
 * on one of their rows; this one is idempotent and runs again.
 */
async function graphWide(
  sql: Sql,
  work: (tx: postgres.TransactionSql) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql.begin(work);
      return;
    } catch (err) {
      const again = (err as { code?: string }).code === "40P01" || isLockTimeout(err);
      if (!again || attempt === GRAPH_WIDE_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/** Makes old bindings ineligible before any mutable graph table changes. */
export async function beginRoadGraphRebuild(sql: Sql): Promise<void> {
  await graphWide(sql, async (tx) => {
    await tx`UPDATE conditions.road_graph_state SET status='rebuilding', profile_generation=NULL WHERE singleton`;
    await tx`UPDATE conditions.record_binding SET status='obsolete'`;
    await enqueueLiveSituations(tx);
  });
}

/** Records the identity and exact configured provenance of a completed spine build. */
export async function activateRoadGraph(
  sql: Sql,
  deps: { now: () => string; env?: NodeJS.ProcessEnv; generation?: string },
): Promise<string> {
  const regions = loadOsmRegions(deps.env ?? process.env);
  if (regions.length === 0)
    throw new Error("road graph preflight: SEGMENT_REGIONS is not configured");
  const expectedImports = regions.map((region) => ({
    id: region.id,
    config_hash: osmRegionImportFingerprint(region, deps.env ?? process.env),
  }));
  const missing = await sql<{ id: string }[]>`
    SELECT configured.id
    FROM jsonb_to_recordset(${sql.json(expectedImports)}::jsonb) AS configured(id text, config_hash text)
    WHERE NOT EXISTS (
      SELECT 1 FROM conditions.osm_road road
      WHERE road.region = configured.id AND road.import_config_hash = configured.config_hash
    )`;
  if (missing.length > 0) {
    throw new Error(
      `road graph preflight: missing current configured imports: ${missing.map((r) => r.id).join(", ")}`,
    );
  }
  // The builder also visits retained rows outside current coverage. They must
  // not regain graph authority with ways read under another version.
  const unread = await sql<{ region: string }[]>`
    SELECT DISTINCT region FROM conditions.osm_road
    WHERE import_provenance->>'way_version' IS DISTINCT FROM ${String(OSM_WAY_VERSION)}
    ORDER BY region`;
  if (unread.length > 0) {
    throw new Error(
      `road graph preflight: imports of another way version: ${unread.map((row) => row.region).join(", ")}; reacquire retained regions or explicitly retire obsolete coverage`,
    );
  }
  const [importedRow] = await sql<{ imported_at: Date | string | null }[]>`
    SELECT max(imported_at) AS imported_at FROM conditions.osm_road`;
  const imported_at = importedRow?.imported_at;
  if (imported_at == null) throw new Error("road graph preflight: no successful OSM import");

  const highwayClasses = [
    ...new Set(
      regions.flatMap(
        (region) => region.highwayClasses ?? loadHighwayClasses(deps.env ?? process.env),
      ),
    ),
  ];
  const pbfProvenance = regions.flatMap((region) =>
    (region.pbfUrls ?? []).map((url) => ({ region_id: region.id, url })),
  );
  const generation = deps.generation ?? randomUUID();
  const activatedAt = deps.now();
  await graphWide(sql, async (tx) => {
    await tx`
      INSERT INTO conditions.road_graph_state
        (singleton, generation, status, regions, highway_classes, pbf_provenance, imported_at, activated_at)
      VALUES (true, ${generation}, 'ready', ${tx.json(regions as unknown as postgres.JSONValue)}, ${tx.json(highwayClasses)},
              ${tx.json(pbfProvenance)}, ${imported_at}, ${activatedAt})
      ON CONFLICT (singleton) DO UPDATE SET
        generation = excluded.generation, status = 'ready', profile_generation = NULL,
        regions = excluded.regions,
        highway_classes = excluded.highway_classes,
        pbf_provenance = excluded.pbf_provenance,
        imported_at = excluded.imported_at,
        activated_at = excluded.activated_at`;
    await tx`
      UPDATE conditions.record_binding
      SET status = 'obsolete'
      WHERE graph_generation IS DISTINCT FROM ${generation}`;
    await enqueueLiveSituations(tx);
  });
  return generation;
}
