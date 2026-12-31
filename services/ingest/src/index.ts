import {
  assertStoredCodesRegistered,
  coreLog,
  resolveInstanceId,
  runMigrations,
  sealInstanceId,
  verifyInstanceId,
} from "@openconditions/core/server";
import { resolveCrowdCredit } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  eventClassesFromEnv,
  reconcileFederation,
  refreshOutdatedFusions,
  syncEventPublication,
  writeBatchSizeFromEnv,
} from "@openconditions/storage";
import Fastify from "fastify";
import { fetch as undiciFetch } from "undici";
import {
  commitAcquisition,
  previewAcquisition,
  verifyDelegation,
} from "./acquisition/approvals.js";
import { logAcquisition } from "./acquisition/log.js";
import { claimableFeeds, readSelection } from "./acquisition/selection.js";
import { recordRouterOptions, registerApiRoutes } from "./api/routes.js";
import { operatorTokenFromEnv, registerScope } from "./api/scope.js";
import { claimIngestWork } from "./claims.js";
import { DATABASE_URL, openIngestDatabase } from "./db.js";
import { loadIngestCatalog } from "./domains.js";
import { startFederationReconcile } from "./federation-reconcile.js";
import { FeedMetrics } from "./feed-metrics.js";
import { FeedStatusStore } from "./feed-status.js";
import { startFusedRefresh } from "./fused-refresh.js";
import {
  beginHandover,
  handoverTimeoutMs,
  rollingSession,
  verifyRollingSession,
} from "./handover.js";
import { closeImporters } from "./importers/installed.js";
import { ingestRoleFromEnv } from "./ingest-role.js";
import { startMemTelemetry } from "./mem.js";
import {
  createMetricsServer,
  metricsListenerFromEnv,
  startStatusRefresh,
} from "./metrics-server.js";
import { activeCellAttempts } from "./on-demand/fetch-cell.js";
import { onDemandDeadlineMsFromEnv } from "./on-demand/read-through.js";
import {
  closeAbandonedPollAttempts,
  readSourceOperationalStatus,
} from "./pipeline/source-status.js";
import { registerPublishRoutes } from "./publish-routes.js";
import { RateLimiter, registerRateLimit } from "./rate-limit.js";
import { maintainPartitionsAtBoot, startRecordJobs } from "./record-jobs.js";
import { startScheduler, validatePrimarySchedules } from "./scheduler.js";
import { checkIngestSecrets, readIngestSecretsKey } from "./secrets-boot.js";
import { type BackgroundJob, InFlight, onceShutdown } from "./shutdown.js";
import { createTrustProxy } from "./trust-proxy.js";

const PORT = parseInt(process.env["PORT"] || "4100", 10);
const HOST = process.env["HOST"] || "0.0.0.0";

// Public emitter feeds are rate-limited per client. Defaults suit a public
// commons feed; operators tune them via the service env.
const RATE_LIMIT_MAX = parseInt(process.env["RATE_LIMIT_MAX"] || "120", 10);
const RATE_LIMIT_WINDOW_MS = parseInt(process.env["RATE_LIMIT_WINDOW_MS"] || "60000", 10);
const TRUST_PROXY_CIDRS = process.env["TRUST_PROXY_CIDRS"];
const TRUST_PROXY_CHAIN_CIDRS = process.env["TRUST_PROXY_CHAIN_CIDRS"];

