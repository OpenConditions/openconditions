/**
 * What a peer pulls from this instance under its grants: the grants
 * themselves, checks of what it last read, erasures, pages of what holds now
 * and pages of ordered events. Every route is a signed POST whose body is a
 * message of the contract, answered by a signed message of it, a refusal
 * included: a peer acts on a refusal, so it has to be this instance's word.
 *
 * Pages cost the most and wait their turn; the small requests never do. They
 * have a budget of their own, and pages are never let take the last database
 * connection, so a denial or an erasure is learned of however much is being
 * read.
 */
import {
  type Answered,
  ChecksRequest,
  ControlsRequest,
  CurrentRequest,
  EventsRequest,
  FEDERATION_REASON_HEADER,
  GrantsRequest,
  MESSAGE_MAX_BYTES,
  type OfferTerms,
  type PeerRatePolicy,
  type PeerRecord,
  PROTOCOL_VERSION,
  ProductsRequest,
  type PublisherContext,
  type RateKind,
  readChecks,
  readControls,
  readCurrentPage,
  readEvents,
  readProducts,
  recordPeerFailure,
  requestGrants,
} from "@openconditions/federation";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { outboxWindowForTier } from "./outbox-window.js";
import { requirePeer, respondIfBlocked } from "./peer-request.js";
import { type SignedReadContext, sendSigned } from "./signed-read.js";
import { warnWithheld } from "./withheld.js";

export const PULL_ROUTES = {
  products: "/peer/products",
  grants: "/peer/grants",
  checks: "/peer/checks",
  controls: "/peer/controls",
  current: "/peer/current",
  events: "/peer/events",
} as const;

/** Pages of one peer waiting for their turn before the next is asked to come back. */
const MAX_WAITING_PAGES = 4;

/**
 * Whose page is made next. So many are made at once, one of them for any one
 * peer, and the peers waiting take turns: whoever asks for many at once waits
 * for itself and for nobody longer than one page.
 */
export class PageLane {
  readonly #running = new Set<string>();
  /** By peer, the one whose turn is next first. */
  readonly #waiting = new Map<string, (() => void)[]>();

  constructor(
    readonly atOnce: number,
    readonly maxWaiting = MAX_WAITING_PAGES,
  ) {}

  /**
   * Runs `make` in the peer's turn; undefined when too many of its own wait
   * already, or when whoever asked is `gone` before its turn came.
   */
  async run<T>(peerId: string, make: () => Promise<T>, gone?: AbortSignal): Promise<T | undefined> {
    if (this.#running.size >= this.atOnce || this.#running.has(peerId)) {
      const queue = this.#waiting.get(peerId) ?? [];
      if (queue.length >= this.maxWaiting) return undefined;
      const wanted = await new Promise<boolean>((resolve) => {
        const start = () => resolve(true);
        queue.push(start);
        this.#waiting.set(peerId, queue);
        gone?.addEventListener("abort", () => {
          const place = queue.indexOf(start);
          // Its turn came: every answer's connection closes in the end.
          if (place === -1) return;
          queue.splice(place, 1);
          if (queue.length === 0) this.#waiting.delete(peerId);
          resolve(false);
        });
      });
      if (!wanted) return undefined;
    } else {
      this.#running.add(peerId);
    }
    try {
      return await make();
    } finally {
      this.#running.delete(peerId);
      this.#next();
    }
  }

