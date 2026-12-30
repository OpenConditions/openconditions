import type postgres from "postgres";

/**
 * What one ingest process runs. The `primary` serves the HTTP API, runs the
 * work one process of a deployment must run (catalogue sync, partitions,
 * rollups, the sweep, the binding drain, the segment and nightly jobs, the
 * boot repairs) and polls the approved feeds not delegated; a `feeds` process
 * only polls the delegated ones, so slow feeds stop delaying the rest.
 */
export type IngestRole = "primary" | "feeds";

/**
 * The sources whose leftovers (poll attempts left running, raw payloads on
 * the process's volume) a process owns: `only` these, or all `except` these.
 */
export type SourceScope = { only: readonly string[] } | { except: readonly string[] };

/** The condition that `column` names a source of `scope`; with none, every source. */
export function inScope(
  sql: postgres.Sql | postgres.TransactionSql,
  column: string,
  scope?: SourceScope,
) {
  if (!scope) return sql`TRUE`;
  return "only" in scope
    ? sql`${sql(column)} = ANY(${[...scope.only]}::text[])`
    : sql`NOT (${sql(column)} = ANY(${[...scope.except]}::text[]))`;
}

const ROLE = "OPENCONDITIONS_INGEST_ROLE";

/** The process's role from `OPENCONDITIONS_INGEST_ROLE`: unset or empty, the primary. */
export function ingestRoleFromEnv(env: NodeJS.ProcessEnv = process.env): IngestRole {
  const raw = env[ROLE]?.trim().toLowerCase() ?? "";
  if (raw === "" || raw === "primary") return "primary";
  if (raw === "feeds") return "feeds";
  throw new Error(`${ROLE}: "${env[ROLE]}" is neither "primary" nor "feeds"`);
}