async function boot() {
  const role = ingestRoleFromEnv();
  const timeoutMs = handoverTimeoutMs();
  // A malformed operator token fails boot before anything else runs.
  const operatorToken = role === "primary" ? operatorTokenFromEnv() : undefined;
  // Both roles can share one configuration. Validate the chain before taking
  // any database locks, but keep the legacy first-hop setting primary-only.
  const trustProxy = createTrustProxy(
    role === "primary" ? TRUST_PROXY_CIDRS : undefined,
    TRUST_PROXY_CHAIN_CIDRS,
  );
  const metricsListener = metricsListenerFromEnv(PORT);
  // The OAuth2 grants' tokens are sealed with it: a missing or malformed key
  // fails boot, and so, after the migrations, does one that is not the key
  // the check row, the stored grants and the stored private keys were sealed
  // with.
  const secretsKey = readIngestSecretsKey(process.env);
  // Required: a missing or malformed id fails boot before the database is
  // touched, and, after the migrations, so does one other than the id the
  // first ingest process sealed.
  const instanceId = resolveInstanceId();
  const crowd = resolveCrowdCredit(process.env, instanceId);
  // So does a malformed batch size, before a write would throw on it.
  const writeBatchSize = writeBatchSizeFromEnv();
  const eventClasses = eventClassesFromEnv();
  coreLog.info(
    `[ingest] instance id ${instanceId}, role ${role}, ${writeBatchSize} rows per write batch`,
  );
  const model = productionRegistry();
  const catalog = await loadIngestCatalog();
  // A selection that cannot be read fails here, before any database is touched.
  const selection = readSelection(catalog, instanceId);
  const work = { role, feeds: claimableFeeds(selection) };
  const primary = role === "primary";
  const session = timeoutMs ? rollingSession(work) : undefined;
  const { sql, apiSql, maintenanceSql, claimsSql } = openIngestDatabase(session);
  // What a rolling replacement has to agree on before it may answer a read.
  const foretold = session
    ? primary
      ? await previewAcquisition(claimsSql, selection)
      : { plan: await verifyDelegation(claimsSql, selection), changes: 0 }
    : undefined;
  const handover =
    session && foretold
      ? await beginHandover(claimsSql, work, foretold.plan, timeoutMs, session)
      : undefined;
  if (!handover) {
    // A conflicting process must fail before it changes the running service's schema.
    await claimIngestWork(claimsSql, work);
    coreLog.info("[ingest] applying database migrations…");
    await runMigrations(DATABASE_URL);
    coreLog.info("[ingest] migrations applied");
  }
  if (session) await verifyRollingSession(sql, session);
  let standby = handover?.standby ?? false;
  await checkIngestSecrets(sql, secretsKey, standby ? "verify" : "seal");
  if (standby) {
    if ((await verifyInstanceId(sql, instanceId)) !== "match") {
      throw new Error("no sealed instance id to verify for ingest handover");
    }
    if (primary) validatePrimarySchedules();
  } else {
    await sealInstanceId(sql, instanceId);
  }
  if (standby && foretold && foretold.changes > 0) {
    throw new Error("the feed approvals do not match this process; use a stop-first start");
  }
  /** Settles what this process may ask for, against what the primary committed. */
  const settle = () =>
    primary
      ? commitAcquisition(sql, selection, foretold?.plan.authority)
      : verifyDelegation(sql, selection, foretold?.plan.authority);
  // A standby reads through under the authority the running process has. It
  // is checked again, and committed, before the standby takes over.
  const plan = standby && foretold ? foretold.plan : await settle();
  await assertStoredCodesRegistered(sql, model);
  logAcquisition(plan, coreLog);

  // A feeds process serves its health only: the primary serves the API.
  const app = Fastify(
    primary
      ? {
          logger: true,
          routerOptions: recordRouterOptions,
          trustProxy,
        }
      : { logger: true },
  );
  const limiter = new RateLimiter({ max: RATE_LIMIT_MAX, windowMs: RATE_LIMIT_WINDOW_MS });
  if (primary) {
    // The scope hook runs first: the limiter lets the operator through.
    registerScope(app, operatorToken);
    registerRateLimit(app, limiter);
  }

  app.get("/status", async (_req, reply) => {
    return reply.send({
      status: "ok",
      service: "openconditions-ingest",
      ...(handover && { work: standby ? "standby" : "active" }),
    });
  });

  const statusStore = new FeedStatusStore();
  // The on-demand cell fetches and feed polls shutdown waits for.
  const inFlight = new InFlight();
  if (primary && apiSql) {
    registerPublishRoutes(app, apiSql, statusStore, catalog, plan);
    registerApiRoutes(app, apiSql, {
      registry: model,
      catalog,
      crowd,
      // undici's fetch, not the global: the egress guard pins its sockets.
      onDemand: {
        // Only the approved ones: the token of a read widens its scope, not this.
        catalog: { feeds: plan.onDemand },
        fetch: undiciFetch as unknown as typeof fetch,
        deadlineMs: onDemandDeadlineMsFromEnv(),
        instanceId,
        inFlight,
      },
    });
  }

  // A standby can serve scrapes but reports no feeds until it owns their polls.
  const metrics = metricsListener && new FeedMetrics();
  const metricsApp = metrics && createMetricsServer(metrics, metricsListener?.token);
  const controller = new AbortController();
  const { signal } = controller;
  const stop = [() => controller.abort(), () => limiter.destroy(), startMemTelemetry()];
  const background: BackgroundJob[] = [inFlight];

  async function startWork() {
    if (primary) {
      await maintainPartitionsAtBoot(maintenanceSql, model, () => new Date());
      await syncEventPublication(sql, eventClasses);
    }
    const abandoned = await closeAbandonedPollAttempts(
      sql,
      plan.scope,
      primary && standby ? activeCellAttempts : undefined,
    );
    if (abandoned > 0) coreLog.warn(`[ingest] closed ${abandoned} poll attempt(s) left running`);
    if (signal.aborted) return;
    const stopScheduler = startScheduler(sql, maintenanceSql, statusStore, plan, {
      secretsKey,
      inFlight,
      ...(metrics ? { metrics } : {}),
    });
    const stopRecordJobs = startRecordJobs(sql, maintenanceSql, {
      registry: model,
      instanceId,
      feeds: catalog.feeds,
      primary,
    });
    stop.push(stopScheduler, stopRecordJobs);
    if (metrics) stop.push(startStatusRefresh(metrics, () => readSourceOperationalStatus(sql)));
    if (primary) {
      // The fusions a catalogue change (or an unfinished refresh) left outdated,
      // in the background; until a feature's batch commits, the read-time check
      // on `fused_sources` withholds a public fused reading a now-restricted source
      // contributed to.
      const fusedRefresh = startFusedRefresh((opts) =>
        refreshOutdatedFusions(sql, {
          registry: model,
          instanceId,
          now: () => new Date().toISOString(),
          ...opts,
        }),
      );
      // The events a catalogue flip of `restricted` (or an unfinished
      // reconcile) left owed, in the background: deletes for a source turned
      // restricted, creates for one turned public. Until then the outbox
      // withholds a now-restricted source's earlier changes.
      const federationReconcile = startFederationReconcile((opts) =>
        reconcileFederation(sql, opts),
      );
      background.unshift(fusedRefresh, federationReconcile);
    }
  }

  if (!standby) await startWork();
  const close = onceShutdown({
    stop,
    background,
    app: { close: () => Promise.all([app.close(), metricsApp?.close()]) },
    databases: apiSql ? [sql, apiSql, maintenanceSql] : [sql, maintenanceSql],
  });
  // Keep the claims session until process exit. A fetch that outlives the
  // drain budget must not resume after the replacement starts polling.
  const stopProcess = async () => {
    await close();
    // A reader still at work when the budget ended is stopped with the service.
    await closeImporters();
    process.exit(0);
  };
  process.on("SIGTERM", stopProcess);
  process.on("SIGINT", stopProcess);

  if (metricsApp && metricsListener) {
    const { host, port } = metricsListener;
    await metricsApp.listen({ host, port });
    if (signal.aborted) return;
    coreLog.info(`[ingest] serving metrics on ${host}:${port}`);
  }
  await app.listen({ port: PORT, host: HOST });
  coreLog.info(`[ingest] listening on ${HOST}:${PORT}`);
  if (handover && !signal.aborted) {
    // Drain promotion like a poll. A stop during the wait must never arm timers.
    const promote = async () => {
      if (standby) {
        coreLog.info("[ingest] standby, waiting for the previous process to stop");
        await handover.wait(signal);
        if (signal.aborted) return;
        await settle();
        await assertStoredCodesRegistered(sql, model);
        if (signal.aborted) return;
        await startWork();
        if (signal.aborted) return;
        standby = false;
      }
      await handover.ready();
      coreLog.info("[ingest] active");
    };
    try {
      await inFlight.track(promote());
    } catch (err) {
      if (signal.aborted) return;
      await close();
      throw err;
    }
  }
}

boot().catch((err) => {
  coreLog.error("[ingest] fatal:", err);
  process.exit(1);
});
