/**
 * The authenticated peer-subscription surface: CRUD over
 * `/peer/subscriptions` plus the SSE live channel `/peer/stream`. Every request
 * is RFC-9421-signed by the caller's actor (T2), the `peerId` is derived from
 * the pinned `keyid` (T1 peers registry), and a peer may only see/modify its
 * OWN subscriptions.
 *
 * Push (webhook/sse) is a LATENCY optimization over the pull contract. The SSE
 * stream carries the outbox's composite `(txid, seq)` cursor as every event's
 * id, and never stores how far it got: server-sent events have no
 * acknowledgement, so it cannot know what arrived. The client holds the
 * cursor. A reconnect names the last one it saw (`after`, or the
 * `Last-Event-ID` an EventSource sends) and resumes after it; without one
 * the stream starts at the subscription's stored cursor. The first event
 * states the journal's epoch and where the stream starts, so the client keeps
 * the epoch with the cursor as a pull subscriber does.
 */

import { createManagedScheduler } from "@openconditions/core/server";
import {
  type CreateSubscriptionInput,
  createSubscription,
  decodeOutboxCursor,
  deleteSubscription,
  encodeOutboxCursor,
  type FederationSubscription,
  getSubscription,
  type InboxHosts,
  listSubscriptions,
  OUTBOX_CURSOR_START,
  type OutboxEntry,
  publicationPermit,
  readCursorStanding,
  readOutbox,
  reserveDelivery,
  SubscriptionConflictError,
  SubscriptionValidationError,
  type UpdateSubscriptionInput,
  updateSubscription,
  validateSubscriptionShape,
} from "@openconditions/federation";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { JournalStreams } from "./journal-streams.js";
import { outboxFloorIso } from "./outbox-window.js";
import {
  type MeteredPeerRouteContext,
  requirePeer,
  requirePeerIdentity,
  respondIfBlocked,
  withinRate,
} from "./peer-request.js";
import { formatGap, SseStreamPump } from "./stream-pump.js";
import { warnWithheld } from "./withheld.js";

const SUBSCRIPTIONS_PATH = "/peer/subscriptions";
const STREAM_PATH = "/peer/stream";

/** The stream's query: the subscription, and optionally the cursor to resume after. */
interface StreamQuery {
  subscriptionId?: string;
  after?: string;
}

/** How often the SSE channel re-polls the outbox for new entries + heartbeats. */
const STREAM_POLL_MS = 3_000;

/** The most entries one SSE tick serialises, so a slow peer never makes a single
 *  poll build an unbounded page (capped at the outbox max page size). */
const STREAM_TICK_LIMIT = 500;

export interface SubscriptionRouteContext extends MeteredPeerRouteContext {
  /** The places and pages of every open stream. */
  streams: JournalStreams;
  /** Tier-2 window override in seconds (see outboxWindowForTier). */
  governanceWindowSec?: number;
  /** Private hosts this instance may reach (OPENCONDITIONS_EGRESS_ALLOWED_HOSTS): a
   *  peer's webhook inbox may be on its own one. */
  allowedHosts?: ReadonlySet<string>;
}

/** Where `peerId`'s webhook inbox may sit among the private hosts: on its own. */
function inboxHostsOf(ctx: SubscriptionRouteContext, peerId: string): InboxHosts | undefined {
  if (ctx.allowedHosts === undefined) return undefined;
  const actorUrl = ctx.peers.find(peerId)?.actorUrl;
  return { allowedHosts: ctx.allowedHosts, ...(actorUrl !== undefined ? { actorUrl } : {}) };
}

/** Parses the request's buffered body as JSON, or 400s. Returns undefined on failure. */
function parseJsonBody(reply: FastifyReply, body: Buffer): Record<string, unknown> | undefined {
  if (body.byteLength === 0) return {};
  try {
    const value = JSON.parse(body.toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      void reply.status(400).send({ error: "request body must be a JSON object" });
      return undefined;
    }
    return value as Record<string, unknown>;
  } catch {
    void reply.status(400).send({ error: "request body is not valid JSON" });
    return undefined;
  }
}

