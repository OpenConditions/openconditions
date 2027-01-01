import { readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { isPeerBlocked } from "../peer-blocklist.js";
import type { PeerRecord } from "../peers.js";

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
  const { restrictedRevision } = await readInstanceRevision(sql);
  return {
    // The fallback journal cannot express a grant's product limits. Only
    // whole sources can travel that way, never an archive of all sources.
    ...(snapshot?.offer === undefined
      ? {}
      : { offeredSources: [...(snapshot.offer.sources ?? [])] }),
    async valid() {
      if (peer !== undefined && (!snapshot || (await isPeerBlocked(sql, snapshot.instanceId))))
        return false;
      const latest = await readInstanceRevision(sql);
      return latest.restrictedRevision === restrictedRevision && terms(peer?.()) === issued;
    },
  };
}
