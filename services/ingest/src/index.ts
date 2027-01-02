import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  answerNotFound,
  assertStoredCodesRegistered,
  closeServer,
  coreLog,
  requestLog,
  resolveInstanceId,
  runMigrations,
  sealInstanceId,
  verifyInstanceId,
} from "@openconditions/core/server";
import { type Catalog, resolveCrowdCredit } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  eventClassesFromEnv,
  type InstanceRevision,
  readInstanceRevision,
  syncEventPublication,
  writeBatchSizeFromEnv,
} from "@openconditions/storage";
import Fastify, { type FastifyInstance } from "fastify";
import { fetch as undiciFetch } from "undici";
import { logAcquisition } from "./acquisition/log.js";
import type { AcquisitionPlan } from "./acquisition/plan.js";
import { networkJobsFromEnv } from "./acquisition/selection.js";
import { adminListenerFromEnv } from "./admin/listener.js";
import { createAdminServer } from "./admin/server.js";
import { atWork } from "./api/bounds.js";
import { recordRouterOptions, registerApiRoutes } from "./api/routes.js";
import { operatorTokenFromEnv, registerScope } from "./api/scope.js";
import { type RoleLease, rolesKnown, type WorkAuthority } from "./authority/lease.js";
import { closeAbandonedAttempts } from "./authority/permit.js";
import { underRole } from "./authority/role-sql.js";
import {
  assertHandoverSchema,
  handoverCompatibility,
  handoverTimeoutMs,
  takeRole,
} from "./authority/takeover.js";
import { roomReader, StorageGuard } from "./capacity/guard.js";
import { startSelectionCleanup } from "./capacity/selection-cleanup.js";
import { registerClientBounds } from "./client-bounds.js";
import { credentialSource } from "./credentials/source.js";
import { DATABASE_URL, openIngestDatabase } from "./db.js";
import { resolveIngestPoolLimits } from "./db-pools.js";
import { FeedMetrics } from "./feed-metrics.js";
import { FeedStatusStore } from "./feed-status.js";
import { releaseArtifacts } from "./importers/artifacts.js";
import { closeImporters, useArtifacts } from "./importers/installed.js";
import { ingestRoleFromEnv } from "./ingest-role.js";
import { createAdoption, createPreflightResponder } from "./instance/adoption.js";
import { readAttention } from "./instance/attention.js";
import { openInstance } from "./instance/context.js";
import { InstanceOperations } from "./instance/operations.js";
import { settleInstance } from "./instance/settle.js";
import { logReport, type RoleView, readRoleView } from "./instance/view.js";
import { startMemTelemetry } from "./mem.js";
import {
  createMetricsServer,
  metricsListenerFromEnv,
  startStatusRefresh,
} from "./metrics-server.js";
import { DemandBudget, demandLimitsFromEnv } from "./on-demand/budget.js";
import { Gate } from "./on-demand/gate.js";
import { onDemandDeadlineMsFromEnv } from "./on-demand/read-through.js";
import { archiveDir } from "./pipeline/archive-build.js";
import { readSourceOperationalStatus } from "./pipeline/source-status.js";
import { registerPublishRoutes } from "./publish-routes.js";
import { RateLimiter, registerRateLimit } from "./rate-limit.js";
import { rawArchiveOptionsFromEnv } from "./raw/archive.js";
import { maintainPartitionsAtBoot, startRecordJobs } from "./record-jobs.js";
import { cleanUpAfterPolicyChange } from "./restriction-cleanup.js";
import { startScheduler, validatePrimarySchedules } from "./scheduler.js";
import { checkIngestSecrets, readIngestSecretsKey } from "./secrets-boot.js";
import { databaseMarker, holdUnnoted, unnotedRestore } from "./setup/database-mark.js";
import { type BackgroundJob, exitAfter, InFlight, onceShutdown, shutdown } from "./shutdown.js";
import { registerStatusRoute } from "./status-route.js";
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
  const controller = new AbortController();
  const { signal } = controller;
  const role = ingestRoleFromEnv();
  const primary = role === "primary";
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
  const adminListener = primary ? adminListenerFromEnv([PORT, metricsListener?.port]) : undefined;
  // The OAuth2 grants' tokens are sealed with it: a missing or malformed key
  // fails boot, and so, after the migrations, does one that is not the key
  // the check row, the stored grants and the stored private keys were sealed
  // with.
  const secretsKey = readIngestSecretsKey(process.env);
  // Required: a missing or malformed id fails boot before the database is
  // touched, and, after the migrations, so does one other than the id the
  // primary sealed.
  const instanceId = resolveInstanceId();
  const crowd = resolveCrowdCredit(process.env, instanceId);
  // So does a malformed batch size, before a write would throw on it.
  const writeBatchSize = writeBatchSizeFromEnv();
  const eventClasses = eventClassesFromEnv();
  coreLog.info(
    `[ingest] instance id ${instanceId}, role ${role}, ${writeBatchSize} rows per write batch`,
  );
  const model = productionRegistry();
  const { sql, apiSql, maintenanceSql, authoritySql, leaseSql } = openIngestDatabase();
  // Validate the bundled manifest, if present, before taking a role.
  const instance = await openInstance(sql, instanceId, secretsKey);
  const credentials = credentialSource(sql, instance);
  const established = await rolesKnown(leaseSql);
  if (!primary || timeoutMs || established) await assertHandoverSchema(leaseSql, timeoutMs > 0);
  const verifyInstallation = async () => {
    if ((await verifyInstanceId(sql, instanceId)) !== "match") {
      throw new Error("no sealed instance id: start the primary first");
    }
    await checkIngestSecrets(sql, secretsKey, "verify");
  };
  if (!primary) await verifyInstallation();
  // Follows the instance once this process is at work; a lease renews before then.
  let follow: ((revision: InstanceRevision) => Promise<void>) | undefined;
  const answerPreflights = createPreflightResponder(instance);
  const networkJobs = primary ? networkJobsFromEnv() : null;
  const databases = [sql, apiSql, maintenanceSql, authoritySql, leaseSql].filter(
    (pool) => pool !== undefined,
  );
  /** Shuts down what there is so far; the whole service once it is built. */
  let close: () => Promise<unknown> = () => shutdown({ stop: [], background: [], databases });
  // A reader still at work when the budget ended is stopped with the service.
  const end = () => close().then(closeImporters);
  /** Takes up the role: from the very moment it is lost, this process ends. */
  const hold = (lease: RoleLease) => {
    held = lease;
    const lost = () => {
      if (signal.aborted || leaving) return;
      coreLog.error("[ingest] stopping:", lease.signal.reason);
      void exitAfter(end, 1);
    };
    if (lease.signal.aborted) lost();
    else lease.signal.addEventListener("abort", lost, { once: true });
  };
  const markDatabase = databaseMarker(sql, { role, instanceId, env: process.env });
  const take = async () =>
    takeRole(leaseSql, {
      role,
      store: authoritySql,
      onRevision: (revision) => void follow?.(revision),
      onRenewed: (revision) => {
        markDatabase(revision);
        if (held !== undefined && follow !== undefined) answerPreflights(held.owner);
      },
      ...(timeoutMs
        ? { compatibility: handoverCompatibility({ role, networkJobs }), timeoutMs }
        : {}),
    });
  const unnoted = await unnotedRestore(leaseSql, instanceId, process.env);
  // Before there is a lease: whatever ends this start later, the next one finds the instance held.
  if (unnoted !== undefined && (await verifyInstanceId(sql, instanceId)) === "match") {
    await holdUnnoted(sql, unnoted);
  }
  // Only a new installation needs its tables before there can be a lease.
  if (!established && primary && timeoutMs === 0) await runMigrations(DATABASE_URL);
  const takeover = await take();
  if (takeover.state === "active") hold(takeover.lease);
  else leaveStandby = takeover.leave;
  // Refresh grants only after the primary has won its role.
  if (established && primary && timeoutMs === 0) await runMigrations(DATABASE_URL);
  let standby = takeover.state === "standby";
  if (standby) {
    if (primary) {
      await verifyInstallation();
      validatePrimarySchedules();
    }
  } else {
    if (primary) {
      await checkIngestSecrets(sql, secretsKey, "seal");
      await sealInstanceId(sql, instanceId);
    }
    if (primary) await settleInstance(instance);
  }
  // A standby answers from storage under what the running process committed. It
  // settles its own image's release, as any primary does, once it takes over.
  let view = await readRoleView(instance, role);
  useArtifacts(releaseArtifacts(view.release));
  await assertStoredCodesRegistered(sql, model);
  logAcquisition(view.plan, coreLog);
  // The routes hold on to these; what they read of them is always the view in force.
  const guard = new StorageGuard(
    roomReader(maintenanceSql, () => view.capacity, {
      raw: rawArchiveOptionsFromEnv().dir,
      ...(primary ? { archive: archiveDir() } : {}),
    }),
    undefined,
    { sql, owner: () => authority.owner },
  );
  const catalog = liveCatalog(() => view);
  const livePlan = livePlanOf(() => view);

  // While a restored instance is held, no later denial may be in yet: it answers nothing but its health.
  const refuseWhileHeld = (app: FastifyInstance) =>
    app.addHook("onRequest", async (req, reply) => {
      if (!view.held || req.routeOptions.url === "/status") return;
      reply.header("Retry-After", "60");
      return reply.status(503).send({ error: "the instance was restored and is still held" });
    });
  // A heavy process serves its health only: the primary serves the API.
  const app = Fastify(
    primary
      ? {
          logger: requestLog,
          routerOptions: recordRouterOptions,
          trustProxy,
          // A request is a few lines, and a subscription's body 64 KiB at most.
          requestTimeout: 30_000,
        }
      : { logger: requestLog },
  );
  app.setNotFoundHandler(answerNotFound);
  const limiter = new RateLimiter({ max: RATE_LIMIT_MAX, windowMs: RATE_LIMIT_WINDOW_MS });
  refuseWhileHeld(app);
  if (primary) {
    // The scope hook runs first: the limiter lets the operator through.
    registerScope(app, operatorToken);
    registerRateLimit(app, limiter);
    registerClientBounds(app, { limiter, atWork: atWork(resolveIngestPoolLimits().api) });
  }

  const statusStore = new FeedStatusStore();
  // What the API may ask publishers under: nothing while another process holds the role.
  const authority: WorkAuthority = {
    get owner() {
      if (held === undefined) throw new Error("this process holds no role");
      return held.owner;
    },
    get assured() {
      return !standby && held?.assured === true;
    },
    get signal() {
      return held?.signal ?? controller.signal;
    },
    store: authoritySql,
  };
  const standing = {
    recovering: () => view.held,
    halted: () => view.report.halted !== undefined,
  };
  registerStatusRoute(app, {
    authority,
    standby: () => standby,
    handover: timeoutMs > 0,
    ...standing,
    restricted: () => view.revision.restrictedRevision,
  });
  // The on-demand cell fetches and feed polls shutdown waits for.
  const inFlight = new InFlight();
  if (primary && apiSql) {
    registerPublishRoutes(app, apiSql, statusStore, catalog, livePlan);
    registerApiRoutes(app, apiSql, {
      registry: model,
      secretsKey,
      catalog,
      crowd,
      // undici's fetch, not the global: the egress guard pins its sockets.
      onDemand: {
        // Only the approved ones: the token of a read widens its scope, not this.
        catalog: {
          get feeds() {
            return view.plan.onDemand;
          },
        },
        get importers() {
          return view.importers;
        },
        get unprovided() {
          return view.plan.unprovided;
        },
        credentialSource: credentials,
        fetch: undiciFetch as unknown as typeof fetch,
        deadlineMs: onDemandDeadlineMsFromEnv(),
        instanceId,
        inFlight,
        authority,
        demand: new DemandBudget(demandLimitsFromEnv()),
        // One connection is left to reads of what is stored, where there is more than one.
        databaseTurns: new Gate(Math.max(1, resolveIngestPoolLimits().api - 1)),
        held: () => guard.holds("demand"),
        storage: guard,
      },
    });
  }

  // A standby can serve scrapes but reports no feeds until it owns their polls.
  const metrics = metricsListener && new FeedMetrics();
  metrics?.watchStorage(guard);
  metrics?.watchInstance(standing);
  const metricsApp = metrics && createMetricsServer(metrics, metricsListener?.token);
  // Its own listener, and neither the public routes nor the schedule depend on it.
  const adminApp =
    adminListener &&
    createAdminServer({
      operations: new InstanceOperations(instance),
      instanceId,
      token: adminListener.token,
    });
  const servers = [app, metricsApp, adminApp].filter((server) => server !== undefined);
  const stop = [() => controller.abort(), () => limiter.destroy(), startMemTelemetry()];
  const background: BackgroundJob[] = [inFlight];

  async function startWork(lease: RoleLease) {
    if (primary) {
      await maintainPartitionsAtBoot(underRole(maintenanceSql, lease), model, () => new Date());
      await syncEventPublication(sql, eventClasses);
    }
    const abandoned = await closeAbandonedAttempts(sql);
    if (abandoned > 0) coreLog.warn(`[ingest] closed ${abandoned} poll attempt(s) left running`);
    await guard.look();
    if (signal.aborted || lease.signal.aborted) return;
    stop.push(guard.start());
    const scheduler = startScheduler(sql, maintenanceSql, statusStore, view.plan, {
      secretsKey,
      credentials,
      inFlight,
      guard,
      authority: lease,
      importers: view.importers,
      ...(metrics ? { metrics } : {}),
    });
    const stopRecordJobs = startRecordJobs(sql, maintenanceSql, {
      registry: model,
      instanceId,
      authority: lease,
      guard,
    });
    stop.push(() => scheduler.stop(), stopRecordJobs);
    if (metrics) {
      stop.push(
        startStatusRefresh(
          metrics,
          () => readSourceOperationalStatus(sql),
          () => readAttention(sql, view),
        ),
      );
    }
    const cleanUp = () =>
      cleanUpAfterPolicyChange({
        sql,
        maintenanceSql,
        authority: lease,
        role,
        registry: model,
        instanceId,
        background: (job) => background.unshift(job),
      });
    // What the start's own changes left to do, or an earlier process did not finish.
    cleanUp();
    let narrowing: BackgroundJob | undefined;
    stop.push(() => narrowing?.stop());
    const adopted = (next: RoleView) => {
      view = next;
      // Even a wider selection can still owe removal under an earlier one.
      if (primary) {
        narrowing?.stop();
        narrowing = startSelectionCleanup(underRole(maintenanceSql, lease), next.plan, {
          registry: model,
          instanceId,
          now: () => new Date().toISOString(),
        });
        void inFlight.track(narrowing.done);
      }
      useArtifacts(releaseArtifacts(next.release));
      void instance.cache.tidy(sql).catch(() => {});
    };
    adopted(view);
    logReport(view.report);
    lease.adopted({
      revision: view.revision.revision,
      release: view.release.digest,
      report: view.report,
    });
    follow = createAdoption({
      ctx: instance,
      role,
      initial: view,
      polled: () => view.plan.bulk.map(({ id }) => id),
      retire: (ids, why) => scheduler.retire(ids, why),
      take: (next) => {
        const limitsChanged = !isDeepStrictEqual(view.capacity, next.capacity);
        adopted(next);
        scheduler.adopt(next.plan, next.importers);
        if (limitsChanged) void inFlight.track(guard.limitsChanged());
      },
      onRestricted: cleanUp,
      adopted: (adoption) => {
        lease.adopted(adoption);
        // Said at once: whoever made the change waits to see it taken up.
        void lease.renew();
      },
    });
    // From here a renewal tells of every change; this is what was made since the view was read.
    const now = await readInstanceRevision(sql);
    if (now.revision !== view.revision.revision) void follow(now);
    lease.started();
  }

  close = onceShutdown({
    stop,
    background,
    app: { close: () => Promise.all(servers.map((server) => closeServer(server))) },
    // Free for a successor at once; cut short, the lease has to lapse first.
    drained: async () => held?.release(),
    databases,
  });
  const stopProcess = () => exitAfter(end, 0);
  process.on("SIGTERM", stopProcess);
  process.on("SIGINT", stopProcess);
  if (takeover.state === "active") await startWork(takeover.lease);
  if (signal.aborted) return;

  if (metricsApp && metricsListener) {
    const { host, port } = metricsListener;
    await metricsApp.listen({ host, port });
    if (signal.aborted) return;
    coreLog.info(`[ingest] serving metrics on ${host}:${port}`);
  }
  if (adminApp && adminListener) {
    const at = await adminApp.listen({ host: adminListener.host, port: adminListener.port });
    if (signal.aborted) return;
    coreLog.info(`[ingest] serving administration at ${at}`);
  }
  await app.listen({ port: PORT, host: HOST });
  coreLog.info(`[ingest] listening on ${HOST}:${PORT}`);
  if (timeoutMs > 0 && !signal.aborted) {
    // Drain promotion like a poll. A stop during the wait must never arm timers.
    const promote = async () => {
      if (takeover.state === "standby") {
        coreLog.info("[ingest] standby, waiting for the previous process to stop");
        const lease = await takeover.wait(signal);
        if (lease === undefined) return;
        hold(lease);
        if (signal.aborted) return;
        await assertHandoverSchema(leaseSql);
        await verifyInstallation();
        if (primary) await settleInstance(instance);
        view = await readRoleView(instance, role);
        await assertStoredCodesRegistered(sql, model);
        if (signal.aborted) return;
        await startWork(lease);
        if (signal.aborted) return;
        standby = false;
      }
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

/** A view's catalogue as an object that outlives the view. */
function liveCatalog(view: () => RoleView): Catalog {
  const live = {} as Catalog;
  for (const part of Object.keys(view().plan.catalog) as (keyof Catalog)[]) {
    Object.defineProperty(live, part, { enumerable: true, get: () => view().plan.catalog[part] });
  }
  return live;
}

/** The same for its plan. */
function livePlanOf(view: () => RoleView): AcquisitionPlan {
  const live = {} as AcquisitionPlan;
  for (const part of Object.keys(view().plan) as (keyof AcquisitionPlan)[]) {
    Object.defineProperty(live, part, { enumerable: true, get: () => view().plan[part] });
  }
  return live;
}

/** The role this process holds, once it does. */
let held: RoleLease | undefined;
/** Gives up its place as the one that waits for the role. */
let leaveStandby: (() => Promise<void>) | undefined;
/** The start failed and the process ends by itself. */
let leaving = false;

boot().catch(async (err) => {
  coreLog.error("[ingest] fatal:", err);
  leaving = true;
  // A start that failed holds nothing up: the next one need not wait for a lapse.
  const gaveUp = Promise.allSettled([held?.release(), leaveStandby?.()]);
  await Promise.race([gaveUp, sleep(2_000)]);
  process.exit(1);
});
