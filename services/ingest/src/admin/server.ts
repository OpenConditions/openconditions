import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { coreLog } from "@openconditions/core/server";
import { jcs, wellFormed } from "@openconditions/model";
import { StaleRevisionError } from "@openconditions/storage";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { z } from "zod";
import { DenialRefused } from "../acquisition/deny.js";
import { bearerOf, tokenVerifier } from "../api/bearer.js";
import { JobRefused } from "../authority/auxiliary.js";
import { CommitUnknown } from "../authority/known-commit.js";
import { scrubFeedMessage } from "../feed-error.js";
import { InvalidChange, malformedAt } from "../instance/configuration.js";
import { type Actor, type Decision, RequestConflict } from "../instance/decisions.js";
import { type InstanceOperations, StalePreview } from "../instance/operations.js";
import { clientKey, RateLimiter } from "../rate-limit.js";
import { MAX_BUNDLE_BYTES } from "../releases/bundle.js";
import { UntrustedRelease } from "../releases/trust.js";
import { Attempts } from "./attempts.js";
import { decisionSchema, denialSchema, intakeSchema } from "./contract.js";
import { adminApiDocument, INSTANCE_HEADER } from "./openapi.js";
import { ADMIN_BASE, ADMIN_ROUTES, type AdminRoute, apiActor, NotFound } from "./routes.js";

const BODY_BYTES = 256 * 1024;
/** A body that does not arrive in this time is not waited for. */
const BODY_TIMEOUT_MS = 5 * 60_000;
/** One client's requests a minute, and how many of them may come without the token. */
const REQUESTS_PER_MINUTE = 120;
const GUESSES_PER_MINUTE = 10;

export interface AdminServerOptions {
  operations: InstanceOperations;
  instanceId: string;
  token: string;
  /** What one client may send a minute; overridden by tests. */
  limits?: { requests: number; guesses: number };
}

/** A request that is answered with a refusal of its own. */
class Refused extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Whether a request carries what only a browser adds by itself: where it
 * comes from, or a cookie. Such a request acts with the authority of whoever has
 * the browser open, and this API knows none but its token's. `Sec-Fetch-Mode` alone
 * is none of it: the `fetch` of Node.js sends it as well.
 */
const fromBrowser = ({ headers }: FastifyRequest): boolean =>
  headers.origin !== undefined ||
  headers.cookie !== undefined ||
  Object.keys(headers).some((name) => name.startsWith("sec-fetch-") && name !== "sec-fetch-mode");

/** Parsed as its schema has it. The refusal names the place, and nothing that was sent. */
function parsed(schema: z.ZodType | undefined, given: unknown, where: string): unknown {
  if (schema === undefined) return undefined;
  const read = schema.safeParse(given ?? {});
  if (read.success) return read.data;
  throw new Refused(400, "malformed", `${where}: ${malformedAt(read.error)}`);
}

/**
 * An answer with what its schema describes and nothing else: whatever a
 * result holds beside that, now or after a later change, stays here.
 */
function described(route: AdminRoute, answer: unknown): unknown {
  const read = route.response.safeParse(answer);
  if (read.success) return read.data;
  throw new Error(`its answer is not what it says: ${malformedAt(read.error)}`);
}

/** A check, an upload and a denial each have their own reply in the decision record. */
function replay(route: AdminRoute, decision: Decision) {
  const result = decision.result as Record<string, unknown>;
  if (route.response === decisionSchema) return described(route, decision);
  if (route.response === intakeSchema && result["intake"])
    return described(route, result["intake"]);
  if (route.response === denialSchema && decision.action === "deny" && result["alreadyDenied"]) {
    return described(route, {
      revision: decision.revision,
      denied: result["denied"],
      unchanged: result["alreadyDenied"],
    });
  }
  throw new RequestConflict();
}

