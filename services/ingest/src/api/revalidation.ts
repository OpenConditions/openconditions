import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";

/** A cache may keep the answer, and asks before every use whether it still stands. */
const REVALIDATE = "public, no-cache";

/** The instants an answer states only because it was asked for then. */
const madeAt = new WeakMap<FastifyReply, readonly string[]>();

/**
 * Says how an answer that holds what sources stated may be cached. A record
 * ends, a grant runs out and an effect begins at times a header could name, but
 * a source is withdrawn and a record erased at once, so no copy is good for even
 * a second without asking. The answer's `ETag` keeps that cheap: what did not
 * change is not sent again.
 *
 * `made` names, as the body writes them, the instants that say when the answer
 * was made. They alone are no change, or no tag would ever match: the tag leaves
 * them out, and is a weak one for that. An instant a client has to act on, such
 * as an expiry worked out from now, is none of them.
 */
export function mustRevalidate(reply: FastifyReply, made: readonly string[] = []): void {
  reply.header("Cache-Control", REVALIDATE);
  madeAt.set(reply, made);
}

/** The tag of a body, as it would be at any other time of asking. */
function tagOf(body: string | Buffer, made: readonly string[]): string {
  const said =
    made.length === 0
      ? body
      : made.reduce((text, instant) => text.replaceAll(instant, ""), body.toString());
  const tag = `"${createHash("sha256").update(said).digest("base64url")}"`;
  return made.length === 0 ? tag : `W/${tag}`;
}

const opaque = (tag: string) => tag.trim().replace(/^W\//, "");

/** Whether an `If-None-Match` names `etag`, weak or not: a cache may have weakened it. */
const named = (header = "", etag: string): boolean =>
  header.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));

/** Tags every answer {@link mustRevalidate} was said of, and answers 304 to who holds it already. */
export function registerRevalidation(app: FastifyInstance): void {
  if (app.hasDecorator("revalidates")) return;
  app.decorate("revalidates", true);
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode !== 200 || reply.getHeader("Cache-Control") !== REVALIDATE) return payload;
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
    const etag = tagOf(payload, madeAt.get(reply) ?? []);
    reply.header("ETag", etag);
    if (!named(req.headers["if-none-match"], etag)) return payload;
    reply.code(304).removeHeader("Content-Length");
    return "";
  });
}
