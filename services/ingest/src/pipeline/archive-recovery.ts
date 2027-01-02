import type postgres from "postgres";

/** One feed that never comes back keeps the others' archives waiting no longer than this. */
const ARCHIVE_WAIT_DAYS = 7;

export type ArchiveReadiness = "waiting" | "partial" | "ready";

/** Which feeds the instance has read in full since this restore, in the caller's snapshot. */
export async function archiveRecovery(sql: postgres.Sql | postgres.TransactionSql) {
  const [row] = await sql<{ state: ArchiveReadiness; restored: string; confirmed: string[] }[]>`
    WITH fresh AS (SELECT source FROM conditions.accepted_after_restore())
    SELECT extract(epoch FROM r.restored_at)::text AS restored,
           ARRAY(SELECT source FROM fresh) AS confirmed,
           CASE
             WHEN conditions.instance_is_held() THEN 'waiting'
             WHEN NOT EXISTS (
               SELECT 1 FROM conditions.source_approval a
                 JOIN conditions.source s ON s.id = a.source_id AND s.access_mode = 'bulk'
                WHERE a.review IS NOT NULL AND (a.blocked IS NULL OR a.blocked = 'recovering')
                  AND NOT EXISTS (SELECT 1 FROM fresh WHERE fresh.source = a.source_id)
             ) THEN 'ready'
             WHEN r.resumed_at <= now() - make_interval(days => ${ARCHIVE_WAIT_DAYS}) THEN 'partial'
             ELSE 'waiting'
           END AS state
      FROM conditions.instance_recovery r`;
  return (
    row && {
      restored: row.restored,
      state: row.state,
      partial: row.state === "partial",
      confirmed: new Set(row.confirmed),
    }
  );
}
