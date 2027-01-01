import { type RecordExit, recordWithheld, type SourceExit } from "@openconditions/core";
import { FUSED_SOURCE_IDS } from "@openconditions/model";
import type postgres from "postgres";

/** Stored rows of one source, without their contents or any subscriber information. */
export interface RetainedMaterial {
  features: number;
  situations: number;
  offers: number;
  readings: number;
  rawFiles: number;
  /** Fused readings that use a reading or a location from this source. */
  fused: number;
}

export interface Inventory {
  id: string;
  kept: RetainedMaterial;
  /** Separate derived records because their source also has to allow derivation. */
  derived: number;
  onDemand: number;
  derivedOnDemand: number;
}

export interface RetainedImpact {
  kept: RetainedMaterial;
  /** Source policy alone. Record rights, validity and peer grants still apply. */
  before: Record<RecordExit, number>;
  after: Record<RecordExit, number>;
}

/** Count each current record once. Fused outputs and raw files are separate from source records. */
export async function retainedInventory(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
): Promise<Inventory> {
  const [row] = await sql<(RetainedMaterial & Omit<Inventory, "id" | "kept">)[]>`
    WITH records AS (
      SELECT 'feature' AS kind, origin, access_mode FROM conditions.feature
        WHERE source_id = ${id} AND tombstoned_at IS NULL
      UNION ALL
      SELECT 'situation', origin, access_mode FROM conditions.situation
        WHERE source_id = ${id} AND tombstoned_at IS NULL
      UNION ALL
      SELECT 'offer', origin, access_mode FROM conditions.offer
        WHERE source_id = ${id} AND tombstoned_at IS NULL
      UNION ALL
      SELECT 'reading', template #>> '{provenance,origin}', access_mode
        FROM conditions.observation_latest WHERE source_id = ${id}
    )
    SELECT
      count(*) FILTER (WHERE kind = 'feature')::int AS features,
      count(*) FILTER (WHERE kind = 'situation')::int AS situations,
      count(*) FILTER (WHERE kind = 'offer')::int AS offers,
      count(*) FILTER (WHERE kind = 'reading')::int AS readings,
      count(*) FILTER (WHERE origin = 'derived')::int AS derived,
      count(*) FILTER (WHERE access_mode = 'on_demand')::int AS "onDemand",
      count(*) FILTER (WHERE access_mode = 'on_demand' AND origin = 'derived')::int AS "derivedOnDemand",
      (SELECT count(*)::int FROM conditions.raw_payload
        WHERE source_id = ${id} AND evicted_at IS NULL) AS "rawFiles",
      (SELECT count(*)::int FROM conditions.observation_latest
        WHERE source_id = ANY(${[...FUSED_SOURCE_IDS]}::text[])
          AND (fused_sources @> ARRAY[${id}]::text[] OR fused_location_source = ${id})) AS fused
    FROM records`;
  if (!row) throw new Error(`no counts for ${id}`);
  const { derived, onDemand, derivedOnDemand, ...kept } = row;
  return { id, kept, derived, onDemand, derivedOnDemand };
}

export async function retainedMaterial(sql: postgres.Sql, id: string): Promise<RetainedMaterial> {
  return (await retainedInventory(sql, id)).kept;
}

export function retainedImpact(
  { kept, derived, onDemand, derivedOnDemand }: Inventory,
  before: readonly SourceExit[],
  after: readonly SourceExit[],
): RetainedImpact {
  const total = kept.features + kept.situations + kept.offers + kept.readings;
  const counts = (withheld: readonly SourceExit[]) => {
    const allowed = (exit: RecordExit) => {
      if (withheld.includes(exit)) return 0;
      const eligible = exit === "copy" ? total - onDemand : total;
      const products = exit === "copy" ? derived - derivedOnDemand : derived;
      return recordWithheld(withheld, "derived", exit) ? eligible - products : eligible;
    };
    return { read: allowed("read"), share: allowed("share"), copy: allowed("copy") };
  };
  return { kept, before: counts(before), after: counts(after) };
}
