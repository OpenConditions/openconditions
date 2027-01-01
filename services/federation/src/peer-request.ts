/**
 * Shared request-authentication helper for the authenticated peer surface
 * (subscriptions, SSE stream, inbox): RFC-9421 verification via the pinned
 * peers registry, with the signed `@target-uri` reconstructed from the
 * instance's CONFIGURED baseUrl (not the request Host), so a peer signs the
 * logical actor URL and the check is independent of proxies/loopback sockets.
 */
import type { BlockList } from "node:net";
import type { TLSSocket } from "node:tls";
import { isTrustedProxy } from "@openconditions/core/server";
import {
  authenticatePeerRequest,
  checkMtls,
  FEDERATION_REASON_HEADER,
  type FederationFailureReason,
  federationFailureHeaders,
  isEmptyInputFingerprint,
  isPeerBlocked,
  type MtlsContext,
  type NonceStore,
  type PeerAuthResult,
  type RateKind,
  type RateLimiter,
  recordPeerFailure,
} from "@openconditions/federation";
import type { FastifyReply, FastifyRequest } from "fastify";
import type postgres from "postgres";
import type { PeerBook } from "./peer-book.js";

export interface PeerRequestContext {
  /** The pinned peers, as they are trusted now. */
  peers: PeerBook;
  /** The instance's configured base URL — the authority the signed target-uri uses. */
  baseUrl: string;
  /** Per-peer replay cache shared across the authenticated routes. */
  nonceStore: NonceStore;
  /**
   * Called when authentication fails, BEFORE the 401 is sent. `peerId` is set
   * only when the signature named a pinned peer's key (a replay or a
   * bad-signature under a pinned keyid) so the caller can attribute the failure
   * to that peer's HEALTH — never its event truth. A thrown/rejected hook is
   * swallowed: health accounting must never turn a 401 into a 500.
   */
  onAuthFailure?: (reason: FederationFailureReason, peerId: string | null) => void | Promise<void>;
  /**
   * Resolves the request's TLS client-certificate context for the optional
   * per-peer mTLS gate. Defaults to reading the verified client cert off the
   * request socket ({@link socketMtlsContext}); tests inject a resolver to
   * simulate a socket cert context under `app.inject`.
   */
  mtlsContextFor?: (req: FastifyRequest) => MtlsContext | undefined;
}

/** Common route inputs. The inbox alone adds a failure hook when verifying. */
export interface PeerRouteContext
  extends Pick<PeerRequestContext, "peers" | "baseUrl" | "nonceStore" | "mtlsContextFor"> {
  sql: postgres.Sql;
  /** Injectable clock (ISO 8601). */
  now: () => string;
}

export interface MeteredPeerRouteContext extends PeerRouteContext {
  rateLimiter: RateLimiter;
}

/**
 * Reads the TLS layer's client-certificate verdict off the request socket for
 * the mTLS gate. Returns undefined for a plain (non-TLS) socket — a request to
 * a `mtlsRequired` peer over such a socket then fails the gate. When TLS
 * terminates at a fronting proxy rather than this process, an operator supplies
 * a resolver ({@link PeerRequestContext.mtlsContextFor}) that reads the proxy's
 * verified-client-cert headers instead.
 */
function socketMtlsContext(req: FastifyRequest): MtlsContext | undefined {
  const socket = req.socket as Partial<TLSSocket>;
  if (typeof socket.getPeerCertificate !== "function") return undefined;
  const cert = socket.getPeerCertificate();
  const fingerprint = cert?.fingerprint256 || cert?.fingerprint || undefined;
  return {
    authorized: socket.authorized === true,
    ...(fingerprint ? { fingerprint } : {}),
  };
}

/**
 * Reads the client-certificate verdict a TLS-terminating proxy passes on: a
 * fingerprint in `header` is a certificate the proxy verified, its absence
 * none, and a header sent twice none either. So is the SHA-256 of empty
 * input, which Caddy puts in the header for a connection without a client
 * certificate. Sound only where the proxy
 * verifies the certificate, sets the header itself whatever the client sent,
 * and is the only way to reach the service; the peer's signature is required
 * all the same. With `proxies`, the header counts only on a connection from
 * one of their addresses.
 */
export function proxyMtlsContext(header: string, proxies?: BlockList) {
  return (req: FastifyRequest): MtlsContext | undefined => {
    if (proxies !== undefined && !isTrustedProxy(proxies, req.socket.remoteAddress)) {
      return undefined;
    }
    const value = req.headers[header];
    if (typeof value !== "string" || value.includes(",")) return undefined;
    const fingerprint = value.trim();
    if (fingerprint === "" || isEmptyInputFingerprint(fingerprint)) return undefined;
    return { authorized: true, fingerprint };
  };
}

