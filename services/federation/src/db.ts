import type postgres from "postgres";

/**
 * Default PostgreSQL pool maxima for the federation service. Under OpenMapX,
 * the dedicated role allows 20 connections. The service uses two for HTTP
 * and crons and one for the process lock, leaving room for the admin CLI.
 */
export const FEDERATION_POOL_DEFAULTS = {
  api: 2,
  lock: 1,
} as const;

function parsePoolMax(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) >= 2 ** 32) {
    throw new Error(`${key}: "${env[key]}" must be a positive integer`);
  }
  return Number(raw);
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

export async function ownsObservationPartitions(sql: postgres.Sql): Promise<boolean> {
  const [table] = await sql<{ owner: boolean }[]>`
    SELECT pg_has_role(relowner, 'USAGE') AS owner
    FROM pg_class WHERE oid = 'conditions.observation'::regclass`;
  return table?.owner === true;
}
