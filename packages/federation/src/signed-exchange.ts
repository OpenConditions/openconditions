/**
 * Asking a peer: every request is RFC-9421-signed with this instance's key,
 * which the peer verifies against its pin of this instance, and the answer is
 * verified against the pin of the peer and the request it answers.
 */
import { ACTOR_WELL_KNOWN_PATH, FEDERATION_JSON } from "./actor.js";
import {
  type AnsweredRequest,
  type NonceStore,
  signMessage,
  verifyMessage,
} from "./http-signature.js";
import type { InstanceKey } from "./keys.js";
import { rawEd25519FromMultibase } from "./multibase.js";
import type { PeerRecord } from "./peers.js";

/**
 * The URL of one of a peer's federation routes: its actor document is
 * served at `<base>/.well-known/openconditions/actor.json`, and its pin
 * requires the document's id to be that URL.
 */
export function peerRouteUrl(peer: Pick<PeerRecord, "actorUrl">, path: string): string {
  const base = peer.actorUrl.endsWith(ACTOR_WELL_KNOWN_PATH)
    ? peer.actorUrl.slice(0, -ACTOR_WELL_KNOWN_PATH.length)
    : new URL(peer.actorUrl).origin;
  return `${base}${path}`;
}

/** A signed request sent to a peer: the peer's response and the request as it was sent. */
export interface PeerExchange {
  response: Response;
  /** What the peer's signed response must be bound to ({@link verifyPeerResponse}). */
  request: AnsweredRequest;
}

/** Posts a message to a peer, signed with this instance's key at `now`. */
export async function signedPeerRequest(
  fetchImpl: typeof fetch,
  key: InstanceKey,
  url: string,
  message: unknown,
  now: string,
  signal: AbortSignal,
): Promise<PeerExchange> {
  const method = "POST";
  const body = Buffer.from(JSON.stringify(message));
  const signed = await signMessage({
    method,
    url,
    headers: { "content-type": FEDERATION_JSON },
    body,
    keyId: key.keyId,
    privateKey: key.privateKey,
    created: Math.floor(Date.parse(now) / 1000),
  });
  const response = await fetchImpl(url, { method, headers: signed.headers, body, signal });
  return { response, request: { method, url, headers: signed.headers } };
}

/**
 * Whether a peer's response carries a valid signature under one of the keys
 * pinned for that peer, over the body as received and bound to `request`, the
 * request as this instance sent it.
 */
export async function verifyPeerResponse(
  peer: Pick<PeerRecord, "pinnedKeys">,
  res: { status: number; headers: Headers; body: Uint8Array },
  request: AnsweredRequest,
  nonceStore: NonceStore,
): Promise<boolean> {
  const pins = new Set(peer.pinnedKeys);
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const result = await verifyMessage({
    method: request.method,
    url: request.url,
    status: res.status,
    isResponse: true,
    request,
    headers,
    body: res.body,
    nonceStore,
    resolvePublicKey: async (keyId) => {
      if (!pins.has(keyId)) return null;
      try {
        return await globalThis.crypto.subtle.importKey(
          "raw",
          rawEd25519FromMultibase(keyId) as BufferSource,
          { name: "Ed25519" },
          true,
          ["verify"],
        );
      } catch {
        return null;
      }
    },
  });
  return result.ok;
}
