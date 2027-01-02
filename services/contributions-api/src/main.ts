/**
 * Boot entry for the contributions service: opens the shared postgres pool,
 * waits until the ingest service has migrated the database to this build's
 * schema version, builds the Fastify app, and listens. Tests import build()
 * from server.ts instead of running this file.
 */

import {
  assertStoredCodesRegistered,
  closeServer,
  coreLog,
  createManagedScheduler,
  resolveInstanceId,
  schemaWaitTimeoutMs,
  secretsKeyFromEnv,
  waitForInstanceId,
  waitForRecovery,
  waitForSchemaVersion,
  waitForSecretsKeyCheck,
} from "@openconditions/core/server";
import { requireCredential } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { writeBatchSizeFromEnv } from "@openconditions/storage";
import postgres from "postgres";
import {
  isCrossValidateSweepEnabled,
  singleFlight,
  sweepCrossValidate,
  sweepCrossValidateObservations,
  withdrawLapsedMatches,
} from "./evidence/crossValidateSweep.js";
import { resolveRelayTrust } from "./relay.js";
import { build } from "./server.js";
import { resolveTrustedProxies } from "./trusted-proxies.js";

const PORT = parseInt(process.env["PORT"] || "4200", 10);
const HOST = process.env["HOST"] || "0.0.0.0";

/**
 * How often the feed-arrives-later sweep re-runs cross-validation over
 * still-unresolved crowd reports. A few minutes: an official feed confirming a
 * crowd report is not latency-critical, and this only patches the case the
 * landing hook misses.
 */
const CROSS_VALIDATE_SWEEP_MS = 3 * 60_000;

async function boot() {
  const url = requireCredential(process.env, "DATABASE_URL");
  // A malformed timeout, write batch size or proxy list, or a missing or
  // malformed key, fails boot before the database is read.
  const schemaWaitMs = schemaWaitTimeoutMs(process.env, "OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS");
  writeBatchSizeFromEnv(process.env);
  const secretsKey = secretsKeyFromEnv(process.env);
  const instanceId = resolveInstanceId(process.env);
  resolveRelayTrust(process.env);
  resolveTrustedProxies(process.env);

  // Requests and short sweeps only: a statement past 30 s or a lock wait past
  // 10 s fails rather than holding one of the five connections. Startup
  // parameters, as the database and role may be shared with another application.
  const sql = postgres(url, {
    max: 5,
    idle_timeout: 30,
    connect_timeout: 10,
    connection: {
      application_name: "openconditions-contributions-api",
      statement_timeout: 30_000,
      lock_timeout: 10_000,
      idle_in_transaction_session_timeout: 60_000,
    },
  });
  // The ingest service migrates; this service only reads the version it reached.
  await waitForSchemaVersion(sql, {
    timeoutMs: schemaWaitMs,
    onWait: (found, expected) =>
      coreLog.info(
        `[contributions-api] waiting for the ingest service to migrate the database to ${expected.tag}: ${found}`,
      ),
  });
  coreLog.info("[contributions-api] database schema is at this build's version");
  // The ingest service seals the key check right after migrating; a key other
  // than the ingest service's stops the boot before an issuer key is sealed.
  await waitForSecretsKeyCheck(sql, secretsKey, {
    timeoutMs: schemaWaitMs,
    onWait: () =>
      coreLog.info("[contributions-api] waiting for the ingest service to seal the key check"),
  });
  // The crowd records it lands carry the instance id; one other than the id
  // the ingest service sealed stops the boot.
  await waitForInstanceId(sql, instanceId, {
    timeoutMs: schemaWaitMs,
    onWait: () =>
      coreLog.info("[contributions-api] waiting for the ingest service to seal the instance id"),
  });
  // A restored instance takes no report before every later block is in.
  await waitForRecovery(sql, {
    onWait: () =>
      coreLog.info(
        "[contributions-api] waiting: the instance was restored and is held until it is resumed",
      ),
  });
  const registry = productionRegistry();
  await assertStoredCodesRegistered(sql, registry);
  const app = await build({ sql, registry });

  // Feed-arrives-later cross-match cron: re-runs the cross-validation over
  // still-unresolved crowd reports so an official feed that lands AFTER a crowd
  // report retroactively routes it. Opt out with OPENCONDITIONS_CROSS_VALIDATE_SWEEP=off.
  const scheduler = createManagedScheduler();
  // A report can also be matched as it lands, so this goes on without the sweep.
  const withdraw = singleFlight(async () => {
    const log = (msg: string) => coreLog.info(msg);
    try {
      const n = await withdrawLapsedMatches(sql, registry, new Date().toISOString(), { log });
      if (n > 0) log(`[contributions-api] took back ${n} official match(es) that no longer stand`);
    } catch (err) {
      coreLog.error("[contributions-api] taking back official matches failed:", err);
    }
  });
  scheduler.every("lapsed-official-matches", CROSS_VALIDATE_SWEEP_MS, withdraw);
  if (isCrossValidateSweepEnabled(process.env)) {
    // Each sweep gets a fresh clock and an independent failure boundary.
    const run = async (
      sweep: typeof sweepCrossValidate | typeof sweepCrossValidateObservations,
      label: string,
      verb: "routed" | "resolved" = "routed",
    ) => {
      try {
        const result = await sweep(sql, registry, new Date().toISOString(), {
          log: (msg) => coreLog.info(msg),
        });
        if (result.scanned > 0) {
          coreLog.info(
            `[contributions-api] ${label}: scanned ${result.scanned}, ${verb} ${result.routed}`,
          );
        }
      } catch (err) {
        coreLog.error(`[contributions-api] ${label} failed:`, err);
      }
    };
    const runSweep = singleFlight(async () => {
      await run(sweepCrossValidate, "cross-validate sweep");
      await run(sweepCrossValidateObservations, "observation cross-validate sweep", "resolved");
    });
    scheduler.every("cross-validate-sweep", CROSS_VALIDATE_SWEEP_MS, runSweep);
  }

  const close = async () => {
    scheduler.close();
    await closeServer(app);
    // A statement whose client is gone ends with its connection.
    await sql.end({ timeout: 5 });
  };
  process.on("SIGTERM", close);
  process.on("SIGINT", close);

  await app.listen({ port: PORT, host: HOST });
  coreLog.info(`[contributions-api] listening on ${HOST}:${PORT}`);
}

boot().catch((err) => {
  coreLog.error("[contributions-api] fatal:", err);
  process.exit(1);
});
