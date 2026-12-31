import type postgres from "postgres";

/** A source whose last accepted success finished at `at`, for a suite that polls nothing. Test-only. */
export const succeededAt = (
  sql: postgres.Sql,
  source: string,
  at: string | Date,
  { cadenceSec = 300, freshnessWindowSec = 900 } = {},
) => sql`
  INSERT INTO conditions.source_status
    (source, last_success_at, accepted_finished_at, accepted_cadence_sec,
     accepted_slowest_cadence_sec, accepted_freshness_window_sec)
  VALUES (${source}, ${at}, ${at}, ${cadenceSec}, ${cadenceSec}, ${freshnessWindowSec})
  ON CONFLICT (source) DO UPDATE SET last_success_at = excluded.last_success_at,
    accepted_finished_at = excluded.accepted_finished_at`;