/** What a failure is answered with; an unknown one says nothing of itself. */
function refusalOf(error: unknown, route: AdminRoute | undefined): Refused {
  if (error instanceof Refused) return error;
  if (error instanceof RequestConflict) return new Refused(409, "conflict", error.message);
  if (error instanceof CommitUnknown) {
    return new Refused(
      500,
      "internal",
      "The database did not confirm the decision. Look it up by request name.",
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof NotFound) return new Refused(404, "not_found", message);
  if (error instanceof StalePreview || error instanceof StaleRevisionError) {
    return new Refused(409, "stale", message);
  }
  if (error instanceof JobRefused) return new Refused(409, "busy", message);
  if (
    error instanceof InvalidChange ||
    error instanceof DenialRefused ||
    error instanceof UntrustedRelease
  ) {
    return new Refused(422, "invalid", message);
  }
  const { statusCode, severity } = error as { statusCode?: unknown; severity?: unknown };
  if (statusCode === 413) return new Refused(413, "too_large", "the body is too large");
  if (statusCode === 415) return new Refused(415, "media_type", "the body is of another type");
  if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
    return new Refused(statusCode, "malformed", "the request could not be read");
  }
  // A failed import or an unreachable provider says why; what the database complains of does not go out.
  if (route?.failure !== undefined && error instanceof Error && severity === undefined) {
    const kind = route.failure === 502 ? "provider" : "invalid";
    return new Refused(route.failure, kind, scrubFeedMessage(message));
  }
  coreLog.error(`[admin] ${route?.operationId ?? "request"} failed:`, message);
  return new Refused(500, "internal", "the service failed: see its log");
}

/** Writes a body to a file of its own, which goes with the request. */
async function withFile<T>(
  body: AsyncIterable<Uint8Array>,
  use: (path: string, digest: string) => Promise<T>,
) {
  const directory = await mkdtemp(join(tmpdir(), "oc-import-"));
  try {
    const path = join(directory, "bundle");
    let bytes = 0;
    const hash = createHash("sha256");
    await pipeline(
      body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          bytes += chunk.byteLength;
          if (bytes > MAX_BUNDLE_BYTES) {
            throw new Refused(413, "too_large", "the bundle is larger than a release may be");
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(path, { mode: 0o600 }),
    );
    return await use(path, hash.digest("hex"));
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() =>
      coreLog.warn("[admin] could not remove temporary import"),
    );
  }
}

/**
 * The administration API on a listener of its own. Every request, one for an
 * unknown path as well, has to carry the management token and name this
 * instance, so one meant for another, sent here again, is refused although both may share the
 * token. It answers no browser and no preflight. Requests are counted per
 * client, those without the token apart and sooner spent. Every decision is in
 * the instance's own record with who took it and why. The log has a line for each request
 * that may change something, with the operation, who asked as that is recorded and what
 * came of it: nothing else of what was sent, and no address.
 */
