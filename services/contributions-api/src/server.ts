/**
 * Fastify app for the contributions service — the HTTP face of the attester
 * (enrollment) and the Privacy Pass issuer. Exported as build() so tests can
 * fastify.inject; only main.ts listens.
 *
 * Log separation (binding): the attester, issuer, and origin flows each get
 * their OWN child logger with a fixed `component` binding created once at
 * build time — never from req.log. The issuer and origin loggers therefore
 * never carry the reporter keyId, proof fields, or any request id; the
 * enrolled key and a token issuance/redemption stay unlinkable in the logs.
 */

import rateLimit from "@fastify/rate-limit";
import {
  CLAIM_VERSION,
  checkGeometryPlausibility,
  type SignedReport,
  type SignedSubClaim,
  verifyReport,
  verifySubClaim,
} from "@openconditions/contrib-core";
import { type GeoJsonGeometry, reliabilityLowerBound } from "@openconditions/core";
import {
  answerNotFound,
  bearerOf,
  clientAddressKey,
  isTrustedProxy,
  requestLog,
  resolveInstanceId,
  secretsKeyFromEnv,
  verifyInstanceId,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import { resolveCrowdCredit } from "@openconditions/ingest-framework";
import {
  type LandingContext,
  RECORD_CLASSES,
  RECORD_ID_MAX_BYTES,
  type Registry,
} from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyServerOptions,
} from "fastify";
import type postgres from "postgres";
import { ReportRateLimitError } from "./abuse/rate.js";
import { enrollReporter } from "./attester/enroll.js";
import { resolveGrantSecret, verifyReportingGrant } from "./attester/grant.js";
import { ATTESTER_POLICY, type DeviceProof } from "./attester/policy.js";
import type { AttestationVerifier, OsmAuthVerifier } from "./attester/verifier.js";
import { captureCrowdAttribution } from "./crowd-attribution.js";
import { autoCorroborateOnLanding } from "./evidence/autoCorroborate.js";
import { crossValidateAgainstFeeds } from "./evidence/crossValidate.js";
import { crossValidateObservation } from "./evidence/crossValidateObservation.js";
import { type PublicContext, reportEpoch } from "./issuer/context.js";
import { issueToken } from "./issuer/issue.js";
import {
  assertIssuerKeysOpen,
  DEFAULT_ISSUER_NAME,
  ensureIssuerKeys,
  publishedIssuerKeys,
} from "./issuer/keys.js";
import { TokenVerifier } from "./issuer/verify.js";
import { ClaimRefusedError, GeometryInvalidError, landReport } from "./landing/land.js";
import { ConflictingReportError, landObservationReport } from "./landing/observation.js";
import { isPoliceCategoryEnabled, isPoliceClaim } from "./policy/police.js";
import {
  RELAY_BUCKET,
  RELAY_WARNING_INTERVAL_MS,
  relayStatus,
  resolveRelayTrust,
} from "./relay.js";
import {
  makeRequireReviewer,
  REVIEWER_GUESSES_PER_MINUTE,
  resolveReviewerToken,
} from "./reviewer/auth.js";
import { blockKey, listBlocked, unblockKey } from "./reviewer/blocklist.js";
import { acceptSituation, rejectSituation } from "./reviewer/decide.js";
import {
  ADVISORY_CREDIBLE_LEVEL,
  ADVISORY_REPUTATION_NOTE,
  listFlagged,
} from "./reviewer/queue.js";
import { flagOntoOpenFlagged } from "./reviewer/streetcomplete.js";
import { castObservationVote } from "./subclaim/observationVote.js";
import { castSubClaimVote } from "./subclaim/vote.js";
import {
  IGNORED_FORWARDED_WARNING_INTERVAL_MS,
  resolveTrustedProxies,
  TRUSTED_PROXIES_VARIABLE,
} from "./trusted-proxies.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Origin-side verifier sharing this app's log stream (component=origin). */
    tokenVerifier: TokenVerifier;
  }
}

/** A post-hoc landing hook over the just-landed situation. */
type LandingHook<T> = (
  sql: postgres.Sql,
  registry: Registry,
  situationId: string,
  now: string,
) => Promise<T>;

