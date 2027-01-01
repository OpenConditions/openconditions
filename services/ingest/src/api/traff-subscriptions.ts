import { randomUUID } from "node:crypto";
import { createManagedScheduler } from "@openconditions/core/server";
import { traffFeedDocument, traffResponse, traffTime } from "@openconditions/publishers";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Lines } from "../client-bounds.js";
import { clientKey } from "../rate-limit.js";
import { answerDeadlineMs, TRAFF_SESSIONS_PER_CLIENT } from "./bounds.js";
import { type ApiContext, parse } from "./route-context.js";
import { scopeOf } from "./scope.js";
import { CompleteFeedTooLargeError, MAX_COMPLETE_FEED_BYTES } from "./traff.js";
import { TraffBusyError, TraffClock } from "./traff-clock.js";
import {
  MAX_HISTORY_BYTES,
  readTraffFeed,
  type TraffHistory,
  type TraffReader,
} from "./traff-feed.js";
import {
  COMAPS_TRAFF_PATH,
  parseTraffRequest,
  TraffDownloadQuery,
  type TraffFilter,
} from "./traff-request.js";

const TIMEOUT_SECONDS = 3600;
const MAX_SESSIONS = 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
/** Projections worked on at once: each reads and renders a whole feed. */
const MAX_PROJECTIONS = 4;
interface Session {
  /** Who it counts for; the operator's count for nobody. */
  client: string | undefined;
  reader: TraffReader;
  filters: TraffFilter[];
  history: TraffHistory;
  expires: number;
  bytes: number;
}