export function createAdminServer({
  operations,
  instanceId,
  token,
  limits = { requests: REQUESTS_PER_MINUTE, guesses: GUESSES_PER_MINUTE },
}: AdminServerOptions): FastifyInstance {
  const app = Fastify({
    bodyLimit: BODY_BYTES,
    requestTimeout: BODY_TIMEOUT_MS,
    // Encoded differently, one path would otherwise be two to whoever looks at them.
    routerOptions: { caseSensitive: true },
  });
  const isManager = tokenVerifier(token);
  // No proxy is believed here, so this is who connected.
  const keyFn = clientKey;
  const requests = new RateLimiter({ max: limits.requests, windowMs: 60_000, keyFn });
  const guesses = new RateLimiter({ max: limits.guesses, windowMs: 60_000, keyFn });
  const count = (limiter: RateLimiter, req: FastifyRequest, reply: FastifyReply) => {
    const { allowed, retryAfterSec } = limiter.consume(keyFn(req));
    if (allowed) return;
    reply.header("Retry-After", String(retryAfterSec));
    throw new Refused(429, "too_many_requests", "too many requests");
  };
  app.addHook("onClose", async () => {
    requests.destroy();
    guesses.destroy();
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    if (fromBrowser(req)) {
      count(guesses, req, reply);
      throw new Refused(403, "browser", "this API answers servers only, never a browser");
    }
    const presented = bearerOf(req.headers.authorization);
    if (presented === undefined || !isManager(presented)) {
      count(guesses, req, reply);
      reply.header("WWW-Authenticate", "Bearer");
      throw new Refused(401, "unauthorized", "this needs the management token");
    }
    count(requests, req, reply);
    const named = req.headers[INSTANCE_HEADER];
    if (named !== instanceId) {
      throw new Refused(
        421,
        "other_instance",
        `name the instance the request is meant for in ${INSTANCE_HEADER}: this is another one`,
      );
    }
  });

  /** Who asked, once the request was read as one this API takes. */
  const actors = new WeakMap<FastifyRequest, string>();
  const attempts = new Attempts();
  let importing = false;
  app.addContentTypeParser("application/octet-stream", (_req, body, done) => done(null, body));
  app.get(`${ADMIN_BASE}/openapi.json`, async () => adminApiDocument());
  for (const route of ADMIN_ROUTES) {
    app.route({
      method: route.method,
      url: `${ADMIN_BASE}${route.path.replace(/\{(\w+)\}/g, ":$1")}`,
      bodyLimit: route.file ? MAX_BUNDLE_BYTES : (route.bodyLimit ?? BODY_BYTES),
      handler: async (req, reply) => {
        const given = {
          params: parsed(route.params, req.params, "path") as never,
          query: parsed(route.query, req.query, "query") as never,
          body: parsed(route.body, req.body, "body") as never,
        };
        const { actor, request, expected } = {
          ...(given.query as object),
          ...(given.body as object),
        } as Partial<Actor> & { expected?: { digest: string } };
        if (actor !== undefined) actors.set(req, apiActor(actor).replace(/[\p{C}\p{Z}]+/gu, " "));
        const preview = expected?.digest;
        const keys = [request, preview].filter((key) => key !== undefined);
        const fingerprint = (fileDigest?: string) => {
          const input = [
            route.operationId,
            given.params ?? null,
            given.query ?? null,
            given.body ?? null,
            fileDigest ?? null,
          ];
          // JCS replaces unpaired surrogates. Never let two different credentials compare equal.
          if (wellFormed(input) !== input)
            throw new Refused(400, "malformed", "expected valid Unicode");
          return operations.requestFingerprint(jcs(input));
        };
        const proof = keys.length && !route.file ? fingerprint() : undefined;
        return attempts.run(keys, proof, async () => {
          const answer = async (file: string, fileDigest?: string, signal?: AbortSignal) => {
            const binding = fileDigest && request ? fingerprint(fileDigest) : proof;
            if (request && binding) {
              const earlier = await operations.claimRequest(request, binding);
              if (earlier) return replay(route, earlier);
            } else if (preview && binding) {
              const earlier = await operations.applied(preview, binding);
              if (earlier) return replay(route, earlier);
            }
            const result = await route.run(
              operations,
              { ...given, file, ...(signal ? { signal } : {}) },
              attempts,
            );
            if (preview && !request && binding && (result as Decision).outcome !== "refused") {
              await operations.rememberApply(preview, binding);
            }
            return described(route, result);
          };
          if (route.response !== intakeSchema) return answer("");
          // The upload and the online check can each consume the entire bundle
          // budget. Reserve it before reading either, including the upload body.
          if (importing) throw new Refused(409, "busy", "another bundle is being taken in");
          importing = true;
          const controller = new AbortController();
          const cancel = () => controller.abort();
          reply.raw.once("close", cancel);
          try {
            if (!route.file) return await answer("", undefined, controller.signal);
            const body = req.body as AsyncIterable<Uint8Array> | undefined;
            if (body === undefined) throw new Refused(400, "malformed", "the body is the bundle");
            return await withFile(body, (file, digest) => answer(file, digest, controller.signal));
          } finally {
            reply.raw.off("close", cancel);
            importing = false;
          }
        });
      },
      errorHandler: (error, _req, reply) => {
        const { status, kind, message } = refusalOf(error, route);
        void reply.status(status).send({ error: kind, message });
      },
      onResponse: async (req, reply) => {
        if (route.method === "GET") return;
        const by = actors.get(req);
        const outcome =
          reply.statusCode < 400 ? "done" : reply.statusCode === 500 ? "unconfirmed" : "refused";
        coreLog.info(
          `[admin] ${route.operationId}${by ? ` by ${by}` : ""}: ${outcome} (${reply.statusCode})`,
        );
      },
    });
  }
  app.setErrorHandler((error, _req, reply) => {
    const { status, kind, message } = refusalOf(error, undefined);
    void reply.status(status).send({ error: kind, message });
  });
  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send({ error: "not_found", message: "there is no such operation" });
  });
  return app;
}