export interface BuildOptions {
  sql: postgres.Sql;
  /** The registry claims are validated and landed against; defaults to production. */
  registry?: Registry;
  env?: Record<string, string | undefined>;
  logger?: FastifyServerOptions["logger"];
  /** Injectable clock (ISO 8601); defaults to the real clock. */
  now?: () => string;
  /**
   * Override the post-hoc StreetComplete flag check (a landing seam). Defaults to
   * the real {@link flagOntoOpenFlagged}; injected in tests to prove that a
   * failure in this best-effort hook can never fail an already-committed landing.
   */
  streetCompleteCheck?: LandingHook<boolean>;
  /**
   * Override the post-hoc auto-corroboration hook (a landing seam). Defaults to
   * the real {@link autoCorroborateOnLanding}; injected in tests to prove that a
   * matcher failure in this best-effort hook can never fail an already-committed
   * landing.
   */
  autoCorroborate?: LandingHook<string[]>;
  /**
   * Override the post-hoc official-feed cross-validation hook (a landing seam).
   * Defaults to the real {@link crossValidateAgainstFeeds}; injected in tests to
   * prove that a failure in this best-effort routing hook can never fail an
   * already-committed landing.
   */
  crossValidateAgainstFeeds?: LandingHook<string | null>;
  /**
   * Override the post-hoc cross-validation of a landed crowd observation
   * against this instance's feed readings (a landing seam), as
   * {@link crossValidateAgainstFeeds} is for situations.
   */
  crossValidateObservation?: LandingHook<string | null>;
  /**
   * Platform-attestation verifier for enrollment. By default {@link enrollReporter}
   * grants no trust for a presented attestation.
   */
  attestationVerifier?: AttestationVerifier;
  /** OSM auth verifier for enrollment. The default grants no trust for a presented token. */
  osmAuthVerifier?: OsmAuthVerifier;
}

interface EnrollBody {
  pubJwk?: JsonWebKey;
  proof?: DeviceProof;
}

interface TokensBody {
  reportingGrant?: string;
  blindedRequest?: string;
  /** Only "report" is served here; any other value is rejected. */
  purpose?: string;
  /** Accepted on the wire but IGNORED — the context is server-authoritative. */
  taskId?: string;
  epoch?: string;
}

interface ReportsBody {
  report?: SignedReport;
  reportingGrant?: string;
}

interface SubClaimBody {
  subClaim?: SignedSubClaim;
  reportingGrant?: string;
}

const SUB_CLAIM_ACTIONS = new Set(["confirm", "negate", "flag"]);

/** The stable code of a signed claim whose `v` is missing or not one this service verifies. */
const CLAIM_VERSION_UNSUPPORTED = "CLAIM_VERSION_UNSUPPORTED";

/** Whether a signed body names the claim version this service verifies; checked before the signature. */
function hasClaimVersion(body: unknown): boolean {
  return body !== null && typeof body === "object" && (body as { v?: unknown }).v === CLAIM_VERSION;
}

function unsupportedClaimVersion(label: string): { error: string; code: string } {
  return {
    error: `${label}.v must be ${CLAIM_VERSION}, the signed claim version this service verifies`,
    code: CLAIM_VERSION_UNSUPPORTED,
  };
}

/** Minimal keyed token bucket: per client address, or the relay's. */
class KeyedLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefill: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, nowMs: number): boolean {
    if (this.buckets.size > 10_000) {
      for (const [stored, stale] of this.buckets) {
        if (nowMs - stale.lastRefill > this.windowMs * 2) this.buckets.delete(stored);
      }
    }
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = { tokens: this.max, lastRefill: nowMs };
      this.buckets.set(key, bucket);
    }
    const elapsed = nowMs - bucket.lastRefill;
    bucket.tokens = Math.min(this.max, bucket.tokens + (elapsed / this.windowMs) * this.max);
    bucket.lastRefill = nowMs;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

function sendLandingError(reply: FastifyReply, err: unknown) {
  if (err instanceof ClaimRefusedError) {
    return reply.status(422).send({ error: "claim refused", issues: err.issues });
  }
  if (err instanceof ReportRateLimitError) {
    return reply.status(429).send({ error: err.message, reason: err.reason });
  }
  if (err instanceof GeometryInvalidError) {
    return reply.status(422).send({ error: "implausible report", reasons: ["geometry_invalid"] });
  }
  throw err;
}

