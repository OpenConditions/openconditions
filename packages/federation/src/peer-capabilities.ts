/**
 * What a pinned peer runs. Its actor document advertises the schema versions
 * of its registry; this instance fetches that document, verifies it against
 * the peer's pin, negotiates (a peer with no common protocol, wire format
 * or kernel major shares nothing), and keeps the advertised versions and the
 * protocol version negotiated in `conditions.federation_peer_capabilities`. Admitting the peer's records
 * reads them: a record of a schema the two do not share at one major is
 * skipped, and a newer minor's fields are dropped. The delivery modes the
 * peer offers are handed back with each refresh, so the subscriber asks it
 * only for one of them.
 */

import { boundedJson } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { type ActorDocument, FEDERATION_JSON } from "./actor.js";
import { type NegotiableCapabilities, negotiateCapabilities } from "./capabilities.js";
import { chainedActorKeys, type KeyAnchors, storeLearnedKeys, trustedKeys } from "./peer-keys.js";
import { type PeerRecord, verifyActorAgainstPin } from "./peers.js";

type Sql = postgres.Sql;

export type PeerVersions =
  | {
      ok: true;
      schemaVersions: string[];
      /** The protocol version the two negotiated, which says which routes the peer serves. */
      protocolVersion: string;
      /**
       * The delivery modes the peer offers, so this instance asks it for no
       * other. Read from the document each time, not stored.
       */
      deliveryModes: string[];
      /** The served keys that chain to the peer's pins, with their anchors ({@link chainedActorKeys}). */
      keys: KeyAnchors;
    }
  | { ok: false; reason: string };

/**
 * The schema versions a fetched actor document advertises, once it is the
 * pinned peer's own document and the two instances can federate at all. The
 * document must serve a key that chains to one `peer` (as configured) pins,
 * directly or through its `learned` keys.
 */
export async function peerVersionsFromActor(
  actor: unknown,
  peer: PeerRecord,
  local: NegotiableCapabilities,
  learned?: KeyAnchors,
): Promise<PeerVersions> {
  if (actor === null || typeof actor !== "object") {
    return { ok: false, reason: "the actor document is not an object" };
  }
  const document = actor as ActorDocument;
  const keys = await chainedActorKeys(document, peer.instanceId, trustedKeys(peer, learned));
  const pin = verifyActorAgainstPin(document, {
    ...peer,
    pinnedKeys: keys.size > 0 ? [...keys.keys()] : peer.pinnedKeys,
  });
  if (!pin.ok) return { ok: false, reason: pin.reason ?? "the actor document fails its pin" };
  const capabilities = document.capabilities as NegotiableCapabilities | undefined;
  if (!Array.isArray(capabilities?.schemaVersions)) {
    return { ok: false, reason: "the actor document advertises no schema versions" };
  }
  let protocolVersion: string;
  try {
    ({ protocolVersion } = negotiateCapabilities(local, capabilities));
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  const deliveryModes = Array.isArray(capabilities.deliveryModes)
    ? capabilities.deliveryModes.filter((mode): mode is string => typeof mode === "string")
    : [];
  return {
    ok: true,
    schemaVersions: [...capabilities.schemaVersions],
    protocolVersion,
    deliveryModes,
    keys,
  };
}

/** Keeps a peer's advertised schema versions and the protocol version negotiated with it. */
export async function storePeerVersions(
  sql: Sql,
  peerInstanceId: string,
  schemaVersions: readonly string[],
  now: string,
  protocolVersion: string | null = null,
): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_peer_capabilities
      (peer_instance_id, schema_versions, fetched_at, protocol_version)
    VALUES (${peerInstanceId}, ${schemaVersions as string[]}, ${now}, ${protocolVersion})
    ON CONFLICT (peer_instance_id) DO UPDATE SET
      schema_versions = EXCLUDED.schema_versions,
      fetched_at = EXCLUDED.fetched_at,
      protocol_version = EXCLUDED.protocol_version`;
}

/** The protocol version negotiated with a peer when last verified; undefined when none is recorded. */
export async function loadPeerProtocolVersion(
  sql: Sql,
  peerInstanceId: string,
): Promise<string | undefined> {
  const [row] = await sql<{ protocol_version: string | null }[]>`
    SELECT protocol_version FROM conditions.federation_peer_capabilities
    WHERE peer_instance_id = ${peerInstanceId}`;
  return row?.protocol_version ?? undefined;
}

/** The schema versions a peer advertised when last verified; undefined before that. */
export async function loadPeerVersions(
  sql: Sql,
  peerInstanceId: string,
): Promise<string[] | undefined> {
  const [row] = await sql<{ schema_versions: string[] }[]>`
    SELECT schema_versions FROM conditions.federation_peer_capabilities
    WHERE peer_instance_id = ${peerInstanceId}`;
  return row?.schema_versions;
}

/**
 * Fetches a peer's actor document, verifies and negotiates it, and keeps
 * what it advertises and the keys beyond `peer`'s configured pins that it
 * serves chained to them (`federation_peer_key`). A document that fails
 * leaves both as they were, so a peer's brief outage never stops its records
 * landing.
 */
export async function refreshPeerCapabilities(
  sql: Sql,
  peer: PeerRecord,
  opts: {
    local: NegotiableCapabilities;
    fetchImpl: typeof fetch;
    now: string;
    /** The keys learned of the peer so far. */
    learned?: KeyAnchors;
  },
): Promise<PeerVersions> {
  let actor: unknown;
  try {
    const res = await opts.fetchImpl(peer.actorUrl, {
      headers: { accept: FEDERATION_JSON },
    });
    if (!res.ok) return { ok: false, reason: `the actor document answered ${res.status}` };
    actor = await boundedJson(res);
  } catch (err) {
    return { ok: false, reason: `the actor document could not be fetched: ${String(err)}` };
  }
  const versions = await peerVersionsFromActor(actor, peer, opts.local, opts.learned);
  if (versions.ok) {
    await storePeerVersions(
      sql,
      peer.instanceId,
      versions.schemaVersions,
      opts.now,
      versions.protocolVersion,
    );
    const learned = [...versions.keys].filter(([keyId]) => !peer.pinnedKeys.includes(keyId));
    await storeLearnedKeys(sql, peer.instanceId, new Map(learned), opts.now);
  }
  return versions;
}