/**
 * Enforces the operator federation block list. When `peerId` is blocked, sends a
 * 403 and returns true (the route returns immediately). A block is a TRANSPORT
 * control — it stops future requests and never re-judges the peer's already-
 * received events. Never called for an anonymous (null) caller.
 */
export async function respondIfBlocked(
  sql: postgres.Sql,
  peerId: string,
  reply: FastifyReply,
): Promise<boolean> {
  if (await isPeerBlocked(sql, peerId)) {
    await reply.status(403).send({ error: "peer is blocked", reason: "blocked" });
    return true;
  }
  return false;
}

/** Counts a request of a peer against its budget of `kind`; false when it was refused for it. */
export async function withinRate(
  ctx: MeteredPeerRouteContext,
  peerId: string,
  kind: RateKind,
  reply: FastifyReply,
): Promise<boolean> {
  const tier = ctx.peers.find(peerId)?.trustTier ?? 0;
  const rate = ctx.rateLimiter.check(peerId, kind, tier, 1, Date.parse(ctx.now()));
  if (rate.ok) return true;
  await recordPeerFailure(ctx.sql, peerId, "rate", ctx.now());
  await reply
    .status(429)
    .header("Retry-After", String(rate.retryAfterSec ?? 60))
    .header(FEDERATION_REASON_HEADER, "rate-limited")
    .send({ error: `${kind} rate limit exceeded`, retryAfterSec: rate.retryAfterSec });
  return false;
}

export function headerStrings(headers: NodeJS.Dict<string | string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

/** Authenticates the request; on failure sends the 401 and returns null. The
 *  caller returns immediately when this yields null. */
export async function requirePeer(
  ctx: PeerRequestContext,
  req: FastifyRequest,
  reply: FastifyReply,
  body?: Uint8Array,
): Promise<string | null> {
  return (await requirePeerIdentity(ctx, req, reply, body))?.peerId ?? null;
}

/** Keep the verified key id for long-lived requests that must recheck the pin. */
export async function requirePeerIdentity(
  ctx: PeerRequestContext,
  req: FastifyRequest,
  reply: FastifyReply,
  body?: Uint8Array,
): Promise<Extract<PeerAuthResult, { ok: true }> | null> {
  const auth = await authenticatePeerRequest(
    { peers: ctx.peers.all(), nonceStore: ctx.nonceStore },
    {
      method: req.method,
      url: `${ctx.baseUrl}${req.url}`,
      headers: headerStrings(req.headers),
      ...(body !== undefined && body.byteLength > 0 ? { body } : {}),
    },
  );
  // The registry can expire while the signature is being verified.
  const peer = auth.ok ? ctx.peers.find(auth.peerId) : undefined;
  if (!auth.ok || !peer?.pinnedKeys.includes(auth.keyId)) {
    const reason = auth.ok ? "unknown-key" : auth.reason;
    if (ctx.onAuthFailure !== undefined) {
      try {
        await ctx.onAuthFailure(reason, auth.ok ? null : (auth.peerId ?? null));
      } catch {
        // Health accounting is best-effort; never let it fail the request.
      }
    }
    await reply.status(401).headers(federationFailureHeaders(reason)).send({
      error: "federation request authentication failed",
      reason,
    });
    return null;
  }

  // Optional per-peer mTLS gate, ADDITIVE under the (now-verified) signature: a
  // `mtlsRequired` peer must ALSO present a TLS-verified client cert. A
  // non-mTLS peer is unaffected. The gate runs only after the signature check
  // passes, so mTLS never substitutes for signing.
  const cert = ctx.mtlsContextFor !== undefined ? ctx.mtlsContextFor(req) : socketMtlsContext(req);
  const mtls = checkMtls(peer, cert);
  if (!mtls.ok) {
    await reply
      .status(403)
      .headers(mtls.reason !== undefined ? { [FEDERATION_REASON_HEADER]: mtls.reason } : {})
      .send({ error: "mutual TLS required for this peer", reason: mtls.reason });
    return null;
  }
  return auth;
}

/**
 * Optionally authenticates a request. An UNSIGNED request yields
 * `{ peerId: null }` (anonymous — the caller applies the public/Tier-0 policy);
 * a validly-signed pinned peer yields its `peerId`; a present-but-INVALID
 * signature is a hard 401 (returns `{ rejected: true }` after sending, so a
 * peer that clearly intended to authenticate is never silently downgraded).
 */
export async function optionalPeer(
  ctx: PeerRequestContext,
  req: FastifyRequest,
  reply: FastifyReply,
  body?: Uint8Array,
): Promise<{ peerId: string | null; rejected: boolean }> {
  const signed =
    req.headers["signature"] !== undefined || req.headers["signature-input"] !== undefined;
  if (!signed) return { peerId: null, rejected: false };
  const peerId = await requirePeer(ctx, req, reply, body);
  if (peerId === null) return { peerId: null, rejected: true };
  return { peerId, rejected: false };
}
