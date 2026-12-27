import {
  FEDERATION_JSON,
  FEDERATION_REASON_HEADER,
  type InstanceKey,
  type PeerRecord,
  recordPeerFailure,
  signMessage,
} from "@openconditions/federation";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  headerStrings,
  type MeteredPeerRouteContext,
  requirePeer,
  respondIfBlocked,
} from "./peer-request.js";

export interface SignedReadContext extends MeteredPeerRouteContext {
  /** Loads the newest active signing key, rotating when needed. */
  signingKey: () => Promise<InstanceKey>;
}

/**
 * The peer a request is from, once it passed the gates and its journal-read
 * budget; null when an answer was sent.
 */
export async function admitRead(
  ctx: MeteredPeerRouteContext,
  req: FastifyRequest,
  reply: FastifyReply,
  operation: "backfill" | "journal read",
  body?: Buffer,
): Promise<PeerRecord | null> {
  const peerId = await requirePeer(ctx, req, reply, body);
  if (peerId === null) return null;
  if (await respondIfBlocked(ctx.sql, peerId, reply)) return null;
  const peer = ctx.peers.find(peerId);
  if (peer === undefined) {
    await reply.status(401).send({ error: "authenticated peer is not in the registry" });
    return null;
  }
  const rate = ctx.rateLimiter.check(peerId, "backfill", peer.trustTier, 1, Date.parse(ctx.now()));
  if (!rate.ok) {
    await recordPeerFailure(ctx.sql, peerId, "rate", ctx.now());
    await reply
      .status(429)
      .header("Retry-After", String(rate.retryAfterSec ?? 60))
      .header(FEDERATION_REASON_HEADER, "rate-limited")
      .send({ error: `${operation} rate limit exceeded`, retryAfterSec: rate.retryAfterSec });
    return null;
  }
  return peer;
}

/** Sends `page` signed and bound to the request it answers. */
export async function sendSignedRead(
  ctx: SignedReadContext,
  req: FastifyRequest,
  reply: FastifyReply,
  page: unknown,
) {
  const key = await ctx.signingKey();
  const body = Buffer.from(JSON.stringify(page));
  const answered = {
    method: req.method,
    url: `${ctx.baseUrl}${req.url}`,
    headers: headerStrings(req.headers),
  };
  const signed = await signMessage({
    ...answered,
    headers: { "content-type": FEDERATION_JSON },
    body,
    keyId: key.keyId,
    privateKey: key.privateKey,
    isResponse: true,
    status: 200,
    request: answered,
  });
  return reply.status(200).headers(signed.headers).send(body);
}
