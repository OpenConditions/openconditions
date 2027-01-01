/**
 * POST /peer/inbox — the signed webhook delivery target and the federation
 * TRUST BOUNDARY's HTTP face. Every request is RFC-9421-signed by the caller's
 * actor (verifyMessage) and the `peerId` is derived from the pinned `keyid`
 * (the peers registry); an unsigned/bad-signature/unpinned request is a 401 on
 * the WHOLE page. Individual events inside an authenticated page are
 * skip-and-report: one malformed or unauthorized event (e.g. a third
 * instance's instanceId) is skipped with a named reason and never blocks the
 * rest.
 *
 * The body is an OrderedCollectionPage of outbox entries, the shape the
 * webhook push sends. Each entry lands under the grants this instance holds of
 * the peer (`landPushedPage`), sooner than the pull would have brought it and
 * with no more say: what no grant covers is dropped. Admission
 * reads the schema versions the peer advertised when its actor document was
 * last verified; until it has been, the page is answered 503 so the peer
 * retries once the instance knows what it runs.
 *
 * Abuse controls here are TRANSPORT ONLY (ADR §8 — peer health ≠ event truth):
 * a blocked peer is refused (403); a per-peer, tier-aware rate limiter refuses
 * overrun (429 + Retry-After) and records the violation against the peer's
 * HEALTH; signature/replay/schema failures are counted against health too.
 * NONE of this re-judges an already-accepted event or feeds evidence/routing.
 */

import {
  DisposalPending,
  FEDERATION_REASON_HEADER,
  type FederationFailureReason,
  landPushedPage,
  loadPeerVersions,
  type PeerHealthFailure,
  PushedPageError,
  recordPeerFailure,
} from "@openconditions/federation";
import type { Registry } from "@openconditions/model";
import type { FastifyInstance } from "fastify";
import { type MeteredPeerRouteContext, requirePeer, respondIfBlocked } from "./peer-request.js";

const INBOX_PATH = "/peer/inbox";

/** How long a peer whose capabilities are not yet known waits before retrying. */
const CAPABILITIES_RETRY_SEC = 60;

export interface InboxRouteContext extends MeteredPeerRouteContext {
  /** The running registry peer records are admitted against. */
  registry: Registry;
  /** This instance's own id. */
  localInstanceId: string;
  /** Why a geometry cannot be right; none when it can. */
  implausible?: (geometry: unknown) => string[];
}

/**
 * Maps a verify-path failure to the peer-HEALTH failure class it counts as, or
 * null when it is not attributable to a peer's integrity (an unpinned key, a
 * plain expiry). TRANSPORT signal only — never event truth.
 */
function healthFailureForReason(reason: FederationFailureReason): PeerHealthFailure | null {
  switch (reason) {
    case "replayed":
      return "replay";
    case "bad-signature":
    case "bad-digest":
    case "ambiguous-signature":
    case "insufficient-coverage":
    case "tag-mismatch":
      return "signature";
    default:
      return null;
  }
}

export function registerInboxRoutes(app: FastifyInstance, ctx: InboxRouteContext): void {
  app.post(INBOX_PATH, async (req, reply) => {
    const body = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
    const peerId = await requirePeer(
      {
        peers: ctx.peers,
        baseUrl: ctx.baseUrl,
        nonceStore: ctx.nonceStore,
        onAuthFailure: async (reason, failedPeerId) => {
          const kind = healthFailureForReason(reason);
          if (kind !== null && failedPeerId !== null) {
            await recordPeerFailure(ctx.sql, failedPeerId, kind, ctx.now());
          }
        },
        ...(ctx.mtlsContextFor !== undefined ? { mtlsContextFor: ctx.mtlsContextFor } : {}),
      },
      req,
      reply,
      body,
    );
    if (peerId === null) return reply;

    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;

    let page: unknown;
    try {
      page = body.byteLength === 0 ? {} : JSON.parse(body.toString("utf8"));
    } catch {
      return reply.status(400).send({ error: "request body is not valid JSON" });
    }
    const items = (page as { orderedItems?: unknown })?.orderedItems;
    if (!Array.isArray(items)) {
      return reply
        .status(400)
        .send({ error: "body must be an OrderedCollectionPage with orderedItems" });
    }

    const rate = ctx.rateLimiter.check(
      peerId,
      "inbox",
      ctx.peers.find(peerId)?.trustTier ?? 0,
      items.length,
      Date.parse(ctx.now()),
    );
    if (!rate.ok) {
      await recordPeerFailure(ctx.sql, peerId, "rate", ctx.now());
      return reply
        .status(429)
        .header("Retry-After", String(rate.retryAfterSec ?? 60))
        .header(FEDERATION_REASON_HEADER, "rate-limited")
        .send({ error: "inbox rate limit exceeded", retryAfterSec: rate.retryAfterSec });
    }

    const peerVersions = await loadPeerVersions(ctx.sql, peerId);
    if (peerVersions === undefined) {
      return reply
        .status(503)
        .header("Retry-After", String(CAPABILITIES_RETRY_SEC))
        .header(FEDERATION_REASON_HEADER, "capabilities-unknown")
        .send({ error: "this instance has not yet verified what the peer runs; retry later" });
    }

    try {
      const result = await landPushedPage(
        {
          sql: ctx.sql,
          registry: ctx.registry,
          localInstanceId: ctx.localInstanceId,
          now: ctx.now,
          peerVersions,
          ...(ctx.implausible === undefined ? {} : { implausible: ctx.implausible }),
        },
        peerId,
        page,
      );
      // A skipped entry is a malformed/unauthorized item inside an authenticated
      // page — a SCHEMA-class health signal, never a truth judgement about the
      // records that DID land.
      if (result.skipped.length > 0) {
        await recordPeerFailure(ctx.sql, peerId, "schema", ctx.now(), result.skipped.length);
      }
      return reply.status(200).send(result);
    } catch (err) {
      if (err instanceof DisposalPending) {
        return reply.status(503).header("Retry-After", "1").send({ error: err.message });
      }
      if (err instanceof PushedPageError) {
        return reply.status(400).send({ error: err.message });
      }
      throw err;
    }
  });
}
