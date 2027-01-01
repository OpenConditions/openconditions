/**
 * The periodic upkeep of each pinned peer: what its actor document
 * advertises, verified against its pin and negotiated. Its records are
 * admitted against it.
 */
import {
  actorCapabilities,
  type PeerVersions,
  refreshPeerCapabilities,
} from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import type { FederationSettings } from "./config.js";
import type { PeerBook } from "./peer-book.js";

export interface PeerUpkeep {
  peer: string;
  capabilities: PeerVersions;
}

/**
 * Refreshes every pinned peer once; one peer's failure never stops the
 * others. The keys a peer was seen to rotate to are trusted from then on.
 */
export async function refreshPeers(
  sql: postgres.Sql,
  settings: FederationSettings,
  peers: PeerBook,
  opts: { fetchImpl: typeof fetch; now: string },
): Promise<PeerUpkeep[]> {
  if (!settings.enabled) return [];
  const actor = settings.actor;
  const local = actorCapabilities(actor.capabilities, schemaVersions(productionRegistry()));
  const results: PeerUpkeep[] = [];
  for (const peer of peers.forExchange("pinned")) {
    const capabilities = await refreshPeerCapabilities(sql, peer, {
      local,
      fetchImpl: opts.fetchImpl,
      now: opts.now,
      learned: peers.learned(peer.instanceId),
    }).catch((err: unknown) => ({ ok: false as const, reason: String(err) }));
    results.push({ peer: peer.instanceId, capabilities });
  }
  await peers.reload(sql);
  return results;
}
