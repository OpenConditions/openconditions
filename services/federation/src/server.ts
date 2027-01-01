/**
 * Fastify app for the federation service — the HTTP face of the instance's
 * federated identity: the discovery surface (Actor document + declared peers
 * under /.well-known/openconditions/), the public events
 * (GET /peer/outbox — the RFC-9421-signed, monotonic-cursor read over the
 * append-only federation outbox journal), what peers pull under their grants
 * (pull-routes.ts), and the push that is kept beside it: the subscription
 * surface and the INBOX (POST /peer/inbox — the signed webhook target).
 * Exported as build() so tests can fastify.inject; only main.ts listens.
 */

import {
  answerNotFound,
  isTrustedProxy,
  requestLog,
  verifyInstanceId,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import {
  ACTOR_WELL_KNOWN_PATH,
  anonymousRateKey,
  assertInstanceKeysOpen,
  buildActorDocument,
  createInMemoryRateLimiter,
  databaseNonceStore,
  FEDERATION_JSON,
  FEDERATION_REASON_HEADER,
  type InstanceKey,
  loadActiveKeys,
  loadActivePublicKeys,
  type MtlsContext,
  maintainInstanceKey,
  OUTBOX_DEFAULT_LIMIT,
  outboxEtag,
  PEERS_WELL_KNOWN_PATH,
  type PublicInstanceKey,
  publicationPermit,
  type RateLimiter,
  readJournalLag,
  recordPeerFailure,
  reserveDelivery,
  signingKeyOf,
  signMessage,
  wirePage,
} from "@openconditions/federation";
import { parseAllowedHosts } from "@openconditions/ingest-framework";
import { schemaVersions } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import type postgres from "postgres";
import { loadArchive } from "./archive.js";
import { type FederationSettings, resolveFederationSettings } from "./config.js";
import { implausibleGeometry } from "./geometry.js";
import { registerInboxRoutes } from "./inbox-routes.js";
import { JournalStreams } from "./journal-streams.js";
import { OutboxQueryError, parseOutboxQuery } from "./outbox-query.js";
import { readOutboxWindow } from "./outbox-window.js";
import { ANONYMOUS, PageLane } from "./page-lane.js";
import { PeerBook } from "./peer-book.js";
import { headerStrings, optionalPeer, proxyMtlsContext, respondIfBlocked } from "./peer-request.js";
import { offerOf, PULL_ROUTES, registerPullRoutes } from "./pull-routes.js";
import { registerSubscriptionRoutes } from "./subscription-routes.js";
import { warnWithheld } from "./withheld.js";

/** The pull-side peer exchange path the Actor document advertises as `outbox`. */
const OUTBOX_PATH = "/peer/outbox";

/** The authenticated subscription CRUD surface. */
const SUBSCRIPTIONS_PATH = "/peer/subscriptions";

/** The authenticated SSE live channel. */
const STREAM_PATH = "/peer/stream";

/** The signed webhook delivery target (the federation trust boundary). */
const INBOX_PATH = "/peer/inbox";

/** The journal's epoch and fence lag. */
const JOURNAL_STATUS_PATH = "/status/journal";

export interface BuildOptions {
  sql: postgres.Sql;
  env?: Record<string, string | undefined>;
  /** The validated boot snapshot shared with the scheduled jobs. */
  settings?: FederationSettings;
  logger?: FastifyServerOptions["logger"];
  /** Injectable clock (ISO 8601); defaults to the real clock. */
  now?: () => string;
  /** Injectable transport rate limiter (tests tighten the caps); defaults to
   *  the standard tier-aware in-memory limiter. */
  rateLimiter?: RateLimiter;
  /**
   * Resolves the request's TLS client-cert context for the optional per-peer
   * mTLS gate; defaults to reading the socket's verified client cert. Tests
   * inject a resolver to simulate a client cert under `app.inject`; operators
   * fronting TLS at a proxy inject one that reads the proxy's cert headers.
   */
  mtlsContextFor?: (req: FastifyRequest) => MtlsContext | undefined;
  /** How many pages peers may have made at once; more wait. Default 1. */
  pagesAtOnce?: number;
  /** The peers as main's upkeep keeps them; defaults to the configured ones and their learned keys. */
  peers?: PeerBook;
}

export async function build(options: BuildOptions): Promise<FastifyInstance> {
  const { sql } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date().toISOString());

  // Throws (failing the boot closed) when enabled with a bad config.
  const settings = options.settings ?? resolveFederationSettings(env);
  // Who verified a peer's client certificate: the injected resolver, a
  // TLS-terminating proxy's header, or else this process's own socket.
  const mtlsContextFor =
    options.mtlsContextFor ??
    (settings.clientCertHeader !== undefined
      ? proxyMtlsContext(settings.clientCertHeader, settings.trustedProxies)
      : undefined);

  // `req.ip` believes X-Forwarded-For only from the configured proxies. It
  // says nothing but where an anonymous outbox read is metered: the mutual-TLS
  // check reads the connection's own address, and signed target URIs come
  // from the configured base URL.
  const proxies = settings.trustedProxies;
  const app = Fastify({
    logger: options.logger ?? requestLog,
    // A message is 1 MiB at most; a connection is not kept for one that never comes whole.
    requestTimeout: 30_000,
    ...(proxies !== undefined
      ? { trustProxy: (address: string) => isTrustedProxy(proxies, address) }
      : {}),
  });

  app.setNotFoundHandler(answerNotFound);

  app.get("/status", async (_req, reply) => {
    return reply.send({
      status: "ok",
      service: "openconditions-federation-api",
      federation: settings.enabled,
    });
  });

  if (!settings.enabled) {
    for (const path of [
      JOURNAL_STATUS_PATH,
      ACTOR_WELL_KNOWN_PATH,
      PEERS_WELL_KNOWN_PATH,
      OUTBOX_PATH,
      SUBSCRIPTIONS_PATH,
      STREAM_PATH,
    ]) {
      app.get(path, async (_req, reply) => {
        return reply.status(404).send({ error: "federation is disabled on this instance" });
      });
    }
    for (const path of [INBOX_PATH, ...Object.values(PULL_ROUTES)]) {
      app.post(path, async (_req, reply) => {
        return reply.status(404).send({ error: "federation is disabled on this instance" });
      });
    }
    return app;
  }

  const actorConfig = settings.actor;
  const secretsKey = settings.secretsKey;
  const archiveUrl = settings.archiveUrl;
  // The running registry, not the operator, says which schemas this instance accepts.
  const registry = productionRegistry();
  const advertisedSchemaVersions = schemaVersions(registry);
  const peers = options.peers ?? (await PeerBook.load(sql, settings.peers));
  // A key other than the one the ingest service sealed the check row with
  // stops the boot, and so does one that cannot open the stored instance
  // keys, naming the key, or an actor of another instance than the sealed
  // one. An absent row is let through on purpose: the only callers are
  // main.ts, which has already waited for both rows with
  // waitForSecretsKeyCheck and waitForInstanceId, and tests that build the
  // server on a database no ingest service started on. The package is
  // private and declares no entry point, so no other path reaches it without
  // that wait.
  await verifySecretsKeyCheck(sql, secretsKey);
  await verifyInstanceId(sql, actorConfig.instanceId);
  await assertInstanceKeysOpen(sql, secretsKey);
  await maintainInstanceKey(sql, secretsKey, now(), actorConfig.instanceId);

  /** The keys valid now, rotating first when none is (a process that
   *  outlived its keys): keys are read per request, so a rotation shows up
   *  without a restart. */
  async function activeKeys(): Promise<InstanceKey[]> {
    const keys = await loadActiveKeys(sql, secretsKey, now());
    if (keys.length > 0) return keys;
    await maintainInstanceKey(sql, secretsKey, now(), actorConfig.instanceId);
    return loadActiveKeys(sql, secretsKey, now());
  }

  /** The public half of the keys valid now, for the actor document: no
   *  private key is opened for a public read. Rotates first when none is. */
  async function activePublicKeys(): Promise<PublicInstanceKey[]> {
    const keys = await loadActivePublicKeys(sql, now());
    if (keys.length > 0) return keys;
    await maintainInstanceKey(sql, secretsKey, now(), actorConfig.instanceId);
    return loadActivePublicKeys(sql, now());
  }

  /** The key this instance signs with now. */
  async function signingKey(): Promise<InstanceKey> {
    const key = signingKeyOf(await activeKeys(), now());
    if (key === undefined) throw new Error("no active federation signing key");
    return key;
  }

  // How far the journal's fence lags: the epoch, and since when committed
  // entries wait behind an open transaction. Which session holds them is not
  // said here: that would publish other applications' names.
  app.get(JOURNAL_STATUS_PATH, async (_req, reply) => {
    return reply.send(await readJournalLag(sql, now()));
  });

  app.get(ACTOR_WELL_KNOWN_PATH, async (_req, reply) => {
    const doc = buildActorDocument(actorConfig, await activePublicKeys(), advertisedSchemaVersions);
    return reply.type(FEDERATION_JSON).send(JSON.stringify(doc));
  });

  // What this instance reads of a peer, and lets it have, is their business.
  app.get(PEERS_WELL_KNOWN_PATH, async (_req, reply) => {
    const listed = peers
      .all()
      .map(({ subscribe: _subscribe, receive: _receive, offer: _offer, ...peer }) => peer);
    return reply.send({ peers: listed });
  });

  // One NonceStore guards replay across every signed peer request (the
  // optionally-authenticated outbox, the pull, subscriptions, SSE stream, inbox),
  // before a restart and after it, and in every process of this instance.
  const peerAuth = {
    peers,
    baseUrl: actorConfig.baseUrl,
    nonceStore: databaseNonceStore(sql),
    ...(mtlsContextFor !== undefined ? { mtlsContextFor } : {}),
  };

  // One rate limiter shared by the inbox, the pull and the outbox so a peer's
  // sustained-overrun tier downgrade is consistent across the transport
  // surfaces. In-memory = single-instance; a multi-replica deployment would
  // back it with Redis.
  const rateLimiter = options.rateLimiter ?? createInMemoryRateLimiter();

  // One lane for every page anyone reads, whichever route or stream it is for.
  const lane = new PageLane(options.pagesAtOnce ?? 1);

  let warnedUntrustedProxy = false;
  app.get(OUTBOX_PATH, async (req, reply) => {
    // The public outbox is OPTIONALLY authenticated: an unsigned request is the
    // public Tier-0 snapshot (last 24h); a signed pinned peer gets its own tier's
    // window. The tier is the PINNED record's, never a client field — an unsigned
    // caller cannot widen its window, so paging the outbox from 0.0 cannot
    // exfiltrate history past the floor.
    const auth = await optionalPeer(peerAuth, req, reply);
    if (auth.rejected) return reply;
    // A blocked authenticated peer is refused the outbox too (transport control).
    if (auth.peerId !== null && (await respondIfBlocked(sql, auth.peerId, reply))) {
      return reply;
    }
    const { peerId } = auth;
    const tier = peerId === null ? 0 : (peers.find(peerId)?.trustTier ?? 0);

    // Behind a reverse proxy that is not named as trusted, every anonymous
    // reader arrives from the proxy's address and shares one budget, which a
    // single reader can use up. Said once, since the operator has to fix it.
    if (
      auth.peerId === null &&
      proxies === undefined &&
      !warnedUntrustedProxy &&
      req.headers["x-forwarded-for"] !== undefined
    ) {
      warnedUntrustedProxy = true;
      req.log.warn(
        "anonymous outbox reads arrive through a proxy that " +
          "OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES does not name: they are metered as one " +
          "client address and share one rate budget",
      );
    }

    // Metered before any journal read, the 304 included, with the pages a peer
    // pulls; an anonymous reader gets the tier-0 budget per client address.
    const rate = rateLimiter.check(
      auth.peerId ?? anonymousRateKey(req.ip),
      "read",
      tier,
      1,
      Date.parse(now()),
    );
    if (!rate.ok) {
      if (auth.peerId !== null) await recordPeerFailure(sql, auth.peerId, "rate", now());
      return reply
        .status(429)
        .header("Retry-After", String(rate.retryAfterSec ?? 60))
        .header(FEDERATION_REASON_HEADER, "rate-limited")
        .send({ error: "outbox rate limit exceeded", retryAfterSec: rate.retryAfterSec });
    }

    let parsed: ReturnType<typeof parseOutboxQuery>;
    try {
      parsed = parseOutboxQuery(req.query as Record<string, unknown>);
    } catch (err) {
      if (err instanceof OutboxQueryError) {
        return reply.status(400).send({ error: err.message });
      }
      throw err;
    }

    const partOf = `${actorConfig.baseUrl}${OUTBOX_PATH}`;
    // The signed response is bound to the request it answers, under the same
    // target URI request verification reconstructs (base URL + path and query).
    const answered = {
      method: req.method,
      url: `${actorConfig.baseUrl}${req.url}`,
      headers: headerStrings(req.headers),
    };
    const key = await signingKey();
    const limit = parsed.limit ?? OUTBOX_DEFAULT_LIMIT;

    // Build the fenced page first, then derive the ETag from THIS page's own
    // frontier (highWaterMark) — one consistent snapshot, so the ETag height can
    // never lag the body it labels. Hash the exact bytes signed below because
    // age filters can change the page without moving its frontier.
    // `limit` and the requester's tier are folded
    // into the ETag: a different page size or window is a different
    // representation, not a false 304. The page is the tier-bounded live tail;
    // an after-cursor before the floor is pointed to the static archive.
    const { valid, ...offer } = await publicationPermit(
      sql,
      peerId === null ? undefined : () => peers.find(peerId),
    );
    const retry = () =>
      reply.status(503).header("Retry-After", "1").send({ error: "publication changed, retry" });
    if (peerId !== null && peers.find(peerId)?.trustTier !== tier) return retry();
    const archive =
      offer.offeredSources === undefined ? await loadArchive(sql, archiveUrl) : undefined;
    const read = await lane.run(auth.peerId ?? ANONYMOUS, () =>
      readOutboxWindow(sql, {
        ...parsed,
        ...offer,
        tier,
        limit,
        partOf,
        ...(archive === undefined ? {} : { archive }),
        now: now(),
      }),
    );
    if (read === undefined) {
      return reply
        .status(503)
        .header("Retry-After", "5")
        .send({ error: "too many pages are waiting; retry later" });
    }
    warnWithheld(read.withheld);
    const page = wirePage(read);
    const body = Buffer.from(JSON.stringify(page));
    const etag = outboxEtag(
      page.highWaterMark,
      page.epoch,
      parsed.after,
      limit,
      parsed.filter,
      tier,
      archive?.builtAt,
      body,
    );

    if (req.headers["if-none-match"] === etag) {
      // A 304 has no body (no content-digest), so the ETag is the only thing to
      // authenticate — cover it explicitly so a MITM cannot tamper it.
      const signed = await signMessage({
        ...answered,
        headers: { etag },
        coverHeaders: ["etag"],
        keyId: key.keyId,
        privateKey: key.privateKey,
        isResponse: true,
        status: 304,
        request: answered,
      });
      if (!(await valid())) return retry();
      return reply.status(304).headers(signed.headers).send();
    }

    // The whole body — highWaterMark included — is covered by the signed
    // Content-Digest, which is what makes the high-water mark itself signed.
    const signed = await signMessage({
      ...answered,
      headers: { "content-type": FEDERATION_JSON, etag },
      body,
      keyId: key.keyId,
      privateKey: key.privateKey,
      isResponse: true,
      status: 200,
      request: answered,
    });
    if (!(await reserveDelivery(sql, body.byteLength))) {
      return reply
        .status(429)
        .header("Retry-After", "300")
        .send({ error: "peer delivery budget reached" });
    }
    if (!(await valid())) return retry();
    return reply.status(200).headers(signed.headers).send(body);
  });

  // The signature must verify against the RECEIVED bytes, so every
  // authenticated POST/PATCH body is kept raw (the handlers parse the JSON
  // themselves after authenticating). Registered once for all peer routes.
  app.addContentTypeParser(FEDERATION_JSON, { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );

  const allowedHosts = parseAllowedHosts(env["OPENCONDITIONS_EGRESS_ALLOWED_HOSTS"]);
  const metered = { ...peerAuth, sql, now, rateLimiter };
  registerSubscriptionRoutes(app, {
    ...metered,
    streams: new JournalStreams({ sql, lane, rateLimiter, now }),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
  });

  registerInboxRoutes(app, {
    ...metered,
    registry,
    localInstanceId: actorConfig.instanceId,
    implausible: implausibleGeometry,
  });
  registerPullRoutes(app, {
    ...metered,
    signingKey,
    lane,
    publisher: {
      sql,
      key: secretsKey,
      origin: actorConfig.instanceId,
      now,
      offerTo: (audience) => {
        const peer = peers.find(audience);
        return offerOf(
          peer,
          peer && rateLimiter.policyOf(peer.instanceId, peer.trustTier, Date.parse(now())),
        );
      },
    },
  });

  return app;
}
