import type postgres from "postgres";
import { type IngestRole, ingestRoleFromEnv } from "./ingest-role.js";

/**
 * Default PostgreSQL pool maxima per ingest process role. Under OpenMapX,
 * `openconditions-ingest`, `openconditions-ingest-heavy`, `openconditions-federation`,
 * boot migrations and ops CLIs all share the `openconditions_ingest` role, which
 * the platform provisions with `CONNECTION LIMIT 20`. Defaults stay inside that
 * budget (10 primary + 5 feeds + 3 federation + 1 migration + 1 ops CLI = 20);
 * standalone deployments with a dedicated role can raise them via env overrides.
 */
export const INGEST_POOL_DEFAULTS = {
  primary: { writer: 4, api: 3, maintenance: 2, claims: 1 },
  feeds: { writer: 3, api: 0, maintenance: 1, claims: 1 },
} as const;

export interface IngestPoolLimits {
  role: IngestRole;
  writer: number;
  api: number;
  maintenance: number;
  claims: number;
}

export interface IngestPoolOptions {
  writer: postgres.Options<Record<string, postgres.PostgresType>>;
  /** Absent in the `feeds` role, which serves `/status` only and never runs API queries. */
  api: postgres.Options<Record<string, postgres.PostgresType>> | undefined;
  maintenance: postgres.Options<Record<string, postgres.PostgresType>>;
  claims: postgres.Options<Record<string, postgres.PostgresType>>;
}

function parsePoolMax(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${key}: "${env[key]}" must be a positive integer`);
  }
  return Number.parseInt(raw, 10);
}

/** Resolves each ingest pool's maximum size for the process role and optional env overrides. */
export function resolveIngestPoolLimits(env: NodeJS.ProcessEnv = process.env): IngestPoolLimits {
  const role = ingestRoleFromEnv(env);
  const defaults = INGEST_POOL_DEFAULTS[role];
  return {
    role,
    writer: parsePoolMax(env, "OPENCONDITIONS_DB_WRITER_MAX", defaults.writer),
    api: role === "primary" ? parsePoolMax(env, "OPENCONDITIONS_DB_API_MAX", defaults.api) : 0,
    maintenance: parsePoolMax(env, "OPENCONDITIONS_DB_MAINTENANCE_MAX", defaults.maintenance),
    claims: defaults.claims,
  };
}

/** Builds the client options of every pool an ingest process opens. */
export function ingestPoolOptions(env: NodeJS.ProcessEnv = process.env): IngestPoolOptions {
  const limits = resolveIngestPoolLimits(env);
  return {
    writer: {
      connection: {
        application_name: "openconditions-ingest-writer",
        statement_timeout: 5 * 60_000,
        lock_timeout: 60_000,
        idle_in_transaction_session_timeout: 10 * 60_000,
      },
      max: limits.writer,
      idle_timeout: 30,
      connect_timeout: 10,
    },
    api:
      limits.api > 0
        ? {
            connection: {
              application_name: "openconditions-ingest-api",
              statement_timeout: 20_000,
              lock_timeout: 5_000,
              idle_in_transaction_session_timeout: 60_000,
            },
            max: limits.api,
            idle_timeout: 30,
            connect_timeout: 10,
          }
        : undefined,
    maintenance: {
      connection: {
        application_name: "openconditions-ingest-maintenance",
        statement_timeout: 60 * 60_000,
        lock_timeout: 5_000,
        idle_in_transaction_session_timeout: 15 * 60_000,
      },
      max: limits.maintenance,
      idle_timeout: 30,
      connect_timeout: 10,
    },
    claims: {
      connection: { application_name: "openconditions-ingest-claims" },
      max: limits.claims,
      idle_timeout: 0,
      max_lifetime: 0,
      connect_timeout: 10,
    },
  };
}
