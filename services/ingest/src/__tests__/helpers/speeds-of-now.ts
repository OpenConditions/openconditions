import type postgres from "postgres";

/**
 * Makes the stored road speeds those of a refresh completed just now, as the
 * outputs take them to be current by the database's clock. Returns when, in
 * Unix milliseconds.
 */
export async function speedsOfNow(sql: postgres.Sql): Promise<number> {
  const [row] = await sql<{ at: Date }[]>`
    INSERT INTO conditions.segment_speed_publication (published_at, travel_times_ready)
    VALUES (date_trunc('milliseconds', now()), false)
    ON CONFLICT (singleton) DO UPDATE SET published_at = excluded.published_at
    RETURNING published_at AS at`;
  return (row as { at: Date }).at.getTime();
}
