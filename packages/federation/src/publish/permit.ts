import { readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { isPeerBlocked } from "../peer-blocklist.js";
import type { PeerRecord } from "../peers.js";
import { loadPublishedSources, type PublishedSource } from "./grants.js";

/** Only changes to what may leave invalidate an event page. An ordinary poll can proceed. */
const standing = (source: PublishedSource) =>
  JSON.stringify([source.epoch, source.rightsDigest, source.own, source.open, source.rebuilding]);

/**
 * Remember an offer before any of its pages can leave, including a delivery
 * whose acknowledgement is lost. Removing a source puts one reset in the
 * peer's journal order. Every cursor crosses it independently. A widening
 * leaves an outstanding reset in place. Ordinary reads only look it up.
 */
async function journalReset(sql: postgres.Sql, audience: string, offered?: string[]) {
  const sources = offered ?? null;
  const [same] = await sql<{ xid: string | null }[]>`
    SELECT reset_xid::text AS xid FROM conditions.federation_journal_offer
     WHERE audience = ${audience} AND sources IS NOT DISTINCT FROM ${sources}::text[]`;
  if (same) return same.xid;
  const [changed] = await sql<{ xid: string | null }[]>`
    INSERT INTO conditions.federation_journal_offer AS held (audience, sources)
    VALUES (${audience}, ${sources}::text[])
    ON CONFLICT (audience) DO UPDATE SET sources = excluded.sources,
      reset_xid = CASE WHEN excluded.sources IS NOT NULL AND
        (held.sources IS NULL OR NOT held.sources <@ excluded.sources)
        THEN pg_current_xact_id() ELSE held.reset_xid END
    RETURNING reset_xid::text AS xid`;
  return changed?.xid;
}

/** Freeze the peer's terms before a scan. Check again after signing or waiting for the writer. */
export async function publicationPermit(
  sql: postgres.Sql,
  peer?: () => PeerRecord | undefined,
  channel: "journal" | "pull" = "journal",
) {
  const snapshot = peer?.();
  const terms = (p: PeerRecord | undefined) =>
    p &&
    JSON.stringify([
      p.instanceId,
      p.actorUrl,
      p.trustTier,
      p.pinnedKeys,
      p.offer,
      p.mtlsRequired,
      p.mtlsFingerprints,
    ]);
  const issued = terms(snapshot);
  const observed = new Map<string, string>();
  const { restrictedRevision } = await readInstanceRevision(sql);
  // Only whole sources can travel through the journal. Product grants carry
  // their own withdrawal decisions and never change a journal cursor.
  const offeredSources =
    snapshot?.offer === undefined ? undefined : [...new Set(snapshot.offer.sources ?? [])].sort();
  const resetXid =
    snapshot && channel === "journal"
      ? await journalReset(sql, snapshot.instanceId, offeredSources)
      : undefined;
  return {
    ...(offeredSources === undefined ? {} : { offeredSources }),
    ...(resetXid ? { resetXid } : {}),
    observeSource(source: PublishedSource) {
      observed.set(source.id, standing(source));
    },
    async valid() {
      if (peer !== undefined && (!snapshot || (await isPeerBlocked(sql, snapshot.instanceId))))
        return false;
      if (observed.size) {
        const current = await loadPublishedSources(sql, [...observed.keys()]);
        for (const [id, before] of observed) {
          const source = current.get(id);
          if (!source || standing(source) !== before) return false;
        }
      }
      const latest = await readInstanceRevision(sql);
      return latest.restrictedRevision === restrictedRevision && terms(peer?.()) === issued;
    },
  };
}
