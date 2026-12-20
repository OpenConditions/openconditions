import type { IntegrationContext, RouteHandler } from "@openmapx/integration-sdk";
import { captureCacheWriter } from "@openmapx/integration-sdk/http";
import {
  checkedRelayToken,
  isRecordClass,
  isSafeReportId,
  isSubClaimAction,
  type RelayResult,
  relayContribution,
} from "./relay.js";

const ISSUER_KEYS_CACHE_KEY = "crowd-reports:issuer-keys";
const ISSUER_KEYS_TTL_SECONDS = 300;
const CONTRIBUTIONS_SERVICE = "openconditions-contributions-api";
const HEALTH_CHECK_TIMEOUT_MS = 5_000;
const HEALTH_CHECK_MAX_BYTES = 16 * 1024;

/**
 * Crowd-reports backend: thin relays from the browser to the self-hosted
 * OpenConditions contributions-api. The browser signs each report/vote with its
 * device key (see `@openconditions/contrib-client`) and POSTs the envelope here;
 * these handlers forward the body verbatim and pass the upstream status + JSON
 * straight back. All verification happens in the contributions-api — this side
 * adds no user auth (reports are pseudonymous) and never inspects the signed
 * payload.
 *
 * Every relayed request carries the stored `relayToken` setting as a bearer
 * token, so contributions-api treats this server as the trusted relay rather
 * than as one address. The client's address is never forwarded; instead
 * reports, votes and token exchanges are limited per client address here, in
 * the host's `contribution` bucket, and enrollments in the tighter `enrollment`
 * bucket, at the contributions-api's own per-address enrollment limit.
 *
 * Egress target: the `openconditions-contributions-api` service the registry
 * resolved — see `relay.ts` for the trust model. While none is resolved, every
 * route answers 502.
 */