  /** Starts what may start now, and puts a peer that had its turn behind the others. */
  #next(): void {
    for (const [peerId, queue] of [...this.#waiting]) {
      if (this.#running.size >= this.atOnce) return;
      if (this.#running.has(peerId)) continue;
      const start = queue.shift();
      this.#waiting.delete(peerId);
      if (queue.length > 0) this.#waiting.set(peerId, queue);
      this.#running.add(peerId);
      start?.();
    }
  }
}

export interface PullRouteContext extends SignedReadContext {
  publisher: PublisherContext;
  lane: PageLane;
}

/** What this instance offers a peer it knows: its sources as configured, its events as far as its tier. */
export function offerOf(
  peer: PeerRecord | undefined,
  budget?: PeerRatePolicy,
): OfferTerms | undefined {
  return peer === undefined
    ? undefined
    : {
        ...peer.offer,
        eventWindowSec: outboxWindowForTier(peer.trustTier).maxAgeSec,
        ...(budget === undefined ? {} : { budget: { pages: budget.read, walks: budget.walk } }),
      };
}

type Schema<T> = {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

export function registerPullRoutes(app: FastifyInstance, ctx: PullRouteContext): void {
  /** Counts a request against a peer's budget of `kind`; false when it was refused for it. */
  async function withinRate(peer: PeerRecord, kind: RateKind, reply: FastifyReply) {
    const rate = ctx.rateLimiter.check(
      peer.instanceId,
      kind,
      peer.trustTier,
      1,
      Date.parse(ctx.now()),
    );
    if (rate.ok) return true;
    await recordPeerFailure(ctx.sql, peer.instanceId, "rate", ctx.now());
    await reply
      .status(429)
      .header("Retry-After", String(rate.retryAfterSec ?? 60))
      .header(FEDERATION_REASON_HEADER, "rate-limited")
      .send({ error: `${kind} rate limit exceeded`, retryAfterSec: rate.retryAfterSec });
    return false;
  }

  /**
   * The peer a message is from, once it passed the gates, and the message;
   * null when an answer was sent. A signed request counts against `kind`
   * whatever it says, and against `alsoCosts` for what it asks.
   */
  async function admit<T extends { origin: string; audience: string }>(
    req: FastifyRequest,
    reply: FastifyReply,
    schema: Schema<T>,
    kind: RateKind,
    alsoCosts?: (message: T) => RateKind | undefined,
  ): Promise<{ peer: PeerRecord; message: T } | null> {
    const body = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
    const peerId = await requirePeer(ctx, req, reply, body);
    if (peerId === null) return null;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return null;
    const peer = ctx.peers.find(peerId);
    if (peer === undefined) {
      await reply.status(401).send({ error: "authenticated peer is not in the registry" });
      return null;
    }
    if (!(await withinRate(peer, kind, reply))) return null;
    let value: unknown;
    try {
      value = JSON.parse(body.toString("utf8"));
    } catch {
      await reply.status(400).send({ error: "request body is not valid JSON" });
      return null;
    }
    const protocol = (value as { protocol?: unknown } | null)?.protocol;
    if (protocol !== PROTOCOL_VERSION) {
      await reply.status(400).send({ error: `this instance speaks protocol ${PROTOCOL_VERSION}` });
      return null;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      await reply.status(400).send({
        error: `${issue?.path.map(String).join(".") ?? ""}: ${issue?.message ?? "invalid"}`,
      });
      return null;
    }
    const message = parsed.data;
    if (message.audience !== peerId || message.origin !== ctx.publisher.origin) {
      await reply.status(403).send({ error: "the message is between two other instances" });
      return null;
    }
    const costs = alsoCosts?.(message);
    if (costs !== undefined && !(await withinRate(peer, costs, reply))) return null;
    return { peer, message };
  }

  /** Sends what a grant answered: its message, or its refusal as a conflict with what the peer holds. */
  const send = (req: FastifyRequest, reply: FastifyReply, answered: Answered<unknown>) =>
    answered.ok
      ? sendSigned(ctx, req, reply, 200, answered.value)
      : sendSigned(ctx, req, reply, 409, answered.refusal);

  /** Makes a page in its turn, or asks the peer to come back. */
  async function inTurn(
    req: FastifyRequest,
    reply: FastifyReply,
    peer: PeerRecord,
    make: () => Promise<Answered<unknown>>,
  ) {
    const hungUp = new AbortController();
    reply.raw.once("close", () => hungUp.abort());
    const answered = await ctx.lane.run(peer.instanceId, make, hungUp.signal);
    if (answered === undefined) {
      return reply
        .status(503)
        .header("Retry-After", "5")
        .send({ error: "too many of your pages are waiting; retry later" });
    }
    return send(req, reply, answered);
  }

  const route = { bodyLimit: MESSAGE_MAX_BYTES };

  app.post(PULL_ROUTES.products, route, async (req, reply) => {
    const asked = await admit(req, reply, ProductsRequest, "control");
    if (asked === null) return reply;
    return sendSigned(
      ctx,
      req,
      reply,
      200,
      await readProducts(ctx.publisher, asked.peer.instanceId, asked.message.after),
    );
  });

  app.post(PULL_ROUTES.grants, route, async (req, reply) => {
    const asked = await admit(req, reply, GrantsRequest, "control");
    if (asked === null) return reply;
    return sendSigned(
      ctx,
      req,
      reply,
      200,
      await requestGrants(ctx.publisher, asked.peer.instanceId, asked.message.selections),
    );
  });

  app.post(PULL_ROUTES.checks, route, async (req, reply) => {
    const asked = await admit(req, reply, ChecksRequest, "control");
    if (asked === null) return reply;
    return sendSigned(
      ctx,
      req,
      reply,
      200,
      await readChecks(ctx.publisher, asked.peer.instanceId, asked.message),
    );
  });

  app.post(PULL_ROUTES.controls, route, async (req, reply) => {
    const asked = await admit(req, reply, ControlsRequest, "control");
    if (asked === null) return reply;
    return send(
      req,
      reply,
      await readControls(ctx.publisher, asked.peer.instanceId, asked.message),
    );
  });

  app.post(PULL_ROUTES.current, route, async (req, reply) => {
    // A walk of everything is what a peer that lost its place costs, and has a budget of its own.
    const asked = await admit(req, reply, CurrentRequest, "read", (m) =>
      m.page === 1 && m.base === undefined ? "walk" : undefined,
    );
    if (asked === null) return reply;
    return inTurn(req, reply, asked.peer, async () => {
      const read = await readCurrentPage(ctx.publisher, asked.peer.instanceId, asked.message);
      if (!read.ok) return read;
      warnWithheld(read.value.withheld);
      return { ok: true, value: read.value.page };
    });
  });

  app.post(PULL_ROUTES.events, route, async (req, reply) => {
    const asked = await admit(req, reply, EventsRequest, "read");
    if (asked === null) return reply;
    return inTurn(req, reply, asked.peer, () =>
      readEvents(ctx.publisher, asked.peer.instanceId, asked.message),
    );
  });
}