export async function build(options: BuildOptions): Promise<FastifyInstance> {
  const { sql } = options;
  const registry = options.registry ?? productionRegistry();
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date().toISOString());
  const streetCompleteCheck = options.streetCompleteCheck ?? flagOntoOpenFlagged;
  const autoCorroborate = options.autoCorroborate ?? autoCorroborateOnLanding;
  const crossValidate = options.crossValidateAgainstFeeds ?? crossValidateAgainstFeeds;
  const crossValidateReading = options.crossValidateObservation ?? crossValidateObservation;
  const { attestationVerifier, osmAuthVerifier } = options;
  const issuerName = env["OPENCONDITIONS_ISSUER_NAME"] || DEFAULT_ISSUER_NAME;
  // The issuer keys' private halves are sealed with it: a missing or malformed
  // key fails boot, and so does one that cannot open the stored keys.
  const secretsKey = secretsKeyFromEnv(env);
  // Validated before anything starts, so a misspelt licence or link aborts the boot.
  const instanceId = resolveInstanceId(env);
  const crowd = resolveCrowdCredit(env, instanceId);

  // `req.ip`, which the address limits count by, believes X-Forwarded-For only
  // from these proxies. A malformed list fails boot.
  const proxies = resolveTrustedProxies(env);

  const app = Fastify({
    logger: options.logger ?? requestLog,
    // The largest body is a batch of blinded tokens; a report is canonical within 64 KiB.
    bodyLimit: 256 * 1024,
    requestTimeout: 30_000,
    routerOptions: { maxParamLength: RECORD_ID_MAX_BYTES },
    ...(proxies !== undefined
      ? { trustProxy: (address: string) => isTrustedProxy(proxies, address) }
      : {}),
  });

  app.setNotFoundHandler(answerNotFound);

  const attesterLog = app.log.child({ component: "attester" });
  const issuerLog = app.log.child({ component: "issuer" });
  const originLog = app.log.child({ component: "origin" });

  // Fail closed: in production a missing grant secret must abort the boot.
  const grantSecret = resolveGrantSecret(env, (msg) => attesterLog.warn(msg));

  // The reviewer surface is operator-authenticated; its token fails closed in
  // production exactly like the grant secret.
  const reviewerToken = resolveReviewerToken(env, (msg) => attesterLog.warn(msg));
  const guesses = new KeyedLimiter(REVIEWER_GUESSES_PER_MINUTE, 60_000);
  const requireReviewer = makeRequireReviewer(reviewerToken, (req) =>
    guesses.allow(clientAddressKey(req.ip), Date.now()),
  );
  // A set but short relay token, or a malformed relay limit, fails boot.
  const relay = resolveRelayTrust(env);

  // A key other than the one the ingest service sealed the check row with,
  // or an instance id other than the sealed one, stops the boot; then every
  // stored issuer key must open. An absent row is let through on purpose: the
  // only callers are main.ts, which has already waited for both rows with
  // waitForSecretsKeyCheck and waitForInstanceId, and tests that build the
  // server on a database no ingest service started on. None of the package's
  // entry points exposes this function, so no other path reaches it without
  // that wait.
  await verifySecretsKeyCheck(sql, secretsKey);
  await verifyInstanceId(sql, instanceId);
  await assertIssuerKeysOpen(sql, secretsKey);
  await ensureIssuerKeys(sql, secretsKey, now(), issuerName);

  const verifier = new TokenVerifier({ issuerName, log: originLog });
  app.decorate("tokenVerifier", verifier);

  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => clientAddressKey(req.ip),
  });

  // A relayed enrollment is counted in the relay's
  // bucket, since the relay forwards no client address (see relay.ts).
  const enrollLimiter = new KeyedLimiter(ATTESTER_POLICY.enrollRateLimitPerMinute, 60_000);
  const relayEnrollLimiter =
    relay === undefined ? undefined : new KeyedLimiter(relay.enrollLimitPerMinute, 60_000);
  // A relay whose token differs from this service's is limited by its own
  // address, for all its users together; say so, at most every ten minutes,
  // naming neither token nor address.
  let lastRelayMismatchWarning = Number.NEGATIVE_INFINITY;
  let lastIgnoredForwardedWarning = Number.NEGATIVE_INFINITY;

  app.get("/status", async (_req, reply) => {
    return reply.send({ status: "ok", service: "openconditions-contributions-api" });
  });

  app.post<{ Body: EnrollBody }>("/contrib/enroll", async (req, reply) => {
    const nowMs = Date.now();
    const relayed = relayStatus(req, relay);
    if (
      relayed === "other-bearer" &&
      nowMs - lastRelayMismatchWarning >= RELAY_WARNING_INTERVAL_MS
    ) {
      lastRelayMismatchWarning = nowMs;
      attesterLog.warn(
        "an enrollment carried a bearer token other than OPENCONDITIONS_RELAY_TOKEN and was limited by its address: check that the relay's OPENCONDITIONS_RELAY_TOKEN equals this service's",
      );
    }
    // The header alone does not prove a proxy, since a client can send it too:
    // say what was ignored, and repeat it, so that a forged header can neither
    // pass for a proxy nor use up the only warning about a real one.
    if (
      relayed !== "relayed" &&
      req.headers["x-forwarded-for"] !== undefined &&
      (proxies === undefined || !isTrustedProxy(proxies, req.socket.remoteAddress)) &&
      nowMs - lastIgnoredForwardedWarning >= IGNORED_FORWARDED_WARNING_INTERVAL_MS
    ) {
      lastIgnoredForwardedWarning = nowMs;
      attesterLog.warn(
        `an enrollment's X-Forwarded-For was ignored, because ${TRUSTED_PROXIES_VARIABLE} does not name the address that sent it: if that is your reverse proxy, name it, or all clients behind it share one address's limit; a client can also send this header itself`,
      );
    }
    const allowed =
      relayEnrollLimiter !== undefined && relayed === "relayed"
        ? relayEnrollLimiter.allow(RELAY_BUCKET, nowMs)
        : enrollLimiter.allow(clientAddressKey(req.ip), nowMs);
    if (!allowed) {
      return reply.status(429).send({ error: "Too many enrollment attempts" });
    }
    const { pubJwk, proof } = req.body ?? {};
    if (
      pubJwk === null ||
      typeof pubJwk !== "object" ||
      proof === null ||
      typeof proof !== "object" ||
      typeof proof?.keyId !== "string"
    ) {
      return reply.status(400).send({ error: "pubJwk and proof.keyId are required" });
    }
    let entitlement: Awaited<ReturnType<typeof enrollReporter>>;
    try {
      entitlement = await enrollReporter(sql, pubJwk, proof, now(), {
        grantSecret,
        log: attesterLog,
        attestationVerifier,
        osmAuthVerifier,
      });
    } catch (err) {
      if (err instanceof TypeError) {
        return reply.status(400).send({ error: err.message });
      }
      throw err;
    }
    if (entitlement.grantTokens === 0) {
      return reply.status(403).send({ error: entitlement.reason });
    }
    return reply.send(entitlement);
  });

  app.post<{ Body: TokensBody }>("/contrib/tokens", async (req, reply) => {
    const body = req.body ?? {};
    if (typeof body.reportingGrant !== "string" || typeof body.blindedRequest !== "string") {
      return reply.status(400).send({ error: "reportingGrant and blindedRequest are required" });
    }
    const nowIso = now();
    const grant = await verifyReportingGrant(body.reportingGrant, grantSecret, nowIso);
    if (!grant.valid || grant.keyId === undefined) {
      return reply.status(401).send({ error: `invalid reporting grant (${grant.reason})` });
    }
    // The reporter key comes FROM THE GRANT, never from a client field.
    const keyId = grant.keyId;

    // A blocked (or vanished) reporter must not mint tokens, even if it still
    // holds an unexpired grant issued before the block. The report/vote paths
    // re-check reporter status too; this closes the token path for symmetry.
    const tokenReporterRows = await sql<{ status: string }[]>`
      SELECT status FROM conditions.reporter WHERE key_id = ${keyId}
    `;
    if (tokenReporterRows[0] === undefined || tokenReporterRows[0].status !== "active") {
      return reply.status(403).send({ error: "reporter is not enrolled or is blocked" });
    }

    // The redemption context is SERVER-AUTHORITATIVE. The per-key Sybil ceiling
    // is only real if the quota epoch is not client-chosen: honoring a client
    // epoch would let one grant mint `cap` tokens per DISTINCT epoch string, i.e.
    // unbounded by enumeration. v1 serves only the "report" purpose, whose
    // context is derived entirely here — epoch = server UTC day, taskId fixed to
    // "-". Any client purpose/taskId/epoch is IGNORED. Other purposes (probe/…)
    // get their own authorized routes in the probe plan, which MUST likewise pin
    // their epoch/context server-side at redeem time, or the ceiling is defeated.
    if (body.purpose !== undefined && body.purpose !== "report") {
      return reply.status(400).send({ error: "unsupported purpose; only 'report' is served here" });
    }
    const purpose = "report";
    const epoch = reportEpoch(nowIso);
    const publicContext: PublicContext = { purpose, epoch };

    let blindedRequestBytes: Uint8Array;
    try {
      blindedRequestBytes = new Uint8Array(Buffer.from(body.blindedRequest, "base64url"));
    } catch {
      return reply.status(400).send({ error: "blindedRequest must be base64url" });
    }

    const result = await issueToken(sql, keyId, epoch, blindedRequestBytes, publicContext, {
      log: issuerLog,
      issuerName,
      secrets: secretsKey,
      now: nowIso,
    });
    if (!result.issued) {
      if (result.reason === "over-quota") {
        return reply.status(429).send({ error: "token quota exhausted for this epoch" });
      }
      if (result.reason === "bad-request") {
        return reply.status(400).send({ error: "invalid blinded token request" });
      }
      return reply.status(403).send({ error: "token issuance refused" });
    }
    return reply.send({ token: Buffer.from(result.tokenResponse).toString("base64url") });
  });

  // How this instance credits its crowd on every report it lands.
  const crowdAttribution = captureCrowdAttribution(crowd);

  // Per-instance police-category toggle, resolved once at boot (DEFAULT OFF).
  const policeCategoryEnabled = isPoliceCategoryEnabled(env);

  app.post<{ Body: ReportsBody }>("/contrib/reports", async (req, reply) => {
    const body = req.body ?? {};
    const { report, reportingGrant } = body;
    if (report === null || typeof report !== "object" || typeof reportingGrant !== "string") {
      return reply.status(400).send({ error: "report and reportingGrant are required" });
    }
    if (typeof report.keyId !== "string" || report.keyId.length === 0) {
      return reply.status(400).send({ error: "report.keyId is required" });
    }
    if (!hasClaimVersion(report.claim)) {
      return reply.status(400).send(unsupportedClaimVersion("report.claim"));
    }
    const nowIso = now();

    // 1. The grant binds the key. It must be valid, unexpired, and issued FOR
    // this exact key — the report is separately key-signed, so both must agree.
    const grant = await verifyReportingGrant(reportingGrant, grantSecret, nowIso, report.keyId);
    if (!grant.valid || grant.keyId !== report.keyId) {
      return reply.status(401).send({ error: `invalid reporting grant (${grant.reason})` });
    }

    // The reporter row (fetched now so verification can use the cached JWK, but
    // the enrollment verdict is withheld until AFTER the signature check so an
    // unauthenticated caller can never probe whether a key is enrolled).
    const reporterRows = await sql<{ status: string; pub_jwk: JsonWebKey }[]>`
      SELECT status, pub_jwk FROM conditions.reporter WHERE key_id = ${report.keyId}
    `;
    const reporter = reporterRows[0];

    // 2. The signature must verify, the envelope keyId must equal its RFC 7638
    // thumbprint, and the claim must be one the registry accepts (contrib-core
    // enforces). The cached JWK is preferred when the key is known; otherwise
    // the embedded pubJwk (bound by the thumbprint) is used.
    const verified = await verifyReport(registry, report, reporter?.pub_jwk);
    if (!verified.ok || verified.keyId !== report.keyId) {
      return reply
        .status(400)
        .send({ error: `report verification failed (${verified.error ?? "keyId mismatch"})` });
    }

    // 3. The reporter row MUST already exist and be active — enrollment is the
    // only gate that creates a reporter; a report from an unknown/blocked key is
    // refused and NEVER auto-creates a reporter row.
    if (reporter === undefined || reporter.status !== "active") {
      return reply.status(403).send({ error: "reporter is not enrolled or is blocked" });
    }

    // 4. Deterministic geometry screen: exactly two finite ordinates in WGS84
    // range everywhere (the claim schema checks the shape only). An
    // observation claim's geometry is where the reporter stood.
    const claim = report.claim;
    const geometryReasons = checkGeometryPlausibility(claim.geometry as GeoJsonGeometry);
    if (geometryReasons.length > 0) {
      return reply.status(422).send({ error: "implausible report", reasons: geometryReasons });
    }

    const landingCtx: LandingContext = {
      instanceId,
      now: nowIso,
      attribution: crowdAttribution,
    };

    // 5. A reading of a feature, a component or a place lands on the
    // canonical subject as a crowd observation.
    if (claim.claimClass === "observation") {
      let landed: Awaited<ReturnType<typeof landObservationReport>>;
      try {
        landed = await landObservationReport(sql, registry, report, landingCtx);
      } catch (err) {
        if (err instanceof ConflictingReportError) {
          return reply.status(409).send({
            error: "another reporter gave a different reading of this subject at this instant",
            reason: "conflicting_report",
          });
        }
        return sendLandingError(reply, err);
      }
      const observationId = landed.record.id;
      if (landed.kinematicFlagged) {
        req.log.warn({ observationId }, "kinematically implausible reporter transition");
      }
      // Official cross-validation against this instance's feed readings of the
      // subject: best-effort, like the situation hooks, and never failing the
      // landing.
      if (landed.inserted) {
        try {
          const matched = await crossValidateReading(sql, registry, observationId, nowIso);
          if (matched !== null) {
            req.log.info(
              { observationId, matched },
              "crowd reading cross-validated against a feed reading",
            );
          }
        } catch (err) {
          req.log.warn(
            { err, observationId },
            "observation cross-validation failed; landing is unaffected",
          );
        }
      }
      return reply.status(200).send({ record: landed.record, evidenceState: landed.evidenceState });
    }

    // 5b. Per-instance police-presence gate (DEFAULT OFF). Only a NEW report is
    // gated; a vote on an existing situation is never re-gated (it already
    // passed the gate when it landed). Other authority activity is not gated —
    // see policy/police.ts.
    if (isPoliceClaim(claim) && !policeCategoryEnabled) {
      return reply.status(422).send({
        error: "police category is disabled on this instance",
        reason: "police_category_disabled",
      });
    }

    // 6. Land the claim as a crowd situation + initial evidence + recompute, all
    // in one transaction.
    let result: Awaited<ReturnType<typeof landReport>>;
    try {
      result = await landReport(sql, registry, report, landingCtx);
    } catch (err) {
      return sendLandingError(reply, err);
    }
    const situationId = result.record.id;
    if (result.kinematicFlagged) {
      // Post-hoc anomaly signal only: the report landed anyway (a truthful
      // fast mover must not be censored) and the flag is not evidence.
      req.log.warn(
        { situationId },
        "kinematically implausible reporter transition; new report flagged",
      );
    }
    // The landing has committed. Log each hook failure independently so
    // the remaining hooks run and the client still receives its receipt.
    if (result.inserted) {
      // Flag reports that agree with an already disputed situation for review.
      try {
        const pileOn = await streetCompleteCheck(sql, registry, situationId, nowIso);
        if (pileOn) {
          req.log.warn(
            { situationId },
            "new report landed onto an open-flagged phenomenon; new report flagged",
          );
        }
      } catch (err) {
        req.log.warn(
          { err, situationId },
          "StreetComplete flag check failed; landing is unaffected",
        );
      }

      // Merge independent witnesses without routing or training reputation.
      try {
        const corroborated = await autoCorroborate(sql, registry, situationId, nowIso);
        if (corroborated.length > 0) {
          req.log.info(
            { situationId, corroborated },
            "landing auto-corroborated an independent report of the same phenomenon",
          );
        }
      } catch (err) {
        req.log.warn({ err, situationId }, "auto-corroboration failed; landing is unaffected");
      }

      // An agreeing local feed can resolve the report, route it and train its reporter.
      try {
        const matchedFeedId = await crossValidate(sql, registry, situationId, nowIso);
        if (matchedFeedId !== null) {
          req.log.info(
            { situationId, matchedFeedId },
            "landing cross-validated against an official feed; routed via external resolution",
          );
        }
      } catch (err) {
        req.log.warn(
          { err, situationId },
          "official-feed cross-validation failed; landing is unaffected",
        );
      }
    }
    return reply.status(200).send({
      record: result.record,
      evidenceState: result.evidenceState,
      routingEligible: result.routingEligible,
    });
  });

  // A signed vote (confirm/negate/flag) ON an existing record. It appends
  // evidence and recomputes state, honoring the binding trust rules: two
  // distinct keys corroborate but NEVER route; a self-vote never corroborates;
  // the same key never double-counts. The corroboration/negation/retraction
  // math lives in core's evaluateEvidence — this route only appends the right
  // report_evidence row and recomputes (or, for a flag, sets flagged_at).
  app.post<{
    Params: { class: string; id: string; action: string };
    Querystring: { component?: string };
    Body: SubClaimBody;
  }>("/contrib/reports/:class/:id/:action", async (req, reply) => {
    const { class: recordClass, id, action } = req.params;
    const component = req.query.component;
    // 1. The class must name a record class and the action a real vote kind,
    // else the route does not exist.
    if (!(RECORD_CLASSES as readonly string[]).includes(recordClass)) {
      return reply.status(404).send({ error: "unknown record class" });
    }
    if (!SUB_CLAIM_ACTIONS.has(action)) {
      return reply.status(404).send({ error: "unknown sub-claim action" });
    }

    const body = req.body ?? {};
    const { subClaim, reportingGrant } = body;
    if (subClaim === null || typeof subClaim !== "object" || typeof reportingGrant !== "string") {
      return reply.status(400).send({ error: "subClaim and reportingGrant are required" });
    }
    if (typeof subClaim.keyId !== "string" || subClaim.keyId.length === 0) {
      return reply.status(400).send({ error: "subClaim.keyId is required" });
    }
    if (!hasClaimVersion(subClaim)) {
      return reply.status(400).send(unsupportedClaimVersion("subClaim"));
    }
    const nowIso = now();

    // 2. The grant binds the key: valid, unexpired, issued FOR this exact key.
    const grant = await verifyReportingGrant(reportingGrant, grantSecret, nowIso, subClaim.keyId);
    if (!grant.valid || grant.keyId !== subClaim.keyId) {
      return reply.status(401).send({ error: `invalid reporting grant (${grant.reason})` });
    }

    // The reporter row is fetched now for its cached JWK, but the enrollment
    // verdict is withheld until AFTER the signature check so an unauthenticated
    // caller can never probe whether a key is enrolled.
    const reporterRows = await sql<{ status: string; pub_jwk: JsonWebKey }[]>`
        SELECT status, pub_jwk FROM conditions.reporter WHERE key_id = ${subClaim.keyId}
      `;
    const reporter = reporterRows[0];

    // 3. The signature must verify and the envelope keyId must equal its RFC
    // 7638 thumbprint (contrib-core enforces).
    const verified = await verifySubClaim(subClaim, reporter?.pub_jwk);
    if (!verified.ok || verified.keyId !== subClaim.keyId) {
      return reply
        .status(400)
        .send({ error: `sub-claim verification failed (${verified.error ?? "keyId mismatch"})` });
    }

    // 4. The SIGNED claimType and the route action must agree — a confirm-signed
    // claim must never be replayable on the negate route.
    if (subClaim.claimType !== action) {
      return reply.status(400).send({
        error: `claimType "${subClaim.claimType}" does not match route action "${action}"`,
      });
    }

    // 5. The SIGNED subject must name the route's record — its class, id and
    // component — so a vote can never be replayed onto another record.
    const subject = subClaim.subject;
    if (subject.class !== recordClass || subject.id !== id || subject.componentKey !== component) {
      return reply.status(400).send({ error: "subClaim.subject must name the route's record" });
    }

    // 6. The reporter row MUST exist and be active — enrollment is the only gate
    // that creates a reporter; an unknown/blocked key can never vote.
    if (reporter === undefined || reporter.status !== "active") {
      return reply.status(403).send({ error: "reporter is not enrolled or is blocked" });
    }

    // 6b. A sub-claim geometry is OPTIONAL ("where the vote was made"), but when
    // present it must be a plausibility-valid Point — the SAME deterministic
    // geometry screen the report path uses (per-type arity, exactly-two finite
    // in-WGS84-range coordinates). A non-Point is rejected rather than silently
    // dropped; a malformed/3D/out-of-range Point is caught here, before any DB
    // round-trip, so no sub_claim or evidence row is written and PostGIS never
    // sees a shape it would 500 on.
    if (subClaim.geometry !== undefined) {
      const geometryReasons = checkGeometryPlausibility(subClaim.geometry, {
        requireType: "Point",
      });
      if (geometryReasons.length > 0) {
        return reply
          .status(422)
          .send({ error: "implausible sub-claim geometry", reasons: geometryReasons });
      }
    }

    // 7. Crowd evidence lives on situations and crowd observations; a feature
    // or an offer takes corrections, which are not votes.
    if (recordClass !== "observation" && recordClass !== "situation") {
      return reply.status(422).send({
        error: "this instance takes votes on situations and crowd observations only",
        reason: "unsupported_record_class",
      });
    }

    const castVote = recordClass === "observation" ? castObservationVote : castSubClaimVote;
    let outcome: Awaited<ReturnType<typeof castVote>>;
    try {
      outcome = await castVote(sql, registry, id, subClaim, nowIso);
    } catch (err) {
      if (err instanceof GeometryInvalidError) {
        return reply
          .status(422)
          .send({ error: "implausible sub-claim geometry", reasons: ["geometry_invalid"] });
      }
      throw err;
    }
    if (outcome.code === 422) {
      return reply.status(422).send({ error: outcome.error, reason: outcome.reason });
    }
    if (outcome.code !== 200) {
      return reply.status(outcome.code).send({ error: outcome.error });
    }
    if (outcome.action === "flag") {
      return reply.status(200).send({ flagged: true });
    }
    return reply.status(200).send({
      record: outcome.record,
      evidenceState: outcome.evidenceState,
      ...("routingEligible" in outcome ? { routingEligible: outcome.routingEligible } : {}),
      action: outcome.action,
    });
  });

  // Advisory own-reputation read. Authenticated by a valid reporting grant in
  // the `Authorization: Bearer <grant>` header ONLY — never a query param, so a
  // bearer credential can't leak into proxy/access logs. The key is taken FROM
  // THE GRANT, never a client field. Returns the caller's OWN advisory
  // reliability lower bound — explicitly NOT a probability of truth and NOT a
  // Sybil-resistance guarantee. A blocked reporter still gets its reputation
  // (with status), so it can see it is blocked. Single read, no mutation.
  app.get(
    "/contrib/reporter/me",
    {
      config: {
        rateLimit: { max: ATTESTER_POLICY.reporterReadLimitPerMinute, timeWindow: 60_000 },
      },
    },
    async (req, reply) => {
      const grant = bearerOf(req.headers.authorization) ?? "";
      if (grant.length === 0) {
        return reply.status(401).send({ error: "reporting grant required" });
      }
      const verified = await verifyReportingGrant(grant, grantSecret, now());
      if (!verified.valid || verified.keyId === undefined) {
        return reply.status(401).send({ error: `invalid reporting grant (${verified.reason})` });
      }
      const keyId = verified.keyId;
      const rows = await sql<
        { reputation_alpha: number; reputation_beta: number; status: string }[]
      >`
        SELECT reputation_alpha, reputation_beta, status
        FROM conditions.reporter WHERE key_id = ${keyId}
      `;
      const reporter = rows[0];
      if (reporter === undefined) {
        return reply.status(404).send({ error: "reporter is not enrolled" });
      }
      const lowerBound = reliabilityLowerBound(
        { alpha: reporter.reputation_alpha, beta: reporter.reputation_beta },
        ADVISORY_CREDIBLE_LEVEL,
      );
      return reply.status(200).send({
        keyId,
        reliabilityLowerBound: lowerBound,
        status: reporter.status,
        note: ADVISORY_REPUTATION_NOTE,
      });
    },
  );

  // Reviewer / moderation surface — POST-HOC only, nothing gates before publish.
  // Every route is operator-authenticated with the bearer token (never a device
  // key/grant) via the requireReviewer preHandler.

  // Each flagged item carries the originating reporter's ADVISORY signals
  // (`reporter`) as read-only triage context. Those signals are NON-GATING: the
  // accept/reject decision must be about the OBSERVATION's content — the reporter
  // standing is context only. Since accept/reject IS the external resolution that
  // trains the reporter's Beta posterior, treating the displayed signal as the
  // reason to reject would re-import a mild circularity; the payload `note`
  // disclaims it. (A monitoring metric — reject-rate vs displayed lower-bound —
  // would let any drift be observed; not built here.)
  app.get<{ Querystring: { limit?: string; before?: string; beforeId?: string } }>(
    "/contrib/reviewer/flagged",
    { preHandler: requireReviewer },
    async (req, reply) => {
      const rawLimit = req.query.limit;
      const limit = rawLimit === undefined ? undefined : Number.parseInt(rawLimit, 10);
      const before = req.query.before;
      const beforeId = req.query.beforeId;
      // The composite keyset cursor is a pair: both halves or neither.
      if ((before === undefined) !== (beforeId === undefined)) {
        return reply.status(400).send({ error: "before and beforeId must be supplied together" });
      }
      if (before !== undefined && Number.isNaN(new Date(before).getTime())) {
        return reply.status(400).send({ error: "before must be an ISO 8601 timestamp" });
      }
      const page = await listFlagged(sql, { limit, before, beforeId, now: now() });
      return reply.send(page);
    },
  );

  // The flag queue lists situations, the only class that carries a flag, so
  // decisions take a situation; any other class is not one a reviewer decides.
  app.post<{ Params: { class: string; id: string; decision: string } }>(
    "/contrib/reviewer/:class/:id/:decision",
    { preHandler: requireReviewer },
    async (req, reply) => {
      const { class: recordClass, id, decision } = req.params;
      if (decision !== "accept" && decision !== "reject") {
        return reply.status(404).send({ error: "unknown decision" });
      }
      if (recordClass !== "situation") {
        return reply.status(422).send({
          error: "a reviewer decides on situations only",
          reason: "unsupported_record_class",
        });
      }
      const decide = decision === "accept" ? acceptSituation : rejectSituation;
      const outcome = await decide(sql, registry, id, now());
      if (outcome.code !== 200) {
        return reply.status(outcome.code).send({ error: outcome.error });
      }
      return reply.status(200).send({
        record: outcome.record,
        evidenceState: outcome.evidenceState,
        routingEligible: outcome.routingEligible,
        tombstoned: outcome.tombstoned === true,
      });
    },
  );

  app.get("/contrib/reviewer/blocklist", { preHandler: requireReviewer }, async (_req, reply) => {
    const items = await listBlocked(sql);
    return reply.send({ items });
  });

  app.post<{ Body: { keyId?: string; reason?: string } }>(
    "/contrib/reviewer/blocklist",
    { preHandler: requireReviewer },
    async (req, reply) => {
      const body = req.body ?? {};
      if (typeof body.keyId !== "string" || body.keyId.length === 0) {
        return reply.status(400).send({ error: "keyId is required" });
      }
      const reason = typeof body.reason === "string" ? body.reason : null;
      await blockKey(sql, body.keyId, reason, now());
      return reply.status(200).send({ keyId: body.keyId, blocked: true });
    },
  );

  app.delete<{ Params: { keyId: string } }>(
    "/contrib/reviewer/blocklist/:keyId",
    { preHandler: requireReviewer },
    async (req, reply) => {
      await unblockKey(sql, req.params.keyId);
      return reply.status(200).send({ keyId: req.params.keyId, blocked: false });
    },
  );

  app.get("/contrib/issuer-keys", async (_req, reply) => {
    const keys = await publishedIssuerKeys(sql, secretsKey, now());
    return reply.send({
      issuer: issuerName,
      keys: keys.map((k) => ({
        keyId: k.keyId,
        publicKey: Buffer.from(k.publicKeyBytes).toString("base64url"),
        notBefore: k.notBefore.toISOString(),
        notAfter: k.notAfter.toISOString(),
      })),
    });
  });

  return app;
}
