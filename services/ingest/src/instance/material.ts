import type postgres from "postgres";

/** What this instance keeps of a held feed, and what would show it again. */
export interface RetainedMaterial {
  features: number;
  situations: number;
  offers: number;
  readings: number;
  rawFiles: number;
  /** Fused readings the source contributes to. */
  fused: number;
  /** Peers subscribed to records of this instance. */
  subscriptions: number;
}

export async function retainedMaterial(sql: postgres.Sql, id: string): Promise<RetainedMaterial> {
  const [row] = await sql<RetainedMaterial[]>`
    SELECT
      (SELECT count(*)::int FROM conditions.feature WHERE source_id = ${id}) AS features,
      (SELECT count(*)::int FROM conditions.situation WHERE source_id = ${id}) AS situations,
      (SELECT count(*)::int FROM conditions.offer WHERE source_id = ${id}) AS offers,
      (SELECT count(*)::int FROM conditions.observation_latest WHERE source_id = ${id}) AS readings,
      (SELECT count(*)::int FROM conditions.raw_payload
        WHERE source_id = ${id} AND evicted_at IS NULL) AS "rawFiles",
      (SELECT count(*)::int FROM conditions.observation_latest
        WHERE fused_sources @> ARRAY[${id}]::text[]) AS fused,
      (SELECT count(*)::int FROM conditions.federation_subscription
        WHERE expires_at > now()) AS subscriptions`;
  if (row === undefined) throw new Error(`no counts for ${id}`);
  return row;
}