export async function setup(ctx: IntegrationContext): Promise<void> {
  const token = checkedRelayToken(await ctx.secrets.get("relayToken"));
  if (!token) {
    ctx.log.warn(
      "crowd-reports: no relay token is stored, so contributions-api limits every reporter as one address",
    );
  }

  /** Relays one request to the resolved contributions service; null while none is resolved. */
  const forward = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<RelayResult | null> => {
    const service = ctx.getRequiredService(CONTRIBUTIONS_SERVICE);
    if (!service) return null;
    return relayContribution(ctx.http, method, path, {
      base: service.url.replace(/\/+$/, ""),
      body,
      token,
    });
  };
  const unavailable = (reply: Parameters<RouteHandler>[1]) =>
    reply.status(502).send({ error: "contributions service unavailable" });

  ctx.registerHealthCheck(async () => {
    const start = Date.now();
    const service = ctx.getRequiredService(CONTRIBUTIONS_SERVICE);
    if (!service) {
      return {
        status: "down",
        responseTime: Date.now() - start,
        error: "contributions service unavailable",
      };
    }
    try {
      const base = service.url.replace(/\/+$/, "");
      const res = await ctx.http.getResponse(`${base}/status`, {
        headers: { Accept: "application/json" },
        timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
        maxBytes: HEALTH_CHECK_MAX_BYTES,
        contentTypes: ["application/json"],
        redirect: "error",
      });
      if (res.status >= 200 && res.status < 300) {
        return { status: "up", responseTime: Date.now() - start };
      }
      return {
        status: "down",
        responseTime: Date.now() - start,
        error: `contributions service returned HTTP ${res.status}`,
      };
    } catch (error) {
      return {
        status: "down",
        responseTime: Date.now() - start,
        error:
          error instanceof Error
            ? error.message
            : "OpenConditions contributions health check failed",
      };
    }
  });

  // POST /reports → /contrib/reports (signed SignedReport envelope in the body).
  ctx.registerRoute(
    "POST",
    "/reports",
    async (req, reply) => {
      try {
        const result = await forward("POST", "/contrib/reports", req.body);
        if (!result) return unavailable(reply);
        reply.status(result.status).send(result.body);
      } catch (err) {
        ctx.log.error("crowd-reports relay POST /reports failed", err);
        unavailable(reply);
      }
    },
    { rateLimitTier: "contribution" },
  );

  // POST /reports/:class/:id/:action[?component=] → /contrib/reports/:class/:id/:action
  // (confirm/negate/flag on a record; a component names part of a feature).
  ctx.registerRoute(
    "POST",
    "/reports/:class/:id/:action",
    async (req, reply) => {
      const recordClass = req.params.class ?? "";
      const id = req.params.id ?? "";
      const action = req.params.action ?? "";
      const component = req.query.component;
      if (!isRecordClass(recordClass) || !isSafeReportId(id) || !isSubClaimAction(action)) {
        reply.status(400).send({ error: "invalid record class, id or action" });
        return;
      }
      if (action === "flag" && recordClass !== "situation") {
        reply
          .status(422)
          .send({ error: "only situations can be flagged", reason: "unsupported_record_class" });
        return;
      }
      if (component !== undefined && (typeof component !== "string" || component.length === 0)) {
        reply.status(400).send({ error: "component must appear once and be non-empty" });
        return;
      }
      const query = component === undefined ? "" : `?component=${encodeURIComponent(component)}`;
      try {
        const result = await forward(
          "POST",
          `/contrib/reports/${recordClass}/${encodeURIComponent(id)}/${action}${query}`,
          req.body,
        );
        if (!result) return unavailable(reply);
        reply.status(result.status).send(result.body);
      } catch (err) {
        ctx.log.error("crowd-reports relay POST /reports/:class/:id/:action failed", err);
        unavailable(reply);
      }
    },
    { rateLimitTier: "contribution" },
  );

  // POST /enroll → /contrib/enroll (device-key enrollment for reporting grants).
  ctx.registerRoute(
    "POST",
    "/enroll",
    async (req, reply) => {
      try {
        const result = await forward("POST", "/contrib/enroll", req.body);
        if (!result) return unavailable(reply);
        reply.status(result.status).send(result.body);
      } catch (err) {
        ctx.log.error("crowd-reports relay POST /enroll failed", err);
        unavailable(reply);
      }
    },
    { rateLimitTier: "enrollment" },
  );

  // POST /tokens → /contrib/tokens (exchange an enrollment for reporting tokens).
  ctx.registerRoute(
    "POST",
    "/tokens",
    async (req, reply) => {
      try {
        const result = await forward("POST", "/contrib/tokens", req.body);
        if (!result) return unavailable(reply);
        reply.status(result.status).send(result.body);
      } catch (err) {
        ctx.log.error("crowd-reports relay POST /tokens failed", err);
        unavailable(reply);
      }
    },
    { rateLimitTier: "contribution" },
  );

  // GET /issuer-keys → /contrib/issuer-keys (public issuer keys; cached briefly).
  // Only successful (2xx) upstream responses are cached — caching a transient
  // 5xx would pin the failure for the whole TTL.
  ctx.registerRoute("GET", "/issuer-keys", async (_req, reply) => {
    try {
      const cached = await ctx.cache.get<RelayResult>(ISSUER_KEYS_CACHE_KEY);
      if (cached) {
        reply.header("Cache-Control", `public, max-age=${ISSUER_KEYS_TTL_SECONDS}`);
        reply.status(cached.status).send(cached.body);
        return;
      }
      const writer = await captureCacheWriter(ctx.cache);
      const result = await forward("GET", "/contrib/issuer-keys");
      if (!result) return unavailable(reply);
      if (result.status >= 200 && result.status < 300) {
        await writer.set(ISSUER_KEYS_CACHE_KEY, result, ISSUER_KEYS_TTL_SECONDS);
        reply.header("Cache-Control", `public, max-age=${ISSUER_KEYS_TTL_SECONDS}`);
      } else {
        reply.header("Cache-Control", "no-cache");
      }
      reply.status(result.status).send(result.body);
    } catch (err) {
      ctx.log.error("crowd-reports relay GET /issuer-keys failed", err);
      unavailable(reply);
    }
  });
}
