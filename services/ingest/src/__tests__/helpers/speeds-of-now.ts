import type postgres from "postgres";

/**
 * Makes the stored road speeds those of a refresh completed just now, as the
 * outputs take them to be current by the database's clock. Returns when, in
 * Unix milliseconds.
 */
export async function speedsOfNow(sql: postgres.Sql): Promise<number> {
  await sql`INSERT INTO conditions.road_graph_state
    (generation, status, regions, highway_classes, pbf_provenance, imported_at, activated_at)
    VALUES ('test-graph','ready','[]','[]','[]',now(),now()) ON CONFLICT DO NOTHING`;
  await sql`UPDATE conditions.segment_speed SET expires_at = now() + interval '15 minutes'`;
  const [row] = await sql<{ at: Date }[]>`
    INSERT INTO conditions.segment_speed_publication (published_at, travel_times_ready, graph_generation)
    SELECT date_trunc('milliseconds', now()), false, generation FROM conditions.road_graph_state WHERE singleton
    ON CONFLICT (singleton) DO UPDATE SET published_at = excluded.published_at, graph_generation=excluded.graph_generation
    RETURNING published_at AS at`;
  return (row as { at: Date }).at.getTime();
}
