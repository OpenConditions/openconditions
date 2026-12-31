/**
 * The periodic upkeep of each pinned peer: what its actor document
 * advertises, verified against its pin and negotiated (its records are
 * admitted against it), and the webhook subscription this instance keeps
 * there when it asks the peer to push. A peer whose actor document offers no
 * webhook is not asked; when the document could not be read this round, it is
 * asked all the same, and answers for itself.
 */
import {
  actorCapabilities,
  type EnsureSubscriptionOutcome,
  ensurePeerSubscription,
  loadSigningKey,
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
  /** The webhook subscription, for a peer this instance subscribes to. */
  subscription?: EnsureSubscriptionOutcome;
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
  const inboxUrl = `${actor.baseUrl}/peer/inbox`;
  const results: PeerUpkeep[] = [];
  for (const peer of peers.forExchange("pinned")) {
    const capabilities = await refreshPeerCapabilities(sql, peer, {
      local,
      fetchImpl: opts.fetchImpl,
      now: opts.now,
      learned: peers.learned(peer.instanceId),
    }).catch((err: unknown) => ({ ok: false as const, reason: String(err) }));
    const result: PeerUpkeep = { peer: peer.instanceId, capabilities };
    if (peer.subscribe !== undefined) {
      const signingKey = await loadSigningKey(sql, settings.secretsKey, opts.now);
      result.subscription =
        capabilities.ok && !capabilities.deliveryModes.includes("webhook")
          ? { ok: false, reason: "the peer does not offer webhook delivery" }
          : signingKey === undefined
            ? { ok: false, reason: "this instance has no active signing key" }
            : await ensurePeerSubscription(
                peer,
                {
                  filter: peer.subscribe.filter,
                  priorityOnly: peer.subscribe.priorityOnly ?? false,
                  inboxUrl,
                },
                { signingKey, fetchImpl: opts.fetchImpl, now: opts.now },
              );
    }
    results.push(result);
  }
  await peers.reload(sql);
  return results;
}