/**
 * Answers a create or update the subscription rules refuse: 422 for a
 * filter or target that is not allowed, 409 naming the subscription the peer
 * already holds for the target. False for any other error.
 */
function sendRefusal(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof SubscriptionConflictError) {
    void reply.status(409).send({ error: err.message, existingId: err.existingId });
    return true;
  }
  if (err instanceof SubscriptionValidationError) {
    void reply.status(422).send({
      error: err.message,
      code: err.code,
      ...(err.recommended !== undefined ? { recommended: err.recommended } : {}),
    });
    return true;
  }
  return false;
}

export function registerSubscriptionRoutes(
  app: FastifyInstance,
  ctx: SubscriptionRouteContext,
): void {
  app.post(SUBSCRIPTIONS_PATH, async (req, reply) => {
    const body = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
    const peerId = await requirePeer(ctx, req, reply, body);
    if (peerId === null) return reply;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;
    if (!(await withinRate(ctx, peerId, "control", reply))) return reply;

    const parsed = parseJsonBody(reply, body);
    if (parsed === undefined) return reply;

    try {
      const subscription = await createSubscription(
        ctx.sql,
        peerId,
        parsed as CreateSubscriptionInput,
        ctx.now(),
        inboxHostsOf(ctx, peerId),
      );
      return reply.status(201).send(subscription);
    } catch (err) {
      if (sendRefusal(reply, err)) return reply;
      throw err;
    }
  });

  app.get(SUBSCRIPTIONS_PATH, async (req, reply) => {
    const peerId = await requirePeer(ctx, req, reply);
    if (peerId === null) return reply;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;
    if (!(await withinRate(ctx, peerId, "control", reply))) return reply;
    const subscriptions = await listSubscriptions(ctx.sql, peerId, ctx.now());
    return reply.send({ subscriptions });
  });

  app.get<{ Params: { id: string } }>(`${SUBSCRIPTIONS_PATH}/:id`, async (req, reply) => {
    const peerId = await requirePeer(ctx, req, reply);
    if (peerId === null) return reply;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;
    if (!(await withinRate(ctx, peerId, "control", reply))) return reply;
    const owned = await loadOwned(ctx, req.params.id, peerId, reply);
    if (owned === null) return reply;
    return reply.send(owned);
  });

  app.patch<{ Params: { id: string } }>(`${SUBSCRIPTIONS_PATH}/:id`, async (req, reply) => {
    const body = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
    const peerId = await requirePeer(ctx, req, reply, body);
    if (peerId === null) return reply;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;
    if (!(await withinRate(ctx, peerId, "control", reply))) return reply;
    const parsed = parseJsonBody(reply, body);
    if (parsed === undefined) return reply;
    const owned = await loadOwned(ctx, req.params.id, peerId, reply);
    if (owned === null) return reply;

    try {
      const updated = await updateSubscription(
        ctx.sql,
        owned,
        parsed as UpdateSubscriptionInput,
        ctx.now(),
        inboxHostsOf(ctx, peerId),
      );
      return reply.send(updated);
    } catch (err) {
      if (sendRefusal(reply, err)) return reply;
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>(`${SUBSCRIPTIONS_PATH}/:id`, async (req, reply) => {
    const peerId = await requirePeer(ctx, req, reply);
    if (peerId === null) return reply;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;
    if (!(await withinRate(ctx, peerId, "control", reply))) return reply;
    const owned = await loadOwned(ctx, req.params.id, peerId, reply);
    if (owned === null) return reply;
    await deleteSubscription(ctx.sql, owned.id);
    return reply.status(204).send();
  });

  app.get<{ Querystring: StreamQuery }>(STREAM_PATH, async (req, reply) => {
    const auth = await requirePeerIdentity(ctx, req, reply);
    if (auth === null) return reply;
    const { peerId, keyId } = auth;
    if (await respondIfBlocked(ctx.sql, peerId, reply)) return reply;
    if (!(await withinRate(ctx, peerId, "control", reply))) return reply;

    const subscriptionId = req.query.subscriptionId;
    if (subscriptionId === undefined || subscriptionId.length === 0) {
      return reply.status(400).send({ error: "subscriptionId query parameter is required" });
    }
    // The cursor the client resumes after: `after` (part of the signed target
    // URI), else the Last-Event-ID an EventSource sends when it reconnects.
    const resumeAfter = req.query.after ?? req.headers["last-event-id"];
    if (
      resumeAfter !== undefined &&
      (typeof resumeAfter !== "string" || decodeOutboxCursor(resumeAfter) === null)
    ) {
      return reply.status(400).send({ error: 'the cursor must be a "<txid>.<seq>" cursor' });
    }
    const subscription = await loadOwned(ctx, subscriptionId, peerId, reply);
    if (subscription === null) return reply;

    // A pull subscription may be unbounded. Reuse its filter only if it also
    // passes the push rules. A webhook's inbox URL is irrelevant to SSE.
    const filter = subscription.filter;
    try {
      validateSubscriptionShape({
        filter,
        deliveryMode: "sse",
        inboxUrl: null,
        priorityOnly: subscription.priorityOnly,
      });
    } catch (err) {
      if (sendRefusal(reply, err)) return reply;
      throw err;
    }
    // The push-channel restriction (priority entries only) when priorityOnly, so
    // the SSE cursor advances over the priority subsequence exactly like webhook.
    const priorityOnly = subscription.priorityOnly;
    // The tier CEILING is uniform across the journal channels: the SSE
    // snapshot + live loop are floored to the requesting peer's tier window
    // (from the PINNED record, never a client field), exactly like /peer/outbox. The minCreatedAt floor is the effective start-cursor
    // clamp — even from a stored cursor of 0.0, an entry older than the window is
    // never scanned, so a Tier-0 peer cannot replay pre-24h history over SSE.
    const tier = ctx.peers.find(peerId)?.trustTier ?? 0;

    // A cursor ahead of the journal belongs to a history the database no
    // longer has: the stream starts from the beginning and says so, and the
    // client resets its cursor as a pull subscriber would.
    const requested = resumeAfter ?? subscription.cursor;
    const leave = ctx.streams.enter(peerId);
    if (leave === undefined) {
      return reply
        .status(503)
        .header("Retry-After", "60")
        .send({ error: "as many event streams are open as may be; close one or retry later" });
    }
    const streamScheduler = createManagedScheduler();
    let pump: SseStreamPump | undefined;
    let closed = false;
    const isDisconnected = () =>
      closed || req.raw.destroyed || reply.raw.destroyed || reply.raw.writableEnded;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      leave();
      pump?.stop();
      streamScheduler.close();
    };
    req.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);

    if (isDisconnected()) {
      cleanup();
      reply.hijack();
      return reply;
    }

    let standing: Awaited<ReturnType<typeof readCursorStanding>>;
    try {
      standing = await readCursorStanding(ctx.sql, requested);
    } catch (err) {
      cleanup();
      throw err;
    }
    if (isDisconnected()) {
      cleanup();
      reply.hijack();
      return reply;
    }
    const start = standing.cursorAhead ? encodeOutboxCursor(OUTBOX_CURSOR_START) : requested;

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const journal = {
      epoch: standing.epoch,
      cursor: start,
      ...(standing.cursorAhead ? { cursorAhead: true } : {}),
    };
    reply.raw.write(`event: journal\ndata: ${JSON.stringify(journal)}\n\n`);

    const formatEntry = (entry: OutboxEntry) => {
      const id = encodeOutboxCursor({ txid: entry.txid, seq: entry.seq });
      return `event: record\nid: ${id}\ndata: ${JSON.stringify({ cursor: id, entry })}\n\n`;
    };
    const activePump = new SseStreamPump(
      {
        readPage: async (after) => {
          const { valid, ...offer } = await publicationPermit(ctx.sql, () =>
            ctx.peers.find(peerId),
          );
          const reader = { peerId, tier, after, resetXid: offer.resetXid };
          const read = await ctx.streams.read(reader, async () => {
            const page = await readOutbox(ctx.sql, {
              ...offer,
              after,
              filter,
              ...(priorityOnly ? { priorityOnly } : {}),
              minCreatedAt: outboxFloorIso(tier, ctx.now(), ctx.governanceWindowSec),
              partOf: `${ctx.baseUrl}${STREAM_PATH}`,
              limit: STREAM_TICK_LIMIT,
              now: ctx.now(),
            });
            warnWithheld(page.withheld);
            return page;
          });
          if (isDisconnected()) {
            cleanup();
            return read;
          }
          // Reserve the bounded page before writing even its first frame.
          // A disconnect or pause can leave part of that reservation unused.
          if (read) {
            const bytes = read.orderedItems.reduce(
              (sum, entry) => sum + Buffer.byteLength(formatEntry(entry)),
              read.gap ? Buffer.byteLength(formatGap(read.highWaterMark, read.gap)) : 0,
            );
            if (!(await reserveDelivery(ctx.sql, bytes))) {
              cleanup();
              reply.raw.end();
              return undefined;
            }
          }
          // Recheck after the scan, including on drain. Every PATCH bumps the
          // revision. Stop the pump before it can write a stale page, leaving
          // the client to resume under the new filter from its last event id.
          const [current, permitted] = await Promise.all([
            getSubscription(ctx.sql, subscription.id, ctx.now()),
            valid(),
          ]);
          const peer = ctx.peers.find(peerId);
          if (isDisconnected()) {
            cleanup();
          } else if (
            !permitted ||
            current?.peerId !== peerId ||
            current.revision !== subscription.revision ||
            Date.parse(current.expiresAt) <= Date.parse(ctx.now()) ||
            peer?.trustTier !== tier ||
            !peer.pinnedKeys.includes(keyId)
          ) {
            cleanup();
            reply.raw.end();
          }
          return read;
        },
        writer: {
          write: (frame) => reply.raw.write(frame),
          onceDrain: (listener) => reply.raw.once("drain", listener),
        },
        formatEntry,
        onError: (err) => req.log.error(err, "[peer/stream] poll failed"),
      },
      start,
    );
    pump = activePump;

    if (isDisconnected()) {
      cleanup();
      return reply;
    }

    await activePump.tick(); // initial snapshot from the start cursor
    if (isDisconnected()) {
      cleanup();
      return reply;
    }

    streamScheduler.every("poll", STREAM_POLL_MS, () => activePump.tick(), {
      onError: (err) => req.log.error(err, "[peer/stream] poll failed"),
    });
    // The heartbeat stands down while paused or while the socket already needs a
    // drain, so an idle journal + a stalled peer cannot buffer pings unboundedly
    // (the exact backpressure class the pump guards for data frames).
    streamScheduler.every(
      "heartbeat",
      STREAM_POLL_MS,
      () => {
        if (isDisconnected()) {
          cleanup();
          return;
        }
        if (!activePump.isPaused && !reply.raw.writableNeedDrain) {
          reply.raw.write(`: ping ${activePump.currentCursor}\n\n`);
        }
      },
      {
        onError: (err) => req.log.error(err, "[peer/stream] heartbeat failed"),
      },
    );
    return reply;
  });
}

/** Loads a subscription and enforces ownership: 404 if missing or its lease
 *  ran out, 403 if it belongs to another peer. Returns null (after sending)
 *  on either. */
async function loadOwned(
  ctx: SubscriptionRouteContext,
  id: string,
  peerId: string,
  reply: FastifyReply,
): Promise<FederationSubscription | null> {
  const subscription = await getSubscription(ctx.sql, id, ctx.now());
  if (subscription === null) {
    await reply.status(404).send({ error: "subscription not found" });
    return null;
  }
  if (subscription.peerId !== peerId) {
    await reply.status(403).send({ error: "subscription belongs to another peer" });
    return null;
  }
  return subscription;
}
