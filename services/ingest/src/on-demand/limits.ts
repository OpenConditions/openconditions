import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { dataRoles } from "../pipeline/run.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** The upstream requests one cell of an on-demand source costs: one per URL of each data endpoint. */
export function requestsPerCell(feed: CatalogFeed): number {
  return dataRoles(feed).reduce(
    (n, role) => n + Math.max(1, feed.endpoints[role]?.urls?.length ?? 1),
    0,
  );
}

/** How many days' counts a source keeps: enough that a clock set ahead by mistake pushes none of today's out. */
const DAYS_KEPT = 14;

/**
 * Takes the requests one cell costs ({@link requestsPerCell}) from an
 * on-demand source's quota, or answers undefined when its limits leave fewer:
 * `requestLimits` counts upstream requests. `perMinute` is a token bucket that
 * refills that many tokens per 60 s and holds at most that many; `perDay` caps
 * what was asked on one UTC day. Both go by the database's clock, whatever the
 * caller's says: set back, it refills nothing and finds the count of the day it is
 * again. An absent limit does not limit. The quota lives in
 * `conditions.on_demand_quota`, so a restart does not reset it, and the take is
 * one atomic statement: two readers, in one process or several, never spend the
 * same token. A refused take changes nothing; the bucket refills from the last take.
 */
export async function takeCellTokens(
  sql: Sql,
  feed: CatalogFeed,
  n = requestsPerCell(feed),
): Promise<{ day: string | null } | undefined> {
  const perMinute = feed.requestLimits?.perMinute ?? null;
  const perDay = feed.requestLimits?.perDay ?? null;
  if (perMinute === null && perDay === null) return { day: null };
  // Last refilled by a clock that was ahead: it refills from now on, also where this take is refused.
  await sql`
    UPDATE conditions.on_demand_quota SET refilled_at = clock_timestamp()
     WHERE source_id = ${feed.id} AND refilled_at > clock_timestamp()`;
  const today = sql`to_char(EXCLUDED.refilled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
  // The tokens the bucket holds now, before this take.
  const refilled = sql`LEAST(${perMinute}::float8, q.tokens::float8
    + GREATEST(0, extract(epoch FROM EXCLUDED.refilled_at - q.refilled_at)::float8)
      * ${perMinute}::float8 / 60)`;
  const counted = sql`COALESCE((q.days ->> ${today})::int, 0)`;
  const [paid] = await sql<{ day: string }[]>`
    INSERT INTO conditions.on_demand_quota AS q (source_id, tokens, refilled_at, days)
    SELECT ${feed.id}, COALESCE(${perMinute}::float8 - ${n}, 0), c.now,
           jsonb_build_object(to_char(c.now AT TIME ZONE 'UTC', 'YYYY-MM-DD'), ${n}::int)
      FROM (SELECT clock_timestamp() AS now) c
     WHERE (${perMinute}::float8 IS NULL OR ${perMinute}::float8 >= ${n})
       AND (${perDay}::int IS NULL OR ${perDay}::int >= ${n})
    ON CONFLICT (source_id) DO UPDATE SET
      tokens = COALESCE(${refilled} - ${n}, 0),
      refilled_at = EXCLUDED.refilled_at,
      days = (SELECT jsonb_object_agg(d.key, d.value)
                FROM (SELECT key, value
                        FROM jsonb_each(q.days || jsonb_build_object(${today}, ${counted} + ${n}))
                       ORDER BY key DESC LIMIT ${DAYS_KEPT}) d)
    WHERE (${perMinute}::float8 IS NULL OR ${refilled} >= ${n} - 1e-6)
      AND (${perDay}::int IS NULL OR ${counted} + ${n} <= ${perDay}::int)
    RETURNING to_char(refilled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`;
  return paid;
}
