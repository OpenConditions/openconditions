import {
  clientAddressKey,
  createManagedScheduler,
  type ManagedScheduler,
} from "@openconditions/core/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { costOf } from "./api/bounds.js";
import { scopeOf } from "./api/scope.js";

/**
 * In-memory token-bucket rate limiter for the public emitter feeds. Ported from
 * the OpenMapX API limiter: each client key gets a bucket of `max` tokens that
 * refills linearly over `windowMs`; a request costs one token, and an empty
 * bucket yields HTTP 429 + `Retry-After`. Buckets live in this process only —
 * fine for a single ingest instance; a multi-replica deployment behind a shared
 * cache would swap the store, but the feeds are cheap reads and one instance is
 * the norm.
 */
interface Bucket {
  tokens: number;
  lastRefill: number;
}

export interface RateLimiterOptions {
  /** Bucket capacity = burst size + steady requests per window. */
  max: number;
  /** Window over which a full `max` tokens regenerate, in milliseconds. */
  windowMs: number;
  /** Client key; default {@link clientKey}. */
  keyFn?: (req: FastifyRequest) => string;
  /** Injectable clock — defaults to Date.now (tests pass a controllable one). */
  now?: () => number;
}

/**
 * Who a request counts for: the address that connected, or the client a proxy
 * the operator named forwards it for ({@link createTrustProxy}). Everything a
 * client may only do so much of goes by this one key.
 */
export const clientKey = (req: FastifyRequest): string => clientAddressKey(req.ip);

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly keyFn: (req: FastifyRequest) => string;
  private readonly now: () => number;
  private readonly cleanupScheduler?: ManagedScheduler;

  constructor(opts: RateLimiterOptions) {
    this.max = opts.max;
    this.windowMs = opts.windowMs;
    this.keyFn = opts.keyFn ?? clientKey;
    this.now = opts.now ?? Date.now;
    // Only sweep stale buckets under the real clock; tests inject `now` and
    // drive time manually, so they neither need nor want a background timer.
    if (opts.now === undefined) {
      this.cleanupScheduler = createManagedScheduler();
      this.cleanupScheduler.every("rate-limit-cleanup", 5 * 60_000, () => this.cleanup(), {
        unref: true,
      });
    }
  }

  /** Token-bucket decision for one key; a request that costs more than there ever is takes it all. */
  consume(key: string, cost = 1): { allowed: boolean; retryAfterSec: number } {
    const needed = Math.min(cost, this.max);
    const bucket = this.filled(key);
    if (bucket.tokens < needed) {
      const missing = needed - bucket.tokens;
      const retryAfterSec = Math.ceil(((missing / this.max) * this.windowMs) / 1000);
      return { allowed: false, retryAfterSec: Math.max(1, retryAfterSec) };
    }
    bucket.tokens -= needed;
    return { allowed: true, retryAfterSec: 0 };
  }

  /** Takes what a request turned out to cost, if need be from what is still to come: at most a window's worth. */
  charge(key: string, cost: number): void {
    const bucket = this.filled(key);
    bucket.tokens = Math.max(-this.max, bucket.tokens - cost);
  }

  private filled(key: string): Bucket {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.max, lastRefill: now };
      this.buckets.set(key, bucket);
    }
    const elapsed = now - bucket.lastRefill;
    bucket.tokens = Math.min(this.max, bucket.tokens + (elapsed / this.windowMs) * this.max);
    bucket.lastRefill = now;
    return bucket;
  }

  /** Fastify `onRequest`/`preHandler` hook applying the limit, keyed per client. */
  hook() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
      const cost = costOf(req.routeOptions?.url, req.query);
      const { allowed, retryAfterSec } = this.consume(this.keyFn(req), cost);
      if (!allowed) {
        reply.header("Retry-After", String(retryAfterSec));
        return reply.status(429).send({ error: "Too many requests", retryAfter: retryAfterSec });
      }
      return undefined;
    };
  }

  private cleanup(): void {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      // A debt of a window and a full bucket after it: nothing is forgiven by forgetting.
      if (now - bucket.lastRefill > this.windowMs * 2) this.buckets.delete(key);
    }
  }

  /** Stops the cleanup timer + drops all buckets (for graceful shutdown/tests). */
  destroy(): void {
    this.cleanupScheduler?.close();
    this.buckets.clear();
  }
}

/** How often a forwarding header nobody vouches for is said to be ignored. */
const FORWARDED_WARNING_MS = 10 * 60_000;

/**
 * Applies `limiter` to every request but the health probe (`/status`) and the
 * operator's. A loopback peer is limited like any other: a proxy on the same host
 * connects from there. Register it after `registerScope`, whose hook decides the
 * scope this one reads.
 */
export function registerRateLimit(app: FastifyInstance, limiter: RateLimiter): void {
  const rateLimit = limiter.hook();
  let warnedAt = Number.NEGATIVE_INFINITY;
  app.addHook("onRequest", async (req, reply) => {
    const ignored =
      req.headers["x-forwarded-for"] !== undefined && req.ip === req.socket.remoteAddress;
    if (ignored && Date.now() - warnedAt >= FORWARDED_WARNING_MS) {
      warnedAt = Date.now();
      // Without the address: a client can send the header itself.
      req.log.warn(
        "an X-Forwarded-For was ignored, since TRUST_PROXY_CIDRS does not name who sent it: if that is your reverse proxy, name it, or all clients behind it share one limit",
      );
    }
    if (req.url === "/status" || req.url.startsWith("/status?")) return;
    if (scopeOf(req) === "operator") return;
    return rateLimit(req, reply);
  });
}
