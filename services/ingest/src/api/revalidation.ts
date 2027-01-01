import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";

/** A cache may keep the answer, and asks before every use whether it still stands. */
const REVALIDATE = "public, no-cache";

/**
 * Says how an answer that holds what sources stated may be cached. A record
 * ends, a grant runs out and an effect begins at times a header could name, but
 * a source is withdrawn and a record erased at once, so no copy is good for even
 * a second without asking. The answer's `ETag` keeps that cheap: what did not
 * change is not sent again.
 */
export function mustRevalidate(reply: FastifyReply): void {
  reply.header("Cache-Control", REVALIDATE);
}

/** Whether an `If-None-Match` names `etag`; a cache may have weakened it. */
const named = (header = "", etag: string): boolean =>
  header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag);

/** Tags every answer {@link mustRevalidate} was said of, and answers 304 to who holds it already. */
export function registerRevalidation(app: FastifyInstance): void {
  if (app.hasDecorator("revalidates")) return;
  app.decorate("revalidates", true);
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode !== 200 || reply.getHeader("Cache-Control") !== REVALIDATE) return payload;
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
    const etag = `"${createHash("sha256").update(payload).digest("base64url")}"`;
    reply.header("ETag", etag);
    if (!named(req.headers["if-none-match"], etag)) return payload;
    reply.code(304).removeHeader("Content-Length");
    return "";
  });
}
