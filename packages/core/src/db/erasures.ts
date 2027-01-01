import { sha256Hex } from "@openconditions/model";
import type postgres from "postgres";

/**
 * How long an erasure keeps its record out: longer than any backup a
 * publisher is expected to come back from, which would publish it again. A
 * fact that still keeps a record out is extended, so it outlives whoever goes
 * on sending the record.
 */
const ERASURE_KEPT_DAYS = 400;

/** How long a grant to a peer lasts unless asked for again. */
export const GRANT_TTL_SEC = 7 * 86_400;

/**
 * How long a peer is still told of erasures under a grant that ended: past the
 * longest window it can read events in, so past what it keeps of them.
 */
export const ENDED_GRANT_TOLD_SEC = 60 * 86_400;

/**
 * How long the journal keeps an erasure: until no grant that stood when the
 * record was erased is answered any more, whenever its holder last asked.
 */
export const ERASURE_TOLD_SEC = GRANT_TTL_SEC + ENDED_GRANT_TOLD_SEC;

/** When a fact recorded or used at `now` runs out. */
export const erasureKeptUntil = (now: string): string =>
  new Date(Date.parse(now) + ERASURE_KEPT_DAYS * 86_400_000).toISOString();

/**
 * Records that a record was erased: by this instance (`peer` empty), which
 * keeps it out whoever sends it, or by the peer it came from, which keeps out
 * only that peer's. Of the record only the digest of its id is kept.
 */
export async function recordErasure(
  db: postgres.Sql | postgres.TransactionSql,
  recordId: string,
  now: string,
  peer = "",
): Promise<void> {
  await db`
    INSERT INTO conditions.federation_tombstone
      (record_id_hash, peer_instance_id, reason, tombstoned_at, expires_at)
    VALUES (${sha256Hex(recordId)}, ${peer}, 'rights_revoked', ${now}, ${erasureKeptUntil(now)})
    ON CONFLICT (record_id_hash, peer_instance_id) DO UPDATE SET
      tombstoned_at = GREATEST(federation_tombstone.tombstoned_at, excluded.tombstoned_at),
      expires_at = GREATEST(federation_tombstone.expires_at, excluded.expires_at)`;
}
