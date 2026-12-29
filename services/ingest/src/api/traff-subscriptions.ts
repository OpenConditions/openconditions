import { randomUUID } from "node:crypto";
import { createManagedScheduler } from "@openconditions/core/server";
import { traffResponse } from "@openconditions/publishers";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ApiContext } from "./route-context.js";
import { CompleteFeedTooLargeError, MAX_COMPLETE_FEED_BYTES } from "./traff.js";
import { MAX_HISTORY_BYTES, readTraffFeed, type TraffHistory } from "./traff-feed.js";
import { parseTraffRequest, type TraffFilter } from "./traff-request.js";

const TIMEOUT_SECONDS = 3600;
const MAX_SESSIONS = 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_PENDING = 4;
interface Session {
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
  app.register(async (post) => {
    const sessions = new Map<string, Session>();
    const pending = new Set<string>();
    let reserved = 0;
    function prune() {
      const now = ctx.now().getTime();
      for (const [id, session] of sessions) {
        if (!pending.has(id) && session.expires <= now) sessions.delete(id);
      }
    }
    const scheduler = createManagedScheduler();
    scheduler.every("traff-subscription-expiry", 60_000, prune, { unref: true });
    post.addHook("onClose", async () => {
      scheduler.close();
      sessions.clear();
    });
    post.removeAllContentTypeParsers();
    post.addContentTypeParser(
      ["application/xml", "text/xml"],
      { parseAs: "buffer", bodyLimit: MAX_REQUEST_BYTES },
      (_req, body, done) => done(null, body),
    );
    post.post("/traff.xml", { bodyLimit: MAX_REQUEST_BYTES }, async (req, reply) => {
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
      if (pending.size >= MAX_PENDING) return traffResponse("INTERNAL_ERROR");
      if (!current) {
        const opening = [...pending].filter((key) => !sessions.has(key)).length;
        if (sessions.size + opening >= MAX_SESSIONS) return traffResponse("SUBSCRIPTION_REJECTED");
      }
      pending.add(id);
      let extra = 0;
      try {
        const { messages, next, bytes, licenses } = await readTraffFeed(
          ctx,
          filters,
          current?.history ?? new Map(),
          ctx.now(),
        );
        if (reply.raw.destroyed) return reply.hijack();
        let used = reserved;
        for (const session of sessions.values()) used += session.bytes;
        const growth = Math.max(0, bytes - (current?.bytes ?? 0));
        if (used + growth > MAX_HISTORY_BYTES) return traffResponse("SUBSCRIPTION_REJECTED");

        const xml = traffResponse("OK", {
          id,
          timeout: current ? undefined : TIMEOUT_SECONDS,
          messages,
        });
        if (Buffer.byteLength(xml) > MAX_COMPLETE_FEED_BYTES)
          return traffResponse("SUBSCRIPTION_REJECTED");
        // Reserve capacity across the write. Failed changes and aborted responses
        // must leave both the old filter and its unsent delta available for retry.
        extra = growth;
        reserved += extra;
        reply.header("X-Data-License", licenses);
        if (await writeFeed(reply, xml)) {
          sessions.set(id, {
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
        req.log.error("TraFF subscription read failed");
        return traffResponse("INTERNAL_ERROR");
      } finally {
        reserved -= extra;
        pending.delete(id);
      }
    });
  });
}

// reply.sent can become true on end(), before the response flushes. A client
// that stops reading must not hold one of the feed slots indefinitely.
async function writeFeed(reply: FastifyReply, xml: string): Promise<boolean> {
  const finished = new Promise<boolean>((resolve) => {
    reply.raw.once("finish", () => resolve(reply.statusCode === 200));
    reply.raw.once("close", () => resolve(false));
  });
  const deadline = setTimeout(() => reply.raw.destroy(), 30_000).unref();
  try {
    reply.send(xml);
    return await finished;
  } finally {
    clearTimeout(deadline);
  }
}
