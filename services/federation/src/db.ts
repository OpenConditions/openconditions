import { parsePoolMax } from "@openconditions/core/server";
import type postgres from "postgres";

/**
 * Default PostgreSQL pool maxima for the federation service. Under OpenMapX,
 * the dedicated role allows 20 connections. The service uses four for HTTP,
 * the pulls and crons and one for the process lock, leaving room for the
 * admin CLI.
 */
export const FEDERATION_POOL_DEFAULTS = {
  api: 4,
  lock: 1,
} as const;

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

/** One connection remains available to outgoing checks while data and maintenance are busy. */
export function pullPools(options: ReturnType<typeof federationPoolOptions>) {
  const max = options.max ?? FEDERATION_POOL_DEFAULTS.api;
  if (max < 2)
    throw new Error(
      "Federation pull needs OPENCONDITIONS_DB_POOL_MAX of at least 2 for control traffic",
    );
  return {
    api: { ...options, max: max - 1 },
    control: {
      ...options,
      max: 1,
      connect_timeout: 2,
      connection: {
        ...options.connection,
        application_name: "openconditions-federation-control",
        statement_timeout: 2000,
        lock_timeout: 500,
      },
    },
  };
}
