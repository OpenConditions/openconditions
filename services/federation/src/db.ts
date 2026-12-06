import type postgres from "postgres";

/**
 * Default PostgreSQL pool maxima for the federation service. Under OpenMapX,
 * federation shares the `openconditions_ingest` role (`CONNECTION LIMIT 20`)
 * with `openconditions-ingest` (10), `openconditions-ingest-heavy` (5), boot
 * migrations (1) and an ops CLI (1), leaving 3 connections here (2 for HTTP
 * requests and batched crons, 1 for the single-process advisory lock).
 */
export const FEDERATION_POOL_DEFAULTS = {
  api: 2,
  lock: 1,
} as const;

function parsePoolMax(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${key}: "${env[key]}" must be a positive integer`);
  }
  return Number.parseInt(raw, 10);
}

/**
 * Options for the federation service's main request and cron pool.
 * Standalone deployments with a dedicated role can override the maximum via
 * `OPENCONDITIONS_DB_POOL_MAX`.
 */
export function federationPoolOptions(
  env: NodeJS.ProcessEnv = process.env,
): postgres.Options<Record<string, postgres.PostgresType>> {
  return {
    max: parsePoolMax(env, "OPENCONDITIONS_DB_POOL_MAX", FEDERATION_POOL_DEFAULTS.api),
    idle_timeout: 30,
    connect_timeout: 10,
    connection: {
      application_name: "openconditions-federation-api",
      statement_timeout: 30_000,
      lock_timeout: 10_000,
      idle_in_transaction_session_timeout: 60_000,
    },
  };
}

/** Options for the dedicated single-connection advisory lock pool. */
export function federationLockPoolOptions(): postgres.Options<
  Record<string, postgres.PostgresType>
> {
  return {
    max: FEDERATION_POOL_DEFAULTS.lock,
    idle_timeout: 0,
    connect_timeout: 10,
    onnotice: () => {},
    connection: { application_name: "openconditions-federation-lock" },
  };
}
