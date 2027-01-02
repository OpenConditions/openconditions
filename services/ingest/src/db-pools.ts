import { type IngestRole, parsePoolMax } from "@openconditions/core/server";
import type postgres from "postgres";
import { ingestRoleFromEnv } from "./ingest-role.js";
import { SIZED_JSON } from "./query-runner.js";

/**
 * Default PostgreSQL pool maxima per ingest process role. Under OpenMapX,
 * `openconditions-ingest`, `openconditions-ingest-heavy`,
 * boot migrations and ops CLIs all share the `openconditions_ingest` role, which
 * the platform provisions with `CONNECTION LIMIT 20`. Defaults stay inside that
 * budget (11 primary + 6 heavy + 1 migration + 2 ops CLI = 20);
 * standalone deployments with a dedicated role can raise them via env overrides.
 */
export const INGEST_POOL_DEFAULTS = {
  primary: { writer: 4, api: 3, maintenance: 2, authority: 1, lease: 1 },
  heavy: { writer: 3, api: 0, maintenance: 1, authority: 1, lease: 1 },
} as const;

export interface IngestPoolLimits {
  role: IngestRole;
  writer: number;
  api: number;
  maintenance: number;
  authority: number;
  lease: number;
}

export interface IngestPoolOptions {
  writer: postgres.Options<Record<string, postgres.PostgresType>>;
  /** Absent in the `heavy` role, which serves `/status` only and never runs API queries. */
  api: postgres.Options<Record<string, postgres.PostgresType>> | undefined;
  maintenance: postgres.Options<Record<string, postgres.PostgresType>>;
  authority: postgres.Options<Record<string, postgres.PostgresType>>;
  lease: postgres.Options<Record<string, postgres.PostgresType>>;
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
    authority: defaults.authority,
    lease: defaults.lease,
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
            types: { json: SIZED_JSON },
            idle_timeout: 30,
            connect_timeout: 10,
          }
        : undefined,
    maintenance: {
      connection: {
        application_name: "openconditions-ingest-maintenance",
        // A job writes in transactions alone, each of which is held to the role (`underRole`).
        default_transaction_read_only: true,
        statement_timeout: 60 * 60_000,
        lock_timeout: 5_000,
        idle_in_transaction_session_timeout: 15 * 60_000,
      },
      max: limits.maintenance,
      idle_timeout: 30,
      connect_timeout: 10,
    },
    authority: {
      connection: {
        application_name: "openconditions-ingest-authority",
        statement_timeout: 10_000,
        lock_timeout: 5_000,
        idle_in_transaction_session_timeout: 10_000,
      },
      max: limits.authority,
      idle_timeout: 0,
      connect_timeout: 5,
    },
    lease: {
      connection: {
        application_name: "openconditions-ingest-lease",
        statement_timeout: 10_000,
        lock_timeout: 5_000,
        idle_in_transaction_session_timeout: 10_000,
      },
      max: limits.lease,
      idle_timeout: 0,
      connect_timeout: 5,
    },
  };
}
