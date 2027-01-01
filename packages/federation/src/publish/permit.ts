import { readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { isPeerBlocked } from "../peer-blocklist.js";
import type { PeerRecord } from "../peers.js";
import { loadPublishedSources, type PublishedSource } from "./grants.js";

/** Only changes to what may leave invalidate an event page. An ordinary poll can proceed. */
const standing = (source: PublishedSource) =>
  JSON.stringify([source.epoch, source.rightsDigest, source.own, source.open, source.rebuilding]);

/** Freeze the peer's terms before a scan. Check again after signing or waiting for the writer. */
export async function publicationPermit(sql: postgres.Sql, peer?: () => PeerRecord | undefined) {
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
  return {
    // The fallback journal cannot express a grant's product limits. Only
    // whole sources can travel that way, never an archive of all sources.
    ...(snapshot?.offer === undefined
      ? {}
      : { offeredSources: [...(snapshot.offer.sources ?? [])] }),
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