/** One primary owns these ephemeral cursors. No client locations in durable storage. */
export function registerTraffSubscriptions(
  app: FastifyInstance,
  ctx: Pick<ApiContext, "sql" | "now" | "deps">,
): void {
  app.register(async (protocol) => {
    const clock = new TraffClock();
    const sessions = new Map<string, Session>();
    const pending = new Set<string>();
    let reserved = 0;
    let projections = 0;
    const lines = new Lines(1);
    /**
     * Reads and renders a feed in one of the few places for that, of which a client
     * has one at a time and waits for it. The place is free again before anything is
     * written: how fast a client takes its answer in is no matter of the others.
     */
    async function project<T>(
      client: string | undefined,
      reply: FastifyReply,
      work: () => Promise<T>,
    ): Promise<T> {
      const gone = new AbortController();
      const end = () => gone.abort();
      reply.raw.once("close", end);
      const turn = client === undefined ? undefined : await lines.enter(client, gone.signal);
      reply.raw.off("close", end);
      try {
        if (client !== undefined && typeof turn !== "object") throw new TraffBusyError();
        if (projections >= MAX_PROJECTIONS) throw new TraffBusyError();
        projections++;
        try {
          return await work();
        } finally {
          projections--;
        }
      } finally {
        if (typeof turn === "object") turn.leave();
      }
    }
    /** Who a request counts for: the operator's stand for many people. */
    const clientOf = (req: FastifyRequest) =>
      scopeOf(req) === "operator" ? undefined : clientKey(req);
    function prune() {
      const now = ctx.now().getTime();
      clock.prune(traffTime(now));
      for (const [id, session] of sessions) {
        if (!pending.has(id) && session.expires <= now) sessions.delete(id);
      }
    }
    const scheduler = createManagedScheduler();
    scheduler.every("traff-subscription-expiry", 60_000, prune, { unref: true });
    protocol.addHook("onClose", async () => {
      scheduler.close();
      sessions.clear();
    });
    protocol.removeAllContentTypeParsers();
    protocol.addContentTypeParser(
      ["application/xml", "text/xml"],
      { parseAs: "buffer", bodyLimit: MAX_REQUEST_BYTES },
      (_req, body, done) => done(null, body),
    );
    // CoMaps uses one configured URL for downloads and subscription requests.
    // Share admission and the initial projection, without opening a GET session.
    protocol.get(COMAPS_TRAFF_PATH, async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const query = parse(TraffDownloadQuery, req.query, reply);
      if (!query) return reply;
      try {
        const filter = { boxes: query.bbox, minRoadClass: query.min_road_class };
        const { xml, licenses } = await project(clientOf(req), reply, async () => {
          const { messages, licenses } = await readTraffFeed(ctx, [filter], clock, "comaps");
          const xml = reply.raw.destroyed ? "" : traffFeedDocument(messages);
          if (Buffer.byteLength(xml) > MAX_COMPLETE_FEED_BYTES)
            throw new CompleteFeedTooLargeError("TraFF");
          return { xml, licenses };
        });
        if (reply.raw.destroyed) return reply.hijack();
        reply.type("application/xml; charset=utf-8").header("X-Data-License", licenses);
        await writeFeed(reply, xml);
      } catch (error) {
        if (reply.sent || reply.raw.destroyed) return reply.hijack();
        if (error instanceof CompleteFeedTooLargeError)
          return reply.status(413).send({ error: error.message });
        if (error instanceof TraffBusyError)
          return reply.status(503).send({ error: error.message });
        throw error;
      }
    });

    async function subscribe(
      req: FastifyRequest,
      reply: FastifyReply,
      requestedReader: TraffReader,
    ) {
      reply.header("Cache-Control", "no-store");
      if (!Buffer.isBuffer(req.body)) return reply.status(415).send({ error: "Expected XML" });
      reply.type("application/xml; charset=utf-8");
      if (Object.keys(req.query as object).length) return traffResponse("INVALID");
      const request = parseTraffRequest(req.body);
      if ("error" in request) return traffResponse(request.error);
      if (request.operation === "GET_CAPABILITIES")
        return traffResponse("OK", { capabilities: true });

      prune();
      const id = request.operation === "SUBSCRIBE" ? randomUUID() : request.id;
      const current = sessions.get(id);
      const reader = current?.reader ?? requestedReader;
      // Two concurrent polls must never advance the same cursor out of order.
      if (pending.has(id)) return traffResponse("INTERNAL_ERROR");
      if (request.operation === "UNSUBSCRIBE") {
        sessions.delete(id);
        return traffResponse("OK");
      }
      let filters: TraffFilter[];
      if (request.operation === "SUBSCRIBE") {
        filters = request.filters;
      } else {
        if (!current) return traffResponse("SUBSCRIPTION_UNKNOWN", { id });
        if (request.operation === "HEARTBEAT") {
          current.expires = ctx.now().getTime() + TIMEOUT_SECONDS * 1000;
          return traffResponse("OK");
        }
        filters = request.operation === "SUBSCRIPTION_CHANGE" ? request.filters : current.filters;
      }
      const client = clientOf(req);
      const own = [...sessions.values()].filter((session) => session.client === client);
      if (!current) {
        const opening = [...pending].filter((key) => !sessions.has(key)).length;
        const full = client !== undefined && own.length >= TRAFF_SESSIONS_PER_CLIENT;
        if (full || sessions.size + opening >= MAX_SESSIONS)
          return traffResponse("SUBSCRIPTION_REJECTED");
      }
      pending.add(id);
      let extra = 0;
      try {
        const { xml, next, bytes, licenses } = await project(client, reply, async () => {
          const { messages, ...read } = await readTraffFeed(
            ctx,
            filters,
            clock,
            reader,
            current?.history,
          );
          const timeout = current ? undefined : TIMEOUT_SECONDS;
          return { ...read, xml: traffResponse("OK", { id, timeout, messages }) };
        });
        if (reply.raw.destroyed) return reply.hijack();
        let used = reserved;
        for (const session of sessions.values()) used += session.bytes;
        const growth = Math.max(0, bytes - (current?.bytes ?? 0));
        // One whole feed is a client's share of what the cursors may take together.
        const ownBytes = own.reduce((sum, session) => sum + session.bytes, 0);
        const overShare =
          client !== undefined && ownBytes > 0 && ownBytes + growth > MAX_HISTORY_BYTES / 4;
        if (overShare || used + growth > MAX_HISTORY_BYTES)
          return traffResponse("SUBSCRIPTION_REJECTED");
        if (Buffer.byteLength(xml) > MAX_COMPLETE_FEED_BYTES)
          return traffResponse("SUBSCRIPTION_REJECTED");
        // Reserve capacity across the write. Failed changes and aborted responses
        // must leave both the old filter and its unsent delta available for retry.
        extra = growth;
        reserved += extra;
        reply.header("X-Data-License", licenses);
        if (await writeFeed(reply, xml)) {
          sessions.set(id, {
            client,
            reader,
            filters,
            history: next,
            expires: ctx.now().getTime() + TIMEOUT_SECONDS * 1000,
            bytes,
          });
        }
      } catch (error) {
        if (reply.sent || reply.raw.destroyed) return reply.hijack();
        if (error instanceof CompleteFeedTooLargeError)
          return traffResponse("SUBSCRIPTION_REJECTED");
        if (!(error instanceof TraffBusyError)) req.log.error("TraFF subscription read failed");
        return traffResponse("INTERNAL_ERROR");
      } finally {
        reserved -= extra;
        pending.delete(id);
      }
    }
    protocol.post("/traff.xml", { bodyLimit: MAX_REQUEST_BYTES }, (req, reply) =>
      subscribe(req, reply, "traff"),
    );
    protocol.post(COMAPS_TRAFF_PATH, { bodyLimit: MAX_REQUEST_BYTES }, (req, reply) =>
      subscribe(req, reply, "comaps"),
    );
  });
}

// reply.sent can become true on end(), before the response flushes. A client
// that stops reading must not hold its session's cursor indefinitely.
async function writeFeed(reply: FastifyReply, xml: string): Promise<boolean> {
  const finished = new Promise<boolean>((resolve) => {
    reply.raw.once("finish", () => resolve(reply.statusCode === 200));
    reply.raw.once("close", () => resolve(false));
  });
  const deadline = setTimeout(
    () => reply.raw.destroy(),
    answerDeadlineMs(Buffer.byteLength(xml)),
  ).unref();
  try {
    reply.send(xml);
    return await finished;
  } finally {
    clearTimeout(deadline);
  }
}
