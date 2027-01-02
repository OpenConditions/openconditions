import type postgres from "postgres";
import type { FederationSettings } from "./config.js";

/**
 * Notes what this service was started with, its public actor and its peers, so
 * that a setup export can name whom the instance exchanges with. The environment stays
 * what decides; the note is never read back here.
 */
export async function noteSettings(
  sql: postgres.Sql,
  { actor, peers }: Extract<FederationSettings, { enabled: true }>,
): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_settings (id, actor, peers)
    VALUES (1, ${sql.json(actor as never)}, ${sql.json(peers as never)})
    ON CONFLICT (id) DO UPDATE SET actor = excluded.actor, peers = excluded.peers,
      noted_at = now()`;
}
