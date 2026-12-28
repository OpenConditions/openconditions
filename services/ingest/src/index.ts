import {
  assertStoredCodesRegistered,
  coreLog,
  resolveInstanceId,
  runMigrations,
  sealInstanceId,
} from "@openconditions/core/server";
import { resolveCrowdCredit } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  reconcileFederation,
  refreshOutdatedFusions,
  syncSources,
  writeBatchSizeFromEnv,
} from "@openconditions/storage";
import Fastify from "fastify";
import { fetch as undiciFetch } from "undici";
import { recordRouterOptions, registerApiRoutes } from "./api/routes.js";
import { operatorTokenFromEnv, registerScope } from "./api/scope.js";
import { claimIngestWork } from "./claims.js";
import { apiSql, claimsSql, DATABASE_URL, maintenanceSql, sql } from "./db.js";
import { loadIngestCatalog } from "./domains.js";
import { startFederationReconcile } from "./federation-reconcile.js";
import { FeedMetrics } from "./feed-metrics.js";
import { FeedStatusStore } from "./feed-status.js";
import { startFusedRefresh } from "./fused-refresh.js";
import { ingestRoleFromEnv, planIngest } from "./ingest-role.js";
import { startMemTelemetry } from "./mem.js";
import {
  createMetricsServer,
  metricsListenerFromEnv,
  startStatusRefresh,
} from "./metrics-server.js";
import { onDemandDeadlineMsFromEnv } from "./on-demand/read-through.js";
import {
  closeAbandonedPollAttempts,
  readSourceOperationalStatus,
} from "./pipeline/source-status.js";
import { registerPublishRoutes } from "./publish-routes.js";
import { RateLimiter, registerRateLimit } from "./rate-limit.js";
import { maintainPartitionsAtBoot, startRecordJobs } from "./record-jobs.js";
import { startScheduler } from "./scheduler.js";
import { checkIngestSecrets, readIngestSecretsKey } from "./secrets-boot.js";
import { type BackgroundJob, InFlight, onceShutdown } from "./shutdown.js";
import { catalogueSources } from "./sources.js";
import { createTrustProxy } from "./trust-proxy.js";

const PORT = parseInt(process.env["PORT"] || "4100", 10);
const HOST = process.env["HOST"] || "0.0.0.0";

// Public emitter feeds are rate-limited per client. Defaults suit a public
// commons feed; operators tune them via the service env.
const RATE_LIMIT_MAX = parseInt(process.env["RATE_LIMIT_MAX"] || "120", 10);
const RATE_LIMIT_WINDOW_MS = parseInt(process.env["RATE_LIMIT_WINDOW_MS"] || "60000", 10);
const TRUST_PROXY_CIDRS = process.env["TRUST_PROXY_CIDRS"];

async function boot() {
  const role = ingestRoleFromEnv();
  // A malformed operator token fails boot before anything else runs.
  const operatorToken = role === "primary" ? operatorTokenFromEnv() : undefined;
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
  coreLog.info(
    `[ingest] instance id ${instanceId}, role ${role}, ${writeBatchSize} rows per write batch`,
  );
  coreLog.info("[ingest] applying database migrations…");
  await runMigrations(DATABASE_URL);
  coreLog.info("[ingest] migrations applied");
  await checkIngestSecrets(sql, secretsKey);
  await sealInstanceId(sql, instanceId);
  const model = productionRegistry();
  const catalog = await loadIngestCatalog();
  const plan = planIngest(catalog);
  await claimIngestWork(claimsSql, plan);
  const primary = plan.role === "primary";
  if (primary) {
    // The catalogue is synced first: a source this release dropped, with its
    // format, is marked inactive before the check reads the loaded formats.
    await syncSources(sql, catalogueSources(catalog));
  }
  await assertStoredCodesRegistered(sql, model);

  // A feeds process serves its health only: the primary serves the API.
  const app = Fastify(
    primary
      ? {
          logger: true,
          routerOptions: recordRouterOptions,
          trustProxy: createTrustProxy(TRUST_PROXY_CIDRS),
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
    return reply.send({ status: "ok", service: "openconditions-ingest" });
  });

  const statusStore = new FeedStatusStore();
  if (primary) await maintainPartitionsAtBoot(maintenanceSql, model, () => new Date());
  const abandoned = await closeAbandonedPollAttempts(sql, plan.scope);
  if (abandoned > 0) coreLog.warn(`[ingest] closed ${abandoned} poll attempt(s) left running`);
  // The on-demand cell fetches and feed polls shutdown waits for.
  const inFlight = new InFlight();
  if (primary && apiSql) {
    registerPublishRoutes(app, apiSql, statusStore, catalog);
    registerApiRoutes(app, apiSql, {
      registry: model,
      catalog,
      crowd,
      // undici's fetch, not the global: the egress guard pins its sockets.
      onDemand: {
        catalog,
        fetch: undiciFetch as unknown as typeof fetch,
        deadlineMs: onDemandDeadlineMsFromEnv(),
        instanceId,
        inFlight,
      },
    });
  }

  const metrics = metricsListener && new FeedMetrics();
  const stopScheduler = startScheduler(sql, maintenanceSql, statusStore, catalog, {
    feeds: plan.feeds,
    primary,
    secretsKey,
    inFlight,
    ...(metrics ? { metrics } : {}),
  });
  const metricsApp = metrics && createMetricsServer(metrics, metricsListener?.token);
  const stopStatusRefresh = metrics
    ? startStatusRefresh(metrics, () => readSourceOperationalStatus(sql))
    : () => {};
  const stopRecordJobs = startRecordJobs(sql, maintenanceSql, {
    registry: model,
    instanceId,
    feeds: catalog.feeds,
    primary,
  });
  const stopMemTelemetry = startMemTelemetry();
  const background: BackgroundJob[] = [inFlight];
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
    // The outbox entries a catalogue flip of `restricted` (or an unfinished
    // reconcile) left owed, in the background: deletes for a source turned
    // restricted, creates for one turned public. Until then the outbox
    // withholds a now-restricted source's earlier changes.
    const federationReconcile = startFederationReconcile((opts) => reconcileFederation(sql, opts));
    background.unshift(fusedRefresh, federationReconcile);
  }
  const close = onceShutdown({
    stop: [
      stopScheduler,
      stopRecordJobs,
      stopMemTelemetry,
      stopStatusRefresh,
      () => limiter.destroy(),
    ],
    background,
    app: { close: () => Promise.all([app.close(), metricsApp?.close()]) },
    // The claims end last, once nothing of this process polls.
    databases: apiSql ? [sql, apiSql, maintenanceSql, claimsSql] : [sql, maintenanceSql, claimsSql],
  });
  process.on("SIGTERM", close);
  process.on("SIGINT", close);

  await app.listen({ port: PORT, host: HOST });
  coreLog.info(`[ingest] listening on ${HOST}:${PORT}`);
  if (metricsApp && metricsListener) {
    const { host, port } = metricsListener;
    await metricsApp.listen({ host, port });
    coreLog.info(`[ingest] serving metrics on ${host}:${port}`);
  }
}

boot().catch((err) => {
  coreLog.error("[ingest] fatal:", err);
  process.exit(1);
});
